import { useMemo, useState } from "react";
import type { Fermentor } from "../../App";
import { completeScheduledFreeform } from "../../SERVICES/cellering/completeScheduledFreeform";
import {
  createScheduledCellarRecommendation,
  scheduledActionLabel,
  scheduledRecommendationCompletionDate,
  scheduledForTank,
  setScheduledCellarRecommendationStatus,
  todayDateKey,
  type PressureChangeDirection,
  type ScheduledCellarActionType,
  type ScheduledCellarRecommendation,
  type ScheduledCellarEvidenceMeasurement,
} from "../../SERVICES/cellering/scheduledCellarRecommendations";
import { scheduledDateValidationError } from "../../SERVICES/cellering/scheduledDatePolicy";
import { pressureDecisionContext, stripPressureChoiceInstructions } from "../../SERVICES/cellering/pressureDecisionCopy";
import "./ScheduledCellarRecommendationsPanel.css";

export type NaturalFutureCellarRecommendation = {
  id: string;
  actionType: ScheduledCellarActionType;
  label: string;
  dueDate?: string;
  detail?: string;
};

export type PressureDecisionCandidate = {
  reason: string;
};

type Props = {
  tank: Fermentor;
  tankNumber: string | number;
  batchNumber: string | number;
  rows: ScheduledCellarRecommendation[];
  measurements?: ScheduledCellarEvidenceMeasurement[];
  naturalFuture?: NaturalFutureCellarRecommendation[];
  pressureDecisionCandidate?: PressureDecisionCandidate;
};

function tomorrowKey(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return todayDateKey(date);
}

function displayDate(value: string): string {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}

