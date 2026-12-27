import { collection, documentId, getDocsFromServer, query, where } from "firebase/firestore";
import { db } from "../../firebase";
import type { Fermentor } from "../../App";
import type { Measurement } from "./calculateCelleringRecomendations";
import { getBrewsSummaryPage, type BrewSummary } from "../getAndPost/getAllBrews";
import { recordReadAudit } from "../readAudit";
import { isCellarPressureActionNote } from "./cellarActionState";
import { hasActualCooling } from "./neglectAfterCooling";
import { isCompletedYeastDrop } from "./coolingYeastTiming";
import { completedCellarMeasurementDetails } from "./completedCellarMeasurementDetails";
import { measurementDateKey } from "../dashboard/healthModel";

export type HistoricalCellarAction = {
    id: string;
    tankNumber: string;
    batchNumber: string;
    title: string;
    detail?: string;
};
type BatchIdentity = Pick<BrewSummary, "batchNumber" | "tankNumber" | "brewDate">;
const cleanBatch = (batch: unknown) => String(batch ?? "").replace("#", "").trim();

export function historicalMeasurementActions(batch: BatchIdentity, measurements: Measurement[], day: string): HistoricalCellarAction[] {
    const rows = measurements.filter(row => measurementDateKey(row) === day);
    const notes = rows.map(row => String(row.notes ?? "")).join(" | ");
    const details = completedCellarMeasurementDetails(rows);
    const actions: HistoricalCellarAction[] = [];
    const add = (key: string, title: string, detail?: string) => actions.push({
        id: `${batch.batchNumber}:${key}`, tankNumber: batch.tankNumber, batchNumber: batch.batchNumber, title, detail,
    });
    if (details.carbonation) add("carb", "בדיקת גיזוז", details.carbonation);
    if (rows.some(row => isCompletedYeastDrop(row.notes))) add("yeast", "הורדת שמרים", details.yeast);
    if (rows.some(row => isCellarPressureActionNote(row.notes))) {
        const pressureNotes = rows.filter(row => isCellarPressureActionNote(row.notes)).flatMap(row => String(row.notes ?? "").split(/[|\n]/))
            .filter(note => isCellarPressureActionNote(note) && !/מומלץ|יש לבצע/.test(note));
        add("pressure", "שינוי לחץ", pressureNotes.join(" · ") || undefined);
    }
    if (rows.some(row => hasActualCooling(String(row.notes ?? "")))) add("cooling", "התחלת קירור");
    const labels: Array<[string, string, RegExp]> = [
        ["vent", "כיוון פורק", /כיוון פורק|כיוון הפורק|כיוונתי פורק/],
        ["close", "סגירת נשם / מיכל", /סגירת נשם|סגירת הנשם|סגירת מיכל|סגרתי נשם/],
        ["diacetyl", "מנוחת דיאצטיל", /מנוחת דיאצ[י׳']?טיל|דיאצטיל/],
        ["hold", "השארת לחץ ללא שינוי", /השארת לחץ ללא שינוי/],
        ["dryhop", "דרייהופ", /כשות|דרייהופ/],
        ["bottom", "גיזוז מלמטה", /תחילת גיזוז מלמטה/],
        ["bottom-close", "סגירת גיזוז מלמטה", /סגירת גיזוז מלמטה/],
        ["other", "פעולה אחרת", /(?:^|[|\n])\s*אחר\s*[:：-]/],
    ];
    for (const [key, title, pattern] of labels) {
        if (pattern.test(notes)) add(key, title, key === "other" ? notes : undefined);
    }
    return actions;
}

function summaryDateKey(raw: string): string | null {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw);
    return match ? `${match[3].length === 2 ? "20" + match[3] : match[3]}-${match[2].padStart(2,"0")}-${match[1].padStart(2,"0")}` : null;
}

const dayCache = new Map<string, { expires: number; rows: Measurement[] }>();
async function readBatchDay(batch: string, day: string): Promise<Measurement[]> {
    const key = `${batch}:${day}`;
    const cached = dayCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.rows;
    // Existing measurement IDs start with YYYY-MM-DD. Restrict to the chosen
    // day; never download the whole archived batch or require a composite index.
    const snapshot = await getDocsFromServer(query(
        collection(db, "brews", batch, "measurements"),
        where(documentId(), ">=", day),
        where(documentId(), "<=", day + "\uf8ff"),
    ));
    recordReadAudit("Cellar history selected day", snapshot.size);
    const rows = snapshot.docs.map(item => ({ ...item.data(), id: item.id })) as Measurement[];
    if (dayCache.size >= 500) dayCache.delete(dayCache.keys().next().value!);
    dayCache.set(key, { expires: Date.now() + 5 * 60_000, rows });
    return rows;
}

export async function loadCellarActionHistory(day: string, activeTanks: Pick<Fermentor, "batchNumber" | "tankNumber" | "brewDate">[]) {
    // One existing cached summary page covers recent archived batches plus
    // current tanks (including long-running tanks outside the page).
    const page = await getBrewsSummaryPage(null, 100);
    const candidates = new Map<string, BatchIdentity>();
    for (const row of page.rows) {
        const batchNumber = cleanBatch(row.batchNumber);
        if (batchNumber && (!row.tankNumber || Number(row.tankNumber) > 1)) candidates.set(batchNumber, { ...row, tankNumber: row.tankNumber || "לא ידוע", batchNumber });
    }
    for (const tank of activeTanks) {
        const batchNumber = cleanBatch(tank.batchNumber);
        if (batchNumber && Number(tank.tankNumber) > 1 && (!candidates.has(batchNumber) || candidates.get(batchNumber)?.tankNumber === "לא ידוע")) {
            candidates.set(batchNumber, { batchNumber, tankNumber: String(tank.tankNumber), brewDate: tank.brewDate ?? "" });
        }
    }
    const eligible = Array.from(candidates.values()).filter(batch => {
        const brewed = summaryDateKey(batch.brewDate);
        return !brewed || brewed <= day;
    });
    const actions: HistoricalCellarAction[] = [];
    let failures = 0;
    // Limit concurrent reads, and don't represent failed requests as empty history.
    for (let i = 0; i < eligible.length; i += 8) {
        await Promise.all(eligible.slice(i, i + 8).map(async batch => {
            try {
                actions.push(...historicalMeasurementActions(batch, await readBatchDay(batch.batchNumber, day), day));
            } catch {
                failures++;
            }
        }));
    }
    actions.sort((a, b) => Number(a.tankNumber) - Number(b.tankNumber) || Number(b.batchNumber) - Number(a.batchNumber) || a.title.localeCompare(b.title));
    return { actions, failures, limited: page.hasMore };
}
