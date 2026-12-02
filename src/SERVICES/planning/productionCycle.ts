import {
  addDays,
  litersPerUnit,
  num,
  parseDate,
  sameStyle,
  weekStart,
  type Settings,
  type Tank,
  type WeekPlan,
} from "./planningEngine";
import { actualDate, conditionalCurrentWeekPackagingDate, forecastableProductionPlans, openRuns, physicalTankMatchesBrew, type OpenRun } from "./dailyPlanner";
import type { Actual } from "./planningEngine";
import { brewById, resolvePackagingBrewId, type PackagingPlan } from "./planIdentity";
import { projectTankSchedules } from "./tankScheduleProjection";
import { orderedTankSchedule, tankCanHostCycle, type TankScheduleCycle } from "./tankSchedule";

export const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
export const nextBrewingWeek = (emptied: string) => addDays(weekStart(emptied), 8);

// These are hard operational ceilings, not only forecast estimates.
// Sunday has a shorter packing shift; Monday–Thursday standard capacity is
// 252 crates or 150 kegs. Friday/Saturday require an explicit exception
// through the planning validator regardless of this numeric ceiling.
export const packagingLimit = (date: string, type: "crates" | "kegs") =>
  weekday(date) === 0 ? (type === "crates" ? 168 : 100) : type === "crates" ? 252 : 150;

export type TankSource = {
  id: string;
  tankNumber?: string | number | null;
  batchNumber?: string | number | null;
  brewDate?: string | null;
  beerStyle?: string | null;
  beerVolume?: unknown;
  tankStatus?: unknown;
  action?: unknown;
  stage?: { className?: string; name?: string };
};
export type Release = {
  tankId: string;
  date: string | null;
  emptyDate: string | null;
  remaining: number;
  workLiters: number;
  reason: string;
  /** Past batch closures proven by both a physical ready state and a matching packaging report. */
  completedPhysicalCycles?: Array<{ cycleId: string; emptyDate: string }>;
};
export type BrewSizeLabel = "בודד" | "כפול" | "משולש";

export function estimatedBrewVolume(tankNumber: unknown, beerStyle?: string | null): number {
  const tank = Number(tankNumber);
  const style = String(beerStyle ?? "");
  if (!Number.isFinite(tank) || tank <= 0) return 0;
  if (tank <= 4) return 1100;
  const isPale = style.includes("פייל");
  const isHoppyLager = style.includes("הופי") && style.includes("לאגר");
  const isLager = style.includes("לאגר");
  const isWheat = style.includes("חיטה");
  const isIpa = /ipa/i.test(style);
  if (tank <= 8) {
    if (isIpa) return 1960;
    if (isPale) return 2200;
    if (isHoppyLager || isLager) return 2500;
    if (isWheat) return 2100;
    return 2200;
  }
  if (isIpa) return 3000;
  if (isPale) return 3200;
  if (isHoppyLager) return 3600;
  if (isLager) return 3700;
  if (isWheat) return 3400;
  return 3400;
}

export function brewSizeLabel(liters: number, tankNumber?: unknown): BrewSizeLabel {
  const tank = Number(tankNumber);
  if (Number.isFinite(tank)) {
    if (tank >= 2 && tank <= 4) return "בודד";
    if (tank >= 5 && tank <= 8) return "כפול";
    if (tank >= 9) return "משולש";
  }
  if (liters <= 1500) return "בודד";
  if (liters <= 2800) return "כפול";
  return "משולש";
}

export function brewLitersForSize(style: string, size: BrewSizeLabel): number {
  const representativeTank = size === "בודד" ? 2 : size === "כפול" ? 5 : 9;
  return estimatedBrewVolume(representativeTank, style);
}

function isReadyForBrew(source: TankSource) {
  return [0, 3, 4, 5].includes(Number(source.action)) ||
    source.stage?.name === "מחכה לבישול" ||
    source.stage?.className === "stage-waiting" ||
    source.tankStatus === true ||
    ["stage-empty", "stage-clean", "stage-sanitized"].includes(source.stage?.className ?? "");
}

function normalizedBatch(value: unknown): string {
  return String(value ?? "").replace("#", "").trim();
}

/**
 * Weekly packaging decisions deliberately have no day until the daily board
 * assigns one. For *planning availability only*, place those undated portions
 * on Thursday (or the last explicitly scheduled day of the same batch that
 * week). A following Monday brew may then rely on a complete weekly drain.
 *
 * This is a read-only forecast: do not persist the guessed dates, credit
 * finished inventory, or assert actual emptying. A batch not yet mature by
 * the forecast day remains undated and cannot release the tank.
 */
export function forecastUndatedTankReleasePackaging(
  plans: WeekPlan[],
  tanks: Tank[],
  settings: Settings,
  today?: string,
  actuals: Actual[] = [],
): WeekPlan[] {
  const eligiblePlans = today ? forecastableProductionPlans(tanks, plans, today) : plans;
  const cycleIdentity = (run: PackagingPlan) => {
    const batch = normalizedBatch(run.batchNumber);
    return run.brewId ? `brew:${run.brewId}` :
      `physical:${run.tankId ?? run.tankNumber ?? ""}:${batch || "unknown"}`;
  };
  const readyFor = (run: PackagingPlan): string | null => {
    const brewId = resolvePackagingBrewId(run, plans);
    const brew = brewId ? brewById(plans, brewId) : null;
    if (brew) {
      const physical = tanks.find((tank) => physicalTankMatchesBrew(tank, brew) &&
        (!normalizedBatch(run.batchNumber) ||
          normalizedBatch(tank.batch) === normalizedBatch(run.batchNumber)));
      if (physical) return physical.ready;
      const leads = settings.products.filter((p) => sameStyle(p.style, brew.style))
        .map((p) => p.leadDays);
      return addDays(brew.date, Math.max(21, ...leads));
    }
    const number = run.tankNumber ?? run.tankId;
    const physical = tanks.filter((tank) =>
      (tank.id === run.tankId || String(tank.number) === String(number)) &&
      (!normalizedBatch(run.batchNumber) ||
        normalizedBatch(tank.batch) === normalizedBatch(run.batchNumber)));
    return physical.length === 1 ? physical[0].ready : null;
  };

  return plans.map((week) => ({
    ...week,
    packaging: (week.packaging ?? []).map((run) => {
      if (run.date) {
        // Overdue work alone is not sufficient release evidence. Require real
        // partial packaging of the same live batch, in either format. This
        // supports a planned finish after kegs without treating an untouched
        // expired final-pack plan as proof of an empty tank.
        const live = tanks.find((tank) => (tank.id === run.tankId ||
          String(tank.number) === String(run.tankNumber ?? run.tankId)) &&
          !!normalizedBatch(run.batchNumber) && normalizedBatch(tank.batch) === normalizedBatch(run.batchNumber));
        const hasActual = !!live && !!today && actuals.some((actual) => {
          const date = actualDate(actual);
          return !!date && date >= live.brewed && date <= today &&
            String(actual.tankNumber ?? "").trim() === String(live.number).trim() &&
            normalizedBatch(actual.batchNumber) === normalizedBatch(live.batch) &&
            sameStyle(actual.beerStyle ?? "", live.style) &&
            ["kegs", "bottles"].includes(String(actual.packagingType ?? "")) && num(actual.quantity) > 0;
        });
        const conditional = today && hasActual ? conditionalCurrentWeekPackagingDate(run, week.id, tanks, eligiblePlans, settings.products, today) : undefined;
        return conditional ? { ...run, date: conditional } : run;
      }
      if (!run.tankId) return run;
      const identity = cycleIdentity(run);
      const sameCycleDays = week.packaging
        .filter((other) => other.date && cycleIdentity(other) === identity)
        .map((other) => other.date!);
      const forecastDay = [addDays(week.id, 4), ...sameCycleDays].sort().at(-1)!;
      // A guessed date outside this operating week is not evidence that the
      // current week's packaging decision releases a tank.
      const ready = readyFor(run);
      if (!ready || ready > forecastDay || forecastDay > addDays(week.id, 6)) return run;
      return { ...run, date: forecastDay };
    }),
  }));
}

