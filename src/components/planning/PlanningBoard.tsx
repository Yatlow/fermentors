import { matchActualShipments } from "../../SERVICES/planning/shipmentActuals";
import BeerLoader from "../general/Loading";
import { useMemo, useRef, useState } from "react";
import type { Fermentor } from "../../App";
import type { Pallet } from "../../SERVICES/cooler/Pallettypes ";
import {
  addDays,
  emptyWeek,
  litersPerUnit,
  sameStyle,
  weekStart,
  weekNumber,
  type Actual,
  type BrewPlan,
  type Holiday,
  type Settings,
  type Tank,
  type WeekPlan,
} from "../../SERVICES/planning/planningEngine";
import { futureTanks, openRuns, shortDate, type ShipmentEvent } from "../../SERVICES/planning/dailyPlanner";
import {
  normalizeEmptyTankFlagsForSchedule,
  tankReleases,
  forecastUndatedTankReleasePackaging,
  assignableTankReleasesForWeek,
  validateProduction,
  validateProductionIssues,
  productionScopeForBrewAssignments,
  proposePendingPackagingVolumeCorrection,
  validateBrewReleases,
} from "../../SERVICES/planning/productionCycle";
import { validatePlanningWeek } from "../../SERVICES/planning/planningValidation";
import { sundayKegOverages, withSundayKegOverageApprovals } from "../../SERVICES/planning/sundayKegCapacity";
import { resolvePackagingBrewId, type PackagingPlan } from "../../SERVICES/planning/planIdentity";
import { pendingPackagingDecisions } from "../../SERVICES/planning/packagingActuals";
import { displayStyle, weekIsClosed } from "../../SERVICES/planning/planningPresentation";
import { projectTankSchedules } from "../../SERVICES/planning/tankScheduleProjection";
import PlanningBrewAssignmentEditor from "./PlanningBrewAssignmentEditor";
import PlanningWeekGantt from "./PlanningWeekGantt";

type BrewWithAssignment = BrewPlan & {
  tankAssignmentStatus?: "tentative" | "confirmed";
  batchNumber?: string;
};

function assignmentStatus(brew: BrewPlan) {
  return (brew as BrewWithAssignment).tankAssignmentStatus;
}

function plannedBatch(brew: BrewPlan) {
  return (brew as BrewWithAssignment).batchNumber;
}

function confirmAssignedBrews(plan: WeekPlan): WeekPlan {
  return {
    ...plan,
    brews: plan.brews.map((brew) => brew.tankId
      ? { ...brew, tankAssignmentStatus: "confirmed" as const }
      : brew),
  };
}

function inferDatedEmptyTankFlags(
  plan: WeekPlan,
  tanks: Tank[],
  settings: Settings,
  actuals: Actual[],
): WeekPlan {
  const next = structuredClone(plan);
  const opened = openRuns([next], settings.products, actuals)
    .filter((run) => run.remaining > 0 && !!run.tankId);

  for (const tank of tanks) {
    const runs = opened
      .filter((run) => run.tankId === tank.id && !resolvePackagingBrewId(run, [next]))
      .sort((a, b) => (a.date ?? "9999-99-99").localeCompare(b.date ?? "9999-99-99") || a.key.localeCompare(b.key));
    if (!runs.length || runs.some((run) => !run.date)) continue;

    const plannedLiters = runs.reduce((sum, run) => {
      const product = settings.products.find((item) => item.id === run.productId);
      return sum + (product ? run.remaining * litersPerUnit(product) : 0);
    }, 0);
    if (tank.liters - plannedLiters >= 20) continue;

    const last = runs[runs.length - 1];
    next.packaging = next.packaging.map((run, index) => {
      if (run.tankId !== tank.id || resolvePackagingBrewId(run, [next])) return run;
      const key = run.id ?? `${next.id}:${run.productId}:${index}`;
      return { ...run, emptyTank: key === last.key };
    });
  }

  return next;
}

