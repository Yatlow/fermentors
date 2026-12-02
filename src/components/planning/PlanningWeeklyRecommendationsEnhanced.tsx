import { useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent as ReactMouseEvent } from "react";
import {
    addDays,
    emptyWeek,
    litersPerUnit,
    sameStyle,
    weekStart,
    type Plan,
    type Product,
    type Tank,
} from "../../SERVICES/planning/planningEngine";
import { futureTanks, forecastableProductionPlans, openRuns, shortDate } from "../../SERVICES/planning/dailyPlanner";
import { displayStyle, isCoreStyle } from "../../SERVICES/planning/planningPresentation";
import { buildWeeklyPlanningModel } from "../../SERVICES/planning/weeklyPlanningModel";
import type { RecommendationEvidence, RecommendationKind } from "../../SERVICES/planning/recommendationAudit";
import { brewSizeLabel, weekday } from "../../SERVICES/planning/productionCycle";
import { reconcileEditedPackagingEmptying, splitWeeklyCrateRuns, overduePendingPackaging } from "../../SERVICES/planning/packagingEmptying";
import { shipmentMatchesForPlans } from "../../SERVICES/planning/shipmentActuals";
import PlanningWeeklyRecommendations from "./PlanningWeeklyRecommendations";
import "./planningPackagingModal.css";
import TransientNumberInput from "../general/TransientNumberInput";

type Props = ComponentProps<typeof PlanningWeeklyRecommendations> & {
    historyPlans?: ComponentProps<typeof PlanningWeeklyRecommendations>["plans"];
    initialSelectedWeek?: string;
};

type PackRow = {
    key: string;
    originalId?: string;
    source: "existing" | "recommendation" | "manual";
    tankId: string;
    productId: string;
    quantity: number;
    completed: number;
};

const MAX_CRATES_PER_RUN = 252;
const fmt = (value: number) => Math.round(value).toLocaleString("he-IL");
const initialWeek = (today: string) => weekday(today) >= 5 ? addDays(weekStart(today), 7) : weekStart(today);