export default function ScheduledCellarRecommendationsPanel({
  tank,
  tankNumber,
  batchNumber,
  rows,
  measurements = [],
  naturalFuture = [],
  pressureDecisionCandidate,
}: Props) {
  const [open, setOpen] = useState(false);
  const [actionType, setActionType] = useState<ScheduledCellarActionType>("carbTest");
  const [dueDate, setDueDate] = useState(tomorrowKey);
  const [note, setNote] = useState("");
  const [pressureDirection, setPressureDirection] = useState<PressureChangeDirection>("lower");
  const [targetPressure, setTargetPressure] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const existing = useMemo(
    () => scheduledForTank(rows, tankNumber, batchNumber).filter((row) =>
      !scheduledRecommendationCompletionDate(row, measurements)
    ),
    [rows, tankNumber, batchNumber, measurements],
  );

  const today = todayDateKey();
  const selectedDateError = scheduledDateValidationError(dueDate, today);
  const hasTodayPressureDecision = existing.some(
    (row) => row.actionType === "pressureChange" && row.dueDate <= today
  );

  const futureItems = useMemo(() => {
    const visibleManual = existing.filter((manual) =>
      !naturalFuture.some((natural) =>
        natural.actionType === manual.actionType &&
        Boolean(natural.dueDate) &&
        natural.dueDate === manual.dueDate
      )
    );

    return [
      ...naturalFuture.map((row) => ({
        key: `natural:${row.id}`,
        actionType: row.actionType,
        label: row.label,
        dueDate: row.dueDate,
        detail: row.detail,
        manualId: null as string | null,
        userDecision: false,
      })),
      ...visibleManual.map((row) => ({
        key: `manual:${row.id}`,
        actionType: row.actionType,
        label: `החלטת סלרינג · ${scheduledActionLabel(row.actionType)}`,
        dueDate: row.dueDate,
        detail: row.actionType === "pressureChange"
          ? stripPressureChoiceInstructions(row.note || "") || undefined
          : row.note || undefined,
        manualId: row.id,
        userDecision: true,
      })),
    ].sort((a, b) =>
      String(a.dueDate ?? "9999-99-99").localeCompare(String(b.dueDate ?? "9999-99-99"))
    );
  }, [existing, naturalFuture]);

  async function add() {
    // Recheck the clock at submission time; the form may have stayed open
    // across midnight, and mobile date widgets don't always enforce min.
    const dateError = scheduledDateValidationError(dueDate, todayDateKey());
    if (dateError) {
      setMessage(dateError);
      return;
    }
    if (actionType !== "other" && existing.some((row) => row.actionType === actionType && row.dueDate === dueDate)) {
      setMessage("כבר קיימת החלטת סלרינג מאותו סוג לתאריך הזה");
      return;
    }
    if (naturalFuture.some((row) => row.actionType === actionType && row.dueDate === dueDate)) {
      setMessage("כבר קיימת המלצת מערכת מאותו סוג לתאריך הזה");
      return;
    }

    let pressureTarget: number | undefined;
    if (actionType === "other" && !note.trim()) {
      setMessage("יש להזין את ההוראה לביצוע");
      return;
    }
    let scheduledNote = actionType === "other"
      ? note.trim()
      : `יש לבצע ${scheduledActionLabel(actionType)}${note.trim() ? ` · ${note.trim()}` : ""}`;
    if (actionType === "pressureChange") {
      pressureTarget = Number(targetPressure);
      if (!Number.isFinite(pressureTarget) || pressureTarget < 0 || pressureTarget > 5) {
        setMessage("יש להזין לחץ יעד תקין בין 0 ל-5 bar");
        return;
      }
      const directionLabel = pressureDirection === "raise" ? "העלאת" : "הורדת";
      scheduledNote = `יש לבצע ${directionLabel} לחץ ל-${pressureTarget} bar${note.trim() ? ` · ${note.trim()}` : ""}`;
    }

    setSaving(true);
    setMessage("");
    try {
      await createScheduledCellarRecommendation({
        tankNumber,
        batchNumber,
        actionType,
        dueDate,
        note: scheduledNote,
        source: "user",
        ...(actionType === "pressureChange"
          ? {
              pressureDirection,
              targetPressure: pressureTarget,
            }
          : {}),
      });
      setNote("");
      if (actionType === "pressureChange") setTargetPressure("");
      setOpen(false);
      setMessage("החלטת הסלרינג נשמרה");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "שמירת החלטת הסלרינג נכשלה");
    } finally {
      setSaving(false);
    }
  }

  async function addPressureDecision() {
    if (!pressureDecisionCandidate || hasTodayPressureDecision) return;
    const target = Number(targetPressure);
    if (!Number.isFinite(target) || target < 0 || target > 5) {
      setMessage("יש להזין לחץ יעד תקין בין 0 ל-5 bar");
      return;
    }

    const directionLabel = pressureDirection === "raise" ? "העלאת" : "הורדת";
    const context = pressureDecisionContext(pressureDecisionCandidate.reason);
    const decisionText = `${context ? `${context}. ` : ""}יש לבצע ${directionLabel} לחץ ל-${target} bar`;

    setSaving(true);
    setMessage("");
    try {
      await createScheduledCellarRecommendation({
        tankNumber,
        batchNumber,
        actionType: "pressureChange",
        dueDate: todayDateKey(),
        note: decisionText,
        pressureDirection,
        targetPressure: target,
        source: "user",
      });
      setTargetPressure("");
      setMessage("החלטת הסלרינג נוספה להמלצות של היום");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "שמירת החלטת הסלרינג נכשלה");
    } finally {
      setSaving(false);
    }
  }

  async function completeFreeform(id: string) {
    setSaving(true);
    setMessage("");
    try {
      const row = rows.find(item => item.id === id);
      if (!row) throw new Error("ההוראה כבר אינה זמינה");
      const result = await completeScheduledFreeform(row, tank);
      setMessage(result === "preview" ? "ההוראה סומנה כבוצעה בתצוגת הבדיקה" : "הביצוע נשמר ונשלח לסנכרון עם גיליון האצווה");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "סימון ההוראה כבוצעה נכשל");
    } finally {
      setSaving(false);
    }
  }

  async function cancel(id: string) {
    setSaving(true);
    setMessage("");
    try {
      await setScheduledCellarRecommendationStatus(id, "cancelled");
      setMessage("החלטת הסלרינג בוטלה ולא תוצג יותר");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "ביטול ההחלטה נכשל");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="scheduled-cellar-panel">
      <div className="scheduled-cellar-heading">
        <strong>המלצות עתידיות</strong>
        <button type="button" disabled={saving} onClick={() => {
          if (!open && scheduledDateValidationError(dueDate, todayDateKey())) {
            // Do not reopen the picker with yesterday's stale saved selection.
            setDueDate(todayDateKey());
          }
          setMessage("");
          setOpen((value) => !value);
        }}>
          {open ? "ביטול" : "+ המלצה"}
        </button>
      </div>

      {pressureDecisionCandidate && !hasTodayPressureDecision && (
        <div className="scheduled-pressure-decision">
          <strong>החלטת סלרינג בעקבות גיזוז לא תקין</strong>
          <small>{pressureDecisionCandidate.reason}</small>
          <div className="scheduled-pressure-decision-form">
            <select
              value={pressureDirection}
              onChange={(event) => setPressureDirection(event.target.value as PressureChangeDirection)}
            >
              <option value="lower">הורדת לחץ</option>
              <option value="raise">העלאת לחץ</option>
            </select>
            <input
              type="number"
              min="0"
              max="5"
              step="0.01"
              inputMode="decimal"
              value={targetPressure}
              placeholder="לחץ יעד (bar)"
              onChange={(event) => setTargetPressure(event.target.value)}
            />
            <button type="button" disabled={saving || !targetPressure} onClick={() => void addPressureDecision()}>
              {saving ? "שומר…" : "הוסף להיום"}
            </button>
          </div>
        </div>
      )}

      {futureItems.length === 0 ? (
        <small className="scheduled-cellar-empty">אין המלצות עתידיות למיכל הזה</small>
      ) : (
        <div className="scheduled-cellar-list">
          {futureItems.map((row) => (
            <div
              className={`scheduled-cellar-row${row.userDecision ? " user-decision" : ""}`}
              key={row.key}
            >
              <div>
                <b>{row.label}</b>
                <span>
                  {row.dueDate ? displayDate(row.dueDate) : "מועד יחושב לפי התהליך"}
                  {row.detail ? ` · ${row.detail}` : ""}
                </span>
              </div>
              {row.manualId && (
                <div className="scheduled-cellar-actions">
                  {row.actionType === "other" && row.dueDate && row.dueDate <= today && (
                    <button type="button" disabled={saving} onClick={() => void completeFreeform(row.manualId!)}>בוצע</button>
                  )}
                  <button type="button" disabled={saving} onClick={() => void cancel(row.manualId!)}>בטל</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {open && (
        <div className="scheduled-cellar-form">
          <select
            value={actionType}
            onChange={(event) => {
              const nextActionType = event.target.value as ScheduledCellarActionType;
              setActionType(nextActionType);
              if (nextActionType === "pressureChange") {
                setDueDate(todayDateKey());
              }
            }}
          >
            <option value="carbTest">בדיקת גיזוז</option>
            <option value="yeastDrop">הורדת שמרים</option>
            <option value="bottomCarbonation">גיזוז מלמטה</option>
            <option value="coolDown">קירור</option>
            <option value="other">אחר — הוראה חופשית</option>
            <option value="pressureChange">שינוי לחץ</option>
          </select>
          <input
            type="date"
            min={today}
            value={dueDate}
            aria-invalid={Boolean(selectedDateError)}
            onChange={(event) => {
              setDueDate(event.target.value);
              setMessage("");
            }}
          />
          {selectedDateError && (
            <small className="scheduled-cellar-date-error" role="alert">
              {selectedDateError}
            </small>
          )}
          {actionType === "pressureChange" && (
            <>
              <select
                value={pressureDirection}
                onChange={(event) => setPressureDirection(event.target.value as PressureChangeDirection)}
              >
                <option value="lower">הורדת לחץ</option>
                <option value="raise">העלאת לחץ</option>
              </select>
              <input
                type="number"
                min="0"
                max="5"
                step="0.01"
                inputMode="decimal"
                value={targetPressure}
                placeholder="לחץ יעד (bar)"
                onChange={(event) => setTargetPressure(event.target.value)}
              />
            </>
          )}
          {actionType === "other" ? (
            <textarea rows={3} maxLength={500} value={note} placeholder="מה יש לבצע? למשל: לדחוף CO₂ מלמטה בבועות גדולות" aria-label="הוראה חופשית לביצוע" onChange={(event) => setNote(event.target.value)} />
          ) : (
            <input value={note} maxLength={500} placeholder="הערה (אופציונלי)" onChange={(event) => setNote(event.target.value)} />
          )}
          <button
            type="button"
            disabled={saving || Boolean(selectedDateError) || (actionType === "pressureChange" && !targetPressure) || (actionType === "other" && !note.trim())}
            onClick={() => void add()}
          >
            {saving ? "שומר…" : "שמירה"}
          </button>
        </div>
      )}

      {message && <small className="scheduled-cellar-message">{message}</small>}
    </section>
  );
}
