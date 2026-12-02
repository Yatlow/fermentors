import { estimatedBrewVolume } from "./productionCycle";
import { packagingLimit, weekday as dayOfWeek } from "./productionCycle";
import { brewById, resolvePackagingBrewId } from "./planIdentity";
import { forecastablePlansAfterActualShipments } from "./shipmentActuals";
import { dispatchForecastPallets, reservedPhysicalPalletIds } from "./shipmentPalletLedger";
import {
  projectedPallets,
  selectTruck,
  validateTruckGroups,
  type StockPallet,
} from "./truckPlanner";
import type { Pallet } from "../cooler/Pallettypes ";
import {
  addDays,
  allocate,
  dateKey,
  litersPerUnit,
  num,
  parseDate,
  sameStyle,
  styleKey,
  tempoNow,
  weekStart,
  weeklyDemand,
  type Actual,
  type Allocation,
  type BrewPlan,
  type Holiday,
  type Plan,
  type Product,
  type Settings,
  type Tank,
  type WeekPlan,
} from "./planningEngine";

export const shortDate = (date: string) => date.split("-").reverse().join("/");
/** Round DOWN to complete covered days; fractional-day risk is never hidden by rounding up. */
export function coverageLabel(weeks: number | null, today: string): string {
  if (weeks === null || !Number.isFinite(weeks)) return "ללא קצב מכירות";
  const days = Math.max(0, Math.floor(weeks * 7 + 1e-9));
  if (weeks <= 0) return `אזל · ${shortDate(today)}`;
  const duration =
    days === 0 ? "פחות מיום" : `${Math.floor(days / 7)} ש׳, ${days % 7} י׳`;
  return `${duration} · עד ${shortDate(addDays(today, days))}`;
}
export function actualDate(a: Actual) {
  return (
    parseDate(a.date) ??
    (num(a.timestamp) > 0 ? dateKey(new Date(a.timestamp!)) : null)
  );
}
export function matchesActual(p: Product, a: Actual) {
  return (
    sameStyle(p.style, a.beerStyle ?? "") &&
    a.packagingType === (p.type === "crates" ? "bottles" : "kegs")
  );
}
export function actualUnits(p: Product, a: Actual) {
  return (
    num(a.quantity) / (p.type === "crates" && a.unit === "בקבוקים" ? 24 : 1)
  );
}
export type OpenRun = Plan & { key: string; week: string; remaining: number };
/** Allocate actual quantities once across sorted dated/legacy lines, never per line independently. */
export function openRuns(
  plans: WeekPlan[],
  products: Product[],
  actuals: Actual[],
): OpenRun[] {
  // Each real packaging report must be consumed at most ONCE, regardless of
  // which weekly decision ultimately owns its tank/batch. A per-week copy of
  // the same report can silently invent an extra completed packaging shift.
  const remainingActuals = new Map(products.map((product) => [
    product.id,
    actuals.filter((actual) => matchesActual(product, actual) && !!actualDate(actual))
      .sort((a, b) => (actualDate(a) ?? "").localeCompare(actualDate(b) ?? "") ||
        a.id.localeCompare(b.id))
      .map((actual) => ({ actual, left: actualUnits(product, actual) })),
  ]));
  const orderedPlans = [...plans].sort((a, b) => a.id.localeCompare(b.id));
  return orderedPlans.flatMap((w) =>
    products.flatMap((p) => {
      const completed = remainingActuals.get(p.id) ?? [];
      return w.packaging
        .map((r, i) => ({
          ...r,
          key: r.id ?? `${w.id}:${r.productId}:${i}`,
          week: w.id,
        }))
        .filter((r) => r.productId === p.id)
        .sort(
          (a, b) =>
            (a.date ?? "9999").localeCompare(b.date ?? "9999") ||
            a.key.localeCompare(b.key),
        )
        .map((r) => {
          let remaining = r.quantity;
          for (const entry of completed) {
            // A completed packaging report may precede its planned date. Match
            // it to that decision only with an explicit tank AND batch identity;
            // otherwise keep the date guard to avoid consuming a different cycle.
            const samePhysicalBatch =
              r.tankNumber != null && r.batchNumber != null &&
              String(entry.actual.tankNumber ?? "").trim() === String(r.tankNumber).trim() &&
              String(entry.actual.batchNumber ?? "").replace("#", "").trim() ===
                String(r.batchNumber).replace("#", "").trim();
            // A cross-week reschedule is safe to reconcile ONLY when tank AND
            // batch identity agree. Legacy unidentified reports stay restricted
            // to their original calendar week.
            const actualDay = actualDate(entry.actual);
            if (!samePhysicalBatch && (!actualDay ||
                weekStart(actualDay) !== w.id ||
                (r.date && r.date > actualDay))) continue;
            if (
              (r.tankNumber != null &&
                String(entry.actual.tankNumber ?? "").trim() !== String(r.tankNumber).trim()) ||
              (r.batchNumber != null &&
                String(entry.actual.batchNumber ?? "").replace("#", "").trim() !== String(r.batchNumber).replace("#", "").trim())
            )
              continue;
            const amount = Math.min(entry.left, remaining);
            entry.left -= amount;
            remaining -= amount;
          }
          return { ...r, remaining: Math.max(0, remaining) };
        });
    }),
  );
}
/** Identify the active physical cycle, even if a *forecast* batch number
 * became stale when an earlier plan was moved. A matching real batch is
 * authoritative across minor date drift; an exact tank + style + brew date
 * is equally strong physical evidence of the same cycle when forecast batch
 * numbers disagree. A genuinely later brew remains a separate cycle.
 */
