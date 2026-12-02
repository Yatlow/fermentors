import type { Pallet } from "../cooler/Pallettypes ";
import {
  addDays,
  emptyWeek,
  litersPerUnit,
  sameStyle,
  tempoNow,
  weeklyDemand,
  weekStart,
  type Actual,
  type Holiday,
  type Product,
  type Plan,
  type Settings,
  type Tank,
  type WeekPlan,
} from "./planningEngine";
import {
  actualDate,
  conditionalCurrentWeekPackagingDate,
  dailyForecast,
  futureTanks,
  forecastableProductionPlans,
  openRuns,
  physicalTankMatchesBrew,
  tankCycleCanSupplyOn,
  type DailyResult,
  type ShipmentEvent,
} from "./dailyPlanner";
import { buildShipmentRecommendation } from "./shipmentRecommendation";
import { brewSizeLabel, estimatedBrewVolume, tankReleases, releasedTankCanHostBrew, type BrewSizeLabel, type TankSource } from "./productionCycle";
import { displayStyle, isCoreStyle } from "./planningPresentation";
import { buildWeekStartProjection, type WeekStartProjection } from "./weekStartProjection";
import { projectTankSchedules } from "./tankScheduleProjection";
import { planningTargetsForStyle } from "./planningTargets";
import { brewById, resolvePackagingBrewId } from "./planIdentity";

export type WeeklyStage = "base" | "afterShipment" | "afterPackaging" | "committed";

export type WeeklySkuState = {
  product: Product;
  tempoUnits: number | null;
  breweryUnits: number;
  tempoCover: number | null;
  totalCover: number | null;
};

/** Compare a recommendation and a saved decision against the SAME after-
 * shipment stock snapshot. They must not use two different formulas just
 * because the decision has already been persisted. This is planned stock
 * coverage; operational feasibility is reported separately from the forecast.
 */
export function plannedPackagingCover(
  before: WeeklySkuState | undefined,
  quantity: number,
): number | null {
  if (!before || before.tempoUnits === null) return null;
  const demand = weeklyDemand(before.product);
  if (demand <= 0 || !Number.isFinite(quantity)) return null;
  return (before.tempoUnits + before.breweryUnits + Math.max(0, quantity)) / demand;
}

/** Units that the operational forecast can actually allocate from the chosen
 * cycles, measured against the same after-shipment baseline (not theoretical
 * quantities requested by the planner).
 */
export function forecastPackagingUnits(
  before: WeeklySkuState | undefined,
  after: WeeklySkuState | undefined,
): number | null {
  if (!before || !after || before.totalCover === null || after.totalCover === null) return null;
  const demand = weeklyDemand(before.product);
  return demand > 0 ? Math.max(0, (after.totalCover - before.totalCover) * demand) : null;
}

export type WeeklyShipmentRecommendation = {
  productId: string;
  quantity: number;
  pallets: number;
  slots: number;
};

export type WeeklyPackagingRecommendation = {
  id: string;
  productId: string;
  quantity: number;
  tankId: string;
  tankNumber: string;
  brewId?: string;
  liters: number;
  dayCost: number;
  sizeLabel: BrewSizeLabel;
  fifoRank: number;
  fifoTotal: number;
};

export type WeeklyBrewRecommendation = {
  style: string;
  liters: number;
  sizeLabel: BrewSizeLabel;
  tankId: string;
  tankNumber: string;
  availableDate: string;
};

export type WeeklyBrewTankOption = {
  tankId: string;
  tankNumber: string;
  availableDate: string;
  workLiters: number;
  sizeLabel: BrewSizeLabel;
};

export type WeeklyPlanningModel = {
  week: string;
  weekEnd: string;
  forecasts: Record<WeeklyStage, DailyResult>;
  rows: Record<WeeklyStage, Map<string, WeeklySkuState>>;
  weekStartRows: Map<string, WeekStartProjection>;
  shipmentRecommendation: WeeklyShipmentRecommendation[];
  shipmentSlots: number;
  shipmentCanFillTruck: boolean;
  packagingRecommendation: WeeklyPackagingRecommendation[];
  packagingDays: number;
  packagingCapacity: number;
  brewRecommendations: WeeklyBrewRecommendation[];
  brewTankOptions: WeeklyBrewTankOption[];
  availableBrewTanks: number;
  brewTankCapacity: number;
  tankAvailableLiters: Map<string, number>;
};