/**
 * A new batch may already be staged (action 0) after the previous physical
 * batch was fully packed LAST week. The current tank snapshot then belongs to
 * the new batch, while its old canonical planning cycle still has no emptyDate.
 * Match the old cycle using its explicit tank + batch + style identity and an
 * actual packaging report, never by tank alone or by an approximate brew date.
 *
 * The ready/empty physical state is the evidence that final emptying occurred;
 * the report dates anchor it to the prior packaging week. Do not use this for
 * an active, still-full tank or ambiguous/reused batch identities.
 */
function completedPastPhysicalCycles(
  source: TankSource,
  cycles: TankScheduleCycle[],
  actuals: Actual[],
  today: string,
): Array<{ cycleId: string; emptyDate: string }> {
  if (!isReadyForBrew(source) || source.tankNumber == null) return [];
  const ordered = orderedTankSchedule(cycles).filter((cycle) => cycle.status !== "cancelled");
  return ordered.flatMap((cycle, index) => {
    if (cycle.emptyDate || cycle.brewDate >= today) return [];
    const batch = normalizedBatch(cycle.batchNumber ?? cycle.plannedBatchNumber);
    if (!batch || ordered.filter((candidate) =>
      normalizedBatch(candidate.batchNumber ?? candidate.plannedBatchNumber) === batch).length !== 1) return [];

    const next = ordered.slice(index + 1).find((candidate) => candidate.brewDate > cycle.brewDate);
    const reportedDates = actuals.flatMap((actual) => {
      const date = actualDate(actual);
      return date && date >= cycle.brewDate && date <= today &&
        (!next || date < next.brewDate) &&
        String(actual.tankNumber ?? "").trim() === String(source.tankNumber).trim() &&
        normalizedBatch(actual.batchNumber) === batch &&
        sameStyle(actual.beerStyle ?? "", cycle.style) &&
        ["kegs", "bottles"].includes(String(actual.packagingType ?? "")) &&
        num(actual.quantity) > 0 ? [date] : [];
    });
    return reportedDates.length
      ? [{ cycleId: cycle.cycleId, emptyDate: reportedDates.sort().at(-1)! }]
      : [];
  });
}