export function physicalTankMatchesBrew(tank: Tank, brew: BrewPlan): boolean {
  if (tank.id !== brew.tankId || !sameStyle(tank.style, brew.style)) return false;
  const plannedBatch = String(brew.batchNumber ?? "").replace("#", "").trim();
  const physicalBatch = String(tank.batch ?? "").replace("#", "").trim();
  return (!!plannedBatch && !!physicalBatch && plannedBatch === physicalBatch) ||
    tank.brewed === brew.date;
}

/** A physical tank and each future planned brew are separate, time-bounded
 * cycles. Once a DIFFERENT brew starts on the same tank, the previous cycle
 * must never supply packaging recommendations or finished-stock forecasts.
 *
 * The pool still retains old cycles so that decisions BEFORE the next brew
 * can be validated. This date-scoped guard prevents the old physical batch
 * leaking into later forecast weeks without deleting its history.
 */
export function tankCycleCanSupplyOn(
  tank: Tank,
  plans: WeekPlan[],
  date: string,
): boolean {
  const plannedId = tank.id.startsWith("planned:") ? tank.id.slice("planned:".length) : null;
  const brews = plans.flatMap((week) => week.brews ?? []);
  const owner = plannedId ? brews.find((brew) => brew.id === plannedId) : undefined;
  const physicalTankId = owner?.tankId ?? tank.id;
  const cycleStart = owner?.date ?? tank.brewed;
  return !brews.some((brew) =>
    brew.tankId === physicalTankId &&
    brew.date <= date &&
    (owner
      ? brew.id !== owner.id && brew.date > cycleStart
      : brew.date >= cycleStart && !physicalTankMatchesBrew(tank, brew)),
  );
}

/** A current-week overdue decision can be forecast on a remaining working day
 * only for a positively identified live batch. This is not an actual date.
 * Shared by coverage, packaging reservations and prospective tank release. */
export function conditionalCurrentWeekPackagingDate(
  run: Plan, week: string, tanks: Tank[], plans: WeekPlan[], products: Product[], today: string,
): string | undefined {
  const batchKey = (value: unknown) => String(value ?? "").replace("#", "").trim();
  if (!run.date || run.date >= today || week !== weekStart(today) ||
      !batchKey(run.batchNumber)) return undefined;
  const product = products.find((item) => item.id === run.productId);
  const style = run.nonInventoryStyle ?? product?.style;
  if (!style) return undefined;
  const live = tanks.find((tank) =>
    !tank.id.startsWith("planned:") &&
    (tank.id === run.tankId || String(tank.number) === String(run.tankNumber ?? run.tankId)) &&
    batchKey(tank.batch) === batchKey(run.batchNumber) && sameStyle(tank.style, style));
  if (!live) return undefined;
  const date = [today, addDays(week, 4), live.ready].sort().at(-1)!;
  if (date > addDays(week, 4) || !tankCycleCanSupplyOn(live, plans, date)) return undefined;
  return date;
}

