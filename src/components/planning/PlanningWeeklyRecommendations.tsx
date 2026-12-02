import { materializeWeeklyBrewDraft, weeklyBrewDraftCapacity } from "../../SERVICES/planning/weeklyBrewDraftCapacity";
import BeerLoader from "../general/Loading";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Fermentor } from "../../App";
import { beerStyleClass, type Pallet } from "../../SERVICES/cooler/Pallettypes ";
import { calcTruckSlots, MAX_TRUCK_SLOTS } from "../../SERVICES/cooler/truckCapacity";
import { markPlanningPallets } from "../../SERVICES/planning/picking";
import { expiryIso, palletQuantity, hasMarkedPallets } from "../../SERVICES/planning/shipmentPicking";
import { shipmentDecisionPickOptions } from "../../SERVICES/planning/shipmentDecisionPicking";
import {
    addDays,
    emptyWeek,
    litersPerUnit,
    sameStyle,
    weeklyDemand,
    weekNumber,
    weekStart,
    type Actual,
    type DeliveryPlan,
    type Holiday,
    type Plan,
    type Product,
    type Settings,
    type Tank,
    type WeekPlan,
} from "../../SERVICES/planning/planningEngine";
import { futureTanks, forecastableProductionPlans, openRuns, shortDate, type ShipmentEvent } from "../../SERVICES/planning/dailyPlanner";
import { displayStyle, isCoreStyle, CORE_STYLES, formatPalletCount } from "../../SERVICES/planning/planningPresentation";
import { projectedPallets, truckPlanningGroupKey } from "../../SERVICES/planning/truckPlanner";
import { nominalPlanningUnits } from "../../SERVICES/planning/shipmentRecommendation";
import { groupPlannedShipments, matchActualShipments } from "../../SERVICES/planning/shipmentActuals";
import { replaceShipmentTrip } from "../../SERVICES/planning/shipmentEdit";
import { formatPlannedPackagingDay, weeklyShipmentPackagingRuns, weeklyShipmentPackagingUnits } from "../../SERVICES/planning/shipmentProvisionalPlanning";
import { buildWeeklyPlanningModel, forecastPackagingUnits, plannedPackagingCover } from "../../SERVICES/planning/weeklyPlanningModel";
import {
    brewLitersForSize,
    brewSizeLabel,
    type BrewSizeLabel,
} from "../../SERVICES/planning/productionCycle";
import TransientNumberInput from "../general/TransientNumberInput";

type Kind = "delivery" | "packaging" | "brew";
type BrewDraft = { id?: string; style: string; liters: number; allowUnavailable?: boolean };
type ManualPackDraft = { id: string; tankId: string; productId: string; quantity: number };
type ShipmentSelectionState = {
    selected: Pallet[];
    details: Array<{
        product: Product;
        itemType: Pallet["itemType"];
        requested: number;
        available: number;
        actualSelected: number;
        nominalCovered: number;
        missing: number;
        partialEquivalentGap: number;
    }>;
    slots: number;
    fefoScore: number;
    overage: number;
};