function dateFromWeekButton(button: HTMLButtonElement): string | null {
    const text = button.querySelector("small")?.textContent?.trim() ?? "";
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
    if (!match) return null;
    return `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
}

function tankSize(tank: Tank) {
    return brewSizeLabel(tank.liters, tank.number);
}

export default function PlanningWeeklyRecommendationsEnhanced(props: Props) {
    const { settings, plans, historyPlans = plans, tanks, actuals, shipments, today, disabled, saveWeek } = props;
    const [selectedWeek, setSelectedWeek] = useState(() => props.initialSelectedWeek ?? initialWeek(today));
    const [packStyle, setPackStyle] = useState<string | null | undefined>(undefined);
    const [preferredPackType, setPreferredPackType] = useState<"crates" | "kegs" | undefined>(undefined);
    const [rows, setRows] = useState<PackRow[]>([]);
    const [modalMessage, setModalMessage] = useState("");
    const [saving, setSaving] = useState(false);
    const plannerRef = useRef<HTMLDivElement>(null);

    const current = plans.find((week) => week.id === selectedWeek) ?? {
        ...emptyWeek(selectedWeek),
        maxRuns: settings.preferredRuns,
    };

    const model = useMemo(() => buildWeeklyPlanningModel({
        settings,
        pallets: props.pallets,
        tanks,
        plans,
        actuals,
        sources: props.sources,
        today,
        week: selectedWeek,
        holidays: props.holidays,
        shipments,
    }), [settings, props.pallets, tanks, plans, actuals, props.sources, today, selectedWeek, props.holidays, shipments]);

    // Capture the in-memory recommendation displayed by this planner before any
    // save changes its inputs. The parent saves the evidence in the same write.
    async function saveWithDisplayedEvidence(
        next: Parameters<typeof saveWeek>[0]
    ) {
        if (next.id !== selectedWeek) return saveWeek(next);
        const capturedAt = new Date().toISOString();
        const kinds: RecommendationKind[] = [];
        if (JSON.stringify(current.deliveries ?? []) !== JSON.stringify(next.deliveries ?? [])) kinds.push("shipment");
        if (JSON.stringify(current.packaging ?? []) !== JSON.stringify(next.packaging ?? [])) kinds.push("packaging");
        if (JSON.stringify(current.brews ?? []) !== JSON.stringify(next.brews ?? [])) kinds.push("brewing");
        const evidence: RecommendationEvidence[] = kinds.map((kind) => ({
            id: `${selectedWeek}:${kind}:displayed:${capturedAt}`,
            weekId: selectedWeek,
            kind,
            capturedAt,
            algorithmVersion: "weeklyPlanningModel-2026-10",
            provenance: "decision-time",
            recommended: (kind === "shipment" ? model.shipmentRecommendation
                : kind === "packaging" ? (next.changeReason === "מחיקת החלטות אריזה ואישור המלצת המערכת"
                    ? replacementPackagingModel.packagingRecommendation : model.packagingRecommendation)
                : model.brewRecommendations).map((item) => ({ ...item })),
            decided: (kind === "shipment" ? next.deliveries ?? []
                : kind === "packaging" ? next.packaging : next.brews).map((item) => ({ ...item })),
        }));
        return saveWeek({
            ...next,
            recommendationEvidence: [...(next.recommendationEvidence ?? []), ...evidence],
        });
    }

    const hasDecisions = Boolean((current.deliveries ?? []).length || current.packaging.length || current.brews.length);
    const hasBaseline = (current.recommendationEvidence ?? []).some((item) => item.provenance === "existing-plan-baseline");
    const [baselineSaving, setBaselineSaving] = useState(false);
    const captureExistingDecisionBaseline = async () => {
        if (baselineSaving || disabled || !hasDecisions || hasBaseline) return;
        setBaselineSaving(true);
        setModalMessage("");
        try {
            const capturedAt = new Date().toISOString();
            const dimensions: Array<{ kind: RecommendationKind; rows: Record<string, unknown>[] }> = [
                { kind: "shipment", rows: (current.deliveries ?? []).map((row) => ({ ...row })) },
                { kind: "packaging", rows: current.packaging.map((row) => ({ ...row })) },
                { kind: "brewing", rows: current.brews.map((row) => ({ ...row })) },
            ];
            const baseline: RecommendationEvidence[] = dimensions.filter((entry) => entry.rows.length > 0).map((entry) => ({
                id: `${selectedWeek}:${entry.kind}:baseline:${capturedAt}`,
                weekId: selectedWeek,
                kind: entry.kind,
                capturedAt,
                algorithmVersion: "not-recorded",
                provenance: "existing-plan-baseline",
                recommended: [],
                decided: entry.rows,
            }));
            await saveWeek({ ...current, recommendationEvidence: [...(current.recommendationEvidence ?? []), ...baseline] });
        } catch {
            setModalMessage("שמירת צילום מצב ההחלטות נכשלה. אפשר לנסות שוב.");
        } finally {
            setBaselineSaving(false);
        }
    };

    const replacementPackagingModel = useMemo(() => buildWeeklyPlanningModel({
        settings,
        pallets: props.pallets,
        tanks,
        plans: plans.map((week) => week.id === selectedWeek ? { ...week, packaging: [] } : week),
        actuals,
        sources: props.sources,
        today,
        week: selectedWeek,
        holidays: props.holidays,
        shipments,
    }), [settings, props.pallets, tanks, plans, actuals, props.sources, today, selectedWeek, props.holidays, shipments]);

    const replacementPackagingRecommendations = replacementPackagingModel.packagingRecommendation.filter((rec) => rec.quantity > 0);
    const hasPackagingDecision = current.packaging.some((run) => run.quantity > 0);

    useEffect(() => {
        const frame = window.requestAnimationFrame(() => {
            const button = plannerRef.current?.querySelector<HTMLButtonElement>(".bp-week-packaging-card .bp-actions button:first-child");
            if (!button) return;
            const text = button.textContent?.trim() ?? "";
            const isRecommendationAction = text.includes("אריזות מההמלצה") || text.includes("אריזות ואשר המלצה");
            if (!isRecommendationAction) return;
            if (hasPackagingDecision) {
                button.textContent = "מחק אריזות ואשר המלצה";
                button.classList.add("bp-action-warning");
                button.disabled = disabled || saving || replacementPackagingRecommendations.length === 0;
            } else {
                button.textContent = "צור אריזות מההמלצה";
                button.classList.remove("bp-action-warning");
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [hasPackagingDecision, disabled, saving, replacementPackagingRecommendations.length, selectedWeek]);

    const openedRuns = useMemo(
        () => openRuns(plans, settings.products, actuals).filter((run) => run.week === selectedWeek),
        [plans, settings.products, actuals, selectedWeek],
    );

    const specialProductId = (style: string, type: "crates" | "kegs") => `noninventory:${encodeURIComponent(style)}:${type}`;
    const virtualProduct = (style: string, type: "crates" | "kegs"): Product => ({
        id: specialProductId(style, type), style, type, sku: "", monthly: 0, tempo: null, tempoDate: today, leadDays: 21,
    });
    const product = (id: string): Product | undefined => {
        const real = settings.products.find((item) => item.id === id);
        if (real) return real;
        if (!id.startsWith("noninventory:")) return undefined;
        const suffix = id.endsWith(":crates") ? "crates" : id.endsWith(":kegs") ? "kegs" : null;
        if (!suffix) return undefined;
        const encodedStyle = id.slice("noninventory:".length, -(`:${suffix}`.length));
        if (!encodedStyle) return undefined;
        try {
            return virtualProduct(decodeURIComponent(encodedStyle), suffix);
        } catch {
            return undefined;
        }
    };
    const productForPlan = (run: Plan): Product | undefined =>
        run.nonInventoryStyle && run.nonInventoryType
            ? virtualProduct(run.nonInventoryStyle, run.nonInventoryType)
            : product(run.productId);
    const packagingTankPool = useMemo(
        () => futureTanks(tanks, forecastableProductionPlans(tanks, plans, today), settings),
        [tanks, plans, settings, today],
    );
    const cycleIdForRun = (run: Pick<Plan, "tankId" | "brewId">) =>
        run.brewId && packagingTankPool.some((tank) => tank.id === `planned:${run.brewId}`)
            ? `planned:${run.brewId}` : (run.tankId ?? "");
    const packagingTankById = (id: string) => packagingTankPool.find((tank) => tank.id === id);

    function completedForPlan(run: Plan) {
        const open = run.id
            ? openedRuns.find((item) => item.id === run.id)
            : openedRuns.find((item) => item.productId === run.productId && item.tankId === run.tankId);
        return Math.max(0, run.quantity - (open?.remaining ?? run.quantity));
    }

    const styleProducts = (style: string) => {
        const real = settings.products.filter((item) => sameStyle(item.style, style));
        if (isCoreStyle(style)) return real;
        const types = new Set(real.map((item) => item.type));
        return [
            ...real,
            ...(["crates", "kegs"] as const).filter((type) => !types.has(type)).map((type) => virtualProduct(style, type)),
        ];
    };

    const availableStyles = useMemo(() => {
        const values: string[] = [];
        const add = (style?: string) => {
            if (!style || values.some((known) => sameStyle(known, style))) return;
            values.push(style);
        };
        settings.products.filter((item) => item.monthly > 0).forEach((item) => add(item.style));
        // A special/seasonal beer with no stock target still belongs in the
        // same packaging editor whenever its physical or canonical future
        // cycle is available during the selected week.
        packagingTankPool
            .filter((tank) =>
                tank.ready <= model.weekEnd &&
                (model.tankAvailableLiters.get(tank.id) ?? tank.liters) >= 20
            )
            .forEach((tank) => add(tank.style));
        current.packaging.forEach((run) => add(productForPlan(run)?.style));
        model.packagingRecommendation.forEach((run) => add(productForPlan(run)?.style));
        return values;
    }, [settings.products, current.packaging, model.packagingRecommendation, packagingTankPool, model.weekEnd, model.tankAvailableLiters]);

    function tanksForStyle(style: string) {
        return packagingTankPool
            .filter((tank) =>
                sameStyle(tank.style, style) &&
                tank.ready <= model.weekEnd &&
                (model.tankAvailableLiters.get(tank.id) ?? tank.liters) >= 20,
            )
            .sort((a, b) => a.brewed.localeCompare(b.brewed) || Number(a.number) - Number(b.number));
    }

    function fifoLabel(tank: Tank, style: string) {
        const peers = tanksForStyle(style);
        const rank = peers.findIndex((item) => item.id === tank.id) + 1;
        if (rank <= 0) return "";
        return `FIFO ${rank}/${peers.length}${rank === 1 && peers.length > 1 ? " · הוותיק ביותר" : ""}`;
    }

    function tankLabel(tank: Tank, style: string) {
        return `מיכל ${tank.number} · ${tankSize(tank)} · ${fifoLabel(tank, style)} · בושל ${shortDate(tank.brewed)}`;
    }

    function buildRows(style: string): PackRow[] {
        return current.packaging.flatMap((run, index) => {
            const p = productForPlan(run);
            if (!p || !sameStyle(p.style, style)) return [];
            return [{
                key: run.id ?? `existing:${index}:${run.productId}:${run.tankId ?? ""}`,
                originalId: run.id,
                source: "existing" as const,
                tankId: cycleIdForRun(run),
                productId: run.nonInventoryStyle && run.nonInventoryType
                    ? specialProductId(run.nonInventoryStyle, run.nonInventoryType)
                    : run.productId,
                quantity: run.quantity,
                completed: completedForPlan(run),
            }];
        });
    }

    function openPackEditor(style?: string, preferredType?: "crates" | "kegs") {
        setModalMessage("");
        setPreferredPackType(preferredType);
        if (!style) {
            setPackStyle(null);
            setRows([]);
            return;
        }
        chooseStyle(style, preferredType);
    }

    function chooseStyle(style: string, preferredType = preferredPackType) {
        setModalMessage("");
        setPackStyle(style);
        const existing = buildRows(style);
        if (existing.length) {
            setRows(existing);
            return;
        }
        const products = styleProducts(style);
        const styleTanks = tanksForStyle(style);
        const defaultProduct = (preferredType ? products.find((item) => item.type === preferredType) : undefined) ?? products[0];
        const defaultTank = styleTanks[0];
        if (!defaultProduct || !defaultTank) {
            setRows([]);
            return;
        }
        const key = "manual:" + crypto.randomUUID();
        setRows([{
            key,
            source: "manual",
            tankId: defaultTank.id,
            productId: defaultProduct.id,
            quantity: defaultQuantityForSelection(defaultProduct.id, defaultTank.id, [], key, 0),
            completed: 0,
        }]);
    }

    function replacementPackagingWithEmptyFlags(packaging: Plan[]) {
        const usedByCycle = new Map<string, number>();
        return packaging.map((run) => {
            if (!run.tankId) return run;
            const cycle = run.brewId ? `planned:${run.brewId}` : run.tankId;
            const p = productForPlan(run);
            if (!p) return run;
            const base = replacementPackagingModel.tankAvailableLiters.get(cycle) ?? replacementPackagingModel.tankAvailableLiters.get(run.tankId) ?? tanks.find((tank) => tank.id === run.tankId)?.liters ?? 0;
            const usedBefore = usedByCycle.get(cycle) ?? 0;
            const usedNow = run.quantity * litersPerUnit(p);
            usedByCycle.set(cycle, usedBefore + usedNow);
            return { ...run, emptyTank: base - usedBefore - usedNow < 20 };
        });
    }

    async function replacePackagingWithRecommendation() {
        if (disabled || saving || !hasPackagingDecision || replacementPackagingRecommendations.length === 0) return;
        const packaging: Plan[] = replacementPackagingRecommendations.map((rec) => ({
            id: rec.id,
            productId: rec.productId,
            quantity: rec.quantity,
            tankId: rec.tankId,
            tankNumber: rec.tankNumber,
            ...(rec.brewId ? { brewId: rec.brewId } : {}),
            source: "recommendation",
        }));
        setSaving(true);
        setModalMessage("");
        try {
            await saveWithDisplayedEvidence({
                ...current,
                packaging: replacementPackagingWithEmptyFlags(packaging),
                changeReason: "מחיקת החלטות אריזה ואישור המלצת המערכת",
            });
        } catch (error) {
            setModalMessage(error instanceof Error ? error.message : "אישור המלצת האריזה נכשל");
        } finally {
            setSaving(false);
        }
    }

    function handleCapture(event: ReactMouseEvent<HTMLDivElement>) {
        const target = event.target as HTMLElement;
        const weekButton = target.closest<HTMLButtonElement>(".bp-week-picker button");
        if (weekButton) {
            const date = dateFromWeekButton(weekButton);
            if (date) {
                setSelectedWeek(date);
                setPackStyle(undefined);
                setPreferredPackType(undefined);
                setRows([]);
            }
            return;
        }

        const packagingCard = target.closest<HTMLElement>(".bp-week-packaging-card");
        if (packagingCard) {
            const actionButton = target.closest<HTMLButtonElement>("button");
            if (actionButton?.textContent?.includes("מחק אריזות ואשר המלצה")) {
                event.preventDefault();
                event.stopPropagation();
                void replacePackagingWithRecommendation();
                return;
            }
            if (actionButton?.textContent?.includes("עריכת האריזות")) {
                event.preventDefault();
                event.stopPropagation();
                openPackEditor();
                return;
            }

            const sku = target.closest<HTMLElement>(".bp-week-sku");
            if (sku) {
                const styleText = sku.querySelector("b")?.textContent?.trim();
                const matched = settings.products.find((item) => displayStyle(item.style) === styleText);
                const style = matched?.style ?? availableStyles.find((item) => displayStyle(item) === styleText);
                if (style) {
                    event.preventDefault();
                    event.stopPropagation();
                    const skuText = sku.textContent ?? "";
                    const preferredType = skuText.includes("חביות") ? "kegs" : skuText.includes("בקבוקים") || skuText.includes("ארגז") ? "crates" : undefined;
                    openPackEditor(style, preferredType);
                }
                return;
            }
        }

        const sku = target.closest<HTMLElement>(".bp-week-sku");
        const card = sku?.closest<HTMLElement>(".bp-week-rec-card");
        if (!sku || !card) return;
        const editButton = [...card.querySelectorAll<HTMLButtonElement>("button")]
            .find((button) => button.textContent?.includes("עריכת"));
        if (editButton && !editButton.disabled) {
            event.preventDefault();
            event.stopPropagation();
            window.setTimeout(() => editButton.click(), 0);
        }
    }

    function pendingUnits(row: PackRow) {
        return Math.max(0, row.quantity - row.completed);
    }

    // A live tank's cumulative packaging totals can be ahead of packagingLog.
    // Use them only to explain the discrepancy, never to invent an actual
    // report or a date. The existing volume model already deducts the higher
    // verified cumulative volume; a still-open planned row can therefore
    // reserve the same liters again until the logs are reconciled.
    function packagingEvidenceGap(row: PackRow) {
        const p = product(row.productId);
        const tank = packagingTankById(row.tankId);
        if (!p || !tank || tank.id.startsWith("planned:") || pendingUnits(row) <= 0) return null;
        const normalizeBatch = (value: unknown) => String(value ?? "").replace("#", "").trim();
        const batch = normalizeBatch(tank.batch);
        const source = props.sources.find((item) => item.id === tank.id &&
            normalizeBatch(item.batchNumber) === batch);
        if (!source || !batch) return null;
        const liters = Number(p.type === "kegs" ? source.currentData?.kegs : source.currentData?.crates);
        if (!Number.isFinite(liters) || liters <= 0) return null;
        const cumulative = liters / litersPerUnit(p);
        const logged = actuals.filter((item) =>
            String(item.tankNumber ?? "").trim() === String(tank.number).trim() &&
            normalizeBatch(item.batchNumber) === batch &&
            sameStyle(item.beerStyle ?? "", p.style) &&
            item.packagingType === (p.type === "crates" ? "bottles" : "kegs"))
            .reduce((sum, item) => sum + (Number(item.quantity) || 0) /
                (p.type === "crates" && item.unit === "בקבוקים" ? 24 : 1), 0);
        const gap = cumulative - logged;
        return gap >= 0.99 ? { cumulative, logged, gap } : null;
    }

    function defaultQuantityForSelection(productId: string, tankId: string, currentRows: PackRow[], excludeKey?: string, completed = 0) {
        const p = product(productId);
        if (!p || !tankId) return completed;
        const base = model.tankAvailableLiters.get(tankId) ?? packagingTankById(tankId)?.liters ?? 0;
        const usedByOthers = currentRows
            .filter((other) => other.key !== excludeKey && other.tankId === tankId)
            .reduce((sum, other) => {
                const otherProduct = product(other.productId);
                return sum + (otherProduct ? pendingUnits(other) * litersPerUnit(otherProduct) : 0);
            }, 0);
        const available = Math.max(0, base - usedByOthers);
        const additional = Math.floor((available + 1e-8) / litersPerUnit(p));
        // This editor collects a WEEKLY amount, not a single packaging shift.
        // More than 252 crates are split into separate <=252-crate runs on save.
        // The daily board will assign each run its own production date.
        return completed + additional;
    }

    function recommendationRemaining(rec: (typeof model.packagingRecommendation)[number], currentRows: PackRow[] = rows) {
        const alreadyPlanned = currentRows
            .filter((row) => row.productId === rec.productId &&
                row.tankId === (rec.brewId && packagingTankById(`planned:${rec.brewId}`)
                    ? `planned:${rec.brewId}` : rec.tankId))
            .reduce((sum, row) => sum + row.quantity, 0);
        return Math.max(0, rec.quantity - alreadyPlanned);
    }

    function recommendationAlreadyRepresented(recId: string, currentRows: PackRow[]) {
        return currentRows.some((row) =>
            row.originalId === recId || row.key === recId || row.key === `rec:${recId}`,
        );
    }

    function addManualRow() {
        if (!packStyle) return;

        setRows((currentRows) => {
            const recommended = model.packagingRecommendation.find((rec) => {
                const p = product(rec.productId);
                return p &&
                    sameStyle(p.style, packStyle) &&
                    recommendationRemaining(rec, currentRows) > 0 &&
                    !recommendationAlreadyRepresented(rec.id, currentRows);
            });

            if (currentRows.length === 0 && recommended) {
                return [...currentRows, {
                    key: `rec:${recommended.id}`,
                    source: "recommendation",
                    tankId: recommended.brewId ? `planned:${recommended.brewId}` : recommended.tankId,
                    productId: recommended.productId,
                    quantity: recommendationRemaining(recommended, currentRows),
                    completed: 0,
                }];
            }

            const products = styleProducts(packStyle);
            const styleTanks = tanksForStyle(packStyle);
            const anchor = [...currentRows].reverse().find((row) => {
                const p = product(row.productId);
                return !!row.tankId && !!p && sameStyle(p.style, packStyle);
            });
            const anchorProduct = anchor ? product(anchor.productId) : undefined;
            const defaultTank = (anchor && styleTanks.find((tank) => tank.id === anchor.tankId)) ?? styleTanks[0];
            const defaultProduct = anchorProduct
                ? products.find((item) => item.type !== anchorProduct.type)
                    ?? products.find((item) => item.id !== anchorProduct.id)
                    ?? products[0]
                : products[0];
            const key = `manual:${crypto.randomUUID()}`;
            const quantity = defaultProduct && defaultTank
                ? defaultQuantityForSelection(defaultProduct.id, defaultTank.id, currentRows, key, 0)
                : 0;

            return [...currentRows, {
                key,
                source: "manual",
                tankId: defaultTank?.id ?? "",
                productId: defaultProduct?.id ?? "",
                quantity,
                completed: 0,
            }];
        });
    }

    function addRecommendation(recId: string) {
        const rec = model.packagingRecommendation.find((item) => item.id === recId);
        if (!rec) return;
        setRows((currentRows) => {
            if (recommendationAlreadyRepresented(rec.id, currentRows)) return currentRows;
            const remaining = recommendationRemaining(rec, currentRows);
            if (remaining <= 0) return currentRows;
            return [...currentRows, {
                key: `rec:${rec.id}`,
                source: "recommendation",
                tankId: rec.brewId ? `planned:${rec.brewId}` : rec.tankId,
                productId: rec.productId,
                quantity: remaining,
                completed: 0,
            }];
        });
    }

    function maxQuantityForRow(row: PackRow) {
        return defaultQuantityForSelection(row.productId, row.tankId, rows, row.key, row.completed);
    }

    function updateRow(key: string, patch: Partial<PackRow>) {
        setRows((currentRows) => {
            const editedIndex = currentRows.findIndex((row) => row.key === key);
            if (editedIndex < 0) return currentRows;
            const edited = currentRows[editedIndex];
            const nextEdited = { ...edited, ...patch };
            if (patch.tankId !== undefined || patch.productId !== undefined) {
                nextEdited.quantity = defaultQuantityForSelection(nextEdited.productId, nextEdited.tankId, currentRows, key, nextEdited.completed);
            }

            let nextRows = currentRows.map((row) => row.key === key ? nextEdited : row);
            if (patch.quantity !== undefined && nextEdited.tankId) {
                const capacity = model.tankAvailableLiters.get(nextEdited.tankId)
                    ?? packagingTankById(nextEdited.tankId)?.liters
                    ?? 0;
                const editedProduct = product(nextEdited.productId);
                if (!editedProduct) return nextRows;

                // The edited row wins. Rebalance the other packaging rows from
                // the same tank against whatever volume remains.
                let remaining = Math.max(0, capacity - pendingUnits(nextEdited) * litersPerUnit(editedProduct));
                nextRows = nextRows.map((row, index) => {
                    if (index === editedIndex || row.tankId !== nextEdited.tankId) return row;
                    const p = product(row.productId);
                    if (!p) return row;
                    const maxPending = Math.max(0, Math.floor((remaining + 1e-8) / litersPerUnit(p)));
                    const clampedPending = Math.min(pendingUnits(row), maxPending);
                    remaining = Math.max(0, remaining - clampedPending * litersPerUnit(p));
                    return clampedPending === pendingUnits(row) ? row : { ...row, quantity: row.completed + clampedPending };
                });
            }
            return nextRows;
        });
    }

    function removeRow(key: string) {
        setRows((currentRows) => currentRows.filter((row) => row.key !== key));
    }

    const modalRecommendations = packStyle
        ? model.packagingRecommendation.flatMap((rec) => {
            const p = product(rec.productId);
            if (!p || !sameStyle(p.style, packStyle) || recommendationAlreadyRepresented(rec.id, rows)) return [];
            const remainingQuantity = recommendationRemaining(rec);
            return remainingQuantity > 0 ? [{ ...rec, remainingQuantity }] : [];
        })
        : [];

    function recomputeEmptyFlags(packaging: Plan[]) {
        const completed = new Map(current.packaging
            .filter((run) => !!run.id)
            .map((run) => [run.id!, completedForPlan(run)] as const));
        return reconcileEditedPackagingEmptying(
            packaging, current.packaging, settings.products,
            model.tankAvailableLiters, tanks, completed,
        );
    }

    async function savePackagingModal() {
        if (!packStyle || disabled || saving) return;
        setSaving(true);
        setModalMessage("");
        try {
            const untouched = current.packaging.filter((run) => {
                const p = productForPlan(run);
                return !p || !sameStyle(p.style, packStyle);
            });
            const edited: Plan[] = [];
            for (const row of rows) {
                const p = product(row.productId);
                const tank = packagingTankById(row.tankId);
                // The previous batch can be absent from the live tank pool.
                // Its executed row is kept by the central actuals merge; never
                // reinterpret it as a decision for the replacement batch.
                if (!p || !tank || !sameStyle(p.style, packStyle) || !sameStyle(tank.style, packStyle)) continue;
                const max = maxQuantityForRow(row);
                const quantity = Math.max(row.completed, Math.min(row.quantity, max));
                if (quantity <= 0) continue;
                const originalRun = row.originalId
                    ? current.packaging.find((run) => run.id === row.originalId)
                    : undefined;
                // A live physical batch can also have a canonical brewId.
                const brewId = tank.id.startsWith("planned:")
                    ? tank.id.slice("planned:".length) : originalRun?.brewId;
                const plannedBrew = brewId ? plans.flatMap((week) => week.brews).find((brew) => brew.id === brewId) : undefined;
                const physicalTankId = plannedBrew?.tankId ?? tank.id;
                // This modal saves a weekly packaging decision. A day is assigned
                // later in the daily workboard; do not auto-schedule new decisions.
                // Preserve a date only when editing a decision that was already
                // explicitly assigned to a day.
                const packagingDate = originalRun?.date;
                edited.push({
                    id: row.originalId ?? row.key.replace(/^rec:/, ""),
                    productId: p.id.startsWith("noninventory:") ? "" : p.id,
                    ...(p.id.startsWith("noninventory:") ? { nonInventoryStyle: p.style, nonInventoryType: p.type } : {}),
                    quantity,
                    ...(packagingDate ? { date: packagingDate } : {}),
                    tankId: physicalTankId,
                    tankNumber: String(tank.number),
                    batchNumber: originalRun?.batchNumber ?? plannedBrew?.batchNumber ?? tank.batch,
                    ...(brewId ? { brewId } : {}),
                    ...(() => {
                        const source = row.source === "recommendation"
                            ? "recommendation"
                            : row.source === "manual"
                                ? "manual"
                                : current.packaging.find((run) => run.id === row.originalId)?.source;
                        return source ? { source } : {};
                    })(),
                });
            }
            for (const original of current.packaging) {
                const p = productForPlan(original);
                if (!p || !sameStyle(p.style, packStyle)) continue;
                const stillExists = rows.some((row) => row.originalId && row.originalId === original.id);
                if (stillExists) continue;
                const completed = completedForPlan(original);
                if (completed > 0) edited.push({ ...original, quantity: completed, emptyTank: false });
            }
            // Keep the UI quantity as a weekly total, but never persist a single
            // dated crate run exceeding that day's physical packing capacity.
            // Multiple undated runs are assigned to distinct days in the board.
            const completed = new Map(current.packaging
                .filter((run) => !!run.id)
                .map((run) => [run.id!, completedForPlan(run)] as const));
            const overdue = overduePendingPackaging(edited, completed, today, selectedWeek);
            if (overdue.length) {
                const details = overdue.map((run) =>
                    `מיכל ${run.tankNumber ?? "לא ידוע"}: ${fmt(run.quantity - (completed.get(run.id ?? "") ?? 0))} ${productForPlan(run)?.type === "crates" ? "ארגזים" : "חביות"} · ${shortDate(run.date!)}`
                ).join("\n");
                if (!window.confirm(`נותרו אריזות שלא דווחו כבוצעו בתאריכים שכבר עברו:\n${details}\n\nלהחזיר את היתרות לשיבוץ השבועי ללא תאריך? דיווחים שכבר בוצעו יישמרו בתאריך המקורי בפועל. לאחר השמירה יש לשבץ את יתרת האריזה בלוח היומי.`)) return;
                const overdueSet = new Set(overdue);
                for (let index = 0; index < edited.length; index++) {
                    if (overdueSet.has(edited[index])) edited[index] = { ...edited[index], date: undefined };
                }
            }
            const split = splitWeeklyCrateRuns(edited, settings.products);
            const prepared = recomputeEmptyFlags([...untouched, ...split]);
            if (prepared.confirmations.length) {
                const details = prepared.confirmations.map((item) => {
                    const liters = Math.round(item.remainderLiters * 10) / 10;
                    const share = Math.round(item.remainderLiters / item.availableLiters * 100);
                    return `מיכל ${item.tankNumber}: כ־${liters} ליטר (${share}%) יישארו לאחר האריזה.`;
                }).join("\n");
                // Planning a final emptying is not an actual shrinkage report.
                // Require explicit approval when a format edit leaves >=20 L.
                if (!window.confirm(`${details}\n\nלאשר ריקון מתוכנן של המיכל למרות היתרה? הפחת בפועל יחושב רק בדיווח האריזה.`)) return;
            }
            await saveWithDisplayedEvidence({
                ...current,
                packaging: prepared.packaging,
                changeReason: `עריכת אריזות ${displayStyle(packStyle)}`,
            });
            setPackStyle(undefined);
            setRows([]);
        } catch (error) {
            setModalMessage(error instanceof Error ? error.message : "שמירת האריזות נכשלה");
        } finally {
            setSaving(false);
        }
    }

    const actualThisWeek = shipments.filter((shipment) => weekStart(shipment.date) === selectedWeek);
    const shipmentMatches = shipmentMatchesForPlans(historyPlans, shipments, settings.products)
        .filter((match) => match.week === selectedWeek);
    const matchedTrips = shipmentMatches.filter((match) => match.status !== "pending");
    const pendingTrips = shipmentMatches.filter((match) => match.status === "pending");

    return <>
        {actualThisWeek.length > 0 && <div className="bp-actual-shipment-status" role="status">
            <b>✓ {actualThisWeek.length === 1 ? "בוצע משלוח" : `בוצעו ${actualThisWeek.length} משלוחים`} השבוע</b>
            <span>
                {pendingTrips.length > 0
                    ? ` · נשאר ${pendingTrips.length === 1 ? "משלוח מתוכנן נוסף" : `${pendingTrips.length} משלוחים מתוכננים נוספים`}`
                    : " · ההמלצה חושבה מחדש אחרי מה שכבר נשלח"}
            </span>
            {matchedTrips.some((match) => match.status === "actual-different") && <small>לפחות משלוח אחד בוצע בהרכב שונה מההחלטה.</small>}
        </div>}

        {hasDecisions && !hasBaseline && <div className="bp-pack-modal-summary" role="group" aria-label="מדידת איכות החלטות">
            <span>תכנון קיים: ניתן להתחיל למדוד את איכות ההחלטות מהיום, ללא שחזור המלצות עבר.</span>
            <button type="button" disabled={disabled || baselineSaving} onClick={captureExistingDecisionBaseline}>
                {baselineSaving ? "שומר צילום מצב…" : "שמור נקודת מוצא למדידה"}
            </button>
        </div>}
                <div ref={plannerRef} onClickCapture={handleCapture} className="bp-enhanced-weekly-planner">
            <PlanningWeeklyRecommendations {...props} saveWeek={saveWithDisplayedEvidence} initialSelectedWeek={selectedWeek} />
        </div>

        {packStyle !== undefined && <div className="bp-pack-modal-backdrop" role="presentation" onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) setPackStyle(undefined);
        }}>
            <section className="bp-pack-modal" role="dialog" aria-modal="true" aria-label="עריכת אריזות">
                <header>
                    <div>
                        <small>שבוע {shortDate(selectedWeek)}–{shortDate(model.weekEnd)}</small>
                        <h3>{packStyle ? `אריזות · ${displayStyle(packStyle)}` : "בחר סגנון לעריכת אריזות"}</h3>
                    </div>
                    <button type="button" disabled={saving} onClick={() => setPackStyle(undefined)}>✕</button>
                </header>

                {packStyle === null ? <div className="bp-pack-style-picker">
                    {availableStyles.map((style) => <button type="button" key={style} onClick={() => chooseStyle(style)}>{displayStyle(style)}</button>)}
                </div> : <>
                    <div className="bp-pack-modal-summary">
                        <span>{isCoreStyle(packStyle!) ? "מיכלים מוצגים לפי FIFO — הוותיק ביותר ראשון." : "ללא יעד מלאי מוגדר · מיכלים מוצגים לפי FIFO — הוותיק ביותר ראשון."}</span>
                        <button type="button" onClick={() => setPackStyle(null)}>החלף סגנון</button>
                    </div>

                    <div className="bp-pack-modal-rows">
                        {rows.map((row) => {
                            const p = product(row.productId);
                            const styleTanks = tanksForStyle(packStyle!);
                            const max = maxQuantityForRow(row);
                            const original = row.originalId ? current.packaging.find((run) => run.id === row.originalId) : undefined;
                            const historical = row.completed > 0 && row.quantity === row.completed;
                            const evidenceGap = packagingEvidenceGap(row);
                            const missingSelection = !!row.tankId && !styleTanks.some((tank) => tank.id === row.tankId);
                            return <div className="bp-pack-modal-row" key={row.key}>
                                <label>סוג אריזה
                                    <select value={row.productId} disabled={historical} onChange={(event) => updateRow(row.key, { productId: event.target.value })}>
                                        {styleProducts(packStyle!).map((item) => <option key={item.id} value={item.id}>{item.type === "crates" ? "ארגזים" : "חביות"}</option>)}
                                    </select>
                                </label>
                                <label>מיכל
                                    <select value={row.tankId} disabled={historical} onChange={(event) => updateRow(row.key, { tankId: event.target.value })}>
                                        <option value="">בחר מיכל</option>
                                        {missingSelection && <option value={row.tankId}>מיכל {original?.tankNumber ?? row.tankId} · אצווה {original?.batchNumber ?? "לא ידועה"}{historical ? " · בוצע" : " · אינו זמין כרגע"}</option>}
                                        {styleTanks.map((tank) => <option key={tank.id} value={tank.id}>{tankLabel(tank, packStyle!)}</option>)}
                                    </select>
                                </label>
                                <label>כמות
                                    <TransientNumberInput
                                        min={row.completed}
                                        max={max}
                                        value={row.quantity}
                                        onNumberChange={(nextValue) => {
                                            const value = Math.max(row.completed, nextValue);
                                            updateRow(row.key, { quantity: Math.min(value, max) });
                                        }}
                                    />
                                    <small>{p?.type === "crates" ? "ארגזים" : "חביות"} · עד {fmt(max)}{row.completed > 0 ? ` · ${fmt(row.completed)} כבר בוצעו` : ""}{p?.type === "crates" && row.quantity > MAX_CRATES_PER_RUN ? ` · ${Math.ceil(row.quantity / MAX_CRATES_PER_RUN)} ימי אריזה (חלוקה אוטומטית)` : ""}</small>
                                </label>
                                {evidenceGap && <small role="status" className="bp-alert">נתוני המיכל: {fmt(evidenceGap.cumulative)} · יומן האריזה: {fmt(evidenceGap.logged)}. פער של {fmt(evidenceGap.gap)} {p?.type === "crates" ? "ארגזים" : "חביות"}; ייתכן שכמות זו כבר נוכתה מהנפח אך עדיין משוריינת בתכנון. יש לבדוק את דיווחי האריזה והסנכרון לפני שינוי היתרה.</small>}
                                <button type="button" className="bp-pack-remove" onClick={() => removeRow(row.key)}>{row.completed > 0 ? "השאר רק את מה שבוצע" : "הסר"}</button>
                            </div>;
                        })}
                        {!rows.length && <p className="bp-muted">אין כרגע החלטות אריזה לסגנון הזה.</p>}
                    </div>

                    {modalRecommendations.length > 0 && <div className="bp-pack-recommendations">
                        <b>המלצות זמינות</b>
                        {modalRecommendations.map((rec) => {
                            const p = product(rec.productId)!;
                            const tank = tanks.find((item) => item.id === rec.tankId);
                            return <button type="button" key={rec.id} onClick={() => addRecommendation(rec.id)}>
                                הוסף {fmt(rec.remainingQuantity)} {p.type === "crates" ? "ארגזים" : "חביות"}
                                {tank ? ` · מיכל ${tank.number} · ${tankSize(tank)} · FIFO ${rec.fifoRank}/${rec.fifoTotal}${rec.fifoRank === 1 && rec.fifoTotal > 1 ? " · הוותיק ביותר" : ""}` : ""}
                            </button>;
                        })}
                    </div>}

                    <button type="button" className="bp-pack-add" onClick={addManualRow}>+ הוסף אריזה</button>
                    {modalMessage && <p role="alert" className="bp-alert">{modalMessage}</p>}
                    <footer>
                        <button type="button" disabled={saving || disabled} onClick={savePackagingModal}>{saving ? "שומר…" : "שמור אריזות"}</button>
                        <button type="button" disabled={saving} onClick={() => setPackStyle(undefined)}>ביטול</button>
                    </footer>
                </>}
            </section>
        </div>}
    </>;
}