export function futureTanks(
  tanks: Tank[],
  plans: WeekPlan[],
  settings: Settings,
): Tank[] {
  const seen = new Set<string>();
  const future = plans
    .flatMap((w) => w.brews)
    .flatMap((b) => {
      const key = `${b.tankId}:${b.date}:${styleKey(b.style)}`;
      if (
        seen.has(key) ||
        tanks.some((t) => physicalTankMatchesBrew(t, b))
      )
        return [];
      seen.add(key);
      const leads = settings.products
        .filter((p) => sameStyle(p.style, b.style))
        .map((p) => p.leadDays);
      if (!parseDate(b.date) || !b.tankId || !b.liters) return [];
      const physicalTank = tanks.find((tank) => tank.id === b.tankId);
      const physicalTankNumber = physicalTank?.number ?? b.tankId;
      // Planned brew liters are already the NET packaging volume from the
      // canonical tank × style fallback. Do not apply lossPercent/shrinkage a
      // second time when projecting a future packaging cycle.
      // A saved brew's explicit net volume is the source of truth. The
      // tank/style fallback is only for legacy brews without an explicit amount;
      // overriding a smaller custom batch would invent future packable stock.
      const netPackagingLiters =
        Number(b.liters) > 0 ? Number(b.liters) :
        estimatedBrewVolume(physicalTankNumber, b.style);
      return [
        {
          id: `planned:${b.id}`,
          number: String(physicalTankNumber),
          style: b.style,
          batch: b.batchNumber ? String(b.batchNumber) : "מתוכנן",
          brewed: b.date,
          ready: addDays(b.date, Math.max(...leads, 21)),
          liters: netPackagingLiters,
          cold: false,
        },
      ];
    });
  return [...tanks, ...future].sort(
    (a, b) => a.brewed.localeCompare(b.brewed) || a.id.localeCompare(b.id),
  );
}
/** Past scheduled brews that are not observed as a real physical batch
 * cannot be counted as packable beer. Use this same scope for BOTH weekly
 * recommendations and committed operational forecasts.
 */
export function forecastableProductionPlans(
  tanks: Tank[],
  plans: WeekPlan[],
  today: string,
): WeekPlan[] {
  return plans.map((week) => ({
    ...week,
    brews: week.brews.filter((brew) =>
      brew.date >= today || tanks.some((tank) => physicalTankMatchesBrew(tank, brew))),
  }));
}

