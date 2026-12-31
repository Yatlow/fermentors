/** The date picker is merely a hint: Safari can emit values outside min/max. */
export const CELLAR_HISTORY_RANGE_DAYS = 30;

function realDate(value: string): Date | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(value + "T12:00:00");
    return Number.isFinite(date.getTime()) && dateKey(date) === value ? date : null;
}
function dateKey(date: Date): string {
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0")].join("-");
}

export function cellarHistoryMinDate(today: string): string {
    const date = realDate(today);
    if (!date) throw new Error("Invalid calendar day");
    date.setDate(date.getDate() - CELLAR_HISTORY_RANGE_DAYS);
    return dateKey(date);
}

export function cellarHistoryDateError(value: string, today: string): string {
    if (!value) return "";
    if (!realDate(value)) return "יש לבחור תאריך תקין";
    if (value < cellarHistoryMinDate(today) || value > today)
        return "ניתן לבחור תאריך מהיום ועד 30 ימים אחורה בלבד";
    return "";
}