function forecastSettings(settings: Settings, today: string): Settings {
  return {
    ...settings,
    products: settings.products.map((p) => {
      const projectedTempo = tempoNow(p, today);
      return { ...p, tempo: projectedTempo, tempoDate: projectedTempo === null ? p.tempoDate : today };
    }),
  };
}

function dateWeeklyPackaging(plans: WeekPlan[], tanks: Tank[], settings: Settings, today: string): WeekPlan[] {
  const plannedBrews = plans.flatMap((week) => week.brews ?? []);
  const readyForRun = (run: Plan) => {
    const brewId = resolvePackagingBrewId(run, plans);
    if (brewId) {
      const brew = plannedBrews.find((item) => item.id === brewId);
      if (brew) {
        const physical = tanks.find((tank) => physicalTankMatchesBrew(tank, brew));
        if (physical) return physical.ready;
        // An undated decision referencing the NEXT batch must not inherit
        // the old batch's ready date from the reused physical tank. Otherwise
        // an imagined date in week 47 could credit stock from a Nov 9 brew
        // that does not mature until Nov 30.
        const leads = settings.products.filter((p) => sameStyle(p.style, brew.style))
          .map((p) => p.leadDays);
        return addDays(brew.date, Math.max(21, ...leads));
      }
    }
    return run.tankId ? tanks.find((tank) => tank.id === run.tankId)?.ready : undefined;
  };
  return plans.map((week) => {
    const next = structuredClone(week);
    const dispatch = [...(next.deliveries ?? [])]
      .map((d) => d.dispatchDate)
      .filter((date) => date >= week.id && date <= addDays(week.id, 6))
      .sort()[0];
    const forecastDate = dispatch && (week.id !== weekStart(today) || dispatch >= today)
      ? dispatch : addDays(week.id, 4);
    next.packaging = next.packaging.map((run) => {
      if (run.date) return run;
      const tankReady = readyForRun(run);
      const date = [forecastDate, tankReady ?? forecastDate,
        ...(week.id === weekStart(today) ? [today] : [])].sort().at(-1)!;
      return { ...run, date };
    });
    return next;
  });
}

function plansAtStage(plans: WeekPlan[], week: string, stage: WeeklyStage): WeekPlan[] {
  const source = plans.some((w) => w.id === week) ? plans : [...plans, emptyWeek(week)];
  return source.map((w) => {
    if (w.id !== week) return structuredClone(w);
    const next = structuredClone(w);
    if (stage === "base") {
      next.deliveries = [];
      next.deliveryDates = [];
      next.packaging = [];
      next.brews = [];
    } else if (stage === "afterShipment") {
      next.packaging = [];
      next.brews = [];
    } else if (stage === "afterPackaging") {
      next.brews = [];
    }
    next.dismissedRecommendations = [];
    return next;
  });
}

function pointAt(result: DailyResult, productId: string, date: string) {
  return result.points.filter((p) => p.productId === productId && p.date <= date).sort((a, b) => b.date.localeCompare(a.date))[0];
}

function skuRows(settings: Settings, result: DailyResult, date: string) {
  const map = new Map<string, WeeklySkuState>();
  for (const product of settings.products.filter((p) => p.monthly > 0 && isCoreStyle(p.style))) {
    const point = pointAt(result, product.id, date);
    const demand = weeklyDemand(product);
    const tempoUnits = point?.tempo ?? null;
    const breweryUnits = point?.brewery ?? 0;
    map.set(product.id, {
      product,
      tempoUnits,
      breweryUnits,
      tempoCover: tempoUnits === null || demand <= 0 ? null : tempoUnits / demand,
      totalCover: tempoUnits === null || demand <= 0 ? null : (tempoUnits + breweryUnits) / demand,
    });
  }
  return map;
}

function normalizedBatchForPlanning(value: unknown): string {
  return String(value ?? "").replace("#", "").trim();
}

function plannedBrewId(tank: Tank) {
  return tank.id.startsWith("planned:") ? tank.id.slice("planned:".length) : "";
}

function cycleKey(tank: Tank) {
  const brewId = plannedBrewId(tank);
  return brewId ? `brew:${brewId}` : `physical:${tank.id}`;
}