export default function PlanningBoard({
  settings,
  plans,
  tanks,
  brews,
  pallets: _pallets,
  actuals,
  shipments,
  today,
  holidays: _holidays,
  disabled,
  saveWeek,
  initialWeek,
  brewAssignmentOnly = false,
  onBrewAssignmentClose,
}: {
  settings: Settings;
  plans: WeekPlan[];
  tanks: Tank[];
  brews: Fermentor[];
  pallets: Pallet[];
  actuals: Actual[];
  shipments: ShipmentEvent[];
  today: string;
  holidays: Holiday[];
  disabled: boolean;
  saveWeek: (week: WeekPlan) => Promise<void>;
  initialWeek?: string;
  brewAssignmentOnly?: boolean;
  onBrewAssignmentClose?: () => void;
}) {
  const pickerStart = weekStart(today);
  const defaultPlanningWeek = addDays(pickerStart, 7);
  const [week, setWeek] = useState(() => initialWeek ?? defaultPlanningWeek);
  const [brewDraft, setBrewDraft] = useState<WeekPlan | null>(null);
  const [selectedPackaging, setSelectedPackaging] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [earlyPackagingWarning, setEarlyPackagingWarning] = useState<string | null>(null);
  const earlyPackagingResolver = useRef<((approved: boolean) => void) | null>(null);
  const [volumeCorrection, setVolumeCorrection] = useState<{
    tankLabel: string;
    from: number;
    to: number;
    unitLabel: string;
    availableLiters: number;
    requiredLiters: number;
  } | null>(null);
  const volumeCorrectionResolver = useRef<((approved: boolean) => void) | null>(null);

  const closed = weekIsClosed(week, today);
  const readOnly = disabled || closed;
  const current = plans.find((w) => w.id === week) ?? { ...emptyWeek(week), maxRuns: settings.preferredRuns };
  const releasePlans = useMemo(() => forecastUndatedTankReleasePackaging(plans, tanks, settings), [plans, tanks, settings]);
  // Do not reserve a physical tank forever merely because another week uses its
  // tankId. The canonical cycle validator below decides whether the previous
  // brew has actually emptied before a later brew. Keeping all releases visible
  // is required for legitimate tank reuse in later planning weeks.
  const allReleases = useMemo(
    () => tankReleases(brews, tanks, releasePlans, settings, actuals, today),
    [brews, tanks, releasePlans, settings, actuals, today],
  );
  const releases = useMemo(() => {
    // Use the same canonical availability gate as weekly recommendations,
    // with identical dated packaging and physical-cycle reconciliation.
    const schedules = projectTankSchedules(releasePlans, settings, today, tanks);
    return assignableTankReleasesForWeek(
      allReleases, schedules, brews, tanks, today, week,
      new Set(current.brews.map((brew) => brew.id)),
    );
  }, [allReleases, releasePlans, settings, today, tanks, brews, week, current.brews]);

  const productLabel = (id: string) => {
    const product = settings.products.find((item) => item.id === id);
    return product ? `${displayStyle(product.style)} · ${product.type === "crates" ? "ארגזים" : "חביות"}` : id;
  };

  const shipmentSummary = (() => {
    const matches = matchActualShipments(current.deliveries ?? [], shipments, settings.products);
    const pending = matches.filter((match) => match.status === "pending").flatMap((match) => match.planned.deliveries);
    const totals = new Map<string, number>();
    for (const delivery of pending) {
      totals.set(delivery.productId, (totals.get(delivery.productId) ?? 0) + Number(delivery.quantity || 0));
    }
    return [...totals].map(([productId, quantity]) => `${productLabel(productId)} · ${Math.round(quantity)}`);
  })();
  const brewSummary = current.brews.map((brew) => {
    if (!brew.tankId) return `${displayStyle(brew.style)} · טרם שובץ למיכל`;
    const source = brews.find((tank) => tank.id === brew.tankId);
    const tankNumber = source?.tankNumber ?? brew.tankId;
    const batch = plannedBatch(brew);
    const started = Number(source?.action) === 1 && (
      (batch && String(source?.batchNumber) === batch) ||
      (!batch && brew.date <= today && sameStyle(source?.beerStyle ?? "", brew.style))
    );
    if (started) {
      return `${displayStyle(brew.style)} · מיכל ${tankNumber} · בוצע${source?.batchNumber ? ` · אצווה ${source.batchNumber}` : ""}`;
    }
    const status = assignmentStatus(brew) === "tentative" ? "מוצע" : "מאושר";
    return `${displayStyle(brew.style)} · מיכל ${tankNumber} (${status})${batch ? ` · אצווה ${batch}` : ""}`;
  });
  const packagingLabel = (run: WeekPlan["packaging"][number]) => {
    if (run.nonInventoryStyle && run.nonInventoryType) {
      return `${displayStyle(run.nonInventoryStyle)} · ${run.nonInventoryType === "crates" ? "ארגזים" : "חביות"}`;
    }
    return productLabel(run.productId);
  };
  const packagingSummary = pendingPackagingDecisions(current, settings.products, actuals, brews).map((run) =>
    `${packagingLabel(run)} · ${Math.round(run.quantity)} · מיכל ${tanks.find((tank) => tank.id === run.tankId)?.number ?? run.tankNumber ?? "?"}${run.date ? ` · ${shortDate(run.date)}` : " · טרם שובץ ליום"}`,
  );

  function requestEarlyPackagingOverride(warning: string) {
    return new Promise<boolean>((resolve) => {
      earlyPackagingResolver.current = resolve;
      setEarlyPackagingWarning(warning);
    });
  }

  function resolveEarlyPackagingOverride(approved: boolean) {
    const resolve = earlyPackagingResolver.current;
    earlyPackagingResolver.current = null;
    setEarlyPackagingWarning(null);
    resolve?.(approved);
  }

  function requestVolumeCorrection(offer: NonNullable<typeof volumeCorrection>) {
    return new Promise<boolean>((resolve) => {
      volumeCorrectionResolver.current = resolve;
      setVolumeCorrection(offer);
    });
  }

  function resolveVolumeCorrection(approved: boolean) {
    const resolve = volumeCorrectionResolver.current;
    volumeCorrectionResolver.current = null;
    setVolumeCorrection(null);
    resolve?.(approved);
  }

  function attachCanonicalBrewToEditedPackaging(next: WeekPlan): WeekPlan {
    const allForMatch = [...plans.filter((w) => w.id !== next.id), next];
    return {
      ...next,
      packaging: next.packaging.map((run) => {
        const saved = current.packaging.find((item) => item.id === run.id);
        const wasEdited = JSON.stringify(saved ?? null) !== JSON.stringify(run);
        if (!wasEdited || resolvePackagingBrewId(run as PackagingPlan, allForMatch)) return run;
        // Existing physical packaging must never be reidentified as the next
        // brew on the same tank, even if the style matches.
        const physical = tanks.find((tank) =>
          !!run.batchNumber &&
          String(tank.batch ?? "").replace("#", "").trim() === String(run.batchNumber).replace("#", "").trim() &&
          (tank.id === run.tankId || String(tank.number) === String(run.tankNumber ?? run.tankId))
        );
        if (physical) return run;
        if (!run.tankId || !run.date) return run;
        const runDate = run.date;
        const product = settings.products.find((item) => item.id === run.productId);
        const style = run.nonInventoryStyle ?? product?.style;
        if (!style) return run;
        const candidates = allForMatch
          .flatMap((week) => week.brews ?? [])
          .filter((brew) =>
            brew.tankId === run.tankId &&
            brew.date <= runDate &&
            sameStyle(brew.style, style) &&
            // An existing batch snapshot must never be overwritten by a
            // different cycle merely because tank/style/date happen to match.
            (!run.batchNumber ||
              (brew.batchNumber &&
                String(brew.batchNumber).replace("#", "").trim() ===
                  String(run.batchNumber).replace("#", "").trim())))
          .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
        const brew = candidates.at(-1);
        if (!brew) return run;
        return {
          ...run,
          brewId: brew.id,
          tankId: brew.tankId,
          ...(brew.batchNumber ? { batchNumber: brew.batchNumber } : {}),
        };
      }),
    };
  }

  async function persist(next: WeekPlan, confirmBrews = false, correctionRowId?: string) {
    if (weekIsClosed(next.id, today)) throw new Error("השבוע נסגר לתכנון בתחילת יום שישי.");
    next = attachCanonicalBrewToEditedPackaging(next);
    const packagingWasEdited = JSON.stringify(next.packaging) !== JSON.stringify(current.packaging);
    const deliveriesWereEdited = JSON.stringify(next.deliveries ?? []) !== JSON.stringify(current.deliveries ?? []);
    const confirmedNext = confirmBrews ? confirmAssignedBrews(next) : next;
    let effectiveNext = normalizeEmptyTankFlagsForSchedule(
      inferDatedEmptyTankFlags(confirmedNext, tanks, settings, actuals),
    );

    let provisionalAll = [...plans.filter((w) => w.id !== effectiveNext.id), effectiveNext];
    let validationTanks = futureTanks(tanks, provisionalAll, settings);
    // Never let a projected next brew shadow the physical batch when
    // validating a packaging decision from the current cycle.
    const physicalPackagingTank = (run: PackagingPlan): Tank | undefined =>
      tanks.find((tank) =>
        !!run.batchNumber &&
        String(tank.batch ?? "").replace("#", "").trim() === String(run.batchNumber).replace("#", "").trim() &&
        (tank.id === run.tankId || String(tank.number) === String(run.tankNumber ?? run.tankId))
      );
    const packagingReadyDate = (run: PackagingPlan): string | undefined =>
      physicalPackagingTank(run)?.ready ??
      validationTanks.find((tank) => tank.id === run.tankId)?.ready;
    effectiveNext = {
      ...effectiveNext,
      packaging: effectiveNext.packaging.map((run) => {
        if (!run.date || !run.tankId || run.earlyPackagingOverride) return run;
        const ready = packagingReadyDate(run);
        if (!ready || run.date >= ready) return run;
        const alreadySaved = current.packaging.some((saved) =>
          saved.id === run.id && saved.tankId === run.tankId && saved.date === run.date
        );
        return alreadySaved ? { ...run, earlyPackagingOverride: true } : run;
      }),
    };

    let all = [...plans.filter((w) => w.id !== effectiveNext.id), effectiveNext];
    // The central save boundary owns the planner approval dialog. Do not
    // pre-empt it with a hard local Sunday >100-keg error; this preview is
    // never persisted and all other operational checks remain enforced.
    const locallyConfirmedSundayCapacity = (draft: WeekPlan) =>
      withSundayKegOverageApprovals(draft, settings.products,
        sundayKegOverages(draft, settings.products));
    let error = validatePlanningWeek(locallyConfirmedSundayCapacity(effectiveNext), settings, all, today);
    if (error && !deliveriesWereEdited) {
      const withoutDeliveries = { ...effectiveNext, deliveries: [] };
      const allWithoutCurrentDeliveries = all.map((week) =>
        week.id === effectiveNext.id ? withoutDeliveries : week
      );
      error = validatePlanningWeek(locallyConfirmedSundayCapacity(withoutDeliveries), settings, allWithoutCurrentDeliveries, today);
    }
    if (error && packagingWasEdited && !confirmBrews) {
      const packagingOnly = { ...effectiveNext, deliveries: [], brews: [] };
      const allPackagingOnly = all.map((week) =>
        week.id === effectiveNext.id ? packagingOnly : week
      );
      error = validatePlanningWeek(locallyConfirmedSundayCapacity(packagingOnly), settings, allPackagingOnly, today);
    }
    if (error) throw new Error(error);

    let datedOnly = all.map((w) => ({ ...w, packaging: w.packaging.filter((run) => !!run.date) }));
    validationTanks = futureTanks(tanks, all, settings);
    // Confirming next week's brew assignments does not edit prior weeks'
    // packaging. Historical rows can reference a now-empty physical tank and
    // must not be revalidated against a projected future tank with the same
    // number. Keep validating this week and every future week's packaging;
    // validateBrewReleases below still checks current-cycle release.
    const productionScope = (weeks: WeekPlan[]) => {
      if (confirmBrews && !packagingWasEdited) {
        // A saved packaging decision on a different tank must not block
        // approving these brew assignments. Keep all brews for dependency
        // checks, but validate packaging only on tanks whose assignments
        // actually changed. No unrelated future packaging is discarded from
        // the persisted plan.
        const before = new Map(current.brews.map((brew) => [brew.id, brew]));
        const after = new Map(effectiveNext.brews.map((brew) => [brew.id, brew]));
        const changed = [
          ...current.brews.filter((brew) =>
            JSON.stringify(brew) !== JSON.stringify(after.get(brew.id))),
          ...effectiveNext.brews.filter((brew) =>
            JSON.stringify(brew) !== JSON.stringify(before.get(brew.id))),
        ];
        const touched = new Set(changed.flatMap((brew) => [
          brew.tankId,
          before.get(brew.id)?.tankId,
        ].filter((id): id is string => !!id)));
        return productionScopeForBrewAssignments(
          weeks.filter((week) => week.id >= effectiveNext.id),
          touched,
        );
      }
      if (!packagingWasEdited) return weeks;
      // Replanning one physical batch must not revalidate an unrelated,
      // unchanged legacy packaging row against today's (possibly empty) tank.
      // Preserve all rows for persistence and release projection; only narrow
      // production validation to edited tanks and canonical future cycles.
      const before = new Map(current.packaging.map((run) => [run.id, run]));
      const after = new Map(effectiveNext.packaging.map((run) => [run.id, run]));
      const changed = [
        ...current.packaging.filter((run) =>
          JSON.stringify(run) !== JSON.stringify(after.get(run.id))),
        ...effectiveNext.packaging.filter((run) =>
          JSON.stringify(run) !== JSON.stringify(before.get(run.id))),
      ];
      const touched = new Set(changed.flatMap((run) =>
        [run.tankId, run.tankNumber != null ? String(run.tankNumber) : undefined]
          .filter((value): value is string => !!value)));
      return weeks.map((week) => ({
        ...week,
        packaging: week.packaging.filter((run) => {
          const linked = resolvePackagingBrewId(run as PackagingPlan, weeks);
          if (linked) return true;
          const sameTank = !!run.tankId && touched.has(run.tankId) ||
            run.tankNumber != null && touched.has(String(run.tankNumber));
          if (sameTank) return true;
          // Unrelated rows from other weeks are not being edited either.
          return false;
        }),
      }));
    };
    let production = validateProduction(productionScope(datedOnly), settings, validationTanks, actuals, today, { sources: brews });
    if (production?.includes("לפני מועד ההבשלה")) {
      if (confirmBrews && !packagingWasEdited) {
        production = validateProduction(
          productionScope(datedOnly),
          settings,
          validationTanks,
          actuals,
          today,
          { allowEarlyPackaging: true, sources: brews },
        );
      } else {
        setBusy(false);
        const approved = await requestEarlyPackagingOverride(production);
        if (!approved) throw new Error("השיבוץ בוטל.");
        setBusy(true);

        effectiveNext = {
          ...effectiveNext,
          packaging: effectiveNext.packaging.map((run) => {
            if (!run.date || !run.tankId) return run;
            const ready = packagingReadyDate(run);
            return ready && run.date < ready
              ? { ...run, earlyPackagingOverride: true }
              : run;
          }),
        };
        all = [...plans.filter((w) => w.id !== effectiveNext.id), effectiveNext];
        datedOnly = all.map((w) => ({ ...w, packaging: w.packaging.filter((run) => !!run.date) }));
        validationTanks = futureTanks(tanks, all, settings);
        production = validateProduction(productionScope(datedOnly), settings, validationTanks, actuals, today, { sources: brews });
      }
    }
    if (production && correctionRowId && packagingWasEdited) {
      const issue = validateProductionIssues(
        productionScope(datedOnly), settings, validationTanks, actuals, today, { sources: brews },
      ).find((item) =>
        item.message === production &&
        item.key === `pack:${effectiveNext.id}:${correctionRowId}` &&
        !!item.volumeAdjustment,
      );
      const correction = issue && proposePendingPackagingVolumeCorrection(
        current, effectiveNext, issue, correctionRowId,
        settings.products, plans, actuals,
      );
      if (correction) {
        const { from, to, detail } = correction;
        // Use the application's own dialog rather than a browser-native
        // confirm; hide the saving overlay until the planner responds.
        setBusy(false);
        const accepted = await requestVolumeCorrection({
          tankLabel: detail.tankLabel,
          from, to,
          unitLabel: detail.unitLabel,
          availableLiters: detail.availableLiters,
          requiredLiters: detail.requiredLiters,
        });
        if (accepted) setBusy(true);
        if (!accepted) throw new Error("השיבוץ בוטל. הכמות המתוכננת לא שונתה.");
        // Restart all checks with the user-approved reduced quantity. This
        // also recalculates empty-tank flags and downstream shipment impacts.
        return persist(correction.plan, confirmBrews);
      }
    }
    if (production) throw new Error(production);

    const assignedOnly = forecastUndatedTankReleasePackaging(all, tanks, settings).map((w) => ({ ...w, brews: w.brews.filter((brew) => !!brew.tankId) }));
    const dependency = validateBrewReleases(brews, tanks, assignedOnly, settings, actuals, today, confirmBrews ? effectiveNext.id : undefined);
    if (dependency) throw new Error(dependency);

    await saveWeek(effectiveNext);
    setBrewDraft(null);
    setSelectedPackaging(null);
    setMessage(confirmBrews ? "סדר הבישולים ושיבוצי המיכלים אושרו" : "לוח העבודה נשמר");
  }

  function openBrews() {
    if (readOnly) return;
    setBrewDraft(structuredClone(current));
  }

  async function selectPackaging(id: string) {
    if (readOnly || busy) return;
    if (!selectedPackaging) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ, או בחר אריזה אחרת כדי להחליף ביניהן.");
      return;
    }
    if (selectedPackaging === id) {
      setSelectedPackaging(null);
      setMessage("");
      return;
    }

    const next = structuredClone(current);
    const first = next.packaging.find((run) => run.id === selectedPackaging);
    const second = next.packaging.find((run) => run.id === id);
    if (!first || !second) {
      setSelectedPackaging(id);
      return;
    }

    if (!first.date && second.date) {
      first.date = second.date;
      setBusy(true);
      try {
        await persist(next, false, first.id);
        setMessage(`האריזה נוספה ל־${shortDate(second.date)} לצד האריזות שכבר שובצו ליום.`);
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "שיבוץ האריזה נכשל");
      } finally {
        setBusy(false);
        setSelectedPackaging(null);
      }
      return;
    }

    if (!first.date && !second.date) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ אותה.");
      return;
    }

    if (first.date === second.date) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ אותה.");
      return;
    }

    const firstDate = first.date;
    const secondDate = second.date;
    first.date = secondDate;
    second.date = firstDate;
    setBusy(true);
    try {
      await persist(next);
      setMessage(firstDate && secondDate ? "ימי האריזות הוחלפו." : "האריזות הוחלפו בין היום לאזור ההמתנה.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "ההחלפה נכשלה");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  async function returnSelectedPackagingToWaiting() {
    if (!selectedPackaging || readOnly || busy) return;
    const next = structuredClone(current);
    const run = next.packaging.find((item) => item.id === selectedPackaging);
    if (!run) {
      setSelectedPackaging(null);
      return;
    }
    if (!run.date) {
      setSelectedPackaging(null);
      setMessage("האריזה כבר ממתינה לשיבוץ.");
      return;
    }

    delete run.date;
    setBusy(true);
    try {
      await persist(next);
      setMessage("האריזה הוחזרה לממתינות לשיבוץ.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "החזרת האריזה לממתינות נכשלה");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  async function assignSelectedPackagingToDate(date: string) {
    if (!selectedPackaging || readOnly || busy) return;
    const next = structuredClone(current);
    const run = next.packaging.find((item) => item.id === selectedPackaging);
    if (!run) {
      setSelectedPackaging(null);
      return;
    }
    if (run.date === date) {
      setSelectedPackaging(null);
      setMessage("האריזה כבר משובצת ליום הזה.");
      return;
    }

    run.date = date;
    setBusy(true);
    try {
      await persist(next, false, run.id);
      setMessage(`האריזה שובצה ל־${shortDate(date)}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "שיבוץ האריזה נכשל");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  const earlyPackagingDialog = earlyPackagingWarning && <div className="bp-modal-backdrop" role="presentation">
    <div className="bp-modal" role="dialog" aria-modal="true" aria-labelledby="bp-early-packaging-title">
      <div className="bp-editor-header">
        <div>
          <h3 id="bp-early-packaging-title">חריגה ממועד הבשלת המיכל</h3>
          <small>האריזה שובצה לפני המועד שבו המיכל צפוי להיות בשל.</small>
        </div>
      </div>
      <p className="bp-alert">{earlyPackagingWarning}</p>
      <p>אפשר לחרוג מההתראה ולשמור את השיבוץ בכל זאת. זו חריגה תפעולית בהחלטת המתכנן או מנהל העבודה.</p>
      <div className="bp-actions">
        <button type="button" onClick={() => resolveEarlyPackagingOverride(false)}>ביטול</button>
        <button type="button" className="bp-action-warning" onClick={() => resolveEarlyPackagingOverride(true)}>חרוג ושבץ</button>
      </div>
    </div>
  </div>;

  const volumeCorrectionDialog = volumeCorrection && <div className="bp-modal-backdrop" role="presentation">
    <div className="bp-modal" role="dialog" aria-modal="true" aria-labelledby="bp-volume-correction-title" aria-describedby="bp-volume-correction-description" dir="rtl">
      <div className="bp-editor-header">
        <div>
          <h3 id="bp-volume-correction-title">התאמת כמות אריזה · מיכל {volumeCorrection.tankLabel}</h3>
          <small>הכמות בהחלטה השבועית גבוהה מהנפח שנותר במחזור.</small>
        </div>
      </div>
      <p id="bp-volume-correction-description" className="bp-alert">
        לא ניתן לשבץ את מלוא הכמות שנשמרה. אפשר לאשר תיקון נקודתי בלי לבטל את יתר התכנון.
      </p>
      <div className="bp-daily-sets">
        <div className="bp-daily-set">
          <b>כמות בהחלטה</b>
          <span>{volumeCorrection.from.toLocaleString("he-IL")} {volumeCorrection.unitLabel}</span>
        </div>
        <div className="bp-daily-set">
          <b>כמות אפשרית לשיבוץ</b>
          <span><strong>{volumeCorrection.to.toLocaleString("he-IL")} {volumeCorrection.unitLabel}</strong></span>
        </div>
      </div>
      <p>
        נפח זמין: <strong>{volumeCorrection.availableLiters.toLocaleString("he-IL", { maximumFractionDigits: 1 })} ל׳</strong>
        {" · "}
        נפח נדרש: <strong>{volumeCorrection.requiredLiters.toLocaleString("he-IL", { maximumFractionDigits: 1 })} ל׳</strong>
      </p>
      <p>באישור תעודכן הכמות מ־{volumeCorrection.from} ל־{volumeCorrection.to} {volumeCorrection.unitLabel}, והאריזה תשובץ ביום שבחרת. שאר בדיקות התכנון יופעלו מחדש.</p>
      <div className="bp-actions">
        <button type="button" onClick={() => resolveVolumeCorrection(false)}>ביטול</button>
        <button type="button" className="bp-action-warning" onClick={() => resolveVolumeCorrection(true)}>
          עדכן ל־{volumeCorrection.to} {volumeCorrection.unitLabel} ושבץ
        </button>
      </div>
    </div>
  </div>;

  if (brewAssignmentOnly) {
    return <section className="bp-gantt-brew-assignment-only">
      {earlyPackagingDialog}
      {volumeCorrectionDialog}
      {busy && <BeerLoader overlay message="שומר שיבוצי בישול…" />}
      <PlanningBrewAssignmentEditor
        initial={structuredClone(current)}
        allPlans={plans}
        brews={brews}
        releases={releases}
        exceptionReleases={allReleases}
        disabled={readOnly || busy}
        onSave={async (next) => {
          setBusy(true);
          try {
            await persist(next, true);
            onBrewAssignmentClose?.();
          } finally {
            setBusy(false);
          }
        }}
        onCancel={() => onBrewAssignmentClose?.()}
      />
    </section>;
  }

  return <section>
    {earlyPackagingDialog}
    {volumeCorrectionDialog}
    {busy && !brewDraft && <BeerLoader overlay message="שומר את התכנון…" />}

    <div className="bp-section-heading">
      <div>
        <h2>לוח עבודה</h2>
        <p className="bp-muted">החלטות המשלוח והבישול הן שבועיות. האריזות משובצות ליום ביצוע.</p>
      </div>
    </div>

    <div className="bp-week-picker">
      {Array.from({ length: 8 }, (_, index) => addDays(pickerStart, index * 7)).map((value) => (
        <button key={value} aria-pressed={week === value} disabled={!!brewDraft} onClick={() => { setWeek(value); setSelectedPackaging(null); }}>
          שבוע {weekNumber(value)}<small>{shortDate(value)}</small>
        </button>
      ))}
    </div>

    <div className="bp-week-sticky" role="status">
      <b>שבוע {weekNumber(week)}</b>
      <span>{shortDate(week)}–{shortDate(addDays(week, 6))}</span>
      <small>{week === defaultPlanningWeek ? "שבוע התכנון הבא" : "לוח עבודה"}</small>
    </div>

    {closed && <p role="status">השבוע הסתיים לתכנון בתחילת יום שישי · צפייה בלבד.</p>}
    {message && <p role="status">{message}</p>}
    {!closed && current.maxRuns < 5 && <div className="bp-same-week-warning" role="status">
      <b>צריך 5 ימי אריזה השבוע?</b>
      <span>זו חריגה נקודתית לשבוע הזה בלבד. ברירת המחדל לשבועות אחרים לא תשתנה.</span>
      <button
        type="button"
        className="bp-action-warning"
        disabled={readOnly || busy}
        onClick={async () => {
          setBusy(true);
          setMessage("");
          try {
            await persist({ ...current, maxRuns: 5 });
            setMessage("מכסת האריזה לשבוע הזה הוגדלה ל־5 ימים.");
          } catch (error) {
            setMessage(error instanceof Error ? error.message : "שמירת חריגת האריזה נכשלה");
          } finally {
            setBusy(false);
          }
        }}
      >
        אפשר 5 ימי אריזה השבוע
      </button>
    </div>}

    <div className="bp-daily-sets bp-weekly-execution-sets">
      <article className="bp-daily-set is-delivery">
        <h3>משלוח לטמפו · שבועי</h3>
        <div><b>החלטה ליישום</b>{shipmentSummary.length ? shipmentSummary.map((item, index) => <span key={index}>{item}</span>) : <small>לא נקבע משלוח</small>}</div>
      </article>

      <article className="bp-daily-set is-brew">
        <h3>בישולים · שבועי</h3>
        <div><b>החלטות ליישום</b>{brewSummary.length ? brewSummary.map((item, index) => <span key={index}>{item}</span>) : <small>לא נקבעו בישולים</small>}</div>
        <small>מנהל העבודה קובע את סדר הבישולים ואת המיכל. מספרי האצווה מתעדכנים אוטומטית לפי הסדר.</small>
        <button type="button" disabled={readOnly || current.brews.length === 0} onClick={openBrews}>סדר ושיבוץ בישולים</button>
      </article>

      <article className="bp-daily-set is-packaging">
        <h3>אריזות · יומי</h3>
        <div><b>יתרות לשיבוץ וביצוע</b>{packagingSummary.length ? packagingSummary.map((item, index) => <span key={index}>{item}</span>) : <small>אין אריזות פתוחות השבוע</small>}</div>
      </article>
    </div>

    <PlanningWeekGantt
      settings={settings}
      plans={plans}
      tanks={tanks}
      actuals={actuals}
      sources={brews}
      week={week}
      onAssignPackagingToDate={assignSelectedPackagingToDate}
      onReturnPackagingToWaiting={returnSelectedPackagingToWaiting}
      selectedPackagingId={selectedPackaging}
      onSelectPackaging={selectPackaging}
    />

    {brewDraft && <div className="bp-modal-backdrop" role="presentation">
      <div className="bp-modal bp-planning-scroll-modal" role="dialog" aria-modal="true" aria-label="שיבוץ בישולים למיכלים">
        <PlanningBrewAssignmentEditor
          initial={brewDraft}
          allPlans={plans}
          brews={brews}
          releases={releases}
          disabled={readOnly || busy}
          onSave={async (next) => {
            setBusy(true);
            try { await persist(next, true); }
            finally { setBusy(false); }
          }}
          onCancel={() => setBrewDraft(null)}
        />
      </div>
    </div>}
  </section>;
}