export function tankReleases(
  sources: TankSource[],
  tanks: Tank[],
  plans: WeekPlan[],
  settings: Settings,
  actuals: Actual[],
  today: string,
): Release[] {
  const releasePlans = forecastUndatedTankReleasePackaging(plans, tanks, settings, today, actuals);
  const schedules = projectTankSchedules(releasePlans, settings, today, tanks);
  // Actual allocation must follow the original saved decisions. Re-date only
  // the pending balance in the prospective release view, never historical work.
  const projectedDates = new Map(releasePlans.flatMap((week) => week.packaging.map((run, index) =>
    [`${week.id}:${run.id ?? `${week.id}:${run.productId}:${index}`}`, run.date] as const)));
  const projectedOpenRuns: OpenRun[] = openRuns(plans, settings.products, actuals).map((run) =>
    ({ ...run, date: projectedDates.get(`${run.week}:${run.key}`) ?? run.date }));
  const legacyInventoryRuns = projectedOpenRuns
    .filter((r) => r.date && r.date >= today && r.remaining > 0)
    .filter((r) => !resolvePackagingBrewId(r as PackagingPlan, releasePlans));
  const legacySpecialRuns = releasePlans.flatMap((week) => (week.packaging ?? [])
    .filter((run) => !!run.nonInventoryStyle && !!run.nonInventoryType && !!run.date && run.date >= today && run.quantity > 0)
    .map((run, index) => ({ ...run, remaining: run.quantity, week: week.id, key: run.id ?? `${week.id}:special:${index}` })))
    .filter((run) => !resolvePackagingBrewId(run as PackagingPlan, releasePlans));
  const legacyRuns = [...legacyInventoryRuns, ...legacySpecialRuns];
  // Future dated decisions can refer directly to the canonical brew that is
  // *already* in the physical tank. They are absent from legacyRuns, but still
  // must count towards emptying that physical cycle.
  const canonicalInventoryRuns = projectedOpenRuns
    .filter((r) => r.date && r.date >= today && r.remaining > 0)
    .filter((r) => !!resolvePackagingBrewId(r as PackagingPlan, releasePlans));
  // A reported, completed final packaging row is excluded from openRuns'
  // remaining balance. It can nevertheless prove the physical cycle emptied.
  // Require both the explicit empty marker and actual packaging for the same
  // tank, batch, type and day; a plan alone never proves past execution.
  const allCompletedBalances = new Map(openRuns(plans, settings.products, actuals)
    .map((run) => [`${run.week}:${run.key}`, run.remaining]));
  const completedEmptyRuns = releasePlans.flatMap((week) => (week.packaging ?? [])
    .flatMap((run, index) => {
      if (!run.emptyTank || !run.date || !run.quantity ||
          resolvePackagingBrewId(run, releasePlans)) return [];
      const product = settings.products.find((p) => p.id === run.productId);
      const style = run.nonInventoryStyle ?? product?.style;
      const type = run.nonInventoryType ?? product?.type;
      if (!run.batchNumber || !run.tankNumber || !style || !type) return [];
      const key = run.id ?? `${week.id}:${run.productId}:${index}`;
      // A merely reported PART of the planned final run never proves emptying.
      // The real physical batch must satisfy this final packaging decision.
      if ((allCompletedBalances.get(`${week.id}:${key}`) ?? run.quantity) > 0) return [];
      const actualDates = actuals.flatMap((actual) => {
        const date = actualDate(actual);
        return date && date <= today &&
          String(actual.tankNumber) === String(run.tankNumber) &&
          normalizedBatch(actual.batchNumber) === normalizedBatch(run.batchNumber) &&
          sameStyle(actual.beerStyle ?? "", style) &&
          actual.packagingType === (type === "crates" ? "bottles" : "kegs") &&
          num(actual.quantity) > 0 ? [date] : [];
      });
      if (!actualDates.length) return [];
      // When an entire batch was packaged BEFORE its planned day (including a
      // different week), release timing follows reality, not the stale plan.
      return [{
        ...run,
        date: actualDates.sort().at(-1)!,
        remaining: 0,
        week: week.id,
        key,
      }];
    }));
  // Legacy decisions sometimes store a physical tank number instead of its
  // Firestore document id. Only accept an unambiguous number match.
  const physicalRunTank = (run: PackagingPlan): string | undefined => {
    const linkedId = resolvePackagingBrewId(run, releasePlans);
    if (linkedId) return brewById(releasePlans, linkedId)?.tankId;
    const recorded = run.tankId;
    if (recorded && sources.some((source) => source.id === recorded)) return recorded;
    const number = run.tankNumber ?? recorded;
    if (number == null) return undefined;
    const matches = sources.filter((source) =>
      source.tankNumber != null && String(source.tankNumber) === String(number));
    return matches.length === 1 ? matches[0].id : undefined;
  };
  const belongsToCurrentBatch = (run: PackagingPlan, source: TankSource) =>
    physicalRunTank(run) === source.id &&
    normalizedBatch(source.batchNumber) !== "" &&
    normalizedBatch(run.batchNumber) === normalizedBatch(source.batchNumber);


  return sources.map((source) => {
    // Release capacity describes what the physical tank can host on its NEXT
    // cycle. The beerVolume belongs to the current physical cycle and may have
    // already shrunk through fermentation/packaging, so it must never become
    // the capacity of a future planning slot.
    const estimatedNextCycleLiters = estimatedBrewVolume(source.tankNumber, source.beerStyle);
    // Legacy/free tank records may not carry tankNumber yet. In that narrow
    // case beerVolume is the only declared capacity signal and is safe because
    // there is no identifiable current physical cycle to leak forward.
    const workLiters = estimatedNextCycleLiters || (!source.tankNumber ? num(source.beerVolume) : 0);
    if (isReadyForBrew(source)) {
      const packedThisWeek = actuals
        .filter((a) => source.tankNumber != null && String(a.tankNumber) === String(source.tankNumber))
        .map(actualDate)
        .filter((date): date is string => !!date && date >= weekStart(today) && date <= today)
        .sort()
        .at(-1);
      const completedPhysicalCycles = completedPastPhysicalCycles(
        source, schedules.get(source.id) ?? [], actuals, today,
      );
      const lastCompleted = completedPhysicalCycles.map((item) => item.emptyDate).sort().at(-1);
      const emptyDate = packedThisWeek ?? lastCompleted ?? null;
      return {
        tankId: source.id,
        date: emptyDate ? [today, nextBrewingWeek(emptyDate)].sort().at(-1)! : today,
        emptyDate,
        remaining: 0,
        workLiters,
        ...(completedPhysicalCycles.length ? { completedPhysicalCycles } : {}),
        reason: packedThisWeek
          ? "המיכל נארז השבוע; זמין לבישול מהשבוע הבא לאחר ניקיון"
          : lastCompleted
            ? "ריקון מחזור קודם מאומת לפי דיווח אריזה ומצב מיכל פנוי"
            : Number(source.action) === 0 || source.stage?.name === "מחכה לבישול"
              ? "המיכל מחכה לבישול וזמין לשיבוץ · נפח המחזור הבא מחושב לפי גודל המיכל"
              : "המיכל פנוי; יש לאמת ניקיון וחיטוי",
      };
    }

    const tank = tanks.find((t) => t.id === source.id);
    if (!tank) return {
      tankId: source.id,
      date: null,
      emptyDate: null,
      remaining: 0,
      workLiters,
      reason: "חסרים נתוני מיכל מאומתים",
    };

    const cycles = orderedTankSchedule(schedules.get(source.id) ?? []);
    const sourceBatch = normalizedBatch(source.batchNumber);
    const sourceBrewDate = parseDate(source.brewDate) ?? String(source.brewDate ?? "");
    // A matching batch is stronger evidence than a matching brew date.
    // Do not allow a future cycle with the same date to shadow the physical
    // batch, or an unrelated future cycle to become the current one.
    const matchingBatch = sourceBatch
      ? [...cycles].reverse().find((cycle) =>
          normalizedBatch(cycle.batchNumber ?? cycle.plannedBatchNumber) === sourceBatch)
      : undefined;
    // Historical canonical brews may predate assignment of a batch number.
    // Match their exact brew date only when the cycle has no conflicting batch.
    const matchingDate = sourceBrewDate
      ? [...cycles].reverse().find((cycle) =>
          cycle.brewDate === sourceBrewDate &&
          (!normalizedBatch(cycle.batchNumber ?? cycle.plannedBatchNumber) ||
            normalizedBatch(cycle.batchNumber ?? cycle.plannedBatchNumber) === sourceBatch))
      : undefined;
    const canonicalCurrent = matchingBatch ?? matchingDate;
    if (canonicalCurrent) {
      // Current physical cycles can predate canonical brew identity. In that
      // transition case their packaging rows are intentionally legacy rows.
      // Only let an exact tank + current batch match close this cycle; tank-only
      // matching would risk attaching a future cycle's packaging here.
      let legacyCurrentEmptyDate: string | null = null;
      if (!canonicalCurrent.emptyDate && sourceBatch) {
        let legacyRemaining = tank.liters;
        const currentCycleRuns = canonicalInventoryRuns.filter((run) => {
          const brewId = resolvePackagingBrewId(run as PackagingPlan, releasePlans);
          const runBatch = normalizedBatch(run.batchNumber);
          return brewId === canonicalCurrent.cycleId &&
            physicalRunTank(run as PackagingPlan) === source.id &&
            (!runBatch || runBatch === sourceBatch);
        });
        for (const r of [...legacyRuns, ...completedEmptyRuns, ...currentCycleRuns]
          .filter((run) =>
            belongsToCurrentBatch(run as PackagingPlan, source) ||
            currentCycleRuns.includes(run))
          .sort((a, b) => a.date!.localeCompare(b.date!))) {
          const p = settings.products.find((product) => product.id === r.productId);
          const runStyle = r.nonInventoryStyle ?? p?.style;
          const runType = r.nonInventoryType ?? p?.type;
          if (!runStyle || !runType || !sameStyle(runStyle, tank.style)) continue;
          const unitLiters = p ? litersPerUnit(p) : runType === "crates" ? 24 * 0.33 : 20;
          legacyRemaining -= r.remaining * unitLiters;
          if (r.emptyTank || legacyRemaining < 20) {
            legacyCurrentEmptyDate = r.date!;
            break;
          }
        }
      }
      const emptyDate = canonicalCurrent.emptyDate ?? legacyCurrentEmptyDate;
      const remaining = emptyDate ? 0 : tank.liters;
      return {
        tankId: source.id,
        date: emptyDate ? nextBrewingWeek(emptyDate) : null,
        emptyDate,
        remaining,
        workLiters,
        reason: emptyDate
          ? legacyCurrentEmptyDate
            ? "לאחר ריקון המחזור הפיזי המתוכנן וניקיון חמישי"
            : "לאחר ריקון המחזור המתוכנן וניקיון חמישי"
          : "למחזור הנוכחי אין עדיין ריקון מתוכנן",
      };
    }

    let remaining = tank.liters;
    let emptyDate: string | null = null;
    for (const r of [...legacyRuns, ...completedEmptyRuns]
      .filter((r) => physicalRunTank(r as PackagingPlan) === source.id &&
        (!sourceBatch || belongsToCurrentBatch(r as PackagingPlan, source)))
      .sort((a, b) => a.date!.localeCompare(b.date!))) {
      const p = settings.products.find((p) => p.id === r.productId);
      const runStyle = r.nonInventoryStyle ?? p?.style;
      const runType = r.nonInventoryType ?? p?.type;
      if (!runStyle || !runType || !sameStyle(runStyle, tank.style)) continue;
      const unitLiters = p ? litersPerUnit(p) : runType === "crates" ? 24 * 0.33 : 20;
      remaining -= r.remaining * unitLiters;
      if (r.emptyTank || remaining < 20) {
        remaining = 0;
        emptyDate = r.date!;
        break;
      }
    }
    return {
      tankId: source.id,
      date: emptyDate ? nextBrewingWeek(emptyDate) : null,
      emptyDate,
      remaining: Math.max(0, remaining),
      workLiters,
      reason: emptyDate ? "לאחר ריקון legacy מתוכנן וניקיון חמישי" : "אין עדיין תוכנית לריקון המיכל",
    };
  });
}

