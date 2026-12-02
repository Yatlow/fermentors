import { type Actual, type Settings, type Tank, type WeekPlan } from "./planningEngine";
import { futureTanks } from "./dailyPlanner";
import { planningWeekIssues } from "./planningValidation";
import { forecastUndatedTankReleasePackaging, validateBrewReleaseIssues, validateProductionIssues, type TankSource, type PlanningValidationIssue } from "./productionCycle";

/**
 * The weekly planner, Gantt editor and daily board must not have different
 * integrity guarantees. Run this gate for every persisted weekly decision.
 *
 * Old reported work and old invalid legacy decisions are retained verbatim.
 * This gate rejects newly introduced errors; it never edits historical rows.
 * Undated packaging and unassigned brewing remain valid weekly *drafts*.
 */
export type PlanningDecisionInput = {
  before: WeekPlan[];
  after: WeekPlan[];
  edited: WeekPlan;
  previous?: WeekPlan;
  settings: Settings;
  tanks: Tank[];
  sources: TankSource[];
  actuals: Actual[];
  today: string;
};

export type PlanningDecisionAssessment = { blocking: string[]; warnings: string[] };

// Operational rules are estimates/preferences, not physical data integrity.
// Keep this allowlist narrow: an unrecognized error is always blocking.
export function isOperationalWeekWarning(message: string): boolean {
  return /חורגים מקיבולת|יותר מפריט אריזה אחד מסוג|חריגה ממכסת ימי האריזה השבועית|אין אריזה רגילה בשישי או שבת|בישול רגיל משובץ בימים שני–רביעי בלבד/.test(message);
}

export function isOperationalProductionWarning(issue: PlanningValidationIssue): boolean {
  return !!issue.volumeAdjustment || /לפני מועד ההבשלה|פיצול לימים שונים מותר רק|ניתן לפצל לכל היותר לשני ימי אריזה|לא ניתן לסמן סיום — נשארת כמות/.test(issue.message);
}