const fmt = (n: number) => Math.round(n).toLocaleString("he-IL");
const palletSize = (p: Product) => (p.type === "crates" ? 84 : 20);
const defaultWeek = (today: string) => addDays(weekStart(today), 7);
const coverLabel = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(1)} שב׳`;
const PARTIAL_CRATE_HINT_THRESHOLD = 60;
const MAX_MANUAL_CRATES = 252;
const BREW_SIZES: BrewSizeLabel[] = ["בודד", "כפול", "משולש"];

function palletLabel(quantity: number, p: Product) {
    return formatPalletCount(quantity / palletSize(p));
}

function unique(values: (string | number | null | undefined)[]) {
    return [...new Set(values.filter((v): v is string | number => v !== null && v !== undefined && String(v) !== ""))];
}

function coverageClass(value: number | null | undefined, target: number) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "";
    if (value < target * 0.65) return "is-critical";
    if (value < target) return "is-warning";
    return "is-ok";
}

function pruneShipmentStates(states: ShipmentSelectionState[]) {
    const deduped = new Map<string, ShipmentSelectionState>();
    for (const state of states) {
        const key = state.selected.map((p) => p.id).sort().join("|");
        const existing = deduped.get(key);
        if (!existing || state.fefoScore < existing.fefoScore || (state.fefoScore === existing.fefoScore && state.slots < existing.slots)) {
            deduped.set(key, state);
        }
    }
    const all = [...deduped.values()];
    const byFefo = [...all].sort((a, b) => a.fefoScore - b.fefoScore || a.overage - b.overage || a.slots - b.slots).slice(0, 260);
    const byCapacity = [...all].sort((a, b) => a.slots - b.slots || a.fefoScore - b.fefoScore || a.overage - b.overage).slice(0, 120);
    return [...new Map([...byFefo, ...byCapacity].map((state) => [state.selected.map((p) => p.id).sort().join("|"), state])).values()];
}

export default function PlanningWeeklyRecommendations({
    settings, plans, tanks, sources, pallets, actuals, shipments, holidays, today, disabled, saveWeek, onOpenCoolerMap: _onOpenCoolerMap, initialSelectedWeek,
}: {
    settings: Settings;
    plans: WeekPlan[];
    tanks: Tank[];
    sources: Fermentor[];
    pallets: Pallet[];
    actuals: Actual[];
    shipments: ShipmentEvent[];
    holidays: Holiday[];
    today: string;
    disabled: boolean;
    saveWeek: (week: WeekPlan) => Promise<void>;
    onOpenCoolerMap?: () => void;
    initialSelectedWeek?: string;
}) {
    const [week, setWeek] = useState(() => initialSelectedWeek ?? defaultWeek(today));
    useEffect(() => {
        if (initialSelectedWeek) setWeek(initialSelectedWeek);
    }, [initialSelectedWeek]);
    const [editing, setEditing] = useState<Kind | null>(null);
    const [shipDraft, setShipDraft] = useState<Record<string, number>>({});
    const [editingTruckId, setEditingTruckId] = useState<string | null>(null);
    const [approveOversizeTruck, setApproveOversizeTruck] = useState(false);
    const [packDraft, setPackDraft] = useState<Record<string, number>>({});
    const [manualPacks, setManualPacks] = useState<ManualPackDraft[]>([]);
    const [cancelledPackagingKeys, setCancelledPackagingKeys] = useState<Set<string>>(new Set());
    const [brewDraft, setBrewDraft] = useState<BrewDraft[]>([]);
    const [allowUnavailableBrewException, setAllowUnavailableBrewException] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [markFeedback, setMarkFeedback] = useState("");
    const [shipmentError, setShipmentError] = useState<{ productId: string; text: string } | null>(null);
    const markFeedbackRef = useRef<HTMLParagraphElement>(null);

    useEffect(() => {
        if (!markFeedback) return;
        markFeedbackRef.current?.focus({ preventScroll: true });
        markFeedbackRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, [markFeedback]);

    const current = plans.find((w) => w.id === week) ?? { ...emptyWeek(week), maxRuns: settings.preferredRuns };
    const model = useMemo(
        () => buildWeeklyPlanningModel({ settings, pallets, tanks, plans, actuals, sources, today, week, holidays, shipments }),
        [settings, pallets, tanks, plans, actuals, sources, today, week, holidays, shipments],
    );
    const products = settings.products.filter((p) =>
        (p.monthly > 0 && isCoreStyle(p.style)) || current.deliveries?.some((d) => d.productId === p.id && d.quantity > 0),
    );
    const product = (id: string) => settings.products.find((p) => p.id === id);
    const packagingTankPool = useMemo(
        () => futureTanks(tanks, forecastableProductionPlans(tanks, plans, today), settings),
        [tanks, plans, settings, today],
    );
    const packagingTankById = (id: string) => packagingTankPool.find((tank) => tank.id === id);

    const holidaysThisWeek = holidays.filter((h) => h.date >= week && h.date <= model.weekEnd);
    const shipmentRec = new Map(model.shipmentRecommendation.map((r) => [r.productId, r]));

    const currentPackagingBalances = useMemo(
        () => openRuns(plans, settings.products, actuals).filter((r) => r.week === week),
        [plans, settings.products, actuals, week],
    );
    const currentOpenPackaging = currentPackagingBalances.filter((r) => r.remaining > 0);
    const visiblePackagingRecommendations = model.packagingRecommendation.filter((rec) =>
        !currentOpenPackaging.some((saved) => saved.tankId === rec.tankId && saved.productId === rec.productId),
    );
    const allPackagingRecByProduct = new Map<string, number>();
    for (const r of model.packagingRecommendation) {
        allPackagingRecByProduct.set(r.productId, (allPackagingRecByProduct.get(r.productId) ?? 0) + r.quantity);
    }

    const shipmentGroups = groupPlannedShipments(current.deliveries ?? []);
    const shipmentMatches = matchActualShipments(current.deliveries ?? [], shipments, settings.products);
    const openShipmentGroups = shipmentGroups.filter((group) =>
        shipmentMatches.find((match) => match.planned.id === group.id)?.status === "pending"
    );
    const currentShipmentQty = (id: string, truckId?: string | null) => (current.deliveries ?? [])
        .filter((d) => d.productId === id && (!truckId || (d.truckId || `date:${d.dispatchDate}`) === truckId))
        .reduce((s, d) => s + d.quantity, 0);
    const matchesPackagingProduct = (run: Plan, p: Product) =>
        run.productId === p.id ||
        (!!run.nonInventoryStyle &&
            !!run.nonInventoryType &&
            sameStyle(run.nonInventoryStyle, p.style) &&
            run.nonInventoryType === p.type);
    const currentPackagingQty = (p: Product) => current.packaging
        .filter((r) => matchesPackagingProduct(r, p))
        .reduce((s, r) => s + r.quantity, 0);
    const currentPackagingRemainingQty = (p: Product) => {
        if (p.id.startsWith("noninventory-style:")) {
            // Non-inventory packaging is a tank-release decision and therefore
            // is intentionally absent from openRuns(), which tracks inventory SKUs.
            return current.packaging
                .filter((r) => matchesPackagingProduct(r, p))
                .reduce((s, r) => s + r.quantity, 0);
        }
        return currentOpenPackaging
            .filter((r) => r.productId === p.id)
            .reduce((s, r) => s + r.remaining, 0);
    };

    function openRunForSavedPlan(run: Plan) {
        return run.id
            ? currentPackagingBalances.find((r) => r.id === run.id)
            : currentPackagingBalances.find((r) => r.productId === run.productId && r.tankId === run.tankId);
    }

    function completedQty(run: Plan) {
        const open = openRunForSavedPlan(run);
        return Math.max(0, run.quantity - (open?.remaining ?? run.quantity));
    }

    function effectiveSavedRemaining(run: Plan, targetQuantity: number) {
        return Math.max(0, targetQuantity - completedQty(run));
    }

    function shipmentSlots(draft: Record<string, number>) {
        const manifest = settings.products.flatMap((p) =>
            projectedPallets(p, Math.max(0, draft[p.id] ?? 0), `weekly-edit:${week}:${p.id}`).map((x) => x.pallet),
        );
        if (!manifest.length) return 0;
        try { return calcTruckSlots(manifest); } catch { return Infinity; }
    }

    const shipmentDispatchDate = (productId: string) => {
        const active = groupPlannedShipments(current.deliveries ?? [])
            .find((group) => group.id === editingTruckId);
        if (active) return active.dispatchDate;
        return (current.deliveries ?? [])
            .filter((delivery) => delivery.productId === productId && delivery.quantity > 0)
            .map((delivery) => delivery.dispatchDate)
            .filter(Boolean)
            .sort()[0] ?? addDays(week, 1);
    };

    const sameWeekPackagingQty = (p: Product) =>
        weeklyShipmentPackagingUnits(currentOpenPackaging, week, p.id);
    const pendingPackagingSchedule = (p: Product) =>
        weeklyShipmentPackagingRuns(currentOpenPackaging, week, p.id).map((run) => {
            const tankNumber = tanks.find((tank) => tank.id === run.tankId)?.number ??
                sources.find((source) => source.id === run.tankId)?.tankNumber ??
                run.tankNumber;
            return {
                ...run,
                tankNumber,
                dayLabel: formatPlannedPackagingDay(run.date),
                afterTruck: !!run.date && run.date > shipmentDispatchDate(p.id),
            };
        });

    // Shipment planning is a weekly quantity decision. A Tuesday/Thursday
    // packaging plan can provisionally back that week's shipment even if the
    // default truck date is Monday. The physical audit remains date-sensitive.
    const packagingAfterPlannedDispatch = (p: Product) => currentOpenPackaging
        .filter((run) => run.productId === p.id && !!run.date &&
            run.date > shipmentDispatchDate(p.id) &&
            run.date >= week && run.date <= model.weekEnd);
    const shipmentDependsOnLaterPackaging = (p: Product, quantity: number) => {
        if (!quantity || !packagingAfterPlannedDispatch(p).length) return false;
        const before = currentOpenPackaging
            .filter((run) => run.productId === p.id && !!run.date &&
                run.date <= shipmentDispatchDate(p.id))
            .reduce((sum, run) => sum + run.remaining, 0);
        return quantity > safeShipmentQty(p) + before;
    };

    const safeShipmentQty = (p: Product) =>
        Math.max(0, model.weekStartRows.get(p.id)?.breweryUnits ?? 0);

    function maxShipmentQty(p: Product) {
        const committedToOtherTrips = (current.deliveries ?? [])
            .filter((delivery) =>
                delivery.productId === p.id &&
                (delivery.truckId || `date:${delivery.dispatchDate}`) !== editingTruckId
            )
            .reduce((sum, delivery) => sum + Math.max(0, Number(delivery.quantity) || 0), 0);
        const units = Math.max(0, safeShipmentQty(p) + sameWeekPackagingQty(p) - committedToOtherTrips);
        return units > 0 ? Math.ceil(units / palletSize(p)) * palletSize(p) : 0;
    }

    function hasPackagingSource(p: Product) {
        return packagingTankPool.some((tank) =>
            tank.ready <= model.weekEnd &&
            sameStyle(tank.style, p.style) &&
            (model.tankAvailableLiters.get(tank.id) ?? tank.liters) >= 20,
        );
    }

    function packagingSourceAvailabilityMessage(p: Product) {
        const matching = packagingTankPool.filter((tank) => sameStyle(tank.style, p.style));
        if (!matching.length) return `אין מיכל עם ${displayStyle(p.style)} בתמונת המלאי והתכנון.`;
        const matured = matching.filter((tank) => tank.ready <= model.weekEnd);
        if (!matured.length) {
            const first = [...matching].sort((a, b) => a.ready.localeCompare(b.ready))[0];
            return `מיכל ${first.number} עם ${displayStyle(p.style)} מזוהה, אבל המחזור צפוי להבשיל רק ב־${shortDate(first.ready)}.`;
        }
        // A physical batch can exist and be mature, yet its remaining beer
        // is reserved in another week or superseded by a new canonical cycle.
        // Do not tell the planner that no tank exists in this situation.
        const physical = matured.find((tank) => !tank.id.startsWith("planned:"));
        const tank = physical ?? matured[0];
        const available = model.tankAvailableLiters.get(tank.id) ?? tank.liters;
        return `מיכל ${tank.number} (${displayStyle(p.style)}, אצווה ${tank.batch}) מזוהה, אך זמינים לתכנון רק ${Math.round(available)} ל׳ בשבוע הזה. יש לבדוק שריוני אריזה ובישולים עוקבים של אותו מחזור.`;
    }

    function packagingDependencyQty(p: Product, qty: number) {
        const openingNominalCapacity = nominalPlanningUnits(p, safeShipmentQty(p));
        return Math.max(0, Math.min(qty - openingNominalCapacity, sameWeekPackagingQty(p)));
    }

    function expectedShipmentCover(p: Product) {
        return model.weekStartRows.get(p.id)?.tempoCover ?? null;
    }

    function shipmentCoverAfter(p: Product, nominalQty: number) {
        const state = model.weekStartRows.get(p.id);
        const demand = weeklyDemand(p);
        if (!state || state.tempoUnits === null || demand <= 0) return null;
        const physicallyExpected = Math.max(0, state.breweryUnits + sameWeekPackagingQty(p));
        const deliverable = Math.min(Math.max(0, nominalQty), physicallyExpected);
        return (state.tempoUnits + deliverable) / demand;
    }

    function draftShipmentCover(p: Product) {
        return shipmentCoverAfter(p, shipDraft[p.id] ?? 0);
    }

    function shipmentRecommendationCover(p: Product) {
        return shipmentCoverAfter(p, shipmentRec.get(p.id)?.quantity ?? 0);
    }

    function partialCrateHint(p: Product) {
        if (p.type !== "crates") return null;
        return pallets
            .filter((x) => x.zone === "cooler" && !x.markedForShipment && x.itemType === "crates" && sameStyle(x.beerStyle, p.style))
            .filter((x) => palletQuantity(x) > 0 && palletQuantity(x) < PARTIAL_CRATE_HINT_THRESHOLD)
            .sort((a, b) => palletQuantity(a) - palletQuantity(b))[0] ?? null;
    }

    function packagingRecommendationCover(p: Product) {
        const quantity = allPackagingRecByProduct.get(p.id) ?? 0;
        return quantity > 0 ? plannedPackagingCover(model.rows.afterShipment.get(p.id), quantity) : null;
    }

    function recommendationTankLabel(productId: string) {
        const values = unique(model.packagingRecommendation.filter((r) => r.productId === productId).map((r) => r.tankNumber));
        return values.length ? `מיכל ${values.join(", ")}` : "";
    }

    function decisionTankLabel(p: Product) {
        const values = unique(current.packaging.filter((r) => r.quantity > 0 && matchesPackagingProduct(r, p) &&
            (p.id.startsWith("noninventory-style:") || currentOpenPackaging.some((open) => open.id === r.id && open.productId === r.productId))).map((r) =>
            tanks.find((t) => t.id === r.tankId)?.number ?? r.tankNumber,
        ));
        return values.length ? `מיכל ${values.join(", ")}` : "";
    }

    const shipmentProducts = [...products].sort((a, b) =>
        (expectedShipmentCover(a) ?? Infinity) - (expectedShipmentCover(b) ?? Infinity),
    );
    const specialPackagingStyles = packagingTankPool
        .filter((tank) =>
            tank.ready <= model.weekEnd &&
            !isCoreStyle(tank.style) &&
            (model.tankAvailableLiters.get(tank.id) ?? tank.liters) >= 20
        )
        .map((tank) => tank.style);
    const specialPackagingProducts: Product[] = specialPackagingStyles
        .filter((style, index, all) => all.findIndex((known) => sameStyle(known, style)) === index)
        .flatMap((style) => {
            const configured = settings.products.filter((p) => sameStyle(p.style, style));
            if (configured.length) return configured;
            // Presentation-only row: special beer packaging is a tank-release
            // decision and does not require an inventory SKU.
            return [{
                id: `noninventory-style:${encodeURIComponent(style)}`,
                style,
                type: "crates" as const,
                sku: "",
                monthly: 0,
                tempo: null,
                tempoDate: today,
                leadDays: 21,
            }];
        });
    const corePackagingProducts = [...products].sort((a, b) =>
        (model.rows.afterShipment.get(a.id)?.totalCover ?? Infinity) -
        (model.rows.afterShipment.get(b.id)?.totalCover ?? Infinity)
    );
    const uniqueSpecialPackagingProducts = specialPackagingProducts.filter((p) =>
        !products.some((known) => known.id === p.id)
    );
    // Special beer is a tank-release decision, not an inventory-cover decision.
    // Keep it visually inside the actionable/low-cover section instead of
    // sorting its null cover to the bottom with unavailable high-cover SKUs.
    const specialInsertIndex = Math.min(3, corePackagingProducts.length);
    const packagingProducts = [
        ...corePackagingProducts.slice(0, specialInsertIndex),
        ...uniqueSpecialPackagingProducts,
        ...corePackagingProducts.slice(specialInsertIndex),
    ];

    function beginEdit(kind: Kind, truckId?: string) {
        setEditing(kind);
        setMessage("");
        setShipmentError(null);
        if (kind === "delivery") {
            const targetTruckId = truckId ?? openShipmentGroups[0]?.id ?? `truck:${week}:1`;
            setEditingTruckId(targetTruckId);
            const existingRow = (current.deliveries ?? []).find((d) =>
                (d.truckId || `date:${d.dispatchDate}`) === targetTruckId);
            setApproveOversizeTruck(!!existingRow &&
                (current.oversizeTruckApprovals ?? []).includes(truckPlanningGroupKey(existingRow)));
            setShipDraft(Object.fromEntries(products.map((p) => [p.id, currentShipmentQty(p.id, targetTruckId)])));
        } else if (kind === "packaging") {
            setPackDraft(Object.fromEntries(current.packaging.map((r) => [r.id ?? `${r.productId}:${r.tankId}`, r.quantity])));
            setManualPacks([]);
            setCancelledPackagingKeys(new Set());
        } else {
            setBrewDraft(current.brews.map((b) => ({ id: b.id, style: b.style, liters: b.liters })));
        }
    }

    function stepShipment(p: Product, delta: number) {
        setShipDraft((prev) => {
            const proposed = Math.max(0, (prev[p.id] ?? 0) + delta * palletSize(p));
            if (delta > 0 && proposed > maxShipmentQty(p)) {
                setShipmentError({ productId: p.id, text: `אין מלאי זמין או אריזה מתוכננת שיכולים לכסות כמות זו.` });
                return prev;
            }
            const next = { ...prev, [p.id]: proposed };
            const slots = shipmentSlots(next);
            setMessage(slots > MAX_TRUCK_SLOTS
                ? `נדרשים ${slots} מקומות במשאית (רגילה: ${MAX_TRUCK_SLOTS}). יש לאשר חריגת קיבולת בתכנון ולתאם רכב מתאים או חלוקת משלוח.`
                : "");
            setShipmentError(null);
            return next;
        });
    }

    async function saveShipment() {
        if (disabled || busy) return;
        const slots = shipmentSlots(shipDraft);
        if (!Number.isFinite(slots) || products.some((p) => (shipDraft[p.id] ?? 0) > maxShipmentQty(p))) {
            return setMessage("המלאי או תוכנית האריזה השתנו, או שאחד המשטחים גבוה מהמותר. יש לעדכן את החלטת המשלוח.");
        }
        if (slots > MAX_TRUCK_SLOTS && !approveOversizeTruck) {
            return setMessage(`משלוח של ${slots} מקומות דורש אישור חריגת קיבולת מפורש. יש לסמן את תיבת האישור להלן.`);
        }
        const packagingDependent = products.some((p) => packagingDependencyQty(p, shipDraft[p.id] ?? 0) > 0);
        setBusy(true);
        setMessage("");
        try {
            const deliveries = replaceShipmentTrip({
                deliveries: current.deliveries ?? [],
                truckId: editingTruckId ?? `truck:${week}:1`,
                defaultDate: addDays(week, 1),
                products, draft: shipDraft,
                createId: () => crypto.randomUUID(),
            });
            const oldTripKeys = new Set((current.deliveries ?? [])
                .filter((d) => (d.truckId || `date:${d.dispatchDate}`) === editingTruckId)
                .map(truckPlanningGroupKey));
            const retainedApprovals = (current.oversizeTruckApprovals ?? [])
                .filter((key) => !oldTripKeys.has(key));
            const editedTrip = deliveries.find((d) =>
                (d.truckId || `date:${d.dispatchDate}`) === (editingTruckId ?? `truck:${week}:1`));
            const approval = approveOversizeTruck && editedTrip
                ? truckPlanningGroupKey(editedTrip) : null;
            const oversizeTruckApprovals = [...new Set([
                ...retainedApprovals, ...(approval ? [approval] : []),
            ])];
            await saveWeek({ ...current, deliveries,
                oversizeTruckApprovals,
                deliveryDates: [...new Set(deliveries.map((delivery) => delivery.dispatchDate))].sort(),
                changeReason: "עדכון החלטת משלוח שבועית" });
            setEditing(null);
            setMessage(`${slots > MAX_TRUCK_SLOTS
                ? `אושרה חריגה תכנונית: ${slots} מקומות. חובה לתאם משאית מתאימה או לפצל לפני שילוח פיזי.`
                : approveOversizeTruck
                    ? "נשמר אישור חריגת קיבולת למשאית זו (גם אם המשטחים החלקיים יצריכו יותר מקומות מהתכנון הנומינלי)."
                    : slots > 0 && slots < MAX_TRUCK_SLOTS
                        ? `נשמר משלוח חלקי ${slots}/${MAX_TRUCK_SLOTS}.`
                        : "החלטת המשלוח נשמרה."}${packagingDependent ? " ⚠️ המשלוח מותנה בביצוע אריזה לפני מועד היציאה בפועל." : ""}`);
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת המשלוח נכשלה");
        } finally {
            setBusy(false);
        }
    }

    async function acceptShipmentRecommendation() {
        const date = addDays(week, 1);
        const deliveries: DeliveryPlan[] = products.flatMap((p) => {
            const quantity = shipmentRec.get(p.id)?.quantity ?? 0;
            return quantity ? [{ id: crypto.randomUUID(), productId: p.id, quantity, dispatchDate: date, arrivalDate: date, truckId: `truck:${week}`, pallets: [] }] : [];
        });
        setBusy(true);
        setMessage("");
        try {
            await saveWeek({ ...current, deliveries, oversizeTruckApprovals: [],
                deliveryDates: deliveries.length ? [date] : [], changeReason: "אישור המלצת משלוח שבועית" });
            setMessage(current.deliveries?.length ? "החלטת המשלוח הקיימת הוחלפה בהמלצה." : "המלצת המשלוח נשמרה כהחלטה חדשה.");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת המשלוח נכשלה");
        } finally {
            setBusy(false);
        }
    }

    // The user may already be working on next week's shipment while the
    // current week's persisted decision remains in history. Do not let that
    // older decision suppress the map-marking action for the selected week.
    const isNearShipmentWeek = week === weekStart(today) || week === addDays(weekStart(today), 7);
    const markingBlocked = hasMarkedPallets(pallets);
    const canOfferMapMarking = isNearShipmentWeek && openShipmentGroups.length > 0;
    const shipmentToMark = openShipmentGroups[0] ?? null;
    const shipmentToMarkNumber = shipmentToMark ? Math.max(1, shipmentGroups.findIndex((group) => group.id === shipmentToMark.id) + 1) : 1;

    async function markShipmentOnCoolerMap() {
        if (!canOfferMapMarking || disabled || busy) return;
        if (markingBlocked) {
            return setMarkFeedback("כבר יש משטחים מסומנים במפת המקרר. יש להשלים את המשלוח או לבטל את הסימון לפני סימון מתכנון.");
        }

        setBusy(true);
        setMarkFeedback("בודק התאמה של המשטחים להחלטת המשלוח…");
        try {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            if (!shipmentToMark) return setMarkFeedback("אין משלוח פתוח לסימון.");
            if (shipmentToMark.deliveries.some((d) => d.quantity > 0 && !product(d.productId))) {
                return setMarkFeedback("ההחלטה כוללת מק״ט לא מוכר. יש לתקן את ההחלטה לפני הסימון.");
            }

            const shipmentLines = products
                .map((product) => ({ product, requested: currentShipmentQty(product.id, shipmentToMark.id) }))
                .filter((line) => line.requested > 0)
                .map((line) => {
                    const candidates = pallets.filter((pallet) =>
                        pallet.zone === "cooler" && !pallet.markedForShipment &&
                        pallet.itemType === line.product.type &&
                        sameStyle(pallet.beerStyle, line.product.style) &&
                        (!!expiryIso(pallet.expiryDateStr) && expiryIso(pallet.expiryDateStr)! >= shipmentToMark.dispatchDate),
                    );
                    const available = candidates.reduce((sum, pallet) => sum + palletQuantity(pallet), 0);
                    const options = shipmentDecisionPickOptions(candidates, line.requested, palletSize(line.product));
                    return { ...line, candidates, available, options };
                });

            let states: ShipmentSelectionState[] = [{ selected: [], details: [], slots: 0, fefoScore: 0, overage: 0 }];
            for (const line of shipmentLines) {
                const nextStates: ShipmentSelectionState[] = [];
                for (const state of states) {
                    for (const option of line.options) {
                        const combined = [...state.selected, ...option.selected];
                        let slots: number;
                        try { slots = calcTruckSlots(combined); } catch { continue; }
                        if (slots > MAX_TRUCK_SLOTS) continue;
                        nextStates.push({
                            selected: combined,
                            details: [...state.details, {
                                product: line.product,
                                itemType: option.selected[0]?.itemType ?? line.product.type,
                                requested: line.requested,
                                available: line.available,
                                actualSelected: option.actualTotal,
                                nominalCovered: option.nominalCovered,
                                missing: option.missingNominal,
                                partialEquivalentGap: option.partialEquivalentGap,
                            }],
                            slots,
                            fefoScore: state.fefoScore + option.fefoScore,
                            overage: state.overage + option.overage,
                        });
                    }
                }
                states = pruneShipmentStates(nextStates);
                if (!states.length) {
                    return setMarkFeedback(`לא נמצאה קומבינציית משטחים פיזית שנכנסת ב־${MAX_TRUCK_SLOTS} מקומות במשאית.`);
                }
            }

            const best = [...states].sort((a, b) =>
                a.details.reduce((sum, d) => sum + d.missing, 0) - b.details.reduce((sum, d) => sum + d.missing, 0) ||
                a.fefoScore - b.fefoScore ||
                a.overage - b.overage ||
                a.slots - b.slots ||
                a.selected.length - b.selected.length,
            )[0];
            if (!best) return setMarkFeedback("לא נמצאה בחירה שמתאימה למגבלות המשאית.");

            const palletIds = [...new Set(best.selected.map((p) => p.id))];
            const missingNotes = best.details.filter((detail) => detail.missing > 0).map((detail) =>
                `${displayStyle(detail.product.style)} (${detail.itemType === "crates" ? "בקבוקים" : "חביות"}): חסר עוד ${fmt(detail.missing)} ${detail.itemType === "crates" ? "ארגזים" : "חביות"} מבחינת מקומות משטח.`,
            );
            const partialNotes = best.details.filter((detail) => detail.partialEquivalentGap > 0).map((detail) =>
                `${displayStyle(detail.product.style)} (${detail.itemType === "crates" ? "בקבוקים" : "חביות"}): משטח חלקי נספר כמקום משטח מלא; בפועל סומנו ${fmt(detail.actualSelected)} מתוך ${fmt(detail.nominalCovered)} ${detail.itemType === "crates" ? "ארגזים" : "חביות"} מתוכננים.`,
            );
            const smallPartialNotes = best.selected
                .filter((p) => p.itemType === "crates" && palletQuantity(p) < PARTIAL_CRATE_HINT_THRESHOLD)
                .map((p) => `${displayStyle(p.beerStyle)} (בקבוקים): סומן משטח חלקי של ${fmt(palletQuantity(p))} ארגזים — ייתכן שכדאי להחליף אותו ידנית במפת המקרר.`);

            if (best.selected.length) {
                setMarkFeedback("מסמן את המשטחים הזמינים במפת המקרר…");
                await markPlanningPallets(best.selected, shipmentToMark.dispatchDate);
            }
            const result = best.selected.length
                ? `סומנו ${formatPalletCount(palletIds.length)} זמינים למשלוח (${best.slots}/${MAX_TRUCK_SLOTS} מקומות במשאית).`
                : "אין כרגע משטחים מתאימים לסימון אוטומטי.";
            const notes = [...missingNotes, ...partialNotes, ...smallPartialNotes];
            setMarkFeedback(`${result}${notes.length ? ` ${notes.join(" · ")}` : ""}`);
        } catch (e) {
            setMarkFeedback(e instanceof Error ? e.message : "סימון המשטחים במפה נכשל");
        } finally {
            setBusy(false);
        }
    }

    function allDraftPackLines() {
        const lines: { tankId?: string; productId: string; quantity: number }[] = [];
        for (const r of current.packaging) {
            const key = r.id ?? `${r.productId}:${r.tankId}`;
            if (cancelledPackagingKeys.has(key)) continue;
            const quantity = effectiveSavedRemaining(r, Math.max(0, packDraft[key] ?? r.quantity));
            if (quantity) lines.push({ tankId: r.tankId, productId: r.productId, quantity });
        }
        for (const r of visiblePackagingRecommendations) {
            const quantity = Math.max(0, packDraft[`rec:${r.id}`] ?? 0);
            if (quantity) lines.push({ tankId: r.tankId, productId: r.productId, quantity });
        }
        for (const r of manualPacks) {
            if (r.tankId && r.productId && r.quantity > 0) lines.push(r);
        }
        return lines;
    }

    function changeSavedPackagingQuantity(run: Plan, key: string, requested: number) {
        setPackDraft((draft) => {
            const next = {
                ...draft,
                [key]: Math.max(completedQty(run), requested),
            };

            // A split tank has one final draining line (`emptyTank`). Treat that
            // line as the remainder. Editing an earlier line recalculates only
            // the final remainder. Editing the remainder itself stays manual.
            if (!run.tankId || run.emptyTank === true) return next;

            const remainderRun = current.packaging.find((candidate) => {
                if (candidate.tankId !== run.tankId || candidate.emptyTank !== true) return false;
                const candidateKey = candidate.id ?? `${candidate.productId}:${candidate.tankId}`;
                return candidateKey !== key && !cancelledPackagingKeys.has(candidateKey);
            });
            if (!remainderRun) return next;

            const remainderProduct = product(remainderRun.productId);
            if (!remainderProduct) return next;

            const base = model.tankAvailableLiters.get(run.tankId)
                ?? tanks.find((tank) => tank.id === run.tankId)?.liters
                ?? 0;

            let usedLiters = 0;
            for (const candidate of current.packaging) {
                if (candidate.tankId !== run.tankId || candidate === remainderRun) continue;
                const candidateKey = candidate.id ?? `${candidate.productId}:${candidate.tankId}`;
                if (cancelledPackagingKeys.has(candidateKey)) continue;
                const candidateProduct = product(candidate.productId);
                if (!candidateProduct) continue;
                const target = candidateKey === key
                    ? next[key]
                    : Math.max(0, next[candidateKey] ?? candidate.quantity);
                usedLiters += effectiveSavedRemaining(candidate, target) * litersPerUnit(candidateProduct);
            }

            for (const recommendation of visiblePackagingRecommendations) {
                if (recommendation.tankId !== run.tankId) continue;
                const quantity = Math.max(0, next[`rec:${recommendation.id}`] ?? 0);
                const recommendationProduct = product(recommendation.productId);
                if (recommendationProduct) usedLiters += quantity * litersPerUnit(recommendationProduct);
            }

            for (const manual of manualPacks) {
                if (manual.tankId !== run.tankId || !manual.productId || manual.quantity <= 0) continue;
                const manualProduct = product(manual.productId);
                if (manualProduct) usedLiters += manual.quantity * litersPerUnit(manualProduct);
            }

            const remainderLiters = Math.max(0, base - usedLiters);
            const calculated = Math.floor(remainderLiters / litersPerUnit(remainderProduct));
            const capped = remainderProduct.type === "crates"
                ? Math.min(MAX_MANUAL_CRATES, calculated)
                : calculated;
            const remainderKey = remainderRun.id ?? `${remainderRun.productId}:${remainderRun.tankId}`;
            next[remainderKey] = Math.max(completedQty(remainderRun), capped);
            return next;
        });
    }

    function draftPackagingCover(p: Product) {
        const planned = allDraftPackLines().filter((r) => r.productId === p.id).reduce((s, r) => s + r.quantity, 0);
        return plannedPackagingCover(model.rows.afterShipment.get(p.id), planned);
    }

    function recomputeEmptyTankFlags(lines: Plan[]) {
        const usedByCycle = new Map<string, number>();
        return lines.map((run) => {
            if (!run.tankId) return run;
            const p = product(run.productId);
            if (!p) return run;
            const cycleId = run.brewId ? `planned:${run.brewId}` : run.tankId;
            // The current canonical brew may already be physical, in which
            // case no virtual tank exists; use the live remaining balance.
            const base = model.tankAvailableLiters.get(cycleId)
                ?? model.tankAvailableLiters.get(run.tankId)
                ?? tanks.find((t) => t.id === run.tankId)?.liters ?? 0;
            const existing = current.packaging.find((saved) =>
                saved.id && run.id ? saved.id === run.id : saved.productId === run.productId && saved.tankId === run.tankId,
            );
            const futureQuantity = existing ? effectiveSavedRemaining(existing, run.quantity) : run.quantity;
            const usedBefore = usedByCycle.get(cycleId) ?? 0;
            const usedNow = futureQuantity * litersPerUnit(p);
            usedByCycle.set(cycleId, usedBefore + usedNow);
            return { ...run, emptyTank: base - usedBefore - usedNow < 20 };
        });
    }

    async function savePackaging() {
        setBusy(true);
        setMessage("");
        try {
            const packaging: Plan[] = current.packaging.flatMap((r) => {
                const key = r.id ?? `${r.productId}:${r.tankId}`;
                const completed = completedQty(r);
                if (cancelledPackagingKeys.has(key)) {
                    return completed > 0 ? [{ ...r, quantity: completed }] : [];
                }
                const quantity = Math.max(completed, packDraft[key] ?? r.quantity);
                return quantity > 0 ? [{ ...r, quantity }] : [];
            });

            for (const rec of visiblePackagingRecommendations) {
                const quantity = Math.max(0, packDraft[`rec:${rec.id}`] ?? 0);
                if (!quantity) continue;
                packaging.push({
                    id: rec.id,
                    productId: rec.productId,
                    quantity,
                    tankId: rec.tankId,
                    tankNumber: rec.tankNumber,
                    batchNumber: rec.brewId
                        ? plans.flatMap((week) => week.brews).find((brew) => brew.id === rec.brewId)?.batchNumber
                        : tanks.find((tank) => tank.id === rec.tankId)?.batch,
                    ...(rec.brewId ? { brewId: rec.brewId } : {}),
                    source: "recommendation",
                });
            }

            for (const manual of manualPacks) {
                if (!manual.tankId || !manual.productId || manual.quantity <= 0) continue;
                const cycle = packagingTankById(manual.tankId);
                if (!cycle) continue;
                const p = product(manual.productId)!;
                const brewId = cycle.id.startsWith("planned:") ? cycle.id.slice("planned:".length) : undefined;
                const plannedBrew = brewId ? plans.flatMap((plan) => plan.brews).find((brew) => brew.id === brewId) : undefined;
                const physicalTankId = plannedBrew?.tankId ?? cycle.id;
                const source = sources.find((item) => item.id === physicalTankId);
                const base = model.tankAvailableLiters.get(cycle.id) ?? cycle.liters;
                const used = packaging.filter((x) =>
                    brewId ? x.brewId === brewId : x.tankId === physicalTankId && !x.brewId
                ).reduce((sum, x) => {
                    const usedProduct = product(x.productId);
                    return sum + (usedProduct ? effectiveSavedRemaining(x, x.quantity) * litersPerUnit(usedProduct) : 0);
                }, 0);
                const maxByTank = Math.floor(Math.max(0, base - used) / litersPerUnit(p));
                const maxAllowed = p.type === "crates" ? Math.min(MAX_MANUAL_CRATES, maxByTank) : maxByTank;
                const quantity = Math.min(manual.quantity, maxAllowed);
                if (!quantity) continue;
                packaging.push({
                    id: manual.id,
                    productId: p.id,
                    quantity,
                    tankId: physicalTankId,
                    tankNumber: String(source?.tankNumber ?? cycle.number),
                    batchNumber: plannedBrew?.batchNumber ?? cycle.batch,
                    ...(brewId ? { brewId } : {}),
                    source: "manual",
                });
            }

            await saveWeek({ ...current, packaging: recomputeEmptyTankFlags(packaging), changeReason: "עדכון החלטת אריזה שבועית" });
            setEditing(null);
            setManualPacks([]);
            setCancelledPackagingKeys(new Set());
            setMessage("החלטת האריזה נשמרה.");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת האריזה נכשלה");
        } finally {
            setBusy(false);
        }
    }

    async function acceptPackagingRecommendation() {
        const additions: Plan[] = visiblePackagingRecommendations.map((r) => ({
            id: r.id,
            productId: r.productId,
            quantity: r.quantity,
            tankId: r.tankId,
            tankNumber: r.tankNumber,
            batchNumber: r.brewId
                ? plans.flatMap((week) => week.brews).find((brew) => brew.id === r.brewId)?.batchNumber
                : tanks.find((tank) => tank.id === r.tankId)?.batch,
            ...(r.brewId ? { brewId: r.brewId } : {}),
            source: "recommendation",
        }));
        if (!additions.length) return;
        setBusy(true);
        setMessage("");
        try {
            const packaging = current.packaging.length ? [...current.packaging, ...additions] : additions;
            await saveWeek({
                ...current,
                packaging: recomputeEmptyTankFlags(packaging),
                changeReason: current.packaging.length ? "הוספת המלצות אריזה חסרות" : "אישור המלצת אריזה שבועית",
            });
            setMessage(current.packaging.length ? "המלצות האריזה החסרות נוספו להחלטה הקיימת." : "המלצת האריזה נשמרה כהחלטה חדשה.");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת האריזה נכשלה");
        } finally {
            setBusy(false);
        }
    }

    async function saveBrews() {
        setBusy(true);
        setMessage("");
        try {
            const brews = materializeWeeklyBrewDraft(
                current.brews, brewDraft, week, () => crypto.randomUUID(),
            );
            await saveWeek({ ...current, brews, changeReason: "עדכון החלטת בישול שבועית" });
            setEditing(null);
            setMessage(brews.length > draftCapacity.total || brewDraftExceedsSizeCapacity(brewDraft)
                ? "החלטת הבישול נשמרה, אך לפחות אחד מסוגי הבישול אינו תואם לקיבולת המיכלים הצפויה השבוע."
                : "החלטת הבישול נשמרה.");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת הבישול נכשלה");
        } finally {
            setBusy(false);
        }
    }

    function visibleBrewRecommendations() {
        const usedBySize = new Map<BrewSizeLabel, number>();
        for (const brew of current.brews) {
            const size = brewSizeLabel(brew.liters);
            usedBySize.set(size, (usedBySize.get(size) ?? 0) + 1);
        }
        return model.brewRecommendations.filter((recommendation) => {
            const size = recommendation.sizeLabel;
            const used = usedBySize.get(size) ?? 0;
            if (used >= brewSizeCapacity(size)) return false;
            usedBySize.set(size, used + 1);
            return true;
        });
    }

    async function acceptBrewRecommendations() {
        const recommendations = visibleBrewRecommendations();
        if (!recommendations.length) return;
        const additions = recommendations.map((b) => ({
            id: crypto.randomUUID(), style: b.style, liters: b.liters, tankId: "", date: addDays(week, 1),
        }));
        setBusy(true);
        setMessage("");
        try {
            await saveWeek({ ...current, brews: [...current.brews, ...additions], changeReason: "הוספת המלצות בישול שבועיות" });
            setMessage(current.brews.length ? "המלצות הבישול נוספו להחלטות הקיימות." : "המלצות הבישול נשמרו כהחלטות חדשות. את המיכלים והימים תשבץ בלוח העבודה.");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : "שמירת הבישולים נכשלה");
        } finally {
            setBusy(false);
        }
    }

    // brewTankOptions contains only still-free tanks, while brewDraft starts
    // with already committed brews. Count both pools before limiting additions.
    const draftCapacity = weeklyBrewDraftCapacity(
        current.brews.map((brew) => brewSizeLabel(brew.liters)),
        model.brewTankOptions.map((option) => option.sizeLabel),
    );
    function brewSizeCapacity(size: BrewSizeLabel) {
        return draftCapacity.bySize(size);
    }

    function brewSizeCount(rows: BrewDraft[], size: BrewSizeLabel, excludeIndex = -1) {
        return rows.filter((row, index) => index !== excludeIndex && brewSizeLabel(row.liters) === size).length;
    }

    function canUseBrewSize(rows: BrewDraft[], size: BrewSizeLabel, excludeIndex = -1) {
        if (allowUnavailableBrewException) return true;
        return brewSizeCount(rows, size, excludeIndex) < brewSizeCapacity(size);
    }

    function brewDraftExceedsSizeCapacity(rows: BrewDraft[]) {
        return BREW_SIZES.some((size) => brewSizeCount(rows, size) > brewSizeCapacity(size));
    }

    function addBrew() {
        setBrewDraft((rows) => {
            const recommendations = visibleBrewRecommendations();
            const recommendation = recommendations[rows.length];
            const recommendedSize = recommendation?.sizeLabel;
            const size = recommendedSize && canUseBrewSize(rows, recommendedSize)
                ? recommendedSize
                : BREW_SIZES.find((candidate) => canUseBrewSize(rows, candidate)) ?? recommendedSize ?? "כפול";
            const style = recommendation?.style ?? CORE_STYLES[0];
            return [...rows, { style, liters: brewLitersForSize(style, size), ...(allowUnavailableBrewException ? { allowUnavailable: true } : {}) }];
        });
        // An unavailable-tank override is intentionally one-shot: every extra
        // brew beyond the available tank pool requires a fresh explicit approval.
        if (allowUnavailableBrewException) setAllowUnavailableBrewException(false);
    }

    useEffect(() => {
        const approveOverflowAdd = () => {
            setAllowUnavailableBrewException(true);
            setBrewDraft((rows) => {
                const recommendations = visibleBrewRecommendations();
                const recommendation = recommendations[rows.length];
                const recommendedSize = recommendation?.sizeLabel;
                const size = recommendedSize ?? BREW_SIZES.find((candidate) => brewSizeCapacity(candidate) > 0) ?? "כפול";
                const style = recommendation?.style ?? CORE_STYLES[0];
                return [...rows, { style, liters: brewLitersForSize(style, size), allowUnavailable: true }];
            });
            setAllowUnavailableBrewException(false);
        };
        window.addEventListener("bp-approve-brew-overflow", approveOverflowAdd);
        return () => window.removeEventListener("bp-approve-brew-overflow", approveOverflowAdd);
    });

    function changeBrewStyle(index: number, style: string) {
        setBrewDraft((rows) => rows.map((row, i) => i === index
            ? { ...row, style, liters: brewLitersForSize(style, brewSizeLabel(row.liters)) }
            : row));
    }

    function changeBrewSize(index: number, size: BrewSizeLabel) {
        setBrewDraft((rows) => {
            if (!rows[index]?.allowUnavailable && !canUseBrewSize(rows, size, index)) return rows;
            return rows.map((row, i) => i === index
                ? { ...row, liters: brewLitersForSize(row.style, size) }
                : row);
        });
    }

    function pushBrewRecommendationsToDraft() {
        const recommendations = visibleBrewRecommendations();
        if (!recommendations.length) return;
        setEditing("brew");
        setBrewDraft([
            ...current.brews.map((b) => ({ id: b.id, style: b.style, liters: b.liters })),
            ...recommendations.map((b) => ({ style: b.style, liters: b.liters })),
        ]);
    }

    function styleCover(style: string) {
        const values = [...model.rows.afterPackaging.values()]
            .filter((r) => sameStyle(r.product.style, style))
            .map((r) => r.totalCover)
            .filter((v): v is number => v !== null);
        return values.length ? Math.min(...values) : null;
    }

    const usedShipSlots = shipmentSlots(editing === "delivery"
        ? shipDraft
        : Object.fromEntries(products.map((p) => [p.id, currentShipmentQty(p.id)])));
    const packagingDependentLines = products
        .map((p) => ({ p, quantity: editing === "delivery" ? shipDraft[p.id] ?? 0 : currentShipmentQty(p.id) }))
        .map((x) => ({ ...x, dependency: packagingDependencyQty(x.p, x.quantity),
            schedule: pendingPackagingSchedule(x.p) }))
        .filter((x) => x.dependency > 0);
    const selectedWeekText = `שבוע ${weekNumber(week)} · ${shortDate(week)}–${shortDate(model.weekEnd)}`;
    const packagingDecisionCount = currentOpenPackaging.length + current.packaging.filter((run) => !!run.nonInventoryStyle && !!run.nonInventoryType && run.quantity > 0).length;
    const packagingRecommendationCount = model.packagingRecommendation.length;
    const plannedBrewRows = editing === "brew"
        ? brewDraft
        : current.brews.map((b) => ({ style: b.style, liters: b.liters }));
    const plannedBrewCount = plannedBrewRows.length;
    // Capacity is enforced by the canonical assignment editor/save validation.
    // Comparing a draft count/size distribution with all tanks visible in the
    // week is a second, lossy source of truth and produced false warnings.
    const brewCapacityWarning = false;

    return <section className="bp-weekly-planner">
        {busy && <BeerLoader overlay message="מעדכן את התכנון…" />}
        <div className="bp-week-picker">
            {Array.from({ length: 8 }, (_, i) => addDays(weekStart(today), i * 7)).map((w) =>
                <button key={w} aria-pressed={w === week} disabled={busy} onClick={() => {
                    setWeek(w);
                    setEditing(null);
                    setMessage("");
                    setMarkFeedback("");
                    setCancelledPackagingKeys(new Set());
                }}>שבוע {weekNumber(w)}<small>{shortDate(w)}</small></button>)}
        </div>
        <div className="bp-week-sticky">
            <b>{selectedWeekText}</b>
            <small>{editing ? `עורך: ${editing === "delivery" ? "משלוח" : editing === "packaging" ? "אריזה" : "בישול"}` : "תכנון שבועי"}</small>
        </div>
        {holidaysThisWeek.length > 0 && <div className="bp-week-events"><b>חגים ואירועים השבוע</b>{holidaysThisWeek.map((h) => <span key={`${h.date}:${h.title}`}>{shortDate(h.date)} · {h.title}</span>)}</div>}
        {message && <p role="status" className="bp-week-message">{message}</p>}

        <div className="bp-week-recommendations">
            <article className="bp-week-rec-card bp-week-shipment-card">
                <header>
                    <div><small>1 · משלוח · {selectedWeekText}</small><h3>מה לשלוח השבוע</h3></div>
                    <b>משלוח: {Number.isFinite(usedShipSlots) ? usedShipSlots : 0}/{MAX_TRUCK_SLOTS} מקומות</b>
                </header>
                {(current.deliveries ?? []).some((delivery) =>
                    (current.oversizeTruckApprovals ?? []).includes(truckPlanningGroupKey(delivery))) &&
                    <div className="bp-same-week-warning" role="status">
                        <b>⚠️ נשמר אישור חריגת קיבולת למשאית מתוכננת בשבוע הזה.</b>
                        <small>זהו אישור תכנוני בלבד. לפני יציאה פיזית יש להתאים את הרכב או לפצל את המשלוח.</small>
                    </div>}
                <p className="bp-rec-principle">
                    ● המק"טים ממוינים לפי הכיסוי הנמוך ביותר.<br />
                    ● משטח חלקי יכול לייצג מקום משטח מלא כשאין מספיק מלאי למשטח מלא; הכמות הפיזית נשמרת במפת המקרר.
                </p>
                <div className="bp-saved-summary">
                    <b>משלוח{editing === "delivery" ? " בעריכה" : ""}: {Number.isFinite(usedShipSlots) ? usedShipSlots : 0}/{MAX_TRUCK_SLOTS} מקומות בשימוש</b>
                    {" · "}נותרו {Number.isFinite(usedShipSlots) ? Math.max(0, MAX_TRUCK_SLOTS - Number(usedShipSlots)) : 0}
                </div>
                {packagingDependentLines.length > 0 && <div className="bp-same-week-warning" role="alert">
                    <b>⚠️ משלוח מתוכנן על בסיס אריזה שטרם בוצעה</b><span>חובה להשלים את האריזה לפני היציאה. אם האריזה מתוכננת לאחר יום יציאת המשאית, יש להקדים את האריזה או לדחות את היציאה. תכנון אינו אישור להעמסה.</span>
                    {packagingDependentLines.map(({ p, dependency, schedule }) =>
                        <div key={p.id}>
                            <small><b>{displayStyle(p.style)}</b> · {palletLabel(dependency, p)} תלויים באריזה השבוע:</small>
                            {schedule.map((run) =>
                                <small key={run.key}>מיכל {String(run.tankNumber ?? "לא ידוע")} · {fmt(run.remaining)} {p.type === "crates" ? "ארגזים" : "חביות"} · {run.dayLabel}
                                    {run.afterTruck ? ` ⚠️ אחרי יציאת המשאית המתוכננת (${shortDate(shipmentDispatchDate(p.id))})` : ""}</small>)}
                        </div>)}
                </div>}
                <div className="bp-actions">
                    {editing === "delivery" ? <>
                        <button disabled={busy} onClick={saveShipment}>שמירת המשלוח</button>
                        <button onClick={() => setEditing(null)}>ביטול</button>
                    </> : <>
                        <button className={(current.deliveries ?? []).length ? "bp-action-warning" : ""} disabled={disabled || busy || !model.shipmentCanFillTruck} onClick={acceptShipmentRecommendation}>
                            {(current.deliveries ?? []).length ? "מחק נתונים ואשר המלצה" : "צור משלוח מההמלצה"}
                        </button>
                        {openShipmentGroups.map((group, groupIndex) => <button key={group.id} disabled={disabled || busy} onClick={() => beginEdit("delivery", group.id)}>עריכת משלוח {groupIndex + 1}</button>)}
                        <button disabled={disabled || busy} onClick={() => beginEdit("delivery", `truck:${week}:${shipmentGroups.length + 1}`)}>+ משלוח נוסף</button>
                    </>}
                </div>

                {editing === "delivery" && <div className="bp-same-week-warning" role="group" aria-label="אישור חריגת קיבולת משאית">
                    <label><input type="checkbox" checked={approveOversizeTruck}
                        onChange={(event) => setApproveOversizeTruck(event.target.checked)} />
                        אני מאשר חריגת קיבולת בתכנון המשלוח הזה בלבד (מעל {MAX_TRUCK_SLOTS} מקומות)
                    </label>
                    <small>אישור זה אינו מתיר שילוח פיזי במשאית רגילה העולה על {MAX_TRUCK_SLOTS} מקומות. יש לתאם רכב מתאים או לפצל את המטען.</small>
                </div>}
                {!model.shipmentCanFillTruck && model.shipmentSlots > 0 &&
                    <p className="bp-alert">אין כרגע מספיק מלאי צפוי כדי להרכיב משאית מלאה. אפשר לשמור משלוח חלקי ידנית.</p>}

                {canOfferMapMarking && <div className="bp-map-marking">
                    <button type="button" disabled={disabled || busy || markingBlocked || editing === "delivery"} onClick={markShipmentOnCoolerMap}>{shipmentGroups.length > 1 ? `סמן משלוח ${shipmentToMarkNumber} במפת המקרר` : "סמן את המשלוח במפת המקרר"}</button>
                    {markFeedback && <p ref={markFeedbackRef} tabIndex={-1} role="status" aria-live="polite" className="bp-shipment-feedback">{markFeedback}</p>}
                    {markingBlocked && <p role="status">כבר יש משטחים מסומנים במפת המקרר. יש להשלים את המשלוח או לבטל את הסימון לפני סימון מתכנון.</p>}
                </div>}

                <div className="bp-shipment-plan-table">
                    <div className="bp-shipment-plan-head"><span>מק"ט</span><span>כיסוי צפוי בטמפו</span><span>המלצת מערכת</span><span>החלטה לביצוע</span></div>
                    {shipmentProducts.map((p) => {
                        const rec = shipmentRec.get(p.id);
                        const projected = model.weekStartRows.get(p.id);
                        const decided = currentShipmentQty(p.id);
                        const draftQty = editing === "delivery" ? shipDraft[p.id] ?? 0 : decided;
                        const expectedCover = projected?.tempoCover ?? null;
                        const shownAfter = editing === "delivery" ? draftShipmentCover(p) : shipmentCoverAfter(p, decided);
                        const recAfter = shipmentRecommendationCover(p);
                        const dependency = packagingDependencyQty(p, draftQty);
                        const decidedSlots = shipmentSlots({ [p.id]: draftQty });
                        const decidedSlotsLabel = Number.isFinite(decidedSlots) ? `${decidedSlots} מקומות` : "חורג ממגבלת הגובה";
                        const partial = draftQty > 0 ? partialCrateHint(p) : null;
                        const unavailable = maxShipmentQty(p) <= 0 && decided <= 0;
                        const undatedPackaging = currentOpenPackaging.some((run) =>
                            run.productId === p.id && !run.date && run.remaining > 0);
                        const laterPackaging = shipmentDependsOnLaterPackaging(p, draftQty);
                        const laterPackagingDates = [...new Set(packagingAfterPlannedDispatch(p)
                            .map((run) => run.date!).filter(Boolean))].sort().map(formatPlannedPackagingDay).join(", ");
                        const schedule = pendingPackagingSchedule(p);
                        return <div className={`bp-shipment-plan-row ${coverageClass(expectedCover, settings.targetWeeks)} ${unavailable ? "is-unavailable" : ""}`} key={p.id}>
                            <span className={`bp-week-sku ${beerStyleClass(p.style).className}`}><b>{displayStyle(p.style)}</b><small>{p.id.startsWith("noninventory-style:") ? "אריזה מיוחדת" : p.type === "crates" ? "ארגזים" : "חביות"}</small></span>
                            <span>{coverLabel(expectedCover)}</span>
                            <span>
                                {rec ? formatPalletCount(rec.pallets) : "—"}
                                {rec && <small>{rec.slots} מקומות</small>}
                                {rec && <small>יגדיל כיסוי ל־{coverLabel(recAfter)}</small>}
                                {unavailable && <small className="bp-risk-text">אין מלאי זמין או אריזה מתוכננת לפריט זה בשבוע הנבחר.</small>}
                                {schedule.length > 0 && <small>אריזות מתוכננות: {schedule.map((run) =>
                                    `${run.dayLabel} · מיכל ${String(run.tankNumber ?? "לא ידוע")} · ${fmt(run.remaining)} ${p.type === "crates" ? "ארגזים" : "חביות"}`).join("; ")}</small>}
                                {undatedPackaging && <small className="bp-risk-text">⚠️ אריזה מתוכננת ללא תאריך: חובה לשבץ ולהשלים לפני המשלוח.</small>}
                                {laterPackaging && <small className="bp-risk-text" role="alert">⚠️ אריזה ב־{laterPackagingDates}, אחרי יום היציאה המתוכנן ({shortDate(shipmentDispatchDate(p.id))}). יש להקדים אריזה או לדחות את היציאה.</small>}
                            </span>
                            <span>{editing === "delivery" ?
                                <div className="bp-stepper">
                                    <button onClick={() => stepShipment(p, -1)}>−</button>
                                    <b>{Math.round((shipDraft[p.id] ?? 0) / palletSize(p))}</b>
                                    <button disabled={unavailable} onClick={() => stepShipment(p, 1)}>+</button>
                                    {!unavailable && <small>{decidedSlotsLabel}</small>}
                                    {(shipDraft[p.id] ?? 0) > 0 && <small>יגדיל כיסוי ל־{coverLabel(shownAfter)}</small>}
                                    {shipmentError?.productId === p.id && <small role="alert" className="bp-risk-text">{shipmentError.text}</small>}
                                    {dependency > 0 && <small className="bp-risk-text">⚠️ {palletLabel(dependency, p)} מאריזה השבוע</small>}
                                    {partial && <small className="bp-partial-pallet-hint">⚠️ קיים משטח חלקי של {fmt(palletQuantity(partial))} ארגזים; ייתכן שכדאי להחליף ידנית במפה.</small>}
                                </div>
                                : <>
                                    {decided > 0 ? palletLabel(decided, p) : "—"}
                                    {decided > 0 && <small>{decidedSlotsLabel}</small>}
                                    {decided > 0 && <small>יגדיל כיסוי ל־{coverLabel(shownAfter)}</small>}
                                    {dependency > 0 && <small className="bp-risk-text">⚠️ {palletLabel(dependency, p)} מאריזה השבוע</small>}
                                    {partial && <small className="bp-partial-pallet-hint">⚠️ קיים משטח חלקי של {fmt(palletQuantity(partial))} ארגזים; ייתכן שכדאי להחליף אותו ידנית במפה.</small>}
                                </>}
                            </span>
                        </div>;
                    })}
                </div>
            </article>

            <article className="bp-week-rec-card bp-week-packaging-card">
                <header>
                    <div><small>2 · אריזה · {selectedWeekText}</small><h3>מה לארוז השבוע</h3></div>
                    <b>{packagingDecisionCount ? `${packagingDecisionCount} אריזות` : `${packagingRecommendationCount} אריזות מומלצות`}</b>
                </header>
                <p className="bp-rec-principle">
                    ● המק"טים ממוינים לפי הכיסוי הנמוך ביותר.<br />
                    ● ברירת המחדל היא עד 252 ארגזים בביקבוק וריקון מיכל בחביות.
                </p>
                <div className="bp-actions">
                    {editing === "packaging" ? <>
                        <button disabled={busy} onClick={savePackaging}>שמור שינויים</button>
                        {canOfferMapMarking && (
                            <button
                                type="button"
                                disabled={disabled || busy || markingBlocked}
                                onClick={markShipmentOnCoolerMap}
                            >
                                סמן את המשלוח במפת המקרר
                            </button>
                        )}
                        <button onClick={() => { setEditing(null); setManualPacks([]); setCancelledPackagingKeys(new Set()); }}>ביטול עריכה</button>
                    </> : <>
                        <button disabled={disabled || busy || !visiblePackagingRecommendations.length} onClick={acceptPackagingRecommendation}>
                            {current.packaging.length ? "הוסף אריזות מהמלצה לביצוע" : "צור אריזות מההמלצה"}
                        </button>
                        <button disabled={disabled || busy} onClick={() => beginEdit("packaging")}>עריכת האריזות</button>
                    </>}
                </div>

                {editing === "packaging" && <div className="bp-decided-list">
                    <b>החלטות קיימות</b>
                    {current.packaging.some((r) => !cancelledPackagingKeys.has(r.id ?? `${r.productId}:${r.tankId}`))
                        ? current.packaging.map((r) => {
                            const p = product(r.productId);
                            const key = r.id ?? `${r.productId}:${r.tankId}`;
                            if (cancelledPackagingKeys.has(key)) return null;
                            const value = packDraft[key] ?? r.quantity;
                            const completed = completedQty(r);
                            return <div className="bp-rec-line is-decided" key={key}>
                                <span><b>{p ? displayStyle(p.style) : r.productId}</b> · {p?.type === "crates" ? "ארגזים" : p?.type === "kegs" ? "חביות" : ""} · מיכל {tanks.find((t) => t.id === r.tankId)?.number ?? r.tankNumber ?? "—"}{r.emptyTank === true && <small> · יתרת המיכל</small>}{completed > 0 && <small> · {fmt(completed)} כבר בוצעו</small>}</span>
                                <TransientNumberInput min={completed} value={value} onNumberChange={(next) => changeSavedPackagingQuantity(r, key, next)} />
                                <button type="button" onClick={() => setCancelledPackagingKeys((currentKeys) => new Set([...currentKeys, key]))}>בטל אריזה</button>
                            </div>;
                        })
                        : <small>אין החלטות אריזה פתוחות.</small>}

                    <b>המלצות זמינות</b>
                    {visiblePackagingRecommendations.length ? visiblePackagingRecommendations.map((r) => {
                        const p = product(r.productId)!;
                        const key = `rec:${r.id}`;
                        const value = packDraft[key] ?? 0;
                        return <div className="bp-rec-line" key={r.id}>
                            <span><b>{displayStyle(p.style)} · {p.type === "crates" ? "ארגזים" : "חביות"}</b> · מיכל {r.tankNumber}</span>
                            <TransientNumberInput min="0" value={value} onNumberChange={(next) => setPackDraft((d) => ({ ...d, [key]: Math.max(0, next) }))} />
                            <button onClick={() => setPackDraft((d) => ({ ...d, [key]: value ? 0 : r.quantity }))}>{value ? "בטל" : `הוסף ${fmt(r.quantity)}`}</button>
                        </div>;
                    }) : <small>אין המלצות נוספות מעבר להחלטות שכבר נקבעו.</small>}

                </div>}

                <div className="bp-shipment-plan-table">
                    <div className="bp-shipment-plan-head"><span>מק"ט</span><span>כיסוי כולל</span><span>המלצת מערכת</span><span>החלטה לביצוע</span></div>
                    {packagingProducts.map((p) => {
                        const before = model.rows.afterShipment.get(p.id);
                        const after = model.rows.afterPackaging.get(p.id);
                        const rec = allPackagingRecByProduct.get(p.id) ?? 0;
                        const decided = currentPackagingQty(p);
                        const remaining = currentPackagingRemainingQty(p);
                        const completed = Math.max(0, decided - remaining);
                        const shownAfter = editing === "packaging"
                            ? draftPackagingCover(p)
                            : plannedPackagingCover(before, remaining);
                        // Actual cycle allocation may be smaller than the planned
                        // quantity. Report that operational discrepancy instead
                        // of making the two coverage columns silently disagree.
                        const allocated = forecastPackagingUnits(before, after);
                        const needsReschedule = currentOpenPackaging.some((run) => run.productId === p.id &&
                            (!run.date || run.date < today));
                        const allocationGap = editing !== "packaging" && remaining > 0 &&
                            allocated !== null && allocated + 0.05 < remaining;
                        const recTank = recommendationTankLabel(p.id);
                        const decisionTank = decisionTankLabel(p);
                        const recAfter = packagingRecommendationCover(p);
                        const tone = coverageClass(before?.totalCover, settings.totalTargetWeeks ?? settings.targetWeeks);
                        const unavailable = rec <= 0 && remaining <= 0 && !hasPackagingSource(p);
                        return <div className={`bp-shipment-plan-row ${tone} ${remaining > 0 ? "is-decided" : ""} ${unavailable ? "is-unavailable" : ""}`} key={p.id}>
                            <span className={`bp-week-sku ${beerStyleClass(p.style).className}`}><b>{displayStyle(p.style)}</b><small>{p.type === "crates" ? "ארגזים" : "חביות"}</small></span>
                            <span>{isCoreStyle(p.style) ? coverLabel(before?.totalCover ?? null) : "ללא יעד מלאי מוגדר"}</span>
                            <span>
                                {rec > 0 ? `${fmt(rec)} ${p.type === "crates" ? "ארגזים" : "חביות"}` : "—"}
                                {recTank && <small>{recTank}</small>}
                                {rec > 0 && <small>יגדיל כיסוי ל־{coverLabel(recAfter)}</small>}
                                {unavailable && <small className="bp-risk-text">{packagingSourceAvailabilityMessage(p)}</small>}
                            </span>
                            <span>
                                {remaining > 0 ? <>{fmt(remaining)} {p.type === "crates" ? "ארגזים" : "חביות"}</> : "—"}
                                {decisionTank && <small>{decisionTank}</small>}
                                {remaining > 0 && <small>יגדיל כיסוי ל־{coverLabel(shownAfter)} לפי הכמות המתוכננת</small>}
                                {needsReschedule && <small>תחזית מותנית בשיבוץ יתרת האריזה ביום פנוי; אין כאן דיווח ביצוע.</small>}
                                {allocationGap && <small className="bp-risk-text" role="status">⚠️ תחזית הביצוע מקצה רק {Math.floor(allocated! + 0.01)} מתוך {fmt(remaining)} {p.type === "crates" ? "ארגזים" : "חביות"} (כיסוי צפוי {coverLabel(after?.totalCover)}). יש לבדוק נפח זמין ושיוך למחזור/אצווה.</small>}
                                {completed > 0 && <small>{fmt(completed)} כבר נארזו בפועל</small>}
                            </span>
                        </div>;
                    })}
                </div>
            </article>

            <article className="bp-week-rec-card bp-week-brew-card">
                <header>
                    <div><small>3 · בישול · {selectedWeekText}</small><h3>מה לבשל השבוע</h3></div>
                    <b>{model.availableBrewTanks} מיכלים פנויים</b>
                </header>

                <div className="bp-brew-tank-options">
                    <b>מיכלים שיכולים לשמש לבישולים השבוע</b>
                    {model.brewTankOptions.length ? <div className="bp-brew-tank-list">
                        {model.brewTankOptions.map((option) =>
                            <span className="bp-brew-tank-chip" key={option.tankId}>
                                <b>מיכל {option.tankNumber}</b>
                                <span>{option.sizeLabel}</span>
                            </span>)}
                    </div> : <small>לא ידוע כרגע על מיכל שיכול לקבל בישול בשבוע הזה.</small>}
                </div>

                {brewCapacityWarning && <div className="bp-brew-capacity-warning" role="alert">
                    <b>⚠️ הבישולים המתוכננים לא תואמים לקיבולת המיכלים השבוע</b>
                    <span>מתוכננים {plannedBrewCount} בישולים מול {model.brewTankCapacity} מיכלים אפשריים. יש להתאים גם את גודל הבישול — בודד/כפול/משולש — למיכלים שמופיעים למעלה.</span>
                </div>}
                <div className="bp-actions">
                    {editing === "brew" ? <>
                        <button type="button" disabled={!visibleBrewRecommendations().length} onClick={pushBrewRecommendationsToDraft}>צור בישולים מההמלצות</button>
                        <button disabled={busy} onClick={saveBrews}>שמירת הבישולים</button>
                        <button onClick={() => setEditing(null)}>ביטול</button>
                    </> : <>
                        <button type="button" disabled={disabled || busy || !visibleBrewRecommendations().length} onClick={acceptBrewRecommendations}>
                            {current.brews.length ? "הוסף המלצות לבישולים" : "צור בישולים מהמלצות"}
                        </button>
                        <button disabled={disabled || busy} onClick={() => beginEdit("brew")}>עריכת הבישולים</button>
                    </>}
                </div>

                {editing === "brew" && <div className="bp-decided-list">
                    <b>עריכת הבישולים</b>
                    {brewDraft.map((b, i) => {
                        const currentSize = brewSizeLabel(b.liters);
                        return <div className={`bp-brew-edit-row ${b.allowUnavailable ? "is-approved-exception" : ""}`} key={i}>
                            <select value={b.style} onChange={(e) => changeBrewStyle(i, e.target.value)}>
                                {CORE_STYLES.map((s) => <option value={s} key={s}>{displayStyle(s)}</option>)}<option value="אחר">אחר</option>
                            </select>
                            <select value={currentSize} onChange={(e) => changeBrewSize(i, e.target.value as BrewSizeLabel)}>
                                {BREW_SIZES.map((size) => <option
                                    value={size}
                                    key={size}
                                    disabled={!b.allowUnavailable && size !== currentSize && !canUseBrewSize(brewDraft, size, i)}
                                >בישול {size} · {brewSizeCapacity(size)} מיכלים</option>)}
                            </select>
                            <button onClick={() => setBrewDraft((d) => d.filter((_, j) => j !== i))}>הסר</button>
                            {b.allowUnavailable && <small className="bp-brew-exception-label">חריגה מאושרת · ניתן לבחור כל גודל</small>}
                        </div>;
                    })}
                    {!brewDraft.length && <small>אין בישולים בטיוטה. הוסף בישול כדי להתחיל.</small>}
                    <button type="button" disabled={!allowUnavailableBrewException && brewDraft.length >= draftCapacity.total} onClick={addBrew}>+ הוסף בישול</button>
                    {!allowUnavailableBrewException && brewDraft.length >= draftCapacity.total && <button
                        type="button"
                        className="bp-secondary-action"
                        onClick={() => setAllowUnavailableBrewException(true)}
                    >
                        הוסף בישול מעבר למיכלים הזמינים כחריגה
                    </button>}
                    {allowUnavailableBrewException && <small className="bp-brew-capacity-warning">אושרה חריגה לבישול הבא בלבד. לאחר הוספתו יידרש אישור חדש לכל בישול נוסף מעבר למיכלים הזמינים.</small>}
                </div>}

                <div className="bp-decided-list">
                    <b>המלצת המערכת</b>
                    {visibleBrewRecommendations().length ? visibleBrewRecommendations().map((r, i) =>
                        <div className={`bp-rec-line ${coverageClass(styleCover(r.style), settings.totalTargetWeeks ?? settings.targetWeeks)}`} key={`${r.style}:${i}`}>
                            <span className={`bp-week-sku ${beerStyleClass(r.style).className}`}><b>{displayStyle(r.style)}</b></span>
                            <span>בישול {r.sizeLabel} · מתאים למיכל {r.tankNumber}<small> · זמין מ־{shortDate(r.availableDate)}</small></span>
                        </div>) : <small>אין כרגע המלצת בישול נוספת.</small>}
                </div>

                <div className="bp-decided-list">
                    <b>החלטות שנקבעו</b>
                    {current.brews.length ? current.brews.map((b) =>
                        <div className={`bp-rec-line ${coverageClass(styleCover(b.style), settings.totalTargetWeeks ?? settings.targetWeeks)}`} key={b.id}>
                            <span className={`bp-week-sku ${beerStyleClass(b.style).className}`}><b>{displayStyle(b.style)}</b></span>
                            <span>בישול {brewSizeLabel(b.liters)}{b.tankId ? ` · שובץ למיכל ${tanks.find((t) => t.id === b.tankId)?.number ?? b.tankId}` : " · טרם שובץ למיכל"}</span>
                        </div>) : <small>טרם נקבעו בישולים.</small>}
                </div>
            </article>
        </div>
    </section>;
}