export function normalizeEmptyTankFlagsForSchedule(plan: WeekPlan): WeekPlan {
  const packaging = plan.packaging.map((run) => ({ ...run }));
  const groups = new Map<string, Array<{ index: number; date?: string }>>();

  packaging.forEach((raw, index) => {
    const run = raw as PackagingPlan;
    const identity = run.brewId ? `brew:${run.brewId}` : run.tankId ? `legacy-tank:${run.tankId}` : "";
    if (!identity) return;
    const group = groups.get(identity) ?? [];
    group.push({ index, date: run.date });
    groups.set(identity, group);
  });

  for (const group of groups.values()) {
    const hadExplicitEmpty = group.some(({ index }) => packaging[index].emptyTank === true);
    if (!hadExplicitEmpty) continue;
    const ordered = [...group].sort((a, b) =>
      (a.date ?? "9999-99-99").localeCompare(b.date ?? "9999-99-99") || a.index - b.index,
    );
    const lastIndex = ordered[ordered.length - 1]?.index;
    group.forEach(({ index }) => { packaging[index].emptyTank = index === lastIndex; });
  }
  return { ...plan, packaging };
}

export type PlanningValidationIssue = {
  key: string;
  message: string;
  operational?: boolean;
  /** Structured corrective action, not parsed from a translated error string.
   * Only offered for a specific, unexecuted packaging commitment. */
  volumeAdjustment?: {
    requestedRemainingUnits: number;
    maxRemainingUnits: number;
    requiredLiters: number;
    availableLiters: number;
    tankLabel: string;
    unitLabel: string;
  };
};

/** When approving brew assignments, validate the packaging affected by
 * those assignments without making an unrelated, unchanged future packaging
 * row a global save blocker. Keep the full brew schedule: canonical links and
 * downstream cycles on the touched tanks still need their original context.
 * This is a validation-only view; callers persist the unfiltered plan.
 */
export function productionScopeForBrewAssignments(
  plans: WeekPlan[],
  editedTankIds: ReadonlySet<string>,
): WeekPlan[] {
  return plans.map((week) => ({
    ...week,
    packaging: (week.packaging ?? []).filter((run) =>
      (!!run.tankId && editedTankIds.has(run.tankId)) ||
      (!!run.tankNumber && [...editedTankIds].some((id) =>
        id === String(run.tankNumber) || id === `tank-${run.tankNumber}`)),
    ),
  }));
}

