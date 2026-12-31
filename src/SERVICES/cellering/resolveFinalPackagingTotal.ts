import { callAppsScriptPost, type AppsScriptEnvelope } from "../getAndPost/appsScriptClient";
import { getMeasurementsByBatch } from "../getAndPost/gettAllDataByBatch";
import type { Fermentor } from "../../App";
import type { Measurement } from "../cellering/calculateCelleringRecomendations";

const LITERS_REGEX = /סה["״']?כ\s*([\d.]+)\s*ליטר/;

function round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

function sumPackagedLitersFromMeasurements(measurements: Measurement[]) {
    let total = 0;
    let entriesFound = 0;

    for (const m of measurements) {
        if (!m.notes) continue;
        const notesText = String(m.notes);
        const match = notesText.match(LITERS_REGEX);
        if (match) {
            const liters = Number(match[1]);
            if (Number.isFinite(liters)) {
                total += liters;
                entriesFound++;
            }
        }
    }

    return { total: round2(total), entriesFound };
}

async function fetchLegacyCellLiters(
    sheetUrl: string,
    cellType: "kegs" | "crates"
): Promise<number | null> {
    const parsed = await callAppsScriptPost<AppsScriptEnvelope<{ rawValue?: number | null }>>({
        action: "checkLegacyPackagingCell",
        sheetUrl,
        cellType,
    });

    if (!parsed.success || parsed.result?.rawValue === undefined) return null;

    const rawValue = Number(parsed.result.rawValue);
    if (!Number.isFinite(rawValue)) return null;

    return round2(rawValue);
}

export async function resolveFinalPackagingTotal(
    packagingType: "kegs" | "bottles" | "",
    tank: Fermentor,
    reportLiters: number
): Promise<{ totalLiters: number; shrinkagePercent: number | null }> {

    const measurements = await getMeasurementsByBatch(tank.batchNumber ?? "");
    const { total: historicalTotal, entriesFound } =
        sumPackagedLitersFromMeasurements(measurements);

    let totalLiters = round2(historicalTotal + reportLiters);

    const beerVolume = Number(tank.beerVolume);
    let shrinkagePercent =
        Number.isFinite(beerVolume) && beerVolume > 0
            ? round2(((totalLiters - beerVolume) / beerVolume) * 100)
            : null;

    // Fallback לשרת - רק אם אין תוצאה ב-Firebase והפחת חריג
    if (
        entriesFound === 0 &&
        shrinkagePercent !== null &&
        shrinkagePercent < 10 &&
        tank.sheetUrl
    ) {
        const oppositeType: "kegs" | "crates" =
            packagingType === "kegs" ? "crates" : "kegs";

        const legacyLiters = await fetchLegacyCellLiters(tank.sheetUrl, oppositeType);

        if (legacyLiters !== null && legacyLiters > 0) {
            totalLiters = round2(totalLiters + legacyLiters);
            shrinkagePercent =
                Number.isFinite(beerVolume) && beerVolume > 0
                    ? round2(((totalLiters - beerVolume) / beerVolume) * 100)
                    : null;
        }
    }

    return { totalLiters, shrinkagePercent };
}