function remainingTankLiters(
  tank: Tank,
  plans: WeekPlan[],
  products: Product[],
  actuals: Actual[],
  selectedWeek: string,
  today: string,
) {
  let liters = tank.liters;
  const brewId = plannedBrewId(tank);
  // Exclude the selected week's decisions to compare the system's alternative
  // recommendation fairly, but reserve ALL other future commitments to the
  // same physical cycle (including later weeks). Previously only earlier weeks
  // were deducted: the engine could recommend a full tank that was already
  // reserved for a later week, then the save validator correctly rejected it.
  const eligiblePlans = forecastableProductionPlans([tank], plans, today);
  for (const run of openRuns(plans, products, actuals)) {
    if (run.remaining <= 0 || run.week === selectedWeek) continue;
    // An overdue, unexecuted packing commitment does not consume physical
    // beer. Completed actuals are already reflected by tanksFrom().liters.
    if ((run.date && run.date < today && !conditionalCurrentWeekPackagingDate(run, run.week, [tank], eligiblePlans, products, today)) ||
        (!run.date && addDays(run.week, 6) < today)) continue;
    const linkedId = resolvePackagingBrewId(run, plans);
    const belongs = brewId
      ? linkedId === brewId
      : linkedId
        ? (() => {
            // A canonical brew can already be the LIVE physical tank cycle.
            // In that case futureTanks() suppresses its virtual duplicate,
            // so its earlier packaging must reduce the physical tank balance.
            // Require exact cycle identity: never borrow packaging belonging
            // to another batch or later reuse of the same tank.
            const linked = brewById(plans, linkedId);
            const physicalBatch = String(tank.batch ?? "").replace("#", "").trim();
            const linkedBatch = String(linked?.batchNumber ?? "").replace("#", "").trim();
            const runBatch = String(run.batchNumber ?? "").replace("#", "").trim();
            return !!linked && physicalTankMatchesBrew(tank, linked) &&
              (!linkedBatch || linkedBatch === physicalBatch) &&
              (!runBatch || runBatch === physicalBatch);
          })()
        : (run.tankId === tank.id || String(run.tankNumber ?? run.tankId) === String(tank.number)) &&
          (!normalizedBatchForPlanning(run.batchNumber) ||
            normalizedBatchForPlanning(run.batchNumber) === normalizedBatchForPlanning(tank.batch));
    // A tank may be reused. Neither an old batch snapshot nor an undated
    // physical-tank-only legacy commitment may consume beer from a later cycle.
    if (!belongs || (!brewId && !!run.date && run.date < tank.brewed)) continue;
    const p = products.find((x) => x.id === run.productId);
    if (p) liters -= run.remaining * litersPerUnit(p);
  }
  return Math.max(0, liters);
}