export function validateProductionIssues(
  plans: WeekPlan[],
  settings: Settings,
  tanks: Tank[],
  actuals: Actual[],
  today: string,
  options?: { allowEarlyPackaging?: boolean; sources?: TankSource[]; datedOnly?: boolean; collectOperationalWarnings?: boolean },
): PlanningValidationIssue[] {
  const issues: PlanningValidationIssue[] = [];
  // Actual production plus an authoritative closed physical batch supersedes
  // its unproduced estimate. Filter only AFTER openRuns has allocated actuals,
  // so a report cannot be reused by another row. Never infer closure for a
  // future cycle from the physical tank number alone.
  const closedPhysicalRun = (run: PackagingPlan) => {
    const batch = normalizedBatch(run.batchNumber);
    if (!batch || (!run.tankId && !run.tankNumber)) return false;
    const product = settings.products.find((item) => item.id === run.productId);
    const style = run.nonInventoryStyle ?? product?.style;
    const type = run.nonInventoryType ?? product?.type;
    if (!style || !type) return false;
    const source = options?.sources?.find((item) =>
      item.id === run.tankId ||
      (run.tankNumber != null && String(item.tankNumber) === String(run.tankNumber)));
    if (!source || !normalizedBatch(source.batchNumber)) return false;
    const sameBatch = normalizedBatch(source.batchNumber) === batch;
    const closed = source.tankStatus === true ||
      [3, 4, 5].includes(Number(source.action)) ||
      ["stage-empty", "stage-clean", "stage-sanitized"].includes(source.stage?.className ?? "");
    if (sameBatch && !closed) return false;
    // If the tank has advanced, require evidence that this batch really existed
    // before the replacement brew. A future planned batch cannot qualify.
    const nextBrewDate = parseDate(source.brewDate);
    if (!sameBatch && !nextBrewDate) return false;
    const linkedId = resolvePackagingBrewId(run, plans);
    const linked = linkedId ? brewById(plans, linkedId) : null;
    if (linked && (linked.date > today ||
        (normalizedBatch(linked.batchNumber) && normalizedBatch(linked.batchNumber) !== batch))) return false;
    return actuals.some((actual) => {
      const date = actualDate(actual);
      return !!date && date <= today &&
        (sameBatch || date < nextBrewDate!) &&
        String(actual.tankNumber ?? "").trim() === String(source.tankNumber ?? run.tankNumber ?? "").trim() &&
        normalizedBatch(actual.batchNumber) === batch &&
        sameStyle(actual.beerStyle ?? "", style) &&
        actual.packagingType === (type === "crates" ? "bottles" : "kegs") &&
        num(actual.quantity) > 0;
    });
  };
  const inventoryRuns = openRuns(plans, settings.products, actuals)
    .filter((r) => r.remaining > 0 && (!r.date || r.date >= today) && (!options?.datedOnly || !!r.date) && !closedPhysicalRun(r));
  const specialRuns = plans.flatMap((week) => (week.packaging ?? [])
    .filter((run) => !!run.nonInventoryStyle && !!run.nonInventoryType && run.quantity > 0 && (!run.date || run.date >= today) && (!options?.datedOnly || !!run.date))
    .map((run, index) => ({ ...run, remaining: run.quantity, week: week.id, key: run.id ?? `${week.id}:special:${index}` })));
  const runs = [...inventoryRuns, ...specialRuns.filter((run) => !closedPhysicalRun(run))]
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  const projectedSchedules = projectTankSchedules(plans, settings, today, tanks);
  const tankRuns = new Map<string, { date: string; type: "crates" | "kegs" }[]>();
  const used = new Map<string, number>();

  for (const r of runs) {
    // Prefer explicit canonical identity, but scheduling a packaging day may be
    // the first edit that turns an approved future packaging decision into a
    // dated row. Older recommendation/save paths can therefore arrive here
    // without brewId even though the source is an unambiguous planned brew.
    // Resolve that narrow case from tank + style + chronology before treating
    // it as legacy physical-tank packaging.
    const report = (message: string, volumeAdjustment?: PlanningValidationIssue["volumeAdjustment"], operational = false) => {
      issues.push({ key: `pack:${r.week}:${r.id ?? r.key}`, message, ...(operational || volumeAdjustment ? { operational: true } : {}), ...(volumeAdjustment ? { volumeAdjustment } : {}) });
    };
    const product = settings.products.find((candidate) => candidate.id === r.productId);
    const runStyle = r.nonInventoryStyle ?? product?.style;
    const batch = normalizedBatch(r.batchNumber);
    const physicalTank = batch
      ? tanks.find((tank) =>
          !tank.id.startsWith("planned:") &&
          normalizedBatch(tank.batch) === batch &&
          (tank.id === r.tankId ||
            String(tank.number) === String(r.tankNumber ?? r.tankId)))
      : undefined;
    // An explicit or inferred future brew is not the source of an older
    // physical batch. Never validate that packaging against the next cycle.
    const resolvedBrewId = resolvePackagingBrewId(r as PackagingPlan, plans);
    const resolvedBrew = resolvedBrewId ? brewById(plans, resolvedBrewId) : null;
    const contradictoryLink = !!resolvedBrew &&
      (resolvedBrew.date > r.date! ||
        (!!batch && !!normalizedBatch(resolvedBrew.batchNumber) &&
          normalizedBatch(resolvedBrew.batchNumber) !== batch));
    const explicitBrewId = contradictoryLink ? null : resolvedBrewId;
    const inferredBrew = !explicitBrewId && !physicalTank && r.tankId && r.date && runStyle
      ? plans.flatMap((week) => week.brews ?? [])
          .filter((brew) =>
            brew.tankId === r.tankId &&
            brew.date <= r.date! &&
            sameStyle(brew.style, runStyle) &&
            (!batch || normalizedBatch(brew.batchNumber) === batch))
          .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
          .at(-1) ?? null
      : null;
    const linkedBrewId = explicitBrewId ?? inferredBrew?.id ?? null;
    const linkedBrew = linkedBrewId ? brewById(plans, linkedBrewId) : null;
    const recordedTankId = linkedBrew?.tankId ?? r.tankId;
    const matchedTank = tanks.find((tank) => tank.id === recordedTankId);
    const recordedNumber = r.tankNumber ?? recordedTankId;
    const numberMatches = !linkedBrew && recordedNumber != null
      ? tanks.filter((tank) => !tank.id.startsWith("planned:") &&
          String(tank.number) === String(recordedNumber))
      : [];
    // A planned next cycle can share a tank id/number with an older physical
    // batch. Never use its liters or maturity as the legacy batch's source.
    const safeMatchedTank = matchedTank &&
      (!matchedTank.id.startsWith("planned:") || !!linkedBrew) &&
      (!batch || !normalizedBatch(matchedTank.batch) ||
        normalizedBatch(matchedTank.batch) === batch)
      ? matchedTank : undefined;
    const t = physicalTank ?? safeMatchedTank ??
      (numberMatches.length === 1 &&
       (!batch || !normalizedBatch(numberMatches[0].batch) ||
        normalizedBatch(numberMatches[0].batch) === batch)
        ? numberMatches[0] : undefined);
    const tankId = linkedBrew?.tankId ?? t?.id ?? recordedTankId;
    if (!tankId || !r.date) { report("יש לשייך מיכל מקור ויום לכל אריזה עתידית"); continue; }
    const p = settings.products.find((p) => p.id === r.productId);
    const runType = r.nonInventoryType ?? p?.type;
    if (!linkedBrew && !t) { report(`חסר מיכל מקור לאריזה: שבוע ${r.week ?? "לא ידוע"}, תאריך ${r.date}, מיכל ${String(r.tankNumber ?? r.tankId ?? "לא משויך")}, אצווה ${String(r.batchNumber ?? "לא ידועה")}, אריזה ${String(r.id ?? "ללא מזהה")}`); continue; }

    const projectedCycle = linkedBrewId
      ? projectedSchedules.get(tankId)?.find((cycle) => cycle.cycleId === linkedBrewId)
      : null;
    const fallbackLeadDays = linkedBrew
      ? Math.max(21, ...settings.products.filter((product) => sameStyle(product.style, linkedBrew.style)).map((product) => product.leadDays))
      : 0;
    // Legacy rows may have no physical tank snapshot after the tank is
    // emptied. A future projection is never a maturity source for those rows.
    const physicalReady = physicalTank?.ready ??
      (t && !t.id.startsWith("planned:") ? t.ready : "");
    const readyDate = projectedCycle?.readyDate
      ?? (linkedBrew ? addDays(linkedBrew.date, fallbackLeadDays) : physicalReady);
    const tankLabel = physicalTank?.number ?? t?.number ?? linkedBrew?.tankId ?? tankId;
    if (readyDate && r.date < readyDate && !r.earlyPackagingOverride && !options?.allowEarlyPackaging)
      { report(`מיכל ${tankLabel}: האריזה שובצה ל-${r.date} לפני מועד ההבשלה ${readyDate}`, undefined, true); if (!options?.collectOperationalWarnings) continue; }

    // During scheduling the planner can place the future brew on a packaging day
    // before choosing crates/kegs. Type-dependent validation is deferred until
    // the packaging product/type is actually defined.
    if (!runType) continue;

    // An unlinked physical tank may appear in several distinct batches.
    // Never add volume from batch A to batch B merely because the tank ID is reused.
    const physicalCycleBatch = batch || normalizedBatch(t?.batch);
    const cycleKey = linkedBrewId ? `brew:${linkedBrewId}` :
      `legacy:${tankId}:${physicalCycleBatch || "unknown"}`;
    const history = tankRuns.get(cycleKey) ?? [];
    history.push({ date: r.date, type: runType });
    tankRuns.set(cycleKey, history);
    const dates = [...new Set(history.map((x) => x.date))];
    const types = new Set(history.map((x) => x.type));
    const allowExceptions = plans.find((w) => w.id === r.week)?.allowExceptions;
    // A full batch may exceed a single bottle-packing shift (252 crates).
    // Allow up to two different DAYS of crates for the same cycle, preserving
    // each day's separate physical capacity gate. Kegs-only splits stay blocked.
    const allBottleDays = history.every((entry) => entry.type === "crates");
    if (!allowExceptions && dates.length > 1 && types.size < 2 && !allBottleDays)
      { report(`מיכל ${tankLabel}: פיצול לימים שונים מותר רק בין בקבוקים לחביות, או בשני ימי בקבוקים`, undefined, true); if (!options?.collectOperationalWarnings) continue; }
    if (!allowExceptions && dates.length > 2)
      { report(`מיכל ${tankLabel}: ניתן לפצל לכל היותר לשני ימי אריזה`, undefined, true); if (!options?.collectOperationalWarnings) continue; }

    const unitLiters = p ? litersPerUnit(p) : runType === "crates" ? 24 * 0.33 : 20;
    used.set(cycleKey, (used.get(cycleKey) ?? 0) + r.remaining * unitLiters);
    // A future canonical brew's declared volume is its original volume.
    // Subtract already packaged units before validating pending decisions.
    // A physical current tank's liters are already net of its past packaging.
    // A saved brew can already be the LIVE batch, even when the historical
    // brew row has no batch number. Use the measured physical balance only when
    // date, style, tank AND any available batch identities actually agree.
    // A future brew on the same tank must use its own net declared volume.
    const isCurrentPhysicalCycle = !!linkedBrew && !!t &&
      !String(t.id).startsWith("planned:") &&
      physicalTankMatchesBrew(t, linkedBrew) &&
      (!batch || normalizedBatch(t.batch) === batch);
    const packedLiters = linkedBrew && !isCurrentPhysicalCycle
      ? actuals.filter((actual) => {
          const packedDate = actualDate(actual);
          return packedDate && packedDate >= linkedBrew.date && packedDate <= today &&
            String(actual.tankNumber ?? "") === String(t?.number ?? "") &&
            normalizedBatch(actual.batchNumber) === normalizedBatch(linkedBrew.batchNumber) &&
            sameStyle(actual.beerStyle ?? "", linkedBrew.style);
        }).reduce((sum, actual) => {
          const isCrates = actual.packagingType === "bottles";
          const units = num(actual.quantity) / (isCrates && actual.unit === "בקבוקים" ? 24 : 1);
          return sum + units * (isCrates ? 24 * 0.33 : 20);
        }, 0)
      : 0;
    const cycleLiters = isCurrentPhysicalCycle
      ? t!.liters
      : linkedBrew ? Math.max(0, linkedBrew.liters - packedLiters) : t?.liters ?? 0;
    if (!cycleLiters) { report(`מיכל ${tankLabel}: חסר נפח מחזור לחישוב האריזה`); continue; }
    if (used.get(cycleKey)! > cycleLiters + 0.01) {
      const required = used.get(cycleKey)!;
      const shortfall = required - cycleLiters;
      const otherCommitments = required - r.remaining * unitLiters;
      const availableForThisRun = Math.max(0, cycleLiters - otherCommitments);
      const maxUnits = Math.max(0, Math.floor((availableForThisRun + 0.01) / unitLiters));
      const unitLabel = runType === "crates" ? "ארגזים" : "חביות";
      report(`מיכל ${tankLabel}: הכמות המתוכננת גדולה מהנפח הזמין במחזור — ${required.toFixed(1)} ל׳ מתוכננים מול ${cycleLiters.toFixed(1)} ל׳ זמינים (חסרים ${shortfall.toFixed(1)} ל׳). לאריזה זו ניתן לשבץ עד ${maxUnits} ${unitLabel} בהתאם לשאר האריזות במחזור. יש לבדוק גם את שיוך האצווה.`, {
        requestedRemainingUnits: r.remaining,
        maxRemainingUnits: maxUnits,
        requiredLiters: required,
        availableLiters: cycleLiters,
        tankLabel: String(tankLabel),
        unitLabel,
      });
      continue;
    }
    // For the current physical batch, an explicit planned emptying is an
    // operational decision, not a claim that estimated liters exactly match
    // packed units. Beer may be lost to shrinkage or discarded at emptying.
    // Still reject plans that exceed available liters, and retain the strict
    // residual-volume rule for every future canonical cycle.
    const physicalBatchIdentity = normalizedBatch(r.batchNumber || linkedBrew?.batchNumber);
    const sameDeclaredPhysicalBatch = !!t && physicalBatchIdentity !== "" &&
      normalizedBatch(t.batch) === physicalBatchIdentity &&
      (!linkedBrew || !normalizedBatch(linkedBrew.batchNumber) ||
        normalizedBatch(linkedBrew.batchNumber) === physicalBatchIdentity);
    // Historical current-cycle decisions sometimes lack a batch snapshot.
    // The physical brew date is a safe fallback only if no declared batch
    // conflicts, and never for a packaging row dated after a later brew.
    const noConflictingBatch = !!t &&
      (!normalizedBatch(r.batchNumber) || normalizedBatch(r.batchNumber) === normalizedBatch(t.batch)) &&
      (!linkedBrew || !normalizedBatch(linkedBrew.batchNumber) ||
        normalizedBatch(linkedBrew.batchNumber) === normalizedBatch(t.batch));
    const matchingPhysicalDate = !!linkedBrew && !!t &&
      linkedBrew.date === t.brewed &&
      sameStyle(linkedBrew.style, t.style);
    const nextBrewAlreadyStarted = plans.some((week) => (week.brews ?? []).some((brew) =>
      brew.tankId === tankId && brew.date > (t?.brewed ?? "") &&
      brew.date <= r.date! &&
      (!linkedBrew || brew.id !== linkedBrew.id)));
    const inferredPhysicalLegacy = !linkedBrew && !!t && !String(t.id).startsWith("planned:") &&
      !!t.brewed && r.date! >= t.brewed &&
      !!runStyle && sameStyle(runStyle, t.style);
    const currentPhysicalBatch = noConflictingBatch &&
      (sameDeclaredPhysicalBatch || matchingPhysicalDate || inferredPhysicalLegacy) &&
      !nextBrewAlreadyStarted;
    if (r.emptyTank && !currentPhysicalBatch && cycleLiters - used.get(cycleKey)! >= 20)
      { report(`מיכל ${tankLabel}: לא ניתן לסמן סיום — נשארת כמות שניתנת לאריזה מהמחזור`, undefined, true); continue; }
  }
  return issues;
}

