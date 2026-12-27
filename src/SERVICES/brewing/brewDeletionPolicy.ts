/**
 * Batch correction policy: delete + recreate is permitted only before the
 * brew starts. Keep this independent of Firestore so it can be regression-tested.
 */
export type BatchDeletionTank = {
    id: string;
    batchNumber?: unknown;
    action?: unknown;
    brewProgress?: { stageName?: unknown } | null;
};

export function batchDeletionBlockReason(
    batchNumber: string,
    tanks: BatchDeletionTank[],
    hasMeasurements: boolean,
    expectedTankId?: string,
): string | null {
    const batch = String(batchNumber || "").replace("#", "").trim();
    if (!batch) return "מספר אצווה חסר.";
    if (hasMeasurements) return `אי אפשר למחוק אצווה ${batch}: כבר קיימות עבורה מדידות.`;

    const active = tanks.filter((tank) => {
        const assigned = String(tank.batchNumber || "").replace("#", "").trim();
        return assigned === batch && (Number(tank.action) === 0 || Number(tank.action) === 1);
    });
    if (!expectedTankId) {
        return active.length
            ? `אי אפשר למחוק אצווה ${batch}: היא כבר משובצת למיכל. יש לרענן את הדף.`
            : null;
    }
    if (active.length !== 1 || active[0].id !== expectedTankId) {
        return "שיוך האצווה למיכל השתנה. יש לרענן את הדף לפני מחיקה.";
    }
    if (Number(active[0].action) !== 0 || active[0].brewProgress?.stageName) {
        return `אי אפשר למחוק אצווה ${batch}: הבישול כבר התחיל.`;
    }
    return null;
}

// Only accept a snapshot bound to the actual assigned batch and Sheet.
// Legacy cellarState was overloaded: reject derived measurement-only maps.
export type BrewRestorePlan = {
    source: "preBrewSnapshot" | "legacySnapshot" | "history";
    state: Record<string, unknown>;
};
const key = (value: unknown) => String(value ?? "").replace(/^#/, "").trim();
const sheetKey = (value: unknown) => {
    const raw = String(value ?? "").trim();
    return raw.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? raw;
};
function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown> : null;
}
function validPrevious(state: Record<string, unknown>, deletedBatch: string, allowEmpty: boolean): boolean {
    const batch = key(state.batchNumber);
    const sheet = sheetKey(state.sheetUrl);
    if (!batch && !sheet) return allowEmpty && Number(state.action) === 5 && state.tankStatus === true;
    return !!batch && /^\d+$/.test(batch) && Number(batch) < Number(deletedBatch) && !!sheet &&
        Number(state.action) === 5 && state.tankStatus === true;
}
export function getBrewRestorePlan(tank: Record<string, unknown>, deletedBatch: string, deletedSheet: string): BrewRestorePlan | null {
    const batch = key(deletedBatch);
    const snapshot = record(tank.preBrewSnapshot);
    const state = record(snapshot?.state);
    if (snapshot?.version === 1 && key(snapshot.assignedBatch) === batch &&
        sheetKey(snapshot.assignedSheetUrl) === sheetKey(deletedSheet) &&
        state && validPrevious(state, batch, true)) {
        return { source: "preBrewSnapshot", state };
    }
    const legacy = record(tank.cellarState);
    if (legacy && validPrevious(legacy, batch, false)) return { source: "legacySnapshot", state: legacy };
    return null;
}
export const BREW_RESTORE_FIELDS = [
    "batchNumber", "beerStyle", "brewDate", "sheetUrl", "beerVolume", "startingPlato",
    "currentData", "cellarState", "dryHopRequired", "dryHopTargetPlato",
    "fermentationTransferCompletedAt", "fermentationTransferBatchNumber", "fermentationStartedAt",
    "brewSheetEditRevision", "brewSheetEditRange",
] as const;
export function buildBrewRestoreFields(plan: BrewRestorePlan, remove: unknown): Record<string, unknown> {
    const result: Record<string, unknown> = {
        action: 5, stage: 5, tankStatus: true, preBrewSnapshot: remove, brewProgress: remove,
    };
    for (const field of BREW_RESTORE_FIELDS) {
        result[field] = plan.state[field] ?? remove;
    }
    return result;
}