function buildPackagingRecommendation(
  settings: Settings,
  rows: Map<string, WeeklySkuState>,
  tanks: Tank[],
  plans: WeekPlan[],
  actuals: Actual[],
  sources: TankSource[],
  week: string,
  weekEnd: string,
  today: string,
) {
  const products = settings.products.filter((p) => p.monthly > 0 && isCoreStyle(p.style));
  const actualDays = new Set(actuals.map(actualDate).filter((d): d is string => !!d && d >= week && d <= weekEnd));
  const capacity = Math.max(0, (plans.find((w) => w.id === week)?.maxRuns ?? settings.preferredRuns) - actualDays.size);
  const productionPlans = forecastableProductionPlans(tanks, plans, today);
  const projectedTanks = futureTanks(tanks, productionPlans, settings);
  const eligibleTanks = projectedTanks
    // This week's recommendation has no execution date yet. A tank with a
    // replacement brew starting during the week is not an available source
    // for the previous batch's finishing or coverage recommendation.
    .filter((tank) => tank.ready <= weekEnd &&
      tankCycleCanSupplyOn(tank, productionPlans, weekEnd))
    .map((tank) => ({ tank, liters: remainingTankLiters(tank, plans, products, actuals, week, today) }))
    .filter((entry) => entry.liters >= 20)
    .sort((a, b) => a.tank.brewed.localeCompare(b.tank.brewed) || Number(a.tank.number) - Number(b.tank.number));
  const remainingByCycle = new Map(eligibleTanks.map(({ tank, liters }) => [cycleKey(tank), liters] as const));
  const virtualCover = new Map<string, number>();
  for (const p of products) virtualCover.set(p.id, rows.get(p.id)?.totalCover ?? Infinity);
  const fifoMeta = new Map<string, { rank: number; total: number }>();
  for (const tank of eligibleTanks.map((entry) => entry.tank)) {
    const peers = eligibleTanks.map((entry) => entry.tank).filter((candidate) => sameStyle(candidate.style, tank.style));
    const rank = peers.findIndex((candidate) => cycleKey(candidate) === cycleKey(tank)) + 1;
    fifoMeta.set(cycleKey(tank), { rank, total: peers.length });
  }
  const daysNeeded = (items: WeeklyPackagingRecommendation[]) => {
    const crateRuns = items.filter((x) => products.find((p) => p.id === x.productId)?.type === "crates").length;
    const totalKegs = items.reduce((sum, item) => {
      const p = products.find((x) => x.id === item.productId);
      return sum + (p?.type === "kegs" ? item.quantity : 0);
    }, 0);
    return crateRuns + (totalKegs > 0 ? Math.ceil(totalKegs / 150) : 0);
  };
  const selected: WeeklyPackagingRecommendation[] = [];
  const makeRun = (tank: Tank, originalLiters: number, p: Product, quantity: number, id: string): WeeklyPackagingRecommendation => {
    const brewId = plannedBrewId(tank);
    const brew = brewId ? plans.flatMap((plan) => plan.brews).find((item) => item.id === brewId) : undefined;
    const physicalTankId = brew?.tankId ?? tank.id;
    const source = sources.find((item) => item.id === physicalTankId);
    const tankNumber = String(source?.tankNumber ?? (brew ? physicalTankId : tank.number));
    const fifo = fifoMeta.get(cycleKey(tank)) ?? { rank: 1, total: 1 };
    return {
      id,
      productId: p.id,
      quantity,
      tankId: physicalTankId,
      tankNumber,
      ...(brewId ? { brewId } : {}),
      liters: originalLiters,
      dayCost: p.type === "crates" ? 1 : quantity / 150,
      sizeLabel: brewSizeLabel(originalLiters, source?.tankNumber ?? tank.number),
      fifoRank: fifo.rank,
      fifoTotal: fifo.total,
    };
  };
  // A partial pack from an earlier week deserves a finishing recommendation
  // even when finished-stock coverage has already reached its target.
  // Match a canonical brew by immutable brewId, or a physical tank by its
  // current cycle; never carry packaging across a later brew on the same tank.
  const hasUnfinishedPriorPackaging = (tank: Tank): boolean => {
    const brewId = plannedBrewId(tank);
    const prior = plans.flatMap((plan) => plan.id < week
      ? (plan.packaging ?? []).map((run) => ({ run, plan }))
      : []).filter(({ run, plan }) => {
      if (run.quantity <= 0) return false;
      const product = products.find((p) => p.id === run.productId);
      if (!product || !sameStyle(product.style, tank.style)) return false;
      const runDate = run.date ?? addDays(plan.id, 4);
      if (runDate < tank.brewed || runDate >= week) return false;
      // After the planned date passes, only a real packaging report proves
      // this is a partially emptied cycle. Do not treat an overdue plan as
      // physical production.
      if (runDate < today && !actuals.some((actual) => {
        const date = actualDate(actual);
        return !!date && date >= plan.id && date < week &&
          String(actual.tankNumber) === String(tank.number) &&
          sameStyle(actual.beerStyle ?? "", tank.style) &&
          Number(actual.quantity) > 0 &&
          actual.packagingType === (product.type === "crates" ? "bottles" : "kegs") &&
          (!run.batchNumber ||
            String(actual.batchNumber ?? "").replace("#", "").trim() ===
              String(run.batchNumber).replace("#", "").trim());
      })) return false;
      const linked = resolvePackagingBrewId(run, plans);
      if (brewId) return linked === brewId;
      if (linked) {
        // Canonical identity can already refer to the physical LIVE batch.
        // Such packaging is unfinished physical production, not an unrelated
        // future brew merely because it carries brewId.
        const linkedBrew = brewById(plans, linked);
        return !!linkedBrew && physicalTankMatchesBrew(tank, linkedBrew) &&
          (!normalizedBatchForPlanning(run.batchNumber) ||
            normalizedBatchForPlanning(run.batchNumber) === normalizedBatchForPlanning(tank.batch));
      }
      const sameTank = run.tankId === tank.id ||
        (!run.tankId && String(run.tankNumber ?? "") === String(tank.number));
      if (!sameTank) return false;
      const batch = String(run.batchNumber ?? "").replace("#", "").trim();
      if (batch && batch !== String(tank.batch ?? "").replace("#", "").trim()) return false;
      return !plans.some((entry) => entry.brews.some((brew) =>
        brew.tankId === tank.id && brew.date > tank.brewed && brew.date <= runDate));
    });
    return prior.length > 0 && !prior.some(({ run }) => run.emptyTank === true);
  };
  const drainingBundle = (tank: Tank, originalLiters: number, first: WeeklyPackagingRecommendation) => {
    const firstProduct = products.find((p) => p.id === first.productId)!;
    const key = cycleKey(tank);
    let residual = Math.max(0, (remainingByCycle.get(key) ?? 0) - first.quantity * litersPerUnit(firstProduct));
    const bundle: WeeklyPackagingRecommendation[] = [first];
    let part = 1;
    while (residual >= 20 && part <= 4) {
      const alternatives = products.filter((p) => sameStyle(p.style, tank.style)).sort((a, b) => Number(a.type === firstProduct.type) - Number(b.type === firstProduct.type));
      const drainProduct = alternatives[0];
      if (!drainProduct) break;
      const fullUnits = Math.floor((residual + 1e-8) / litersPerUnit(drainProduct));
      if (fullUnits <= 0) break;
      const quantity = drainProduct.type === "crates" ? Math.min(252, fullUnits) : fullUnits;
      if (quantity <= 0) break;
      bundle.push(makeRun(tank, originalLiters, drainProduct, quantity, `${first.id}:drain:${part}`));
      residual = Math.max(0, residual - quantity * litersPerUnit(drainProduct));
      part += 1;
    }
    // The drainage pass can add the same SKU again (e.g. 132 + 6 stout
    // crates). Merge those portions when they fit within one packaging day.
    // This fixes both the duplicated Gantt row and phantom day consumption.
    const merged: WeeklyPackagingRecommendation[] = [];
    for (const run of bundle) {
      const product = products.find((p) => p.id === run.productId)!;
      const existing = merged.find((item) => item.productId === run.productId &&
        (product.type === "kegs" || item.quantity + run.quantity <= 252));
      if (existing) {
        existing.quantity += run.quantity;
        existing.dayCost = product.type === "crates" ? 1 : existing.quantity / 150;
      } else {
        merged.push({ ...run });
      }
    }
    return { bundle: merged, residual };
  };

  // Reserve remaining capacity for tanks partially packaged in previous
  // weeks, before the stock-coverage heuristic fills the available days.
  for (const { tank, liters: originalLiters } of eligibleTanks) {
    if (!hasUnfinishedPriorPackaging(tank)) continue;
    const key = cycleKey(tank);
    const options = products.filter((p) => sameStyle(p.style, tank.style)).map((product) => {
      const unitLiters = litersPerUnit(product);
      const quantity = product.type === "crates"
        ? Math.min(252, Math.floor((originalLiters + 1e-8) / unitLiters))
        : Math.floor((originalLiters + 1e-8) / unitLiters);
      if (quantity <= 0) return null;
      const first = makeRun(tank, originalLiters, product, quantity,
        `weekly-pack:${week}:${key}:${product.id}:finish`);
      const attempt = drainingBundle(tank, originalLiters, first);
      return { ...attempt, product, cover: virtualCover.get(product.id) ?? Infinity };
    }).filter((option): option is NonNullable<typeof option> =>
      option !== null && option.residual < 20 &&
      daysNeeded([...selected, ...option.bundle]) <= capacity)
      .sort((a, b) => daysNeeded(a.bundle) - daysNeeded(b.bundle) || a.cover - b.cover);
    const picked = options[0];
    if (!picked) continue;
    selected.push(...picked.bundle);
    remainingByCycle.set(key, picked.residual);
    for (const run of picked.bundle) {
      const product = products.find((p) => p.id === run.productId)!;
      const demand = weeklyDemand(product);
      if (demand > 0) virtualCover.set(product.id,
        (virtualCover.get(product.id) ?? 0) + run.quantity / demand);
    }
  }
  while (true) {
    const candidates: Array<WeeklyPackagingRecommendation & { cover: number; brewed: string; cycle: string }> = [];
    for (const { tank, liters: originalLiters } of eligibleTanks) {
      const key = cycleKey(tank);
      const remainingLiters = remainingByCycle.get(key) ?? 0;
      if (remainingLiters < 20) continue;
      for (const p of products.filter((x) => sameStyle(x.style, tank.style))) {
        const cover = virtualCover.get(p.id) ?? Infinity;
        const targets = planningTargetsForStyle(settings, p.style);
        const demand = weeklyDemand(p);
        if (!Number.isFinite(cover) || demand <= 0 || cover >= targets.totalTargetWeeks) continue;
        const fullByTank = Math.floor((remainingLiters + 1e-8) / litersPerUnit(p));
        if (fullByTank <= 0) continue;
        let quantity: number;
        if (p.type === "crates") {
          const maxByCoverage = Math.floor(Math.max(0, (targets.maxTotalWeeks - cover) * demand) + 1e-8);
          quantity = Math.min(252, fullByTank, maxByCoverage);
        } else {
          const maxByCoverage = Math.floor(Math.max(0, (targets.maxTotalWeeks - cover) * demand) + 1e-8);
          quantity = Math.min(fullByTank, maxByCoverage);
        }
        if (quantity <= 0) continue;
        candidates.push({ ...makeRun(tank, originalLiters, p, quantity, `weekly-pack:${week}:${key}:${p.id}`), cover, brewed: tank.brewed, cycle: key });
      }
    }
    candidates.sort((a, b) => a.cover - b.cover || a.brewed.localeCompare(b.brewed) || a.fifoRank - b.fifoRank || a.tankNumber.localeCompare(b.tankNumber));
    let picked: { bundle: WeeklyPackagingRecommendation[]; residual: number; cycle: string } | null = null;
    for (const candidate of candidates) {
      const entry = eligibleTanks.find(({ tank }) => cycleKey(tank) === candidate.cycle);
      if (!entry) continue;
      const attempt = drainingBundle(entry.tank, entry.liters, candidate);
      if (attempt.residual >= 20) continue;
      if (daysNeeded([...selected, ...attempt.bundle]) <= capacity) { picked = { ...attempt, cycle: candidate.cycle }; break; }
    }
    if (!picked) break;
    selected.push(...picked.bundle);
    remainingByCycle.set(picked.cycle, picked.residual);
    for (const run of picked.bundle) {
      const p = products.find((x) => x.id === run.productId)!;
      const demand = weeklyDemand(p);
      if (demand > 0) virtualCover.set(p.id, (virtualCover.get(p.id) ?? 0) + run.quantity / demand);
    }
  }
  return { recommendation: selected, days: daysNeeded(selected), capacity };
}

