import type { Fermentor, ReadingToSend } from "../../App";
import { writeReadingsToSheets } from "../getAndPost/writeReadingToSheets";
import { setScheduledCellarRecommendationStatus, todayDateKey, type ScheduledCellarRecommendation } from "./scheduledCellarRecommendations";

export function scheduledFreeformNote(note: string): string {
    return `בוצע: ${note.trim()}`;
}

/** Both manual completion buttons use the same durable, batch-bound pathway. */
export async function completeScheduledFreeform(row: ScheduledCellarRecommendation, tank: Fermentor | undefined): Promise<"preview" | "submitted"> {
    if (row.actionType !== "other" || !row.note?.trim())
        throw new Error("לא נמצאה הוראה חופשית תקינה");
    const now = new Date();
    const today = todayDateKey(now);
    if (row.dueDate > today) throw new Error("מועד ההוראה טרם הגיע");
    const cleanBatch = (batch: unknown) => String(batch ?? "").replace("#", "").trim();
    if (!tank?.id || !tank.sheetUrl || !cleanBatch(row.batchNumber) ||
        cleanBatch(tank.batchNumber) !== cleanBatch(row.batchNumber) ||
        String(tank.tankNumber) !== String(row.tankNumber))
        throw new Error("המיכל או האצווה השתנו, או שחסר קישור לגיליון. יש לרענן ולבדוק.");
    // PR previews store scheduled instructions locally; never send these
    // synthetic decisions to production Firestore or the production Sheet.
    if (typeof window !== "undefined" && window.location.hostname.includes("--pr")) {
        await setScheduledCellarRecommendationStatus(row.id, "completed");
        return "preview";
    }
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const reading: ReadingToSend = {
        id: `${today}_${hh}${mm}`,
        tankId: tank.id,
        tankNumber: tank.tankNumber,
        batchNumber: tank.batchNumber,
        sheetUrl: tank.sheetUrl,
        notes: scheduledFreeformNote(row.note),
    };
    const results = await writeReadingsToSheets([reading], { scheduledFreeform: { id: row.id, resolvedDate: today } });
    if (!results.length || results.some(result => !result.success))
        throw new Error("לא ניתן לשמור את דיווח הביצוע");
    return "submitted";
}