/** A dated packaging attempt may expose that a previously saved, still-
 * pending weekly quantity exceeds the live cycle volume (e.g. 138 stout
 * crates while only 131 fit). Offer an EXPLICIT reduction to the highest
 * packable amount. Never silently change the plan, erase a completed run,
 * increase quantities or reinterpret a different tank/batch.
 */
export function proposePendingPackagingVolumeCorrection(
  previous: WeekPlan,
  next: WeekPlan,
  issue: PlanningValidationIssue,
  rowId: string,
  products: Settings["products"],
  allPlans: WeekPlan[],
  actuals: Actual[],
): { plan: WeekPlan; from: number; to: number; detail: NonNullable<PlanningValidationIssue["volumeAdjustment"]> } | null {
  const detail = issue.volumeAdjustment;
  if (!detail || issue.key !== `pack:${next.id}:${rowId}` ||
      !Number.isInteger(detail.maxRemainingUnits) || detail.maxRemainingUnits <= 0 ||
      detail.maxRemainingUnits >= detail.requestedRemainingUnits) return null;
  const old = previous.packaging.find((run) => run.id === rowId);
  const edited = next.packaging.find((run) => run.id === rowId);
  if (!old || !edited || !edited.date ||
      edited.quantity !== old.quantity || !old.quantity ||
      edited.tankId !== old.tankId || edited.productId !== old.productId ||
      edited.batchNumber !== old.batchNumber || edited.brewId !== old.brewId) return null;

  // Never rewrite a quantity that has already been partially packed. Those
  // reports are reconciled by the dedicated completed/remaining split flow.
  const originalOpen = openRuns(allPlans, products, actuals)
    .find((run) => run.week === previous.id && run.id === rowId);
  if (!originalOpen || originalOpen.remaining !== old.quantity ||
      detail.requestedRemainingUnits !== edited.quantity) return null;
  const nextQuantity = detail.maxRemainingUnits;
  return {
    plan: {
      ...next,
      packaging: next.packaging.map((run) =>
        run.id === rowId ? { ...run, quantity: nextQuantity } : run),
    },
    from: edited.quantity,
    to: nextQuantity,
    detail,
  };
}