function buildBrewRecommendation(
  settings: Settings,
  rows: Map<string, WeeklySkuState>,
  tanks: Tank[],
  plans: WeekPlan[],
  actuals: Actual[],
  sources: TankSource[],
  today: string,
  week: string,
  weekEnd: string,
) {
  const planningStart = weekStart(today);
  const currentWeek = plans.find((w) => w.id === week);
  const releases = tankReleases(sources, tanks, plans, settings, actuals, today)
    .filter((r) => !!r.date && r.date! <= weekEnd)
    .sort((a, b) => (a.date ?? "9999-12-31").localeCompare(b.date ?? "9999-12-31") || Number(sources.find((s) => s.id === a.tankId)?.tankNumber ?? Infinity) - Number(sources.find((s) => s.id === b.tankId)?.tankNumber ?? Infinity));
  const priorReservedTankIds = new Set<string>();
  const priorUnassignedBrews = plans.filter((w) => w.id >= planningStart && w.id < week).flatMap((w) => w.brews).filter((b) => !b.tankId && b.date <= weekEnd).sort((a, b) => a.date.localeCompare(b.date));
  for (const brew of priorUnassignedBrews) {
    const release = releases.find((r) => !priorReservedTankIds.has(r.tankId) && !!r.date && r.date <= brew.date);
    if (release) priorReservedTankIds.add(release.tankId);
  }
  const capacityReleases = releases.filter((r) => !priorReservedTankIds.has(r.tankId));
  const canonicalReleaseTankId = (tankId: string) => {
    const raw = String(tankId ?? "").trim();
    if (!raw) return "";
    if (capacityReleases.some((release) => release.tankId === raw)) return raw;
    const byNumber = sources.find((source) => String(source.tankNumber ?? "").trim() === raw);
    return byNumber?.id && capacityReleases.some((release) => release.tankId === byNumber.id) ? byNumber.id : raw;
  };
  const currentReservedTankIds = new Set<string>();
  for (const brew of currentWeek?.brews.filter((b) => !!b.tankId && b.date <= weekEnd) ?? []) {
    const tankId = canonicalReleaseTankId(brew.tankId);
    if (capacityReleases.some((r) => r.tankId === tankId)) currentReservedTankIds.add(tankId);
  }
  const currentUnassigned = currentWeek?.brews.filter((b) => !b.tankId && b.date <= weekEnd) ?? [];
  for (const brew of currentUnassigned) {
    const size = brewSizeLabel(Number(brew.liters) || 0);
    const release = capacityReleases.find((r) => {
      if (currentReservedTankIds.has(r.tankId) || !r.date || r.date > weekEnd) return false;
      const source = sources.find((item) => item.id === r.tankId);
      return brewSizeLabel(0, source?.tankNumber) === size;
    });
    if (release) currentReservedTankIds.add(release.tankId);
  }
  const availableReleases = capacityReleases.filter((r) => !currentReservedTankIds.has(r.tankId));
  const capacityBeforeCurrent = capacityReleases.length;
  const schedules = projectTankSchedules(plans, settings, today, tanks);
  const releaseFitsCanonicalWindow = (release: (typeof capacityReleases)[number], style?: string) => {
    const monday = addDays(week, 1);
    const candidateDate = release.date && release.date > monday ? release.date : monday;
    // A release on Thursday or later cannot support the Monday–Wednesday
    // brewing shifts, even if the tank becomes free before the week's end.
    if (candidateDate > addDays(week, 3)) return false;
    const leadDays = style
      ? Math.max(...settings.products.filter((p) => sameStyle(p.style, style)).map((p) => p.leadDays), 21)
      : 0;
    return releasedTankCanHostBrew(
      schedules.get(release.tankId) ?? [],
      sources.find((source) => source.id === release.tankId),
      tanks.find((tank) => tank.id === release.tankId),
      release,
      today,
      candidateDate,
      addDays(candidateDate, leadDays),
    );
  };
  const canonicalAvailableReleases = availableReleases.filter((release) => releaseFitsCanonicalWindow(release));
  const remainingCapacity = canonicalAvailableReleases.length;
  const tankOptions: WeeklyBrewTankOption[] = canonicalAvailableReleases.map((release) => {
    const source = sources.find((s) => s.id === release.tankId);
    const tankNumber = String(source?.tankNumber ?? release.tankId);
    const workLiters = release.workLiters || 2500;
    return { tankId: release.tankId, tankNumber, availableDate: release.date!, workLiters, sizeLabel: brewSizeLabel(0, source?.tankNumber) };
  });
  const styles = [...new Set(settings.products.filter((p) => p.monthly > 0 && isCoreStyle(p.style)).map((p) => displayStyle(p.style)))];
  const styleStates = styles.map((style) => {
    const productRows = [...rows.values()].filter((r) => sameStyle(r.product.style, style));
    const demandLiters = productRows.reduce((sum, r) => sum + weeklyDemand(r.product) * litersPerUnit(r.product), 0);
    const stockLiters = productRows.reduce((sum, r) => {
      const units = (r.tempoUnits ?? 0) + r.breweryUnits;
      return sum + units * litersPerUnit(r.product);
    }, 0);
    const cover = demandLiters > 0 ? stockLiters / demandLiters : Infinity;
    return { style, demandLiters, stockLiters, cover, targets: planningTargetsForStyle(settings, style) };
  }).filter((state) => state.demandLiters > 0);
  const recommendations: WeeklyBrewRecommendation[] = [];
  const remainingReleases = [...canonicalAvailableReleases];
  // A shortage may need more than one brew of the same style. Conversely, a
  // spare tank alone is never sufficient reason to recommend an overstock brew.
  // Recalculate style coverage after each proposed brew rather than removing
  // the style from consideration permanently.
  while (remainingReleases.length && styleStates.length) {
    let best: { styleIndex: number; releaseIndex: number; score: number } | null = null;
    for (let si = 0; si < styleStates.length; si++) {
      const state = styleStates[si];
      const urgency = state.targets.targetWeeks - state.cover;
      if (urgency <= 0.000001) continue;
      for (let ri = 0; ri < remainingReleases.length; ri++) {
        const release = remainingReleases[ri];
        if (!releaseFitsCanonicalWindow(release, state.style)) continue;
        // Compute the capacity of the proposed new style, not the previous one.
        const source = sources.find((item) => item.id === release.tankId);
        const tank = tanks.find((item) => item.id === release.tankId);
        const liters = estimatedBrewVolume(source?.tankNumber ?? tank?.number, state.style);
        if (!liters) continue;
        const postCover = (state.stockLiters + liters) / state.demandLiters;
        const overTarget = Math.max(0, postCover - state.targets.targetWeeks);
        const overMax = Math.max(0, postCover - state.targets.maxTotalWeeks);
        const score = urgency * 100 - overTarget * 10 - overMax * 1000;
        if (!best || score > best.score) best = { styleIndex: si, releaseIndex: ri, score };
      }
    }
    if (!best) break;
    const state = styleStates[best.styleIndex];
    const release = remainingReleases.splice(best.releaseIndex, 1)[0];
    const source = sources.find((s) => s.id === release.tankId);
    const tankNumber = String(source?.tankNumber ?? release.tankId);
    const liters = estimatedBrewVolume(source?.tankNumber ?? tanks.find((tank) => tank.id === release.tankId)?.number, state.style);
    if (!liters) continue;
    recommendations.push({ style: state.style, liters, sizeLabel: brewSizeLabel(liters, source?.tankNumber), tankId: release.tankId, tankNumber, availableDate: release.date! });
    state.stockLiters += liters;
    state.cover = state.stockLiters / state.demandLiters;
  }
  return { recommendations, capacity: remainingCapacity, capacityBeforeCurrent, tankOptions };
}

