import { matchActualShipments } from "../../SERVICES/planning/shipmentActuals";
import BeerLoader from "../general/Loading";
import { useMemo, useState } from "react";
import type { Fermentor } from "../../App";
import type { Pallet } from "../../SERVICES/cooler/Pallettypes ";
import {
  addDays,
  emptyWeek,
  litersPerUnit,
  sameStyle,
  weekStart,
  weekNumber,
  type Actual,
  type BrewPlan,
  type Holiday,
  type Settings,
  type Tank,
  type WeekPlan,
} from "../../SERVICES/planning/planningEngine";
import { openRuns, shortDate, type ShipmentEvent } from "../../SERVICES/planning/dailyPlanner";
import {
  normalizeEmptyTankFlagsForSchedule,
  tankReleases,
  forecastUndatedTankReleasePackaging,
  assignableTankReleasesForWeek,
} from "../../SERVICES/planning/productionCycle";
import { resolvePackagingBrewId, type PackagingPlan } from "../../SERVICES/planning/planIdentity";
import { pendingPackagingDecisions } from "../../SERVICES/planning/packagingActuals";
import { displayStyle, weekIsClosed } from "../../SERVICES/planning/planningPresentation";
import { projectTankSchedules } from "../../SERVICES/planning/tankScheduleProjection";
import PlanningBrewAssignmentEditor from "./PlanningBrewAssignmentEditor";
import PlanningWeekGantt from "./PlanningWeekGantt";

type BrewWithAssignment = BrewPlan & {
  tankAssignmentStatus?: "tentative" | "confirmed";
  batchNumber?: string;
};

function assignmentStatus(brew: BrewPlan) {
  return (brew as BrewWithAssignment).tankAssignmentStatus;
}

function plannedBatch(brew: BrewPlan) {
  return (brew as BrewWithAssignment).batchNumber;
}

function confirmAssignedBrews(plan: WeekPlan): WeekPlan {
  return {
    ...plan,
    brews: plan.brews.map((brew) => brew.tankId
      ? { ...brew, tankAssignmentStatus: "confirmed" as const }
      : brew),
  };
}

function inferDatedEmptyTankFlags(
  plan: WeekPlan,
  tanks: Tank[],
  settings: Settings,
  actuals: Actual[],
): WeekPlan {
  const next = structuredClone(plan);
  const opened = openRuns([next], settings.products, actuals)
    .filter((run) => run.remaining > 0 && !!run.tankId);

  for (const tank of tanks) {
    const runs = opened
      .filter((run) => run.tankId === tank.id && !resolvePackagingBrewId(run, [next]))
      .sort((a, b) => (a.date ?? "9999-99-99").localeCompare(b.date ?? "9999-99-99") || a.key.localeCompare(b.key));
    if (!runs.length || runs.some((run) => !run.date)) continue;

    const plannedLiters = runs.reduce((sum, run) => {
      const product = settings.products.find((item) => item.id === run.productId);
      return sum + (product ? run.remaining * litersPerUnit(product) : 0);
    }, 0);
    if (tank.liters - plannedLiters >= 20) continue;

    const last = runs[runs.length - 1];
    next.packaging = next.packaging.map((run, index) => {
      if (run.tankId !== tank.id || resolvePackagingBrewId(run, [next])) return run;
      const key = run.id ?? `${next.id}:${run.productId}:${index}`;
      return { ...run, emptyTank: key === last.key };
    });
  }

  return next;
}