/** Legacy single-message interface retained for direct form validation. */
export function validateProduction(
  plans: WeekPlan[], settings: Settings, tanks: Tank[], actuals: Actual[],
  today: string, options?: { allowEarlyPackaging?: boolean; sources?: TankSource[] },
): string | null {
  return validateProductionIssues(plans, settings, tanks, actuals, today, options)[0]?.message ?? null;
}

/**
 * A physical batch may have a different number from the forecast batch on its
 * original planned brew (forecast numbers change as earlier plans change).
 * Legacy packaging is deliberately NOT linked to that forecast cycle by tank
 * alone. If the physical batch itself has an evidenced emptying date, however,
 * its unique same-day, same-style planned cycle is already over. Reconcile that
 * fact only for release validation, without rewriting the saved plan or linking
 * any legacy packaging to a different future batch.
 */
export function reconcilePhysicalCycleEmptying(
  cycles: TankScheduleCycle[],
  source: TankSource | undefined,
  tank: Tank | undefined,
  release: Release | undefined,
  today: string,
): TankScheduleCycle[] {
  // Recover already-emptied historical cycles even when the physical source has
  // advanced to a different, not-yet-brewed batch (action 0). The exact cycle
  // identities come from the verified packaging reports in tankReleases().
  const completed = new Map((release?.completedPhysicalCycles ?? [])
    .map(({ cycleId, emptyDate }) => [cycleId, emptyDate]));
  const reconciled = cycles.map((cycle) =>
    !cycle.emptyDate && completed.has(cycle.cycleId)
      ? { ...cycle, emptyDate: completed.get(cycle.cycleId)! }
      : cycle);
  if (!source || !tank || !release?.emptyDate || isReadyForBrew(source)) return reconciled;
  // Only a proven physical/legacy packaging release can close a forecast cycle.
  if (!release.reason.includes("legacy") && !release.reason.includes("המחזור הפיזי")) return reconciled;
  const physicalBatch = normalizedBatch(source.batchNumber);
  const snapshotBatch = normalizedBatch(tank.batch);
  if (!physicalBatch || (snapshotBatch && snapshotBatch !== physicalBatch)) return cycles;
  const physicalDate = parseDate(source.brewDate) ?? tank.brewed;
  const physicalStyle = String(source.beerStyle ?? tank.style);
  if (!physicalDate || physicalDate > today || !physicalStyle ||
      !sameStyle(physicalStyle, tank.style) || release.emptyDate < physicalDate) return cycles;
  const matches = reconciled.filter((cycle) =>
    cycle.status !== "cancelled" && cycle.brewDate === physicalDate &&
    sameStyle(cycle.style, physicalStyle));
  if (matches.length !== 1 || matches[0].emptyDate) return reconciled;
  return reconciled.map((cycle) => cycle.cycleId === matches[0].cycleId
    ? { ...cycle, emptyDate: release.emptyDate! } : cycle);
}

/** Common tank-availability gate for the brew picker and weekly forecasts.
 * Reconcile an evidenced physical emptying with the projected canonical
 * schedule before checking overlap; neither a stale forecast batch number nor
 * a different UI projection is allowed to hide a released tank.
 */
export function releasedTankCanHostBrew(
  cycles: TankScheduleCycle[],
  source: TankSource | undefined,
  tank: Tank | undefined,
  release: Release,
  today: string,
  brewDate: string,
  readyDate: string,
  ignoredCycleIds: ReadonlySet<string> = new Set<string>(),
): boolean {
  if (!release.date || brewDate < release.date) return false;
  const reconciled = reconcilePhysicalCycleEmptying(cycles, source, tank, release, today);
  return tankCanHostCycle(
    reconciled.filter((cycle) => !ignoredCycleIds.has(cycle.cycleId)),
    brewDate,
    readyDate,
  );
}

