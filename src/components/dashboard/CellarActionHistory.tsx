import { useEffect, useState } from "react";
import type { Fermentor } from "../../App";
import { loadCellarActionHistory, type HistoricalCellarAction } from "../../SERVICES/cellering/cellarActionHistory";
import { scheduledActionLabel, subscribeCompletedScheduledCellarRecommendationsToday, type ScheduledCellarRecommendation } from "../../SERVICES/cellering/scheduledCellarRecommendations";

export default function CellarActionHistory({ day, brews }: { day: string; brews: Fermentor[] }) {
    const [result, setResult] = useState<Awaited<ReturnType<typeof loadCellarActionHistory>> | null>(null);
    const [completed, setCompleted] = useState<ScheduledCellarRecommendation[] | null>(null);
    const [error, setError] = useState("");
    const [scheduleError, setScheduleError] = useState(false);
    const [retry, setRetry] = useState(0);
    const identity = JSON.stringify(brews.filter(tank => Number(tank.action) === 1)
        .map(tank => ({ batchNumber: tank.batchNumber, tankNumber: tank.tankNumber, brewDate: tank.brewDate })));
    useEffect(() => {
        let cancelled = false;
        setResult(null);
        setError("");
        void loadCellarActionHistory(day, JSON.parse(identity)).then(value => {
            if (!cancelled) setResult(value);
        }).catch(() => { if (!cancelled) setError("לא ניתן לטעון את היסטוריית המדידות"); });
        return () => { cancelled = true; };
    }, [day, identity, retry]);
    useEffect(() => {
        setCompleted(null);
        setScheduleError(false);
        return subscribeCompletedScheduledCellarRecommendationsToday(setCompleted, () => setScheduleError(true), day);
    }, [day, retry]);

    const actions: HistoricalCellarAction[] = (result?.actions ?? []).map(action => ({ ...action }));
    for (const row of completed ?? []) {
        // Structured measurements already establish these actions; free-text
        // decisions have no measurement evidence and retain their full wording.
        const title = scheduledActionLabel(row.actionType);
        const existing = actions.find(action =>
            action.batchNumber.replace("#", "") === row.batchNumber.replace("#", "") &&
            row.actionType !== "other" && (action.title === title ||
             (row.actionType === "pressureChange" && action.title === "שינוי לחץ") ||
             (row.actionType === "coolDown" && action.title === "התחלת קירור")));
        if (existing) {
            if (row.note) existing.detail = [existing.detail, row.note].filter(Boolean).join(" · ");
        } else {
            actions.push({ id: `scheduled-${row.id}`, tankNumber: row.tankNumber, batchNumber: row.batchNumber, title, detail: row.note });
        }
    }
    actions.sort((a, b) => Number(a.tankNumber) - Number(b.tankNumber));
    return <div className="health-completed-actions-list" aria-live="polite">
        {(!result && !error || !completed && !scheduleError) && <small>טוען פעולות לתאריך שנבחר…</small>}
        {(error || scheduleError || Boolean(result?.failures)) && <div role="alert">
            {error || "חלק מהנתונים לא נטענו"} <button type="button" onClick={() => setRetry(n => n + 1)}>נסה שוב</button>
        </div>}
        {actions.map(action => <div className="health-completed-action" key={action.id}>
            <span>✓ מיכל {action.tankNumber} · אצווה {action.batchNumber} · {action.title}</span>
            {action.detail && <small>{action.detail}</small>}
        </div>)}
        {result && completed && !actions.length && !result.failures && <small>לא נמצאו פעולות מתועדות בתאריך זה.</small>}
        {result?.limited && <small>היסטוריה מתוך 100 האצוות האחרונות והמיכלים הפעילים.</small>}
    </div>;
}