export function assessPlanningDecisionChange(args: PlanningDecisionInput, flexible = true): PlanningDecisionAssessment {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const finish = () => ({ blocking: [...new Set(blocking)], warnings: [...new Set(warnings)] });
  const { before, after, edited, previous, settings, tanks, sources, actuals, today } = args;
  const changed = (key: "deliveries" | "packaging" | "brews") =>
    JSON.stringify(previous?.[key] ?? []) !== JSON.stringify(edited[key] ?? []);
  const commitmentsChanged = changed("deliveries") || changed("packaging") || changed("brews");
  const limitsChanged = edited.maxRuns !== previous?.maxRuns ||
    edited.allowExceptions !== previous?.allowExceptions;
  if (!commitmentsChanged && !limitsChanged) return finish();

  const older = new Map((previous?.brews ?? []).map((brew) => [brew.id, brew]));
  for (const brew of edited.brews) {
    if (brew.date < today && JSON.stringify(older.get(brew.id)) !== JSON.stringify(brew))
      blocking.push("לא ניתן ליצור או לשנות בישול שתאריכו כבר עבר");
  }

  // Old recorded brews can occur earlier in the *current* week. The weekly
  // validator should not reject an unrelated future shipment because they
  // exist. The old brews are still included in production cycle projections.
  const activeEdited = {
    ...edited,
    brews: edited.brews.filter((brew) => brew.date >= today),
  };
  // Compare the entire violation set. A historical failure on Monday must
  // not hide a new violation on Tuesday when both share a common validator.
  const beforeWeek = previous ? {
    ...previous,
    brews: previous.brews.filter((brew) => brew.date >= today),
  } : { ...edited, deliveries: [], packaging: [], brews: [],
    allowExceptions: false, maxRuns: settings.preferredRuns };
  const existingErrors = new Set(planningWeekIssues(beforeWeek, settings, before, today, flexible ? { operationalFrom: today } : undefined));
  for (const error of planningWeekIssues(activeEdited, settings, after, today, flexible ? { operationalFrom: today } : undefined)) {
    if (!existingErrors.has(error))
      (flexible && isOperationalWeekWarning(error) ? warnings : blocking).push(error);
  }

  // Pure shipment changes should not repeatedly validate a historically
  // completed physical batch or expensive tank schedules.
  if (!changed("packaging") && !changed("brews")) return finish();

  // Both validators report ALL independent violations with stable row keys.
  // A historic failure on tank A may remain unchanged while an edit introduces
  // a different error on tank B or a different future brew in the same week.
  // Comparing only the first error string, or re-running the same first-error
  // validator per week, was not sufficient to protect the complete horizon.
  const newViolations = (
    oldIssues: PlanningValidationIssue[], newIssues: PlanningValidationIssue[],
  ): PlanningValidationIssue[] => {
    const oldKeys = new Set(oldIssues.map((issue) => JSON.stringify([issue.key, issue.message])));
    return newIssues.filter((issue) => !oldKeys.has(JSON.stringify([issue.key, issue.message])));
  };
  // Keep the entire actual allocation pool and all canonical brew identities.
  // Only the validation output is limited to dated pending work.
  if (changed("packaging") || changed("brews")) {
    const options = { sources, datedOnly: true, collectOperationalWarnings: flexible };
    const earlierProduction = validateProductionIssues(
      before, settings, futureTanks(tanks, before, settings), actuals, today, options,
    );
    const afterProduction = validateProductionIssues(
      after, settings, futureTanks(tanks, after, settings), actuals, today, options,
    );
    const add = (issue: PlanningValidationIssue) =>
      (flexible && isOperationalProductionWarning(issue) ? warnings : blocking).push(issue.message);
    newViolations(earlierProduction, afterProduction).forEach(add);
    // Weekly quantities are editable estimates even before choosing a day.
    // Project undated decisions only for the volume advisory; the inferred
    // dates are never persisted or used as proof of physical production.
    if (flexible && changed("packaging") &&
        (edited.packaging.some((run) => !run.date) || previous?.packaging.some((run) => !run.date))) {
      const estimateIssues = (plans: WeekPlan[]) => validateProductionIssues(
        forecastUndatedTankReleasePackaging(plans, tanks, settings), settings,
        futureTanks(tanks, plans, settings), actuals, today, options,
      ).filter((issue) => !!issue.volumeAdjustment);
      newViolations(estimateIssues(before), estimateIssues(after)).forEach(add);
    }
    const oldRuns = new Map((previous?.packaging ?? []).map((run) => [run.id, run]));
    for (const run of edited.packaging) {
      const old = oldRuns.get(run.id);
      if (!old || JSON.stringify(run) === JSON.stringify(old)) continue;
      const key = `pack:${edited.id}:${run.id}`;
      const worsened = run.quantity > old.quantity ||
        (!!run.date && !!old.date && run.date < old.date) ||
        run.tankId !== old.tankId || run.batchNumber !== old.batchNumber ||
        run.brewId !== old.brewId || run.productId !== old.productId;
      if (worsened)
        afterProduction.filter((issue) => issue.key === key &&
          earlierProduction.some((prior) => prior.key === key && prior.message === issue.message)).forEach(add);
    }
  }

  // An unrelated old brew-release failure can no longer hide a new future
  // conflict on the same tank or a different tank.
  const oldRelease = validateBrewReleaseIssues(
    sources, tanks, before, settings, actuals, today, undefined, { collectOperationalWarnings: flexible },
  );
  const afterRelease = validateBrewReleaseIssues(
    sources, tanks, after, settings, actuals, today, undefined, { collectOperationalWarnings: flexible },
  );
  for (const issue of newViolations(oldRelease, afterRelease)) {
    // Estimated work volume is advisory. Actual overlap and missing release
    // evidence remain blocking, even when other operational warnings are approved.
    const estimatedVolume = /נפח העבודה המחושב לבישול/.test(issue.message);
    (flexible && estimatedVolume ? warnings : blocking).push(issue.message);
  }
  return finish();
}

/** Strict legacy API retained for callers/tests that require a hard feasibility gate. */
export function validatePlanningDecisionChange(args: PlanningDecisionInput): string | null {
  return assessPlanningDecisionChange(args, false).blocking[0] ?? null;
}