export default function PlanningBoard({
  settings,
  plans,
  tanks,
  brews,
  pallets: _pallets,
  actuals,
  shipments,
  today,
  holidays: _holidays,
  disabled,
  saveWeek,
  initialWeek,
  brewAssignmentOnly = false,
  onBrewAssignmentClose,
}: {
  settings: Settings;
  plans: WeekPlan[];
  tanks: Tank[];
  brews: Fermentor[];
  pallets: Pallet[];
  actuals: Actual[];
  shipments: ShipmentEvent[];
  today: string;
  holidays: Holiday[];
  disabled: boolean;
  saveWeek: (week: WeekPlan) => Promise<void>;
  initialWeek?: string;
  brewAssignmentOnly?: boolean;
  onBrewAssignmentClose?: () => void;
}) {
  const pickerStart = weekStart(today);
  const defaultPlanningWeek = addDays(pickerStart, 7);
  const [week, setWeek] = useState(() => initialWeek ?? defaultPlanningWeek);
  const [brewDraft, setBrewDraft] = useState<WeekPlan | null>(null);
  const [selectedPackaging, setSelectedPackaging] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const closed = weekIsClosed(week, today);
  const readOnly = disabled || closed;
  const current = plans.find((w) => w.id === week) ?? { ...emptyWeek(week), maxRuns: settings.preferredRuns };
  const releasePlans = useMemo(() => forecastUndatedTankReleasePackaging(plans, tanks, settings, today, actuals), [plans, tanks, settings, today, actuals]);
  // Do not reserve a physical tank forever merely because another week uses its
  // tankId. The canonical cycle validator below decides whether the previous
  // brew has actually emptied before a later brew. Keeping all releases visible
  // is required for legitimate tank reuse in later planning weeks.
  const allReleases = useMemo(
    () => tankReleases(brews, tanks, plans, settings, actuals, today),
    [brews, tanks, plans, settings, actuals, today],
  );
  const releases = useMemo(() => {
    // Use the same canonical availability gate as weekly recommendations,
    // with identical dated packaging and physical-cycle reconciliation.
    const schedules = projectTankSchedules(releasePlans, settings, today, tanks);
    return assignableTankReleasesForWeek(
      allReleases, schedules, brews, tanks, today, week,
      new Set(current.brews.map((brew) => brew.id)),
    );
  }, [allReleases, releasePlans, settings, today, tanks, brews, week, current.brews]);

  const productLabel = (id: string) => {
    const product = settings.products.find((item) => item.id === id);
    return product ? `${displayStyle(product.style)} · ${product.type === "crates" ? "ארגזים" : "חביות"}` : id;
  };

  const shipmentSummary = (() => {
    const matches = matchActualShipments(current.deliveries ?? [], shipments, settings.products);
    const pending = matches.filter((match) => match.status === "pending").flatMap((match) => match.planned.deliveries);
    const totals = new Map<string, number>();
    for (const delivery of pending) {
      totals.set(delivery.productId, (totals.get(delivery.productId) ?? 0) + Number(delivery.quantity || 0));
    }
    return [...totals].map(([productId, quantity]) => `${productLabel(productId)} · ${Math.round(quantity)}`);
  })();
  const brewSummary = current.brews.map((brew) => {
    if (!brew.tankId) return `${displayStyle(brew.style)} · טרם שובץ למיכל`;
    const source = brews.find((tank) => tank.id === brew.tankId);
    const tankNumber = source?.tankNumber ?? brew.tankId;
    const batch = plannedBatch(brew);
    const started = Number(source?.action) === 1 && (
      (batch && String(source?.batchNumber) === batch) ||
      (!batch && brew.date <= today && sameStyle(source?.beerStyle ?? "", brew.style))
    );
    if (started) {
      return `${displayStyle(brew.style)} · מיכל ${tankNumber} · בוצע${source?.batchNumber ? ` · אצווה ${source.batchNumber}` : ""}`;
    }
    const status = assignmentStatus(brew) === "tentative" ? "מוצע" : "מאושר";
    return `${displayStyle(brew.style)} · מיכל ${tankNumber} (${status})${batch ? ` · אצווה ${batch}` : ""}`;
  });
  const packagingLabel = (run: WeekPlan["packaging"][number]) => {
    if (run.nonInventoryStyle && run.nonInventoryType) {
      return `${displayStyle(run.nonInventoryStyle)} · ${run.nonInventoryType === "crates" ? "ארגזים" : "חביות"}`;
    }
    return productLabel(run.productId);
  };
  const packagingSummary = pendingPackagingDecisions(current, settings.products, actuals, brews).map((run) =>
    `${packagingLabel(run)} · ${Math.round(run.quantity)} · מיכל ${tanks.find((tank) => tank.id === run.tankId)?.number ?? run.tankNumber ?? "?"}${run.date ? ` · ${shortDate(run.date)}` : " · טרם שובץ ליום"}`,
  );

  function attachCanonicalBrewToEditedPackaging(next: WeekPlan): WeekPlan {
    const allForMatch = [...plans.filter((w) => w.id !== next.id), next];
    return {
      ...next,
      packaging: next.packaging.map((run) => {
        const saved = current.packaging.find((item) => item.id === run.id);
        const wasEdited = JSON.stringify(saved ?? null) !== JSON.stringify(run);
        if (!wasEdited || resolvePackagingBrewId(run as PackagingPlan, allForMatch)) return run;
        // Existing physical packaging must never be reidentified as the next
        // brew on the same tank, even if the style matches.
        const physical = tanks.find((tank) =>
          !!run.batchNumber &&
          String(tank.batch ?? "").replace("#", "").trim() === String(run.batchNumber).replace("#", "").trim() &&
          (tank.id === run.tankId || String(tank.number) === String(run.tankNumber ?? run.tankId))
        );
        if (physical) return run;
        if (!run.tankId || !run.date) return run;
        const runDate = run.date;
        const product = settings.products.find((item) => item.id === run.productId);
        const style = run.nonInventoryStyle ?? product?.style;
        if (!style) return run;
        const candidates = allForMatch
          .flatMap((week) => week.brews ?? [])
          .filter((brew) =>
            brew.tankId === run.tankId &&
            brew.date <= runDate &&
            sameStyle(brew.style, style) &&
            // An existing batch snapshot must never be overwritten by a
            // different cycle merely because tank/style/date happen to match.
            (!run.batchNumber ||
              (brew.batchNumber &&
                String(brew.batchNumber).replace("#", "").trim() ===
                  String(run.batchNumber).replace("#", "").trim())))
          .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
        const brew = candidates.at(-1);
        if (!brew) return run;
        return {
          ...run,
          brewId: brew.id,
          tankId: brew.tankId,
          ...(brew.batchNumber ? { batchNumber: brew.batchNumber } : {}),
        };
      }),
    };
  }

  async function persist(next: WeekPlan, confirmBrews = false) {
    if (weekIsClosed(next.id, today)) throw new Error("השבוע נסגר לתכנון בתחילת יום שישי.");
    next = attachCanonicalBrewToEditedPackaging(next);
    const confirmedNext = confirmBrews ? confirmAssignedBrews(next) : next;
    const effectiveNext = normalizeEmptyTankFlagsForSchedule(
      inferDatedEmptyTankFlags(confirmedNext, tanks, settings, actuals),
    );

    // All semantic validation and operational confirmations live at the shared
    // save boundary. The daily board must not preempt that assessment with
    // a first error from an unrelated old tank/week.
    setBusy(false);
    try {
      await saveWeek(effectiveNext);
    } finally {
      setBusy(true);
    }
    setBrewDraft(null);
    setSelectedPackaging(null);
    setMessage(confirmBrews ? "סדר הבישולים ושיבוצי המיכלים אושרו" : "לוח העבודה נשמר");
  }

  function openBrews() {
    if (readOnly) return;
    setBrewDraft(structuredClone(current));
  }

  async function selectPackaging(id: string) {
    if (readOnly || busy) return;
    if (!selectedPackaging) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ, או בחר אריזה אחרת כדי להחליף ביניהן.");
      return;
    }
    if (selectedPackaging === id) {
      setSelectedPackaging(null);
      setMessage("");
      return;
    }

    const next = structuredClone(current);
    const first = next.packaging.find((run) => run.id === selectedPackaging);
    const second = next.packaging.find((run) => run.id === id);
    if (!first || !second) {
      setSelectedPackaging(id);
      return;
    }

    if (!first.date && second.date) {
      first.date = second.date;
      setBusy(true);
      try {
        await persist(next);
        setMessage(`האריזה נוספה ל־${shortDate(second.date)} לצד האריזות שכבר שובצו ליום.`);
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "שיבוץ האריזה נכשל");
      } finally {
        setBusy(false);
        setSelectedPackaging(null);
      }
      return;
    }

    if (!first.date && !second.date) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ אותה.");
      return;
    }

    if (first.date === second.date) {
      setSelectedPackaging(id);
      setMessage("האריזה נבחרה. לחץ על יום כדי לשבץ אותה.");
      return;
    }

    const firstDate = first.date;
    const secondDate = second.date;
    first.date = secondDate;
    second.date = firstDate;
    setBusy(true);
    try {
      await persist(next);
      setMessage(firstDate && secondDate ? "ימי האריזות הוחלפו." : "האריזות הוחלפו בין היום לאזור ההמתנה.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "ההחלפה נכשלה");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  async function returnSelectedPackagingToWaiting() {
    if (!selectedPackaging || readOnly || busy) return;
    const next = structuredClone(current);
    const run = next.packaging.find((item) => item.id === selectedPackaging);
    if (!run) {
      setSelectedPackaging(null);
      return;
    }
    if (!run.date) {
      setSelectedPackaging(null);
      setMessage("האריזה כבר ממתינה לשיבוץ.");
      return;
    }

    delete run.date;
    setBusy(true);
    try {
      await persist(next);
      setMessage("האריזה הוחזרה לממתינות לשיבוץ.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "החזרת האריזה לממתינות נכשלה");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  async function assignSelectedPackagingToDate(date: string) {
    if (!selectedPackaging || readOnly || busy) return;
    const next = structuredClone(current);
    const run = next.packaging.find((item) => item.id === selectedPackaging);
    if (!run) {
      setSelectedPackaging(null);
      return;
    }
    if (run.date === date) {
      setSelectedPackaging(null);
      setMessage("האריזה כבר משובצת ליום הזה.");
      return;
    }

    run.date = date;
    setBusy(true);
    try {
      await persist(next);
      setMessage(`האריזה שובצה ל־${shortDate(date)}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "שיבוץ האריזה נכשל");
    } finally {
      setBusy(false);
      setSelectedPackaging(null);
    }
  }

  if (brewAssignmentOnly) {
    return <section className="bp-gantt-brew-assignment-only">
      {busy && <BeerLoader overlay message="שומר שיבוצי בישול…" />}
      <PlanningBrewAssignmentEditor
        initial={structuredClone(current)}
        allPlans={plans}
        brews={brews}
        releases={releases}
        exceptionReleases={allReleases}
        disabled={readOnly || busy}
        onSave={async (next) => {
          setBusy(true);
          try {
            await persist(next, true);
            onBrewAssignmentClose?.();
          } finally {
            setBusy(false);
          }
        }}
        onCancel={() => onBrewAssignmentClose?.()}
      />
    </section>;
  }

  return <section>
    {busy && !brewDraft && <BeerLoader overlay message="שומר את התכנון…" />}

    <div className="bp-section-heading">
      <div>
        <h2>לוח עבודה</h2>
        <p className="bp-muted">החלטות המשלוח והבישול הן שבועיות. האריזות משובצות ליום ביצוע.</p>
      </div>
    </div>

    <div className="bp-week-picker">
      {Array.from({ length: 8 }, (_, index) => addDays(pickerStart, index * 7)).map((value) => (
        <button key={value} aria-pressed={week === value} disabled={!!brewDraft} onClick={() => { setWeek(value); setSelectedPackaging(null); }}>
          שבוע {weekNumber(value)}<small>{shortDate(value)}</small>
        </button>
      ))}
    </div>

    <div className="bp-week-sticky" role="status">
      <b>שבוע {weekNumber(week)}</b>
      <span>{shortDate(week)}–{shortDate(addDays(week, 6))}</span>
      <small>{week === defaultPlanningWeek ? "שבוע התכנון הבא" : "לוח עבודה"}</small>
    </div>

    {closed && <p role="status">השבוע הסתיים לתכנון בתחילת יום שישי · צפייה בלבד.</p>}
    {message && <p role="status">{message}</p>}
    {!closed && current.maxRuns < 5 && <div className="bp-same-week-warning" role="status">
      <b>צריך 5 ימי אריזה השבוע?</b>
      <span>זו חריגה נקודתית לשבוע הזה בלבד. ברירת המחדל לשבועות אחרים לא תשתנה.</span>
      <button
        type="button"
        className="bp-action-warning"
        disabled={readOnly || busy}
        onClick={async () => {
          setBusy(true);
          setMessage("");
          try {
            await persist({ ...current, maxRuns: 5 });
            setMessage("מכסת האריזה לשבוע הזה הוגדלה ל־5 ימים.");
          } catch (error) {
            setMessage(error instanceof Error ? error.message : "שמירת חריגת האריזה נכשלה");
          } finally {
            setBusy(false);
          }
        }}
      >
        אפשר 5 ימי אריזה השבוע
      </button>
    </div>}

    <div className="bp-daily-sets bp-weekly-execution-sets">
      <article className="bp-daily-set is-delivery">
        <h3>משלוח לטמפו · שבועי</h3>
        <div><b>החלטה ליישום</b>{shipmentSummary.length ? shipmentSummary.map((item, index) => <span key={index}>{item}</span>) : <small>לא נקבע משלוח</small>}</div>
      </article>

      <article className="bp-daily-set is-brew">
        <h3>בישולים · שבועי</h3>
        <div><b>החלטות ליישום</b>{brewSummary.length ? brewSummary.map((item, index) => <span key={index}>{item}</span>) : <small>לא נקבעו בישולים</small>}</div>
        <small>מנהל העבודה קובע את סדר הבישולים ואת המיכל. מספרי האצווה מתעדכנים אוטומטית לפי הסדר.</small>
        <button type="button" disabled={readOnly || current.brews.length === 0} onClick={openBrews}>סדר ושיבוץ בישולים</button>
      </article>

      <article className="bp-daily-set is-packaging">
        <h3>אריזות · יומי</h3>
        <div><b>יתרות לשיבוץ וביצוע</b>{packagingSummary.length ? packagingSummary.map((item, index) => <span key={index}>{item}</span>) : <small>אין אריזות פתוחות השבוע</small>}</div>
      </article>
    </div>

    <PlanningWeekGantt
      settings={settings}
      plans={plans}
      tanks={tanks}
      actuals={actuals}
      sources={brews}
      week={week}
      onAssignPackagingToDate={assignSelectedPackagingToDate}
      onReturnPackagingToWaiting={returnSelectedPackagingToWaiting}
      selectedPackagingId={selectedPackaging}
      onSelectPackaging={selectPackaging}
    />

    {brewDraft && <div className="bp-modal-backdrop" role="presentation">
      <div className="bp-modal bp-planning-scroll-modal" role="dialog" aria-modal="true" aria-label="שיבוץ בישולים למיכלים">
        <PlanningBrewAssignmentEditor
          initial={brewDraft}
          allPlans={plans}
          brews={brews}
          releases={releases}
          disabled={readOnly || busy}
          onSave={async (next) => {
            setBusy(true);
            try { await persist(next, true); }
            finally { setBusy(false); }
          }}
          onCancel={() => setBrewDraft(null)}
        />
      </div>
    </div>}
  </section>;
}