export type DailyPoint = {
  date: string;
  productId: string;
  brewery: number;
  tempo: number | null;
  packed: number;
  arrived: number;
  shortage: number | null;
};
export type DailySuggestion = {
  id: string;
  kind: "packaging" | "delivery";
  date: string;
  arrivalDate?: string;
  productId: string;
  quantity: number;
  allocations: Allocation[];
  truckId?: string;
  pallets?: Pallet[];
  slots?: number;
  reason?: string;
};
export type DailyResult = {
  points: DailyPoint[];
  suggestions: DailySuggestion[];
  warnings: string[];
  open: OpenRun[];
};
type Lot = StockPallet;
export type ShipmentEvent = { id: string; date: string; occurredAt?: string };
export function dailyForecast(
  settings: Settings,
  pallets: Pallet[],
  tanks: Tank[],
  plans: WeekPlan[],
  actuals: Actual[],
  today: string,
  holidays: Holiday[] = [],
  recommend = false,
  actualShipments: ShipmentEvent[] = [],
  options?: { conditionalCurrentWeekPackaging?: boolean },
): DailyResult {
  const warnings = new Set<string>(),
    products = settings.products,
    open = openRuns(plans, products, actuals),
    // The Gantt includes week +84 through Saturday +90. End is exclusive.
    end = addDays(weekStart(today), 91);
  const eligiblePlans = forecastableProductionPlans(tanks, plans, today);
  const pool = futureTanks(tanks, eligiblePlans, settings);
  const available = new Map(pool.map((t) => [t.id, t.liters]));
  const bookings = new Map<string, Allocation[]>();
  // The weekly decision screen may show a conditional estimate for an
  // overdue commitment on a still-active, exactly identified physical batch.
  // The firm daily/stock/dispatch forecasts keep the original date and never
  // count overdue work as available stock. Allocate actuals BEFORE moving dates.
  const batchKey = (value: unknown) => String(value ?? "").replace("#", "").trim();
  const forecastOpen = open.map((run) => options?.conditionalCurrentWeekPackaging
    ? { ...run, date: conditionalCurrentWeekPackagingDate(run, run.week, tanks, eligiblePlans, products, today) ?? run.date }
    : run);
  const dated = forecastOpen
    .filter(
      (r) =>
        r.remaining > 0 &&
        parseDate(r.date) &&
        r.date! >= today &&
        r.date! < end,
    )
    .sort(
      (a, b) => a.date!.localeCompare(b.date!) || a.key.localeCompare(b.key),
    );
  for (const r of open.filter((r) => r.remaining > 0))
    if (!parseDate(r.date) || r.date! < today)
      warnings.add(
        `${r.week}: ${products.find((p) => p.id === r.productId)?.style ?? r.productId} — ${!r.date ? "לא נקבע יום" : "אריזה באיחור"}; לא נכללת כאספקה ודאית`,
      );
  for (const r of dated) {
    const p = products.find((p) => p.id === r.productId);
    if (!p) continue;
    // A dated row in a saved plan is an explicit planner commitment. The save
    // flow has already warned/confirmed if the date is earlier than nominal
    // readiness, so forecast that committed work on its chosen date. Newly
    // generated recommendations below still obey normal tank readiness.
    const canonicalBrewId = resolvePackagingBrewId(r, plans);
    // An old planned brew may be the *current physical batch*. In that
    // case futureTanks deliberately does not create a duplicate virtual tank.
    // Resolve canonical identity against that actual tank before allocating.
    const canonicalBrew = canonicalBrewId ? brewById(plans, canonicalBrewId) : null;
    const physicalCanonical = canonicalBrew
      ? pool.find((tank) => physicalTankMatchesBrew(tank, canonicalBrew))
      : undefined;
    const committedPool = (
      canonicalBrewId
        ? pool.filter((tank) => tank.id === (physicalCanonical?.id ?? `planned:${canonicalBrewId}`))
        : r.tankId
          ? pool.filter((tank) => tank.id === r.tankId ||
            (!tank.id.startsWith("planned:") && String(tank.number) === String(r.tankNumber ?? r.tankId)))
          : pool
    ).filter((tank) => (!batchKey(r.batchNumber) || batchKey(tank.batch) === batchKey(r.batchNumber)) &&
      tankCycleCanSupplyOn(tank, eligiblePlans, r.date!))
      .map((tank) => tank.ready > r.date! ? { ...tank, ready: r.date! } : tank);
    const allocations = allocate(
      committedPool,
      available,
      p,
      r.remaining,
      r.date!,
    );
    bookings.set(r.key, allocations);
    const shortage =
      r.remaining * litersPerUnit(p) -
      allocations.reduce((s, a) => s + a.liters, 0);
    if (shortage > 0.01)
      warnings.add(
        `${shortDate(r.date!)} · ${p.style}: חסרים ${Math.ceil(shortage)} ליטר לתוכנית`,
      );
  }
  const lots = new Map<string, Lot[]>(),
    tempo = new Map<string, number | null>();
  for (const p of products) {
    lots.set(
      p.id,
      pallets
        .filter(
          (x) =>
            x.zone !== "shipped" &&
            x.itemType === p.type &&
            sameStyle(x.beerStyle, p.style) &&
            parseDate(x.expiryDateStr) &&
            parseDate(x.expiryDateStr)! >= today,
        )
        .map((x) => ({
          pallet: x,
          quantity: num(x.quantity),
          expiry: parseDate(x.expiryDateStr)!,
        })),
    );
    tempo.set(p.id, tempoNow(p, today));
  }
  const stock = (id: string) =>
    lots.get(id)!.reduce((s, l) => s + l.quantity, 0);
  function take(
    id: string, quantity: number, dispatchDate: string,
    assignedPallets?: ReadonlyArray<{ id: string; quantity: number }>,
  ) {
    if (quantity <= 0) return 0;
    const ls = lots.get(id)!;
    const product = products.find((candidate) => candidate.id === id);
    const perPallet = product?.type === "crates" ? 84 : 20;
    // The daily, shipment-availability and week-opening views must consume
    // the SAME indivisible FEFO subset: no invented fractional reusable pallet,
    // no 90-crate physical dispatch silently recorded as an 84-crate shipment.
    const available = ls.filter((lot) => lot.quantity > 0).map((lot) => ({
      id: lot.pallet.id, expiry: lot.expiry, quantity: lot.quantity,
    }));
    const { selectedLots, shippedPhysical } = dispatchForecastPallets(
      available, quantity, perPallet, dispatchDate, assignedPallets,
      reservedPhysicalPalletIds(deliveries.filter((item) => item.productId === id)),
    );
    const shippedIds = new Set(selectedLots.map((lot) => lot.id));
    for (const lot of ls) if (shippedIds.has(lot.pallet.id)) lot.quantity = 0;
    return shippedPhysical;
  }
  const incoming = new Map<string, Map<string, number>>();
  const addIncoming = (day: string, id: string, qty: number) => {
    const values = incoming.get(day) ?? new Map<string, number>();
    values.set(id, (values.get(id) ?? 0) + qty);
    incoming.set(day, values);
  };
  // Physical pallet stock already excludes departed shipments. Only subtract
  // still-open trips; never suppress a second trip just because another truck
  // departed on the same calendar day.
  const deliveries = forecastablePlansAfterActualShipments(plans, actualShipments, products, today)
    .flatMap((w) => w.deliveries ?? []);
  const transit = 0;
  const maxTrips = Infinity;
  const dismissed = new Set(
    plans.flatMap((w) => w.dismissedRecommendations ?? []),
  );
  const tripDates = new Set([
    ...deliveries.filter((d) => d.quantity > 0).map((d) => d.dispatchDate),
    ...actualShipments.map((s) => s.date),
  ]);
  const batchDates = new Map<string, string>();
  for (const p of products)
    for (const t of tanks)
      if (sameStyle(p.style, t.style))
        batchDates.set(`${t.batch}:${p.id}`, t.brewed);
  for (const w of plans) {
    const error = validateTruckGroups(w.deliveries ?? [], products, maxTrips);
    if (error) warnings.add(error);
  }

  for (const d of deliveries)
    if (d.dispatchDate < today)
      warnings.add(
        `משלוח ${d.id.slice(0, 6)} מתוארך בעבר: יש לעדכן מלאי טמפו ולסגור/לתקן את התכנון. אינו נספר כקליטה עתידית.`,
      );
  const busy = new Set<string>(),
    counts = new Map<string, number>();
  for (const w of plans) {
    const dates = new Set([
      ...w.packaging
        .filter((r) => r.quantity > 0 && r.date)
        .map((r) => r.date!),
      ...actuals
        .map(actualDate)
        .filter((d): d is string => !!d && weekStart(d) === w.id),
    ]);
    for (const date of dates) busy.add(date);
    counts.set(
      w.id,
      dates.size +
        w.packaging
          .filter((r) => r.quantity > 0 && !r.date)
          .reduce(
            (s, r) =>
              s +
              (products.find((p) => p.id === r.productId)?.type === "crates"
                ? Math.ceil(r.quantity / 252)
                : 1),
            0,
          ),
    );
  }
  // Actual runs also consume capacity in a week without a saved plan.
  for (const a of actuals) {
    const date = actualDate(a);
    if (date && date >= weekStart(today) && !busy.has(date)) {
      busy.add(date);
      counts.set(weekStart(date), (counts.get(weekStart(date)) ?? 0) + 1);
    }
  }
  const points: DailyPoint[] = [],
    suggestions: DailySuggestion[] = [];
  const tankDays = new Map<string, Set<string>>();
  for (const t of pool) {
    const dates = actuals
      .filter(
        (a) =>
          String(a.tankNumber) === t.number &&
          String(a.batchNumber) === t.batch,
      )
      .map(actualDate)
      .filter((d): d is string => !!d && d >= t.brewed);
    if (dates.length) tankDays.set(t.id, new Set(dates));
  }
  for (const r of dated)
    for (const a of bookings.get(r.key) ?? []) {
      const ds = tankDays.get(a.tankId) ?? new Set<string>();
      ds.add(r.date!);
      tankDays.set(a.tankId, ds);
    }
  for (let day = today; day < end; day = addDays(day, 1)) {
    const packed = new Map<string, number>(),
      arrived = new Map<string, number>();
    for (const p of products)
      lots.set(
        p.id,
        lots.get(p.id)!.filter((l) => l.expiry >= day),
      );
    for (const r of dated.filter((r) => r.date === day)) {
      const p = products.find((p) => p.id === r.productId)!;
      const units =
        (bookings.get(r.key) ?? []).reduce((s, a) => s + a.liters, 0) /
        litersPerUnit(p);
      lots.get(p.id)!.push(...projectedPallets(p, units, r.key));
      packed.set(p.id, (packed.get(p.id) ?? 0) + units);
    }
    const week = weekStart(day),
      plan = plans.find((w) => w.id === week);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const working =
      weekday < 5 && !holidays.some((h) => h.date === day && h.closed);
    if (
      recommend &&
      working &&
      weekday < 4 &&
      !busy.has(day) &&
      (counts.get(week) ?? 0) <
        Math.min(
          settings.preferredRuns,
          plan?.maxRuns ?? settings.preferredRuns,
        )
    ) {
      const ranked = products
        .filter((p) => weeklyDemand(p) > 0 && tempo.get(p.id) !== null)
        .sort(
          (a, b) =>
            ((tempo.get(a.id) ?? 0) + stock(a.id)) / weeklyDemand(a) -
            ((tempo.get(b.id) ?? 0) + stock(b.id)) / weeklyDemand(b),
        );
      for (const p of ranked) {
        if (dismissed.has(`pack:${day}:${p.id}`)) continue;
        const tank = pool.find(
          (t) =>
            sameStyle(t.style, p.style) &&
            tankCycleCanSupplyOn(t, eligiblePlans, day) &&
            t.ready <= day &&
            (available.get(t.id) ?? 0) >=
              litersPerUnit(p) * (p.type === "crates" ? 84 : 1) &&
            (tankDays.get(t.id)?.size ?? 0) < 2,
        );
        if (!tank) continue;
        const supply = (available.get(tank.id) ?? 0) / litersPerUnit(p),
          step = p.type === "crates" ? 84 : 1;
        const quantity = Math.min(
          packagingLimit(day, p.type),
          Math.floor((supply + 1e-8) / step) * step,
        );
        if (quantity <= 0) continue;
        // Do not start a tank unless its remainder can fit in one more permitted packing day.
        const residual =
          (available.get(tank.id) ?? 0) - quantity * litersPerUnit(p);
        const secondProduct = products.find(
          (x) =>
            sameStyle(x.style, p.style) && x.type === "kegs" && x.monthly > 0,
        );
        if (
          residual >= 20 &&
          (counts.get(week) ?? 0) + 2 >
            Math.min(
              settings.preferredRuns,
              plan?.maxRuns ?? settings.preferredRuns,
            )
        )
          continue;
        if (
          residual >= 20 &&
          (!secondProduct || (tankDays.get(tank.id)?.size ?? 0) >= 1)
        )
          continue;
        if (
          residual >= 20 &&
          ![1, 2, 3].some((offset) => {
            const d = addDays(day, offset);
            return (
              weekStart(d) === week &&
              dayOfWeek(d) >= 1 &&
              dayOfWeek(d) <= 3 &&
              !busy.has(d) &&
              !holidays.some((h) => h.date === d && h.closed)
            );
          })
        )
          continue;
        const allocations = allocate([tank], available, p, quantity, day);
        const ds = tankDays.get(tank.id) ?? new Set<string>();
        ds.add(day);
        tankDays.set(tank.id, ds);
        suggestions.push({
          id: `pack:${day}:${p.id}`,
          kind: "packaging",
          date: day,
          productId: p.id,
          quantity,
          allocations,
          reason:
            residual < 20
              ? "אריזת מיכל בשל ופינוי מקום לבישול הבא"
              : "בקבוקים תחילה, יתרת המיכל לחביות ביום נוסף",
        });
        lots
          .get(p.id)!
          .push(...projectedPallets(p, quantity, `pack:${day}:${p.id}`));
        packed.set(p.id, (packed.get(p.id) ?? 0) + quantity);
        busy.add(day);
        counts.set(week, (counts.get(week) ?? 0) + 1);
        break;
      }
    }
    for (const d of deliveries.filter((d) => d.dispatchDate === day)) {
      if (!lots.has(d.productId) || d.arrivalDate < day) continue;
      const sent = take(d.productId, d.quantity, day, d.pallets);
      addIncoming(d.arrivalDate, d.productId, sent);
      if (sent + 0.01 < d.quantity)
        warnings.add(
          `${shortDate(day)}: אין מספיק מלאי למשלוח ${d.id.slice(0, 6)}; נשלחות בתחזית רק ${Math.floor(sent)} יחידות`,
        );
    }
    // Process arrivals after dispatch; same-day receipt is an explicit user assumption.
    for (const [id, qty] of incoming.get(day) ?? []) {
      if (tempo.get(id) !== null) tempo.set(id, (tempo.get(id) ?? 0) + qty);
      arrived.set(id, qty);
    }
    if (recommend && working && !tripDates.has(day)) {
      const scheduled = [...tripDates]
        .filter((d) => weekStart(d) === week)
        .sort();
      const count =
        actualShipments.filter((x) => weekStart(x.date) === week).length +
        scheduled.filter((date) => !actualShipments.some((shipment) => shipment.date === date)).length;
      const pending = [...deliveries].filter(
        (d) => d.dispatchDate >= day && weekStart(d.dispatchDate) === week,
      );
      // Prefer the existing booked trip over inventing another trip before it.
      if (
        count < maxTrips &&
        (!pending.length || plan?.deliveryDates?.includes(day))
      ) {
        const needs = new Map<string, number>(),
          coverDays = new Map<string, number>();
        const nextRegularArrival = addDays(week, 7 + transit);
        const daysToNext = Math.max(
          1,
          Math.round(
            (Date.parse(nextRegularArrival) - Date.parse(day)) / 86400000,
          ),
        );
        let urgent = false;
        for (const p of products) {
          const value = tempo.get(p.id),
            daily = weeklyDemand(p) / 7;
          if (value === null || !daily || dismissed.has(`ship:${day}:${p.id}`))
            continue;
          const pipeline = [...incoming.entries()]
            .filter(([date]) => date > day)
            .reduce((sum, [, v]) => sum + (v.get(p.id) ?? 0), 0);
          coverDays.set(p.id, (value ?? 0) / daily);
          const need = Math.max(
            0,
            Math.ceil(
              daily * (settings.targetWeeks * 7 + transit) -
                (value ?? 0) -
                pipeline,
            ),
          );
          // A second/exceptional trip exists only to cover demand until next week's regular receipt.
          const atRisk = (value ?? 0) + pipeline < daily * daysToNext;
          if (atRisk && stock(p.id) > 0) urgent = true;
          needs.set(p.id, need);
        }
        const mondaySupply =
          dated.some((r) => r.date === addDays(week, 1)) ||
          pool.some((t) => t.ready === addDays(week, 1));
        const mondaySafe = products.every((p) => {
          const daily = weeklyDemand(p) / 7;
          return (
            !daily ||
            tempo.get(p.id) === null ||
            (tempo.get(p.id) ?? 0) >= daily * (1 + transit)
          );
        });
        const waitForMonday =
          weekday === 0 &&
          (mondaySupply || settings.preferredDeliveryDay === 1) &&
          mondaySafe;
        const permitted =
          plan?.deliveryDates !== undefined
            ? plan.deliveryDates.includes(day)
            : count === 0
              ? (weekday <= 1 && !waitForMonday) || (weekday > 1 && urgent)
              : urgent;
        if (permitted) {
          const reservedIds = new Set(
            deliveries
              .filter((x) => x.dispatchDate > day)
              .flatMap((x) => x.pallets ?? [])
              .map((x) => x.id),
          );
          const selection = selectTruck(
            products,
            [...lots.values()]
              .flat()
              .filter((x) => !reservedIds.has(x.pallet.id)),
            needs,
            coverDays,
            batchDates,
          );
          selection.warnings.forEach((w) => warnings.add(w));
          if (selection.pallets.length) {
            const arrival = addDays(day, transit),
              truckId = `truck:${day}`;
            const reason =
              count > 0
                ? "משלוח שני נדרש לכיסוי עד הקליטה הרגילה בשבוע הבא"
                : weekday > 1
                  ? "משלוח חריג באמצע שבוע למניעת מחסור"
                  : weekday === 1
                    ? "משלוח שבועי ביום שני"
                    : "משלוח שבועי ביום ראשון";
            for (const p of products) {
              const chosen = selection.pallets.filter(
                (x) => x.itemType === p.type && sameStyle(x.beerStyle, p.style),
              );
              if (!chosen.length) continue;
              const quantity = chosen.reduce((sum, x) => sum + x.quantity, 0);
              for (const chosenPallet of chosen) {
                const lot = lots
                  .get(p.id)!
                  .find((x) => x.pallet.id === chosenPallet.id);
                if (lot) lot.quantity -= chosenPallet.quantity;
              }
              if (tempo.get(p.id) !== null)
                tempo.set(p.id, (tempo.get(p.id) ?? 0) + quantity);
              arrived.set(p.id, (arrived.get(p.id) ?? 0) + quantity);
              suggestions.push({
                id: `ship:${day}:${p.id}`,
                kind: "delivery",
                date: day,
                arrivalDate: arrival,
                productId: p.id,
                quantity,
                allocations: [],
                truckId,
                pallets: chosen,
                slots: selection.slots,
                reason,
              });
            }
            tripDates.add(day);
          }
        }
      }
    }
    for (const p of products) {
      const before = tempo.get(p.id);
      const demand = weeklyDemand(p) / 7;
      const shortage =
        before === null ? null : Math.max(0, demand - (before ?? 0));
      const after =
        before === null ? null : Math.max(0, (before ?? 0) - demand);
      tempo.set(p.id, after);
      points.push({
        date: day,
        productId: p.id,
        brewery: stock(p.id),
        tempo: after,
        packed: packed.get(p.id) ?? 0,
        arrived: arrived.get(p.id) ?? 0,
        shortage,
      });
    }
  }
  for (const [id, ds] of tankDays)
    if (ds.size && (available.get(id) ?? 0) >= 20)
      warnings.add(
        `מיכל ${pool.find((t) => t.id === id)?.number ?? id}: נותרו ${Math.ceil(available.get(id) ?? 0)} ליטר; טרם נמצא שיבוץ לריקון, המיכל לא ישוחרר לבישול`,
      );
  return { points, suggestions, warnings: [...warnings], open };
}
/** Client validation is paired with role/revision protection in Firestore rules. */
export function validateDatedPlan(
  w: WeekPlan,
  settings: Settings,
  all: WeekPlan[],
  today: string,
): string | null {
  if (!Number.isInteger(w.maxRuns) || w.maxRuns < 0 || w.maxRuns > 5)
    return "מכסת האריזה חייבת להיות בין 0 ל־5";
  const days = new Map<string, { products: Partial<Record<"crates" | "kegs", string>>; quantities: Record<"crates" | "kegs", number> }>();
  const ids = new Set<string>();
  for (const r of w.packaging) {
    const p = settings.products.find((p) => p.id === r.productId);
    if (!p || !Number.isInteger(r.quantity) || r.quantity < 0)
      return "פריט או כמות אריזה לא תקינים";
    if (r.id && ids.has(r.id)) return "מזהה אריזה כפול";
    if (r.id) ids.add(r.id);
    if (!r.quantity) continue;
    if (r.date && (!parseDate(r.date) || weekStart(r.date) !== w.id))
      return "תאריך האריזה חייב להיות בתוך השבוע";
    // A final clearing run can be a partial pallet (e.g. 10 crates after
    // a 252-crate day). It must not be rejected by the old 84-crate step rule.
    if (!w.allowExceptions && p.type === "crates" &&
        r.quantity % 84 !== 0 && !r.emptyTank)
      return "יש לתכנן ארגזים במדרגות של 84, למעט אריזת ריקון אחרונה";
    if (!w.allowExceptions && r.date && dayOfWeek(r.date) > 4)
      return "אין אריזה רגילה בשישי או שבת";
    if (r.date) {
      const day = days.get(r.date) ?? {
        products: {} as Partial<Record<"crates" | "kegs", string>>,
        quantities: { crates: 0, kegs: 0 },
      };
      // Combining crates and kegs is allowed with confirmation in PlanningView,
      // but two different products of one type still need separate days.
      if (!w.allowExceptions && day.products[p.type] && day.products[p.type] !== p.id)
        return `לא ניתן לארוז שני פריטים שונים מסוג ${p.type === "crates" ? "ארגזים" : "חביות"} באותו יום`;
      const qty = day.quantities[p.type] + r.quantity;
      if (!w.allowExceptions && qty > packagingLimit(r.date, p.type))
        return `${r.date}: ${qty} ${p.type === "crates" ? "ארגזים" : "חביות"} חורגים מקיבולת ${packagingLimit(r.date, p.type)}`;
      day.products[p.type] = p.id;
      day.quantities[p.type] = qty;
      days.set(r.date, day);
    }
  }
  const undated = w.packaging
    .filter((r) => !r.date && r.quantity > 0)
    .reduce(
      (s, r) =>
        s +
        (settings.products.find((p) => p.id === r.productId)?.type === "crates"
          ? Math.ceil(r.quantity / 252)
          : 1),
      0,
    );
  if (!w.allowExceptions && days.size + undated > w.maxRuns)
    return "חריגה ממכסת ימי האריזה השבועית";
  for (const d of w.deliveries ?? []) {
    if (
      !settings.products.some((p) => p.id === d.productId) ||
      !Number.isInteger(d.quantity) ||
      d.quantity <= 0 ||
      !parseDate(d.dispatchDate) ||
      !parseDate(d.arrivalDate) ||
      weekStart(d.dispatchDate) !== w.id ||
      d.arrivalDate < d.dispatchDate
    )
      return "יש להשלים משלוח בכמות חיובית, תאריך יציאה בשבוע ותאריך קליטה שאינו מוקדם ממנו";
  }
  const truckError = validateTruckGroups(
    w.deliveries ?? [],
    settings.products,
    Infinity,
  );
  if (truckError) return truckError;
  const savedIds = new Set(
    all
      .filter((x) => x.id !== w.id)
      .flatMap((x) => x.deliveries ?? [])
      .flatMap((x) => x.pallets ?? [])
      .map((x) => x.id),
  );
  if (
    (w.deliveries ?? [])
      .flatMap((x) => x.pallets ?? [])
      .some((x) => savedIds.has(x.id))
  )
    return "משטח כבר משויך למשלוח בשבוע אחר";
  for (const b of w.brews) {
    if (!w.allowExceptions && (dayOfWeek(b.date) < 1 || dayOfWeek(b.date) > 3))
      return "בישול משובץ בימים שני–רביעי בלבד";
    if (
      !parseDate(b.date) ||
      weekStart(b.date) !== w.id ||
      !b.style ||
      !b.tankId ||
      !Number.isFinite(b.liters) ||
      b.liters <= 0
    )
      return "יש להשלים תאריך, סגנון, מיכל וכמות בישול";
    if (
      b.date >= today &&
      [
        ...all.filter((x) => x.id !== w.id).flatMap((x) => x.brews),
        ...w.brews.filter((x) => x.id !== b.id),
      ].some((x) => x.tankId === b.tankId && x.date >= today)
    )
      return "המיכל כבר משובץ לבישול עתידי";
  }
  if (!w.changeReason?.trim()) return "יש לבחור סיבה לשמירה או לשינוי התכנון";
  return null;
}