/** The same Monday-Wednesday window used to select actual brew shifts.
 * Saved assignments within the edited week are ignored only by stable ID:
 * they remain subject to the full overlap check when the plan is saved.
 */
export function assignableTankReleasesForWeek(
  releases: Release[],
  schedules: Map<string, TankScheduleCycle[]>,
  sources: TankSource[],
  tanks: Tank[],
  today: string,
  week: string,
  editedWeekCycleIds: ReadonlySet<string> = new Set<string>(),
): Release[] {
  const firstBrewDay = addDays(week, 1);
  const lastBrewDay = addDays(week, 3);
  return releases.filter((release) => {
    if (!release.date || release.date > lastBrewDay) return false;
    const brewDate = release.date > firstBrewDay ? release.date : firstBrewDay;
    return releasedTankCanHostBrew(
      schedules.get(release.tankId) ?? [],
      sources.find((source) => source.id === release.tankId),
      tanks.find((tank) => tank.id === release.tankId),
      release,
      today,
      brewDate,
      brewDate,
      editedWeekCycleIds,
    );
  });
}

function conflictingTankCycle(
  cycles: TankScheduleCycle[], brewDate: string, readyDate: string, ignoreId: string,
): TankScheduleCycle | undefined {
  const other = orderedTankSchedule(cycles).filter((cycle) =>
    cycle.status !== "cancelled" && cycle.cycleId !== ignoreId);
  return other.find((cycle) =>
    cycle.brewDate <= brewDate && (!cycle.emptyDate || brewDate <= cycle.emptyDate))
    ?? other.find((cycle) => cycle.brewDate > brewDate && readyDate >= cycle.brewDate);
}
export function validateBrewReleaseIssues(
  sources: TankSource[],
  tanks: Tank[],
  plans: WeekPlan[],
  settings: Settings,
  actuals: Actual[],
  today: string,
  editedWeekId?: string,
  options?: { collectOperationalWarnings?: boolean },
): PlanningValidationIssue[] {
  const issues: PlanningValidationIssue[] = [];
  const releases = tankReleases(sources, tanks, plans, settings, actuals, today);
  // Match the same Thursday release forecast used by tankReleases. An
  // undated weekly FINAL packaging decision must release its canonical
  // physical batch for a subsequent Monday brew, without persisting a guessed
  // packaging date. Previously the release check used the undated raw plan
  // and saw that old batch as occupying the tank forever.
  const releasePlans = forecastUndatedTankReleasePackaging(plans, tanks, settings, today, actuals);
  const schedules = projectTankSchedules(releasePlans, settings, today, tanks);

  for (const b of plans.filter((w) => !editedWeekId || w.id === editedWeekId).flatMap((w) => w.brews).filter((b) => b.date >= today)) {
    if (!b.tankId) continue;
    const report = (message: string, operational = false) => issues.push({ key: `brew:${b.id}`, message, ...(operational ? { operational: true } : {}) });
    const tank = tanks.find((t) => t.id === b.tankId);
    const source = sources.find((s) => s.id === b.tankId);
    // Validate the FUTURE planned cycle against the tank's estimated brew
    // capacity for that style. source.beerVolume is the volume of the beer
    // physically in the tank now (e.g. after process/shrinkage) and must not
    // cap a later planned brew.
    const workLiters = estimatedBrewVolume(source?.tankNumber ?? tank?.number, b.style);
    if (!workLiters)
      { report(`למיכל ${source?.tankNumber ?? tank?.number ?? b.tankId} חסר נפח עבודה ולא ניתן היה לחשב אומדן`); continue; }
    if (b.liters > workLiters)
      { report(`מיכל ${source?.tankNumber ?? tank?.number ?? b.tankId}: תוכננו ${Math.round(b.liters)} ל׳, אבל נפח העבודה המחושב לבישול ${b.style} הוא ${Math.round(workLiters)} ל׳`, true); if (!options?.collectOperationalWarnings) continue; }

    const release = releases.find((r) => r.tankId === b.tankId);
    const cycles = reconcilePhysicalCycleEmptying(
      orderedTankSchedule(schedules.get(b.tankId) ?? []).filter((cycle) => cycle.status !== "cancelled"),
      source, tank, release, today,
    );
    const cycle = cycles.find((item) => item.cycleId === b.id);
    const readyDate = cycle?.readyDate ?? addDays(b.date, Math.max(
      ...settings.products.filter((p) => sameStyle(p.style, b.style)).map((p) => p.leadDays),
      21,
    ));
    if (!tankCanHostCycle(cycles, b.date, readyDate, b.id)) {
      const other = conflictingTankCycle(cycles, b.date, readyDate, b.id);
      const otherBatch = other?.batchNumber ?? other?.plannedBatchNumber;
      const otherLabel = other
        ? `${other.style}${otherBatch ? ` (אצווה ${otherBatch})` : ""}, בישול ${other.brewDate}, ${other.emptyDate ? `ריקון ${other.emptyDate}` : "ללא ריקון משויך"}`
        : "מחזור אחר";
      { report(`מיכל ${String(source?.tankNumber ?? tank?.number ?? b.tankId)}: בישול ${b.style} (${b.date}) מתנגש עם ${otherLabel}. יש לאמת שהאריזה משויכת למחזור הנכון ושהמיכל מתרוקן לפני הבישול הבא.`); continue; }
    }

    if (tank && tank.brewed === b.date && sameStyle(tank.style, b.style)) continue;
    const requiredReleaseDate = b.availabilityOverride && release?.emptyDate
      ? addDays(release.emptyDate, 1)
      : release?.date;
    if (!requiredReleaseDate || b.date < requiredReleaseDate)
      { report(`בישול ${b.style} במיכל ${String(source?.tankNumber ?? tank?.number ?? b.tankId)} (${b.date}): תוכנית הריקון עדיין לא משחררת את המיכל בשבוע הזה. שחרור מחושב: ${String(release?.date ?? "אין")}; ריקון: ${String(release?.emptyDate ?? "אין")}; מצב: ${String(source?.action ?? "לא ידוע")}; סיבה: ${release?.reason ?? "לא נמצאו נתוני שחרור"}`); continue; }
  }
  return issues;
}
/** Legacy single-message interface retained for backward compatibility. */
export function validateBrewReleases(
  sources: TankSource[], tanks: Tank[], plans: WeekPlan[], settings: Settings,
  actuals: Actual[], today: string, editedWeekId?: string,
): string | null {
  return validateBrewReleaseIssues(
    sources, tanks, plans, settings, actuals, today, editedWeekId,
  )[0]?.message ?? null;
}