export function buildWeeklyPlanningModel(args: {
  settings: Settings;
  pallets: Pallet[];
  tanks: Tank[];
  plans: WeekPlan[];
  actuals: Actual[];
  sources: TankSource[];
  today: string;
  week: string;
  holidays: Holiday[];
  shipments: ShipmentEvent[];
}): WeeklyPlanningModel {
  const { settings, pallets, tanks, plans, actuals, sources, today, week, holidays, shipments } = args;
  const weekEnd = addDays(week, 6);
  const normalized = forecastSettings(settings, today);
  const forecastPlans = dateWeeklyPackaging(plans, tanks, settings, today);
  const stages: WeeklyStage[] = ["base", "afterShipment", "afterPackaging", "committed"];
  const forecasts = {} as Record<WeeklyStage, DailyResult>;
  const rows = {} as Record<WeeklyStage, Map<string, WeeklySkuState>>;
  for (const stage of stages) {
    forecasts[stage] = dailyForecast(normalized, pallets, tanks, plansAtStage(forecastPlans, week, stage), actuals, today, holidays, false, shipments,
      { conditionalCurrentWeekPackaging: week === weekStart(today) });
    rows[stage] = skuRows(normalized, forecasts[stage], weekEnd);
  }
  const weekStartRows = buildWeekStartProjection({ settings, pallets, plans, actuals, today, week, actualShipments: shipments });
  const shipment = buildShipmentRecommendation(normalized, weekStartRows);
  const packaging = buildPackagingRecommendation(normalized, rows.afterShipment, tanks, plans, actuals, sources, week, weekEnd, today);
  const brew = buildBrewRecommendation(normalized, rows.afterPackaging, tanks, plans, actuals, sources, today, week, weekEnd);
  const productionPlans = forecastableProductionPlans(tanks, plans, today);
  const packagingTankPool = futureTanks(tanks, productionPlans, settings);
  const allPackagingProducts = normalized.products.filter((p) => p.monthly > 0);
  // Keep the old physical cycle in the lookup for historical and earlier-week
  // editing, but publish ZERO packable liters after its replacement brew. The
  // manual editor uses this map too, so it must not offer phantom old stock.
  const tankAvailableLiters = new Map(packagingTankPool.map((tank) => [
    tank.id,
    tankCycleCanSupplyOn(tank, productionPlans, weekEnd)
      ? remainingTankLiters(tank, plans, allPackagingProducts, actuals, week, today)
      : 0,
  ] as const));
  return {
    week,
    weekEnd,
    forecasts,
    rows,
    weekStartRows,
    shipmentRecommendation: shipment.recommendation,
    shipmentSlots: shipment.slots,
    shipmentCanFillTruck: shipment.full,
    packagingRecommendation: packaging.recommendation,
    packagingDays: packaging.days,
    packagingCapacity: packaging.capacity,
    brewRecommendations: brew.recommendations,
    brewTankOptions: brew.tankOptions,
    availableBrewTanks: brew.capacity,
    brewTankCapacity: brew.capacityBeforeCurrent,
    tankAvailableLiters,
  };
}
