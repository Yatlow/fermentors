import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { doc, updateDoc } from "firebase/firestore";
import { db } from "../../firebase";
import { completedDailyRoundKpi, fermentationGraceEnd, graceDayStart, measurementGraceTankIds, timestampMillis, requiresFermentationPlatoPh } from "../../SERVICES/dashboard/cellarGrace";
import { cellarBadgeFieldsForDay } from "../../SERVICES/dashboard/cellarMeasurementBadge";
import { CELLAR_CELEBRATION_ACK_KEY, evaluateCellarCelebration, type SettledCellarScore } from "../../SERVICES/dashboard/cellarCelebrationPolicy";
import { calculateActionKpis } from "../../SERVICES/dashboard/actionKpis";
import { isCellarPressureActionNote } from "../../SERVICES/cellering/cellarActionState";
import { stripPressureChoiceInstructions } from "../../SERVICES/cellering/pressureDecisionCopy";
import { LightbulbOff, Undo2, UserShield, FlaskConical, Bubbles, ThermometerSnowflake, Gauge, Hop, ThermometerSun, Stethoscope, ClockPlus } from "lucide-react";
import type { Fermentor } from "../../App";
import {
    calcCelleringRecomendations,
    type Measurement,
} from "../../SERVICES/cellering/calculateCelleringRecomendations";
import { bottomCarbonationRecommendation } from "../../SERVICES/cellering/bottomCarbonation";
import { cellarRecommendationTitle, cellarIgnoredActionTitle, type CellarTitleVariant } from "../../SERVICES/dashboard/cellarRecommendationTitles";
import { hasActualCooling } from "../../SERVICES/cellering/neglectAfterCooling";
import { isCompletedYeastDrop } from "../../SERVICES/cellering/coolingYeastTiming";
import { cellarHistoryDateError, cellarHistoryMinDate } from "../../SERVICES/cellering/cellarHistoryDatePolicy";
import { completeScheduledFreeform } from "../../SERVICES/cellering/completeScheduledFreeform";
import { completedCellarMeasurementDetails } from "../../SERVICES/cellering/completedCellarMeasurementDetails";
import {
    getMeasurementsByBatch,
    MEASUREMENTS_UPDATED_EVENT,
} from "../../SERVICES/getAndPost/gettAllDataByBatch";
import type { SpecChart } from "../../SERVICES/getAndPost/getSpecsFromFb";
import {
    DAILY_FIELD_LABELS,
    calculateCellarHealthScore,
    dailyMeasurementProgress,
    healthBand,
    healthActionPoints,
    isActionableHealthRecommendation,
    localDateKey,
    measurementDateKey,
    type MeasurementIssue,
    type ScoredRecommendation,
} from "../../SERVICES/dashboard/healthModel";
import { getPlannedPackagingContainerNumbers } from "../reports/PackagingReportsView";
import { shouldShowWednesdayPackagingCarb } from "../../SERVICES/dashboard/weeklyCarbRoutine";
import {
    dueScheduledForTank,
    hasUpcomingBottomCarbonationDecision,
    scheduledActionLabel,
    scheduledPressureDecisionConflictText,
    scheduledRecommendationCompletionDate,
    setScheduledCellarRecommendationStatus,
    subscribeCompletedScheduledCellarRecommendationsToday,
    subscribeScheduledCellarRecommendations,
    type ScheduledCellarRecommendation,
    type ScheduledCellarActionType,
    type PressureChangeDirection,
} from "../../SERVICES/cellering/scheduledCellarRecommendations";
import { automaticIgnoredRecommendationsForTank, partitionAutomaticallyIgnoredRecommendations, type AutomaticallyIgnoredCellarRecommendation } from "../../SERVICES/cellering/autoIgnoredCellarRecommendations";
import {
    ignoreCellarRecommendation,
    isRecommendationIgnored,
    restoreIgnoredCellarRecommendation,
    subscribeIgnoredCellarRecommendationsToday,
    type IgnoredCellarRecommendation,
} from "../../SERVICES/cellering/ignoredCellarRecommendations";
import BeerCelebration from "../../COMPONENTS/BeerCelebration";
import { RobotVacuum } from "./QuickTankReportBox";
import "./HealthDashboard.css";
import CellarActionHistory from "./CellarActionHistory";

type Severity = "critical" | "warning" | "info";

type HealthAlert = {
    id: string;
    severity: Severity;
    title: string;
    detail: string;
    tankNumber?: string;
    batchNumber?: string;
    recommendationKey?: string;
    scheduledActionType?: ScheduledCellarActionType | "ventAdjust";
    pressureDirection?: PressureChangeDirection;
    targetPressure?: number;
    pressureChoice?: "changeOrHold";
    pressureSuggestion?: "lower" | "raise";
    carbonationTestOutOfSpec?: boolean;
    importance?: number;
    dismissible?: boolean;
    userDecision?: boolean;
    reviewOnly?: boolean;
};

type Recommendation = {
    titleVariant?: CellarTitleVariant;
    scheduledNote?: string;
    actionType?: ScheduledCellarActionType | "ventAdjust";
    pressureDirection?: PressureChangeDirection;
    targetPressure?: number;
    pressureChoice?: "changeOrHold";
    pressureSuggestion?: "lower" | "raise";
    carbonationTestOutOfSpec?: boolean;
    req?: boolean | "" | 0 | null;
    display?: boolean;
    reason?: string;
    importance?: number;
    userDecision?: boolean;
    reviewOnly?: boolean;
};

type KeyedRecommendation = Recommendation & {
    recommendationKey: string;
};

type CompletedCellarAction = {
    id: string;
    batchNumber?: string;
    tankNumber: string;
    title: string;
    detail?: string;
    importance: number;
    points: number;
};

type DailyCellarAction = {
    id: string;
    tankNumber: string;
    title: string;
    detail?: string;
    /** False when the same physical action is already represented by a scored recommendation. */
    scoreEligible?: boolean;
};

type DailyActionProgress = {
    yeastRequired: number;
    yeastCompleted: number;
    carbRequired: number;
    carbCompleted: number;
};

type CellarAnalysis = {
    /** Prevent a previous day's async analysis from triggering today's celebration. */
    analyzedDay: string | null;
    alerts: HealthAlert[];
    autoIgnored: AutomaticallyIgnoredCellarRecommendation[];
    scoreRecommendations: ScoredRecommendation[];
    completedActions: CompletedCellarAction[];
    dailyActions: DailyCellarAction[];
    dailyActionProgress: DailyActionProgress;
    measurementProgress: MeasurementIssue[];
    checkedTanks: number;
    completeMeasurementTankNumbers: string[];
};

type Props = {
    brews: Fermentor[];
    specs: SpecChart | null;
    recommendationsOnly?: boolean;
    /** In the dashboard, show only active recommendations; keep the score engine running. */
    compactRecommendations?: boolean;
    /** Live server-confirmed plan from the owning Dashboard, shared with tank cards. */
    plannedPackagingDates?: Record<string, string>;
};

const EMPTY_DAILY_ACTION_PROGRESS: DailyActionProgress = {
    yeastRequired: 0,
    yeastCompleted: 0,
    carbRequired: 0,
    carbCompleted: 0,
};

const EMPTY_ANALYSIS: CellarAnalysis = {
    analyzedDay: null,
    alerts: [],
    autoIgnored: [],
    scoreRecommendations: [],
    completedActions: [],
    dailyActions: [],
    dailyActionProgress: EMPTY_DAILY_ACTION_PROGRESS,
    measurementProgress: [],
    checkedTanks: 0,
    completeMeasurementTankNumbers: [],
};

function tankLabel(tank: Fermentor): string {
    return String(tank.tankNumber ?? tank.uid ?? tank.id);
}

function isHotTank(tank: Fermentor): boolean {
    return requiresFermentationPlatoPh(tank);
}

function activeRecommendations(
    result: Awaited<ReturnType<typeof calcCelleringRecomendations>>,
    extras: Array<{ recommendationKey: string; recommendation: Recommendation }> = []
): KeyedRecommendation[] {
    const candidates: Array<{ recommendationKey: string; recommendation?: Recommendation | null }> = [
        ...extras,
        { recommendationKey: "dryHop", recommendation: result?.requiresDryHop },
        { recommendationKey: "pressureClose", recommendation: result?.requiresPresureClose },
        { recommendationKey: "warmYeastDrop", recommendation: result?.requiresWarmYeastDrop },
        { recommendationKey: "warmYeastDropCompletion", recommendation: result?.requiresWarmYeastDropCompletion },
        { recommendationKey: "yeastDropAfterCooling", recommendation: result?.requiersYeastDropAfterCooling },
        { recommendationKey: "coldYeastDropCompletion", recommendation: result?.requiresColdYeastDropCompletion },
        { recommendationKey: "wedYeastDropOnThu", recommendation: result?.requiiersWedYeastDropOnThus },
        { recommendationKey: "carbTest", recommendation: result?.requiresCarbTest },
        { recommendationKey: "bottomCarbonation", recommendation: result?.requiredBottomCarbonation },
        { recommendationKey: "diacetylRest", recommendation: result?.requiersDiacytelRest },
        { recommendationKey: "neglectedStatus", recommendation: result?.neglectedStatus },
        { recommendationKey: "coolDown", recommendation: result?.requiresToCoolDown },
        { recommendationKey: "pressureAdjustment", recommendation: result?.requiredPressureAdjustment },
    ];

    const active = candidates
        .filter((item): item is { recommendationKey: string; recommendation: Recommendation } => Boolean(item.recommendation))
        .filter((item) => isActionableHealthRecommendation(item.recommendation))
        .map((item) => ({ ...item.recommendation, recommendationKey: item.recommendationKey }))
        .sort((a, b) => Number(b.importance ?? 1) - Number(a.importance ?? 1));

    const yeastKeys = new Set([
        "warmYeastDrop",
        "warmYeastDropCompletion",
        "yeastDropAfterCooling",
        "coldYeastDropCompletion",
        "wedYeastDropOnThu",
    ]);
    const highestPriorityYeast = active.find((item) => yeastKeys.has(item.recommendationKey));
    return active.filter((item) =>
        !yeastKeys.has(item.recommendationKey) || item === highestPriorityYeast
    );
}

function recommendationSeverity(importance: number): Severity {
    if (importance >= 3) return "critical";
    if (importance >= 2) return "warning";
    return "info";
}



const severityOrder: Record<Severity, number> = {
    critical: 3,
    warning: 2,
    info: 1,
};

export default function HealthDashboard({ brews, specs, recommendationsOnly = false, compactRecommendations = false, plannedPackagingDates, onRecommendedTanksChange, onOpenRecommendationCountChange, onPendingMeasurementTanksChange }: Props & { onPendingMeasurementTanksChange?: (tankNumbers: string[]) => void; onRecommendedTanksChange?: (numbers: string[]) => void; onOpenRecommendationCountChange?: (count: number) => void }) {
    const [expanded, setExpanded] = useState(recommendationsOnly);
    const [analysis, setAnalysis] = useState<CellarAnalysis>(EMPTY_ANALYSIS);
    const [analyzing, setAnalyzing] = useState(true);
    const hasCompletedInitialAnalysis = useRef(false);
    const [measurementRefresh, setMeasurementRefresh] = useState(0);
    // The calendar day drives only date-scoped subscriptions. The existing
    // measurement/grace timer remains responsible for 00:00 / 04:00 analysis.
    const [calendarDay, setCalendarDay] = useState(() => localDateKey(new Date()));
    const measurementRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [scheduledRecommendations, setScheduledRecommendations] = useState<ScheduledCellarRecommendation[]>([]);
    const [completedScheduledToday, setCompletedScheduledToday] = useState<ScheduledCellarRecommendation[]>([]);
    const [ignoredRecommendations, setIgnoredRecommendations] = useState<IgnoredCellarRecommendation[]>([]);
    // Do not show yesterday's listener snapshot while today's data loads.
    const completedScheduledForCalendarDay = useMemo(
        () => completedScheduledToday.filter((row) => row.status === "completed" && row.resolvedDate === calendarDay),
        [completedScheduledToday, calendarDay]
    );
    const ignoredRecommendationsForCalendarDay = useMemo(
        () => ignoredRecommendations.filter((row) => row.ignoredDate === calendarDay),
        [ignoredRecommendations, calendarDay]
    );
    const [ignoreSavingId, setIgnoreSavingId] = useState<string | null>(null);
    const [actionError, setActionError] = useState("");
    const [requestedHistoryDate, setHistoryDate] = useState("");
    const [historyError, setHistoryError] = useState("");
    const historyMin = cellarHistoryMinDate(calendarDay);
    // A previously selected date can also leave the range at midnight.
    const historyDate = cellarHistoryDateError(requestedHistoryDate, calendarDay) ? "" : requestedHistoryDate;
    // Per-day, per-session operator opt-in. This is not a Firestore manual
    // ignore and never changes the underlying weekend recommendation rule.
    const [restoredAutoIds, setRestoredAutoIds] = useState<Set<string>>(() => {
        if (typeof window === "undefined") return new Set();
        try {
            const stored = JSON.parse(window.sessionStorage.getItem("cellar-restored-auto-recommendations-v1") || "[]");
            return new Set<string>(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
        } catch {
            return new Set();
        }
    });
    const autoResolvedScheduledIds = useRef(new Set<string>());

    // The broad active-decisions listener is long-lived: never re-query it
    // at midnight or 04:00 just because the daily presentation changed.
    useEffect(() => subscribeScheduledCellarRecommendations(
        setScheduledRecommendations,
        (error) => console.error("Failed loading scheduled cellar recommendations for health:", error)
    ), []);

    // Only the two narrow date-scoped listeners switch their query at midnight.
    // Cleanup and day checks protect against delayed snapshots from yesterday.
    useEffect(() => {
        let disposed = false;
        const isCurrentDay = () => !disposed && calendarDay === localDateKey(new Date());
        const unsubscribeCompleted = subscribeCompletedScheduledCellarRecommendationsToday(
            (rows) => { if (isCurrentDay()) setCompletedScheduledToday(rows); },
            (error) => console.error("Failed loading completed scheduled cellar recommendations:", error),
            calendarDay
        );
        const unsubscribeIgnored = subscribeIgnoredCellarRecommendationsToday(
            (rows) => { if (isCurrentDay()) setIgnoredRecommendations(rows); },
            (error) => console.error("Failed loading ignored cellar recommendations for health:", error),
            calendarDay
        );
        return () => {
            disposed = true;
            unsubscribeCompleted();
            unsubscribeIgnored();
        };
    }, [calendarDay]);

    useEffect(() => {
        // A single report may update the cache more than once (optimistic write,
        // reconciliation). Coalesce these notifications into one analysis pass.
        const refresh = () => {
            if (measurementRefreshTimer.current !== null) clearTimeout(measurementRefreshTimer.current);
            measurementRefreshTimer.current = setTimeout(() => {
                measurementRefreshTimer.current = null;
                setMeasurementRefresh((current) => current + 1);
            }, 180);
        };
        window.addEventListener(MEASUREMENTS_UPDATED_EVENT, refresh);
        return () => {
            window.removeEventListener(MEASUREMENTS_UPDATED_EVENT, refresh);
            if (measurementRefreshTimer.current !== null) clearTimeout(measurementRefreshTimer.current);
        };
    }, []);

    // Recalculate only at a meaningful grace boundary (12h, 00:00 or 04:00),
    // rather than re-reading every tank on every minute tick.
    useEffect(() => {
        const now = new Date();
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
        const nextGraceBoundary = graceDayStart(now);
        nextGraceBoundary.setDate(nextGraceBoundary.getDate() + 1);
        const upcomingTwelveHourEnds = brews
            .filter(tank => Number(tank.action) === 1)
            .map(tank => fermentationGraceEnd(tank))
            .filter((end): end is number => end !== null && end > now.getTime());
        // A future-dated transfer-end entry must switch from the ACTION-1
        // fallback clock at its actual event time, not only at midnight.
        const upcomingTransferCompletions = brews
            .filter(tank => Number(tank.action) === 1)
            .map(tank => timestampMillis(tank.fermentationTransferCompletedAt))
            .filter((end): end is number => end !== null && end > now.getTime());
        const next = Math.min(midnight, nextGraceBoundary.getTime(),
            ...upcomingTwelveHourEnds, ...upcomingTransferCompletions);
        const refreshCalendarDay = () => {
            const today = localDateKey(new Date());
            // A same-day focus or 04:00 grace reset must not restart listeners.
            setCalendarDay((current) => current === today ? current : today);
        };
        const timer = window.setTimeout(() => {
            refreshCalendarDay();
            setMeasurementRefresh(current => current + 1);
        }, Math.max(1000, next - now.getTime() + 200));
        const refreshOnFocus = () => {
            refreshCalendarDay();
            setMeasurementRefresh(current => current + 1);
        };
        const refreshOnVisible = () => { if (!document.hidden) refreshOnFocus(); };
        window.addEventListener("focus", refreshOnFocus);
        document.addEventListener("visibilitychange", refreshOnVisible);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("focus", refreshOnFocus);
            document.removeEventListener("visibilitychange", refreshOnVisible);
        };
    }, [brews, measurementRefresh]);

    useEffect(() => {
        let cancelled = false;
        const analysisTimer = setTimeout(() => { void analyzeCellar(); }, 120);

        async function analyzeCellar() {
            if (!specs) {
                if (!cancelled) {
                    setAnalysis(EMPTY_ANALYSIS);
                    setAnalyzing(true);
                }
                return;
            }

            const fullTanks = brews.filter(
                (tank) => Number(tank.tankNumber) !== 1 && Number(tank.action) === 1
            );
            // Read each batch only once. Between midnight and 04:00 the
            // grace decision uses yesterday's measurements, whereas normal
            // daily progress and the KPI use today's measurements.
            const asOf = new Date();
            const graceReferenceDay = graceDayStart(asOf);
            // Read next week's physical packaging decisions ONCE, separately
            // from the natural repeat-carbonation recommendation. A repeat
            // recommendation must not erase the Wednesday routine.
            const plannedNextWeekCarbTanks = asOf.getDay() === 3
                ? await getPlannedPackagingContainerNumbers().catch((error) => {
                    console.warn("Could not load next-week packaging routine", error);
                    return [] as number[];
                }) : [];
            const histories = fullTanks.map(tank => tank.batchNumber
                ? getMeasurementsByBatch(tank.batchNumber)
                : Promise.resolve([] as Measurement[]));
            const graceFields = await Promise.all(fullTanks.map(async (tank, index) => {
                try {
                    const rows = await histories[index];
                    return [tank.id, {
                        grace: cellarBadgeFieldsForDay(rows, graceReferenceDay),
                        today: cellarBadgeFieldsForDay(rows, asOf),
                    }] as const;
                } catch (error) {
                    console.warn("Could not load veteran measurements for grace", tank.tankNumber, error);
                    return null;
                }
            }));
            if (cancelled) return;
            const availableGraceFields = graceFields.filter((row): row is NonNullable<typeof row> => row !== null);
            const graceTankIds = measurementGraceTankIds(
                fullTanks,
                Object.fromEntries(availableGraceFields.map(([id, fields]) => [id, fields.grace])),
                asOf,
                Object.fromEntries(availableGraceFields.map(([id, fields]) => [id, fields.today])),
            );
            const graceTankNumbers = new Set(fullTanks
                .filter(tank => graceTankIds.has(String(tank.id)))
                .map(tank => tankLabel(tank)));

            // Keep the last completed recommendations visible during routine updates.
            // Re-enter loading state only for the initial analysis.
            if (!hasCompletedInitialAnalysis.current) setAnalyzing(true);

            const results = await Promise.all(
                fullTanks.map(async (tank, index) => {
                    const number = tankLabel(tank);
                    const tankAlerts: HealthAlert[] = [];
                    const scoreRecommendations: ScoredRecommendation[] = [];
                    const completedActions: CompletedCellarAction[] = [];
                    const dailyActions: DailyCellarAction[] = [];
                    const tankDailyProgress: DailyActionProgress = { ...EMPTY_DAILY_ACTION_PROGRESS };
                    const hotTank = isHotTank(tank);
                    const inGracePeriod = graceTankIds.has(String(tank.id));

                    try {
                        const measurements: Measurement[] = await histories[index];

                        if (inGracePeriod) {
                            // Any measured fields can add complementary health credit.
                            // The full-round KPI gets an optional extra tank only if
                            // all fields applicable to this tank were measured today.
                            const observed = dailyMeasurementProgress(measurements, true);
                            const optionalRoundCompleted =
                                dailyMeasurementProgress(measurements, hotTank).missingFields.length === 0;

                            if (observed.completedFieldCount === 0) {
                                return {
                                    included: false,
                                    alerts: [] as HealthAlert[],
                                    scoreRecommendations: [] as ScoredRecommendation[],
                                    completedActions: [] as CompletedCellarAction[],
                                    dailyActions: [] as DailyCellarAction[],
                                    dailyActionProgress: tankDailyProgress,
                                    measurementProgress: {
                                        missingFields: [],
                                        requiredFieldCount: 0,
                                        completedFieldCount: 0,
                                    } as MeasurementIssue,
                                    completeMeasurements: false,
                                    tankNumber: number,
                                };
                            }

                            return {
                                included: true,
                                alerts: [] as HealthAlert[],
                                scoreRecommendations: [] as ScoredRecommendation[],
                                completedActions: [] as CompletedCellarAction[],
                                dailyActions: [] as DailyCellarAction[],
                                dailyActionProgress: tankDailyProgress,
                                measurementProgress: {
                                    missingFields: [],
                                    requiredFieldCount: 0,
                                    completedFieldCount: 0,
                                    bonusCompletedFieldCount: observed.completedFieldCount,
                                } as MeasurementIssue,
                                completeMeasurements: optionalRoundCompleted,
                                tankNumber: number,
                            };
                        }

                        const progress = dailyMeasurementProgress(measurements, hotTank);
                        const completeMeasurements = progress.missingFields.length === 0;
                        const measurementRoundIgnored = Boolean(
                            tank.batchNumber &&
                            isRecommendationIgnored(
                                ignoredRecommendationsForCalendarDay,
                                String(tank.tankNumber),
                                String(tank.batchNumber),
                                "measurementRound"
                            )
                        );
                        const scoreProgress = measurementRoundIgnored
                            ? { ...progress, missingFields: [], requiredFieldCount: progress.completedFieldCount }
                            : progress;

                        if (!completeMeasurements && !measurementRoundIgnored) {
                            tankAlerts.push({
                                id: `measurements-${tank.id}`,
                                severity: "warning",
                                title: `מיכל ${number}: סבב המדידות של היום לא הושלם`,
                                detail: `חסר: ${progress.missingFields.map((field) => DAILY_FIELD_LABELS[field]).join(", ")}.`,
                                tankNumber: number,
                                batchNumber: String(tank.batchNumber ?? ""),
                                recommendationKey: "measurementRound",
                                importance: 2,
                                dismissible: Boolean(tank.batchNumber),
                            });
                        }

                        if (!tank.stage || !tank.brewDate || !tank.batchNumber) {
                            tankAlerts.push({
                                id: `recommendations-unavailable-${tank.id}`,
                                severity: "info",
                                title: `מיכל ${number}: לא ניתן לחשב המלצות סלרינג`,
                                detail: "חסרים כרגע נתוני אצווה או שלב מיכל.",
                                tankNumber: number,
                            });
                            return {
                                included: true,
                                alerts: tankAlerts,
                                scoreRecommendations,
                                completedActions,
                                dailyActions,
                                dailyActionProgress: tankDailyProgress,
                                measurementProgress: scoreProgress,
                                completeMeasurements,
                                tankNumber: number,
                            };
                        }

                        const recommendations = await calcCelleringRecomendations(
                            measurements,
                            tank.beerStyle,
                            tank.brewDate,
                            specs,
                            tank.stage,
                            Number(tank.tankNumber),
                            true,
                            brews,
                            { dryHopRequired: typeof tank.dryHopRequired === "boolean" ? tank.dryHopRequired : null,
                              dryHopTargetPlato: typeof tank.dryHopTargetPlato === "number" ? tank.dryHopTargetPlato : null }
                        );
                        const bottomCarb = tank.stage.name === "קר"
                            ? bottomCarbonationRecommendation(measurements)
                            : null;

                        const now = new Date();
                        const today = localDateKey(now);
                        const autoCandidates = automaticIgnoredRecommendationsForTank({
                            tankNumber: number,
                            batchNumber: String(tank.batchNumber),
                            ignoredDate: today,
                            recommendations,
                        }).filter((row) => !isRecommendationIgnored(
                            ignoredRecommendationsForCalendarDay,
                            row.tankNumber,
                            row.batchNumber,
                            row.recommendationKey,
                        ));
                        const { ignored: autoIgnored, restored: autoRestored } =
                            partitionAutomaticallyIgnoredRecommendations(autoCandidates, restoredAutoIds);
                        const naturalRecommendations = activeRecommendations(
                            recommendations,
                            [
                                ...(bottomCarb
                                    ? [{ recommendationKey: "bottomCarbonationFollowUp", recommendation: bottomCarb }]
                                    : []),
                                ...autoRestored.map((row) => ({
                                    recommendationKey: row.recommendationKey,
                                    recommendation: {
                                        req: true,
                                        display: true,
                                        importance: row.importance,
                                        titleVariant: row.titleVariant,
                                        reason: row.detail,
                                    },
                                })),
                            ]
                        );
                        const day = now.getDay();
                        const todayRows = measurements.filter(
                            (measurement) => measurementDateKey(measurement) === today
                        );
                        const completedMeasurementDetails = completedCellarMeasurementDetails(todayRows);
                        const todayNotes = todayRows
                            .map((measurement) => String(measurement.notes ?? ""))
                            .join(" | ");
                        const hasTodayCarbonation = todayRows.some((measurement) =>
                            measurement.carbonation !== null &&
                            measurement.carbonation !== undefined &&
                            measurement.carbonation !== "" &&
                            Number.isFinite(Number(measurement.carbonation))
                        );
                        const hasTodayYeast = todayRows.some((measurement) =>
                            isCompletedYeastDrop(measurement.notes)
                        );
                        const hasTodayCooling = todayRows.some((measurement) =>
                            hasActualCooling(String(measurement.notes ?? ""))
                        );
                        const carbCompletedToday = hasTodayCarbonation;

                        const naturalCarb = Boolean(
                            (recommendations?.requiresCarbTest?.req &&
                                recommendations?.requiresCarbTest?.display) ||
                            autoRestored.some((row) => row.recommendationKey === "carbTest")
                        );
                        const naturalYeastKeys = new Set([
                            "warmYeastDrop",
                            "warmYeastDropCompletion",
                            "yeastDropAfterCooling",
                            "coldYeastDropCompletion",
                            "wedYeastDropOnThu",
                        ]);
                        // Keep the KPI denominator aligned with what the dashboard
                        // actually presents. In particular, completion/catch-up
                        // yeast recommendations must count as a required yeast action.
                        const naturalYeast = naturalRecommendations.some(
                            (recommendation) => naturalYeastKeys.has(recommendation.recommendationKey)
                        );

                        const dueScheduled = dueScheduledForTank(
                            scheduledRecommendations,
                            tank.tankNumber,
                            tank.batchNumber
                        );
                        const scheduledCompletionDates = new Map(
                            dueScheduled.map((row) => [
                                row.id,
                                scheduledRecommendationCompletionDate(row, measurements),
                            ])
                        );
                        const effectivelyCompletedScheduled = dueScheduled.filter(
                            (row) => Boolean(scheduledCompletionDates.get(row.id))
                        );
                        effectivelyCompletedScheduled.forEach((row) => {
                            const completionDate = scheduledCompletionDates.get(row.id);
                            if (!completionDate || autoResolvedScheduledIds.current.has(row.id)) return;
                            autoResolvedScheduledIds.current.add(row.id);
                            void setScheduledCellarRecommendationStatus(row.id, "completed", completionDate)
                                .catch((error) => {
                                    autoResolvedScheduledIds.current.delete(row.id);
                                    console.error("Failed auto-completing scheduled cellar recommendation:", error);
                                });
                        });

                        const effectivelyCompletedIds = new Set(
                            effectivelyCompletedScheduled.map((row) => row.id)
                        );
                        const unresolvedScheduled = dueScheduled.filter(
                            (row) => !effectivelyCompletedIds.has(row.id)
                        );
                        const hasActiveUserPressureDecision = unresolvedScheduled.some(
                            (row) => row.actionType === "pressureChange"
                        );
                        // A scheduled bottom carbonation (including a future date)
                        // already treats today's out-of-spec carbonation result.
                        const hasPlannedBottomCarbonation = hasUpcomingBottomCarbonationDecision(
                            scheduledRecommendations,
                            tank.tankNumber,
                            tank.batchNumber,
                            today,
                        );
                        const manualDue = unresolvedScheduled.filter((row) => {
                            if (row.actionType === "carbTest") return !naturalCarb;
                            if (row.actionType === "yeastDrop") return !naturalYeast;
                            // Cooling and free-form instructions are independent of yeast work.
                            return true;
                        });

                        // Use the same server-confirmed planning snapshot as the tank
                        // cards. Replanning Sunday packaging also refreshes the cellar
                        // routine; do not read a stale local plan per tank.
                        const packagingToday =
                            day === 0 &&
                            tank.stage.name === "קר" &&
                            plannedPackagingDates?.[tank.id] === today;

                        const sundayColdAction =
                            day === 0 &&
                            tank.stage.name === "קר" &&
                            !hasTodayCooling &&
                            !packagingToday;
                        const wednesdayCarbAction =
                            shouldShowWednesdayPackagingCarb({
                                day,
                                stageName: tank.stage.name,
                                tankNumber: tank.tankNumber,
                                plannedNextWeekTankNumbers: plannedNextWeekCarbTanks,
                            });
                        const thursdayYeastAction =
                            day === 4 &&
                            recommendations?.requiiersWedYeastDropOnThus?.req === true &&
                            recommendations?.requiiersWedYeastDropOnThus?.display === true;
                        const scheduledCarbAction = unresolvedScheduled.some(
                            (row) => row.actionType === "carbTest"
                        );
                        const scheduledYeastAction = unresolvedScheduled.some(
                            (row) => row.actionType === "yeastDrop"
                        );

                        // Ignored cellar recommendations must not reappear as weekly
                        // actions or remain in the daily KPI denominator.
                        const ignoredForToday = (key: string) => isRecommendationIgnored(
                            ignoredRecommendationsForCalendarDay,
                            String(tank.tankNumber),
                            String(tank.batchNumber),
                            key
                        );
                        const carbRecommendationKeys = [
                            "carbTest",
                            ...unresolvedScheduled.filter((row) => row.actionType === "carbTest")
                                .map((row) => `scheduled-${row.id}`),
                        ];
                        const yeastRecommendationKeys = [
                            ...naturalYeastKeys,
                            ...unresolvedScheduled.filter((row) => row.actionType === "yeastDrop")
                                .map((row) => `scheduled-${row.id}`),
                        ];
                        const carbIgnored = carbRecommendationKeys.some(ignoredForToday);
                        const yeastIgnored = yeastRecommendationKeys.some(ignoredForToday);

                        const carbRequiredToday =
                            sundayColdAction ||
                            wednesdayCarbAction ||
                            naturalCarb ||
                            scheduledCarbAction ||
                            carbCompletedToday;
                        const yeastRequiredToday =
                            sundayColdAction ||
                            thursdayYeastAction ||
                            naturalYeast ||
                            scheduledYeastAction ||
                            hasTodayYeast;

                        tankDailyProgress.carbRequired = carbRequiredToday && !carbIgnored ? 1 : 0;
                        tankDailyProgress.carbCompleted = carbRequiredToday && !carbIgnored && carbCompletedToday ? 1 : 0;
                        tankDailyProgress.yeastRequired = yeastRequiredToday && !yeastIgnored ? 1 : 0;
                        tankDailyProgress.yeastCompleted = yeastRequiredToday && !yeastIgnored && hasTodayYeast ? 1 : 0;

                        const weeklyCarbAction = sundayColdAction || wednesdayCarbAction;
                        const weeklyYeastAction = sundayColdAction || thursdayYeastAction;

                        if (weeklyCarbAction && !carbCompletedToday && !carbIgnored) {
                            dailyActions.push({
                                id: `daily-carb-${tank.id}`,
                                tankNumber: number,
                                title: "בדיקת גיזוז",
                                detail: sundayColdAction
                                    ? "פעולת יום ראשון לכל מיכל קר"
                                    : "מתוכנן לרדת בשבוע הבא",
                                // One physical test only. A separate score unit is
                                // needed if the weekly routine has no equivalent
                                // natural/scheduled recommendation (e.g. a
                                // deferred repeat after a recent pressure change).
                                scoreEligible: (sundayColdAction || wednesdayCarbAction) &&
                                    !naturalCarb && !scheduledCarbAction,
                            });
                        }
                        if (weeklyYeastAction && !hasTodayYeast && !yeastIgnored) {
                            dailyActions.push({
                                id: `daily-yeast-${tank.id}`,
                                tankNumber: number,
                                title: "הורדת שמרים",
                                detail: sundayColdAction
                                    ? "פעולת יום ראשון לכל מיכל קר"
                                    : "מתוכנן לרדת בשבוע הבא",
                                // Thursday/scheduled/natural yeast work is already
                                // scored as a recommendation. The pure Sunday routine
                                // needs its own low-priority score unit.
                                scoreEligible: sundayColdAction && !naturalYeast && !scheduledYeastAction,
                            });
                        }

                        [
                            ...naturalRecommendations.filter(
                                (recommendation) => !(
                                    (recommendation.recommendationKey === "pressureAdjustment" &&
                                     (hasActiveUserPressureDecision ||
                                      (hasPlannedBottomCarbonation && recommendation.actionType === "pressureChange"))) ||
                                    (recommendation.recommendationKey === "bottomCarbonation" &&
                                     hasPlannedBottomCarbonation) ||
                                    (recommendation.recommendationKey === "coolDown" &&
                                     unresolvedScheduled.some((row) => row.actionType === "coolDown"))
                                )
                            ),
                            ...manualDue.map((row): KeyedRecommendation => {
                                const conflict = row.actionType === "pressureChange"
                                    ? scheduledPressureDecisionConflictText(row, measurements)
                                    : null;
                                const decisionNote = row.actionType === "pressureChange"
                                    ? stripPressureChoiceInstructions(row.note || "")
                                    : row.note || "";
                                return {
                                    recommendationKey: `scheduled-${row.id}`,
                                    req: true,
                                    display: true,
                                    importance: 3,
                                    actionType: row.actionType,
                                    pressureDirection: row.actionType === "pressureChange" ? row.pressureDirection : undefined,
                                    targetPressure: row.actionType === "pressureChange" ? row.targetPressure : undefined,
                                    // Every persisted scheduled row was entered as a cellar
                                    // decision. Legacy documents may not have source: "user".
                                    userDecision: true,
                                    scheduledNote: row.note,
                                    reason: conflict || `החלטת סלרינג${row.dueDate < today ? " (טרם בוצעה)" : ""}: ${decisionNote || `יש לבצע ${scheduledActionLabel(row.actionType)}`}`,
                                };
                            }),
                        ].forEach((recommendation) => {
                            if (isRecommendationIgnored(
                                ignoredRecommendationsForCalendarDay,
                                String(tank.tankNumber),
                                String(tank.batchNumber),
                                recommendation.recommendationKey
                            )) return;

                            const importance = Math.max(1, Math.min(3, Number(recommendation.importance) || 1));
                            if (!recommendation.reviewOnly) scoreRecommendations.push({ importance });
                            tankAlerts.push({
                                id: `recommendation-${tank.id}-${recommendation.recommendationKey}`,
                                severity: recommendationSeverity(importance),
                                title: cellarRecommendationTitle({
                                    tankNumber: number,
                                    recommendationKey: recommendation.recommendationKey,
                                    titleVariant: recommendation.titleVariant,
                                    actionType: recommendation.actionType,
                                    userDecision: recommendation.userDecision,
                                    pressureDirection: recommendation.pressureDirection,
                                    pressureSuggestion: recommendation.pressureSuggestion,
                                    carbonationTestOutOfSpec: recommendation.carbonationTestOutOfSpec,
                                    reviewOnly: recommendation.reviewOnly,
                                    scheduledNote: recommendation.scheduledNote,
                                }),
                                detail: recommendation.reason || "נדרשת פעולת סלרינג.",
                                tankNumber: number,
                                batchNumber: String(tank.batchNumber),
                                recommendationKey: recommendation.recommendationKey,
                                scheduledActionType: recommendation.actionType,
                                pressureDirection: recommendation.pressureDirection,
                                targetPressure: recommendation.targetPressure,
                                pressureChoice: recommendation.pressureChoice,
                                pressureSuggestion: recommendation.pressureSuggestion,
                                carbonationTestOutOfSpec: recommendation.carbonationTestOutOfSpec,
                                importance,
                                dismissible: !recommendation.reviewOnly,
                                reviewOnly: recommendation.reviewOnly,
                                userDecision: recommendation.userDecision,
                            });
                        });

                        const addCompleted = (id: string, title: string, importance = 1, detail?: string) => {
                            if (completedActions.some((action) => action.id === id)) return;
                            completedActions.push({
                                id,
                                tankNumber: number,
                                batchNumber: String(tank.batchNumber ?? ""),
                                title,
                                detail,
                                importance,
                                points: healthActionPoints(importance),
                            });
                        };

                        const completedScheduledForTank = completedScheduledForCalendarDay.filter((row) =>
                            String(row.tankNumber) === String(tank.tankNumber) &&
                            String(row.batchNumber).replace("#", "") === String(tank.batchNumber).replace("#", "")
                        );
                        const completedScheduledIds = new Set(
                            completedScheduledForTank.map((row) => row.id)
                        );
                        const effectivelyCompletedScheduledToday = effectivelyCompletedScheduled.filter(
                            (row) => scheduledCompletionDates.get(row.id) === today
                        );
                        const scheduledCompletedForDisplay = [
                            ...completedScheduledForTank,
                            ...effectivelyCompletedScheduledToday.filter((row) => !completedScheduledIds.has(row.id)),
                        ];
                        const completedScheduledCarb = scheduledCompletedForDisplay.some(
                            (row) => row.actionType === "carbTest"
                        );
                        const completedScheduledYeast = scheduledCompletedForDisplay.some(
                            (row) => row.actionType === "yeastDrop"
                        );
                        const completedScheduledPressure = scheduledCompletedForDisplay.some(
                            (row) => row.actionType === "pressureChange"
                        );
                        const completedScheduledBottomCarbonation = scheduledCompletedForDisplay.some(
                            (row) => row.actionType === "bottomCarbonation"
                        );
                        const completedScheduledCooling = scheduledCompletedForDisplay.some(
                            (row) => row.actionType === "coolDown"
                        );

                        scheduledCompletedForDisplay.forEach((row) => {
                            // Completed legacy schedule entries are brewer decisions too.
                            addCompleted(
                                `scheduled-${row.id}`,
                                scheduledActionLabel(row.actionType),
                                1,
                                [
                                    row.actionType === "carbTest" ? completedMeasurementDetails.carbonation :
                                    row.actionType === "yeastDrop" ? completedMeasurementDetails.yeast : undefined,
                                    `בוצע לפי החלטת סלרינג${row.note ? ` · ${row.actionType === "pressureChange" ? stripPressureChoiceInstructions(row.note) : row.note}` : ""}`,
                                ].filter(Boolean).join(" · ")
                            );
                        });

                        if (carbCompletedToday && !completedScheduledCarb) {
                            addCompleted(`carb-${tank.id}`, "בדיקת גיזוז", 1, completedMeasurementDetails.carbonation);
                        }
                        if (hasTodayYeast && !completedScheduledYeast) {
                            addCompleted(`yeast-${tank.id}`, "הורדת שמרים", 1, completedMeasurementDetails.yeast);
                        }
                        // Reports submitted in the app are persisted in the day's measurement notes.
                        // Recognize explicit action labels, avoiding broad words such as "לחץ" or "חום".
                        const reportedActions = [
                            { key: "vent-adjust", label: "כיוון פורק", pattern: /כיוון פורק|כיוון הפורק|כיוונתי פורק/ },
                            { key: "pressure-close", label: "סגירת נשם / מיכל", pattern: /סגירת נשם|סגירת הנשם|סגירת מיכל|סגרתי נשם/ },
                            { key: "diacetyl", label: "מנוחת דיאצטיל", pattern: /מנוחת דיאצ[י׳']?טיל|דיאצטיל/ },
                            { key: "pressure-change", label: "שינוי לחץ", pattern: /העלאת לחץ|הורדת לחץ|להעלות לחץ|להוריד לחץ/ },
                            { key: "pressure-hold", label: "השארת לחץ ללא שינוי", pattern: /השארת לחץ ללא שינוי/ },
                            { key: "other", label: "פעולה אחרת", pattern: /(?:^|[|\\n])\\s*אחר\\s*[:：-]/ },
                        ];
                        reportedActions.forEach(({ key, label, pattern }) => {
                            // One matching pressure report can fulfill a scheduled
                            // pressure decision; don't credit it as two actions.
                            if (key === "pressure-change") {
                                if (completedScheduledPressure || recommendations?.pressureAdjustmentHandledToday?.completed) return;
                                // Packaging pressures belong to keg/bottle packaging,
                                // not independent cellar pressure work.
                                if (todayRows.some((row) => isCellarPressureActionNote(row.notes))) {
                                    addCompleted(`reported-${key}-${tank.id}`, label);
                                }
                                return;
                            }
                            if (pattern.test(todayNotes)) addCompleted(`reported-${key}-${tank.id}`, label);
                        });
                        if (todayNotes.includes("כשות")) addCompleted(`dryhop-${tank.id}`, "דרייהופ");
                        if (hasTodayCooling && !completedScheduledCooling) addCompleted(`cooling-${tank.id}`, "התחלת קירור");
                        // Award the daily action only when bottom carbonation STARTED today.
                        // Closing yesterday's session today is not a new start.
                        if (todayNotes.includes("תחילת גיזוז מלמטה") && !completedScheduledBottomCarbonation) addCompleted(`bottom-carb-${tank.id}`, "גיזוז מלמטה");
                        if (todayNotes.includes("סגירת גיזוז מלמטה")) addCompleted(`bottom-carb-close-${tank.id}`, "סגירת גיזוז מלמטה");
                        if (recommendations?.pressureAdjustmentHandledToday?.completed && !completedScheduledPressure) {
                            const importance = Math.max(
                                1,
                                Math.min(3, Number(recommendations.pressureAdjustmentHandledToday.importance) || 1)
                            );
                            addCompleted(
                                `pressure-adjust-${tank.id}`,
                                recommendations.pressureAdjustmentHandledToday.outOfSpec
                                    ? "שינוי לחץ לאחר בדיקת גיזוז לא תקינה"
                                    : recommendations.pressureAdjustmentHandledToday.firstInRange
                                        ? "שינוי לחץ בעקבות הגעה לגיזוז תקין"
                                        : "שינוי לחץ לאחר בדיקת גיזוז תקינה",
                                importance,
                                recommendations.pressureAdjustmentHandledToday.reason
                            );
                        }

                        return {
                            included: true,
                            alerts: tankAlerts,
                            autoIgnored,
                            scoreRecommendations,
                            completedActions,
                            dailyActions,
                            dailyActionProgress: tankDailyProgress,
                            measurementProgress: scoreProgress,
                            completeMeasurements,
                            tankNumber: number,
                        };
                    } catch (error) {
                        console.error("Failed calculating health for tank", tank.id, error);

                        if (inGracePeriod) {
                            return {
                                included: false,
                                alerts: [] as HealthAlert[],
                                scoreRecommendations: [] as ScoredRecommendation[],
                                completedActions: [] as CompletedCellarAction[],
                                dailyActions: [] as DailyCellarAction[],
                                dailyActionProgress: tankDailyProgress,
                                measurementProgress: {
                                    missingFields: [],
                                    requiredFieldCount: 0,
                                    completedFieldCount: 0,
                                } as MeasurementIssue,
                                completeMeasurements: false,
                                tankNumber: number,
                            };
                        }

                        tankAlerts.push({
                            id: `analysis-error-${tank.id}`,
                            severity: "warning",
                            title: `מיכל ${number}: בדיקת המדד לא הושלמה`,
                            detail: "לא ניתן היה לטעון או לחשב את המלצות הסלרינג למיכל.",
                            tankNumber: number,
                        });

                        const requiredFieldCount = hotTank ? 4 : 2;
                        const missingFields = hotTank
                            ? (["temp", "pressure", "plato", "pH"] as const)
                            : (["temp", "pressure"] as const);

                        return {
                            included: true,
                            alerts: tankAlerts,
                            scoreRecommendations,
                            completedActions,
                            dailyActions,
                            dailyActionProgress: tankDailyProgress,
                            measurementProgress: {
                                missingFields: [...missingFields],
                                requiredFieldCount,
                                completedFieldCount: 0,
                            },
                            completeMeasurements: false,
                            tankNumber: number,
                        };
                    }
                })
            );

            if (cancelled) return;

            const eligibleResults = results.filter((result) => result.included);
            // Grace rounds are complementary: a fully measured grace tank adds
            // +1 to BOTH numerator and denominator (14/14 -> 15/15).
            // An unmeasured or partially measured grace tank adds neither.
            const roundKpi = completedDailyRoundKpi(eligibleResults, graceTankNumbers);
            const dailyActionProgress = eligibleResults.reduce<DailyActionProgress>(
                (sum, result) => ({
                    yeastRequired: sum.yeastRequired + result.dailyActionProgress.yeastRequired,
                    yeastCompleted: sum.yeastCompleted + result.dailyActionProgress.yeastCompleted,
                    carbRequired: sum.carbRequired + result.dailyActionProgress.carbRequired,
                    carbCompleted: sum.carbCompleted + result.dailyActionProgress.carbCompleted,
                }),
                { ...EMPTY_DAILY_ACTION_PROGRESS }
            );

            if (cancelled) return;
            setAnalysis({
                analyzedDay: localDateKey(asOf),
                autoIgnored: eligibleResults.flatMap((result) => "autoIgnored" in result ? (result.autoIgnored ?? []) : []),
                alerts: eligibleResults
                    .flatMap((result) => result.alerts)
                    .sort((a, b) => severityOrder[b.severity] - severityOrder[a.severity]),
                scoreRecommendations: eligibleResults.flatMap((result) => result.scoreRecommendations),
                completedActions: eligibleResults.flatMap((result) => result.completedActions ?? []),
                dailyActions: eligibleResults.flatMap((result) => result.dailyActions ?? []),
                dailyActionProgress,
                measurementProgress: eligibleResults.map((result) => result.measurementProgress),
                checkedTanks: roundKpi.checkedTanks,
                completeMeasurementTankNumbers: roundKpi.completeMeasurementTankNumbers,
            });
            hasCompletedInitialAnalysis.current = true;
            setAnalyzing(false);
        }

        return () => {
            cancelled = true;
            clearTimeout(analysisTimer);
        };
    }, [brews, specs, measurementRefresh, scheduledRecommendations, completedScheduledForCalendarDay, ignoredRecommendationsForCalendarDay, restoredAutoIds, plannedPackagingDates]);

    const recommendedTankKey = useMemo(() => [...new Set(analysis.alerts
        .filter((alert) => alert.recommendationKey && alert.recommendationKey !== "measurementRound")
        .map((alert) => String(alert.tankNumber)))].sort().join(","), [analysis.alerts]);
    useEffect(() => {
        if (!analyzing) onRecommendedTanksChange?.(recommendedTankKey ? recommendedTankKey.split(",") : []);
    }, [analyzing, recommendedTankKey, onRecommendedTanksChange]);

    // The navigation badge mirrors the four daily action KPIs (pending only).
    // Carb and yeast progress already deduplicate weekly routines against
    // natural/scheduled actions; pressure and other use action-level KPI keys.
    const openRecommendationCount = useMemo(() => {
        const actionCounts = calculateActionKpis(analysis.alerts, analysis.completedActions);
        return Math.max(0, analysis.dailyActionProgress.carbRequired - analysis.dailyActionProgress.carbCompleted)
            + Math.max(0, analysis.dailyActionProgress.yeastRequired - analysis.dailyActionProgress.yeastCompleted)
            + Math.max(0, actionCounts.pressure.total - actionCounts.pressure.done)
            + Math.max(0, actionCounts.other.total - actionCounts.other.done);
    }, [analysis.alerts, analysis.completedActions, analysis.dailyActionProgress]);
    useEffect(() => {
        if (!analyzing) onOpenRecommendationCountChange?.(openRecommendationCount);
    }, [analyzing, openRecommendationCount, onOpenRecommendationCountChange]);

    const pendingMeasurementTankKey = useMemo(() => [...new Set(analysis.alerts.filter((alert) => alert.recommendationKey === "measurementRound").map((alert) => String(alert.tankNumber)))].sort().join(","), [analysis.alerts]);
    useEffect(() => {
        if (!analyzing) onPendingMeasurementTanksChange?.(pendingMeasurementTankKey ? pendingMeasurementTankKey.split(",") : []);
    }, [analyzing, pendingMeasurementTankKey, onPendingMeasurementTanksChange]);

    const pendingDailyScoreActionCount = useMemo(
        () => analysis.dailyActions.filter((action) => action.scoreEligible !== false).length,
        [analysis.dailyActions]
    );

    const healthScore = useMemo(
        () => calculateCellarHealthScore(
            analysis.scoreRecommendations,
            analysis.measurementProgress,
            analysis.completedActions,
            pendingDailyScoreActionCount
        ),
        [
            analysis.scoreRecommendations,
            analysis.measurementProgress,
            analysis.completedActions,
            pendingDailyScoreActionCount,
        ]
    );
    const displayedHealthScore = healthScore;
    const overallClass = healthBand(displayedHealthScore);
    const previousSettledScoreRef = useRef<SettledCellarScore | null>(null);
    const locallyCelebratedDayRef = useRef<string | null>(null);
    const [celebrationOpen, setCelebrationOpen] = useState(false);
    const cellarStateTank = useMemo(
        () => brews.find((tank) => Number(tank.tankNumber) === 1) as
            | (Fermentor & { cellarHealthIs100?: boolean; cellarHealthCompletedDay?: string; cellarGraceExtensions?: Record<string, string> })
            | undefined,
        [brews]
    );
    const cellarStateTankId = cellarStateTank?.id;
    const persistedHealthIs100 = cellarStateTank?.cellarHealthIs100 === true;
    const persistedCompletionDay = cellarStateTank?.cellarHealthCompletedDay ?? null;
    const hasRecordedWorkToday = analysis.completedActions.length > 0 ||
        analysis.measurementProgress.some((progress) =>
            progress.completedFieldCount > 0 || (progress.bonusCompletedFieldCount ?? 0) > 0
        );

    // A celebration is a once-per-local-day achievement, not a replay of the
    // stored is100 boolean. Local acknowledgement is recorded BEFORE the
    // Firestore write: no quick report, listener refresh, remount or close can
    // open the modal again for the same day.
    useEffect(() => {
        if (recommendationsOnly || !cellarStateTankId) return;
        const today = localDateKey(new Date());
        let storedDay: string | null = null;
        let acknowledgedScheduledIds: string[] = [];
        // The marker retains the scheduled work present at the last 100%
        // achievement. Only NEW scheduled action IDs can re-arm the celebration
        // after a genuine below-100 -> 100 cycle.
        const scheduledIds = [...new Set([
            ...scheduledRecommendations,
            ...completedScheduledForCalendarDay,
        ].map((row) => row.id))].sort();
        try {
            const raw = window.localStorage.getItem(CELLAR_CELEBRATION_ACK_KEY);
            if (raw) {
                try {
                    const parsed = JSON.parse(raw) as { day?: string; scheduledIds?: string[] };
                    storedDay = parsed.day ?? null;
                    acknowledgedScheduledIds = Array.isArray(parsed.scheduledIds) ? parsed.scheduledIds : [];
                } catch {
                    storedDay = raw; // Backward-compatible once-per-day marker.
                }
            }
        } catch {
            // A ref still prevents repeated celebrations in this session.
        }
        const newScheduledWork = storedDay === today &&
            completedScheduledForCalendarDay.some((row) =>
                row.resolvedDate === today &&
                !acknowledgedScheduledIds.includes(row.id)
            );
        const decision = evaluateCellarCelebration({
            score: healthScore,
            analyzedDay: analysis.analyzedDay,
            today,
            previousSettledScore: previousSettledScoreRef.current,
            persistedCompletionDay,
            locallyAcknowledgedDay: storedDay === today || locallyCelebratedDayRef.current === today ? today : null,
            newScheduledWorkSinceAcknowledgement: newScheduledWork && previousSettledScoreRef.current?.day === today,
            hasWorkRecordedToday: hasRecordedWorkToday,
            analyzing,
        });
        previousSettledScoreRef.current = decision.nextSettledScore;
        if (!decision.shouldCelebrate) return;

        locallyCelebratedDayRef.current = today;
        try {
            window.localStorage.setItem(CELLAR_CELEBRATION_ACK_KEY, JSON.stringify({
                day: today,
                scheduledIds,
            }));
        } catch {
            // In-memory acknowledgement remains effective.
        }
        setCelebrationOpen(true);
        // Display is independent of a slow or failed Firestore write.
        // The existing fermentors listener propagates the daily marker to
        // other devices; do not reset it when the score temporarily falls.
        void updateDoc(doc(db, "fermentors", String(cellarStateTankId)), {
            cellarHealthIs100: true,
            cellarHealthCompletedDay: today,
        }).catch((error) => {
            console.error("Failed persisting the daily cellar 100% achievement:", error);
        });
    }, [
        analyzing,
        healthScore,
        analysis.analyzedDay,
        hasRecordedWorkToday,
        persistedCompletionDay,
        cellarStateTankId,
        scheduledRecommendations,
        completedScheduledForCalendarDay,
        recommendationsOnly,
    ]);

    // Preserve the legacy live is100 field for existing consumers, but NEVER
    // use it as the celebration trigger. Debounce transient recalculations and
    // avoid a broad brews dependency that used to cancel the timer on unrelated
    // Firestore snapshots.
    useEffect(() => {
        if (recommendationsOnly || analyzing || !cellarStateTankId ||
            analysis.analyzedDay !== localDateKey(new Date())) return;
        const desiredIs100 = healthScore === 100;
        if (persistedHealthIs100 === desiredIs100) return;

        const timer = window.setTimeout(() => {
            void updateDoc(doc(db, "fermentors", String(cellarStateTankId)), {
                cellarHealthIs100: desiredIs100,
            }).catch((error) => {
                console.error("Failed updating the current cellar 100% status:", error);
            });
        }, 1800);
        return () => window.clearTimeout(timer);
    }, [
        analyzing,
        healthScore,
        analysis.analyzedDay,
        cellarStateTankId,
        persistedHealthIs100,
        recommendationsOnly,
    ]);

    // The attention headline counts work to do, not informational caveats.
    // Keep review-only cooling cautions visible in the recommendation list.
    const counts = useMemo(() => ({
        critical: analysis.alerts.filter((alert) => !alert.reviewOnly && alert.severity === "critical").length,
        warning: analysis.alerts.filter((alert) => !alert.reviewOnly && alert.severity === "warning").length,
        info: analysis.alerts.filter((alert) => !alert.reviewOnly && alert.severity === "info").length,
    }), [analysis.alerts]);

    const ignoredForDisplay = useMemo(() => [
        ...ignoredRecommendationsForCalendarDay.filter(row =>
            !completedScheduledForCalendarDay.some(completed => `scheduled-${completed.id}` === row.recommendationKey)
        ).map((row) => {
            // Older manually ignored scheduled actions stored only a generic
            // label. Recover the exact decision type from the active schedule,
            // without modifying the ignored record or its restore identity.
            const scheduled = row.recommendationKey.startsWith("scheduled-")
                ? scheduledRecommendations.find((item) => `scheduled-${item.id}` === row.recommendationKey)
                : undefined;
            return {
                ...row,
                autoReason: null as null,
                actionType: scheduled?.actionType,
                pressureDirection: scheduled?.pressureDirection,
                scheduledNote: scheduled?.note,
            };
        }),
        ...(analysis.analyzedDay === calendarDay ? analysis.autoIgnored : []),
    ], [ignoredRecommendationsForCalendarDay, analysis.autoIgnored, analysis.analyzedDay, scheduledRecommendations, calendarDay, completedScheduledForCalendarDay]);

    const groupedDailyActions = useMemo(() => {
        const grouped = new Map<string, { tankNumber: string; titles: string[]; detail?: string }>();
        analysis.dailyActions.forEach((action) => {
            const existing = grouped.get(action.tankNumber);
            if (!existing) {
                grouped.set(action.tankNumber, {
                    tankNumber: action.tankNumber,
                    titles: [action.title],
                    detail: action.detail,
                });
                return;
            }
            if (!existing.titles.includes(action.title)) existing.titles.push(action.title);
            if (!existing.detail && action.detail) existing.detail = action.detail;
        });
        return Array.from(grouped.values()).sort(
            (a, b) => Number(a.tankNumber) - Number(b.tankNumber)
        );
    }, [analysis.dailyActions]);

    // Presentation-only KPI groups; scoring and recommendation weights remain unchanged.
    const actionKpis = useMemo(() => calculateActionKpis(
        analysis.analyzedDay === calendarDay ? analysis.alerts : [],
        analysis.analyzedDay === calendarDay ? analysis.completedActions : []
    ), [analysis.alerts, analysis.completedActions, analysis.analyzedDay, calendarDay]);

    const scoreStyle = {
        "--health-score": `${displayedHealthScore}%`,
    } as CSSProperties;

    const attentionCount = counts.critical + counts.warning + counts.info;
    const completedTankCount = analysis.completeMeasurementTankNumbers.length;

    async function completeFreeform(recommendationKey: string, savingId: string) {
        const row = scheduledRecommendations.find(item => `scheduled-${item.id}` === recommendationKey);
        if (!row || row.actionType !== "other" || row.dueDate > calendarDay) return;
        setActionError("");
        setIgnoreSavingId(savingId);
        try {
            const tank = brews.find(item => String(item.tankNumber) === String(row.tankNumber));
            await completeScheduledFreeform(row, tank);
        } catch (error) {
            console.error("Failed completing free-form cellar action:", error);
            setActionError(error instanceof Error ? error.message : "שמירת דיווח הביצוע נכשלה. נסה שוב.");
        } finally {
            setIgnoreSavingId(null);
        }
    }

    async function ignoreAlert(alert: HealthAlert) {
        if (!alert.dismissible || !alert.tankNumber || !alert.batchNumber || !alert.recommendationKey) return;
        setIgnoreSavingId(alert.id);
        try {
            await ignoreCellarRecommendation({
                tankNumber: alert.tankNumber,
                batchNumber: alert.batchNumber,
                recommendationKey: alert.recommendationKey,
                // Store the source title, not a lossy category label. The
                // ignored-list formatter removes only "המלצה" at render time.
                title: alert.title,
                detail: alert.detail,
                importance: alert.importance ?? 1,
            });
        } catch (error) {
            console.error("Failed ignoring cellar recommendation:", error);
        } finally {
            setIgnoreSavingId(null);
        }
    }

    function restoreAutomatic(row: AutomaticallyIgnoredCellarRecommendation) {
        const today = localDateKey(new Date());
        if (row.ignoredDate !== today) return;
        setRestoredAutoIds((current) => {
            const next = new Set([...current].filter((id) => id.startsWith(`auto:${today}:`)));
            next.add(row.id);
            try {
                window.sessionStorage.setItem("cellar-restored-auto-recommendations-v1", JSON.stringify([...next]));
            } catch {
                // The current UI session still honors the override.
            }
            return next;
        });
    }

    async function restoreIgnored(row: IgnoredCellarRecommendation) {
        setIgnoreSavingId(row.id);
        try {
            await restoreIgnoredCellarRecommendation(row.id);
        } catch (error) {
            console.error("Failed restoring cellar recommendation:", error);
        } finally {
            setIgnoreSavingId(null);
        }
    }

    // The dashboard's recommendations list is deliberately read-only. The
    // score, measurement and KPI calculations above still run for the navbar,
    // recommendation filters and the existing 100% celebration behaviour.
    if (compactRecommendations) {
        const activeAlerts = analysis.alerts.filter(
            (alert) => alert.recommendationKey !== "measurementRound"
        );
        return (
            <>
                {!recommendationsOnly && <BeerCelebration open={celebrationOpen} onClose={() => setCelebrationOpen(false)} />}
                <section className="health-dashboard health-recommendations-only" dir="rtl" aria-label="המלצות סלרינג פעילות">
                    <div className="health-dashboard-details">
                        {analyzing ? (
                            <div className="health-empty-state">מחשב המלצות סלרינג…</div>
                        ) : activeAlerts.length === 0 ? (
                            <div className="health-empty-state">אין כרגע המלצות סלרינג פעילות.</div>
                        ) : activeAlerts.map((alert) => (
                            <article
                                key={alert.id}
                                className={`health-alert health-alert-${alert.severity}${alert.userDecision ? " health-alert-user-decision" : ""}`}
                            >
                                <span className="health-alert-icon" aria-hidden="true">
                                    {alert.userDecision
                                        ? <UserShield size={14} aria-hidden="true" />
                                        : alert.severity === "critical" ? "!" : alert.severity === "warning" ? "•" : "i"}
                                </span>
                                <span className="health-alert-copy">
                                    <strong>{alert.title}</strong>
                                    <span>{alert.detail}</span>
                                </span>
                            </article>
                        ))}
                    </div>
                </section>
            </>
        );
    }

    return (
        <>
        {!recommendationsOnly && <BeerCelebration open={celebrationOpen} onClose={() => setCelebrationOpen(false)} />}
        <section className={`health-dashboard health-${overallClass}`} dir="rtl">
            <button
                type="button"
                className="health-dashboard-summary"
                onClick={() => setExpanded((current) => !current)}
                aria-expanded={expanded}
            >
                <span className="health-score-ring" style={scoreStyle} aria-label={`מדד סלרינג ${displayedHealthScore} מתוך 100`}>
                    <span>
                        <strong>{analyzing ? "…" : displayedHealthScore}</strong>
                        <small>/100</small>
                    </span>
                </span>

                <span className="health-summary-copy">
                    <strong>מדד סלרינג</strong>
                    <span>
                        {analyzing
                            ? "מחשב המלצות ומדידות…"
                            : attentionCount === 0
                                ? "אין כרגע פעולות סלרינג לביצוע וסבב המדידות הושלם"
                                : `${attentionCount} דברים דורשים תשומת לב היום`}
                    </span>
                    {!analyzing && analysis.checkedTanks > 0 && (
                        <span className="health-measurement-progress">
                            סבב מלא: {completedTankCount}/{analysis.checkedTanks} מיכלים
                        </span>
                    )}
                    {!analyzing && (
                        <span className="health-measurement-progress">
                            היום: שמרים {analysis.dailyActionProgress.yeastCompleted}/{analysis.dailyActionProgress.yeastRequired}
                            {" · "}
                            גיזוזים {analysis.dailyActionProgress.carbCompleted}/{analysis.dailyActionProgress.carbRequired}
                            {" · "}
                            שינויי לחץ {actionKpis.pressure.done}/{actionKpis.pressure.total}
                            {" · "}
                            אחר {actionKpis.other.done}/{actionKpis.other.total}
                        </span>
                    )}
                </span>

                <span className="health-summary-counts">
                    {counts.critical > 0 && (
                        <span className="health-count health-count-critical">{counts.critical} דחוף</span>
                    )}
                    {counts.warning > 0 && (
                        <span className="health-count health-count-warning">{counts.warning} לבדיקה</span>
                    )}
                    <span className="health-expand-indicator" aria-hidden="true">
                        {expanded ? "▴" : "▾"}
                    </span>
                </span>
            </button>

            {expanded && (
                <div className="health-dashboard-details">
                    {!recommendationsOnly && <section className="health-completed-actions" aria-label="היסטוריית פעולות סלרינג">
                        <label style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                            <strong>פעולות שבוצעו</strong>
                            <input type="date" aria-label="תאריך פעולות שבוצעו" min={historyMin} max={calendarDay}
                                aria-describedby="cellar-history-range" aria-invalid={Boolean(historyError)}
                                value={historyDate || calendarDay} onChange={event => {
                                    const value = event.target.value;
                                    const error = cellarHistoryDateError(value, calendarDay);
                                    setHistoryError(error);
                                    if (!error) setHistoryDate(!value || value === calendarDay ? "" : value);
                                }} />
                            {(historyDate || historyError) && <button type="button" className="health-restore-button" onClick={() => { setHistoryDate(""); setHistoryError(""); }}>היום</button>}
                        </label>
                        <small id="cellar-history-range">ניתן לצפות בפעולות מהיום ועד 30 ימים אחורה.</small>
                        {historyError && <div role="alert">{historyError}</div>}
                        {historyDate && <CellarActionHistory key={historyDate} day={historyDate} brews={brews} />}
                    </section>}
                    {actionError && <div role="alert">{actionError}</div>}
                    {!historyDate && analysis.analyzedDay === calendarDay && analysis.completedActions.length > 0 && (
                        <section className="health-completed-actions" aria-label="פעולות שבוצעו היום">
                            <strong>בוצע היום</strong>
                            <div className="health-completed-actions-list">
                                {analysis.completedActions.map((action) => (
                                    <div className="health-completed-action" key={action.id}>
                                        <span>
                                            ✓ מיכל {action.tankNumber} · {action.title === "שינוי לחץ לאחר בדיקת גיזוז לא תקינה"
                                                ? <>שינוי לחץ לאחר בדיקת גיזוז <strong>לא תקינה</strong></>
                                                : action.title}
                                        </span>
                                        <b>+{action.points}</b>
                                        {action.detail && <small>{action.detail}</small>}
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    {ignoredForDisplay.length > 0 && (
                        <section className="health-ignored-actions" aria-label="המלצות שסומנו להתעלם היום">
                            <strong>סומן להתעלם</strong>
                            <div className="health-ignored-actions-list">
                                {ignoredForDisplay.map((row) => (
                                    <div className="health-ignored-action" key={row.id}>
                                        <span className="health-ignored-copy">
                                            <span className="health-ignored-label">
                                                <LightbulbOff size={15} aria-hidden="true" />
                                                מיכל {row.tankNumber} · {cellarIgnoredActionTitle(row)}
                                            </span>
                                            {row.autoReason && <small>{row.autoReason}</small>}
                                        </span>
                                        {"actionType" in row && row.actionType === "other" && !row.autoReason && (
                                            <button type="button" className="health-quick-report-button"
                                                disabled={ignoreSavingId === row.id}
                                                onClick={() => void completeFreeform(row.recommendationKey, row.id)}>✓ בוצע</button>
                                        )}
                                        <button
                                            type="button"
                                            className="health-restore-button"
                                            disabled={!row.autoReason && ignoreSavingId === row.id}
                                            onClick={() => row.autoReason ? restoreAutomatic(row) : void restoreIgnored(row)}
                                            title="החזר המלצה להיום"
                                            aria-label={`החזר המלצה למיכל ${row.tankNumber} להיום`}
                                        >
                                            <Undo2 size={15} aria-hidden="true" />
                                            החזר
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    {groupedDailyActions.length > 0 && (
                        <section className="health-daily-actions" aria-label="פעולות יומיות לביצוע">
                            <strong>פעולות יומיות לביצוע</strong>
                            <div className="health-daily-actions-list">
                                {groupedDailyActions.map((action) => (
                                    <div className="health-daily-action" key={`daily-${action.tankNumber}`}>
                                        <span>מיכל {action.tankNumber} · {action.titles.join(", ")}</span>
                                        {action.detail && <small>{action.detail}</small>}
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    {analysis.alerts.some((alert) => alert.recommendationKey === "measurementRound") && (
                        <section className="health-daily-actions health-required-measurements" aria-label="מדידות נדרשות">
                            <strong>מדידות נדרשות</strong>
                            <div className="health-daily-actions-list">
                                {analysis.alerts.filter((alert) => alert.recommendationKey === "measurementRound").map((alert) => (
                                    <div className="health-daily-action" key={alert.id}>
                                        <span>מיכל {alert.tankNumber} · {alert.detail}</span>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    {analysis.alerts.length === 0 && !analyzing ? (
                        <div className="health-empty-state">
                            אין כרגע פעולות סלרינג לביצוע וכל המדידות הנדרשות להיום קיימות.
                        </div>
                    ) : (
                        analysis.alerts.filter((alert) => alert.recommendationKey !== "measurementRound").map((alert) => (
                            <article
                                key={alert.id}
                                className={`health-alert health-alert-${alert.severity}${alert.userDecision ? " health-alert-user-decision" : ""}`}
                            >
                                <span className="health-alert-icon" aria-hidden="true">
                                    {alert.userDecision
                                        ? <UserShield size={14} aria-hidden="true" />
                                        : alert.severity === "critical"
                                            ? "!"
                                            : alert.severity === "warning"
                                                ? "•"
                                                : "i"}
                                </span>
                                <span className="health-alert-copy">
                                    <strong>{alert.title}</strong>
                                    <span>{alert.detail}</span>
                                </span>
                                {alert.tankNumber && alert.recommendationKey && !alert.reviewOnly && (() => {
                                    const mapping: Record<string, string> = {
                                        dryHop: "דרייהופ", pressureClose: "סגירת מיכל",
                                        warmYeastDrop: "שמרים", warmYeastDropCompletion: "שמרים",
                                        yeastDropAfterCooling: "שמרים", coldYeastDropCompletion: "שמרים",
                                        wedYeastDropOnThu: "שמרים", carbTest: "גיזוז",
                                        bottomCarbonation: "גיזוז מלמטה התחלה",
                                        bottomCarbonationFollowUp: "גיזוז מלמטה סגירה",
                                        diacetylRest: "דיאציטיל", coolDown: "קירור",
                                        pressureAdjustment: "לחץ",
                                    };
                                    const scheduledMapping: Record<string, string> = { carbTest: "גיזוז", yeastDrop: "שמרים", bottomCarbonation: "גיזוז מלמטה התחלה", pressureChange: "לחץ", coolDown: "קירור", ventAdjust: "פורק" };
                                    const noteType = alert.pressureChoice ? "לחץ" : alert.scheduledActionType ? scheduledMapping[alert.scheduledActionType] : alert.recommendationKey === "pressureAdjustment" && alert.detail.includes("לכוון פורק") ? "פורק" : mapping[alert.recommendationKey];
                                    const tank = brews.find(t => String(t.tankNumber) === String(alert.tankNumber));
                                    const isWarm = tank && Number(tank.currentData?.temp) > 9 && tank.stage?.name === "בתסיסה";
                                    const warmOnly = ["סגירת מיכל", "דרייהופ", "דיאציטיל", "קירור"];
                                    const coldOnly = ["גיזוז", "גיזוז מלמטה התחלה", "גיזוז מלמטה סגירה"];
                                    const available = tank && Number(tank.tankNumber) !== 1 && (!warmOnly.includes(noteType) || isWarm) && (!coldOnly.includes(noteType) || !isWarm);
                                    const actionUI: Record<string, { label: string; Icon: typeof Gauge }> = {
                                        "שמרים": { label: "דווח הורדת שמרים", Icon: FlaskConical },
                                        "גיזוז": { label: "דווח בדיקת גיזוז", Icon: Bubbles },
                                        "גיזוז מלמטה התחלה": { label: "דווח התחלת גיזוז", Icon: Stethoscope },
                                        "גיזוז מלמטה סגירה": { label: "דווח סגירת גיזוז", Icon: Stethoscope },
                                        "דרייהופ": { label: "דווח דרייהופ", Icon: Hop },
                                        "קירור": { label: "דווח קירור", Icon: ThermometerSnowflake },
                                        "לחץ": { label: "דווח שינוי לחץ", Icon: ClockPlus },
                                        "פורק": { label: "דווח כיוון פורק", Icon: Gauge },
                                        "סגירת מיכל": { label: "דווח סגירת מיכל", Icon: RobotVacuum },
                                        "דיאציטיל": { label: "דווח מנוחת דיאצטיל", Icon: ThermometerSun },
                                    };
                                    const ui = actionUI[noteType];
                                    if (alert.pressureChoice && available) {
                                        return <div className="health-pressure-choices" role="group" aria-label="בחירת פעולה לאחר בדיקת גיזוז">
                                            <button type="button" className="health-quick-report-button" onClick={(event) =>
                                                window.dispatchEvent(new CustomEvent("cellar-open-quick-report", {
                                                    detail: {
                                                        tankNumber: String(alert.tankNumber),
                                                        noteType: "לחץ",
                                                        initialPressureDirection: alert.pressureSuggestion === "lower"
                                                            ? "הורדת"
                                                            : alert.pressureSuggestion === "raise" ? "העלאת" : undefined,
                                                        anchorRect: event.currentTarget.getBoundingClientRect().toJSON(),
                                                    },
                                                }))}>
                                                <ClockPlus size={16} aria-hidden="true" />{alert.pressureSuggestion === "lower"
                                                    ? "דווח הורדת לחץ"
                                                    : alert.pressureSuggestion === "raise" ? "דווח העלאת לחץ" : "דווח שינוי לחץ"}
                                            </button>
                                            <button type="button" className="health-quick-report-button" onClick={(event) =>
                                                window.dispatchEvent(new CustomEvent("cellar-open-quick-report", {
                                                    detail: {
                                                        tankNumber: String(alert.tankNumber),
                                                        noteType: "השארת לחץ",
                                                        anchorRect: event.currentTarget.getBoundingClientRect().toJSON(),
                                                    },
                                                }))}>
                                                <Gauge size={16} aria-hidden="true" />השארת לחץ ללא שינוי
                                            </button>
                                        </div>;
                                    }
                                    return noteType && available && ui ? <button type="button" className="health-quick-report-button" onClick={(event) => window.dispatchEvent(new CustomEvent("cellar-open-quick-report", { detail: {
                                        tankNumber: String(alert.tankNumber),
                                        noteType,
                                        initialPressureDirection: noteType === "לחץ" && alert.pressureSuggestion
                                            ? (alert.pressureSuggestion === "lower" ? "הורדת" : "העלאת")
                                            : undefined,
                                        // An exact selected scheduled pressure decision only. Other pressure advice
                                        // and ordinary reports keep their standard empty/editable fields.
                                        pressureDecision: noteType === "לחץ" &&
                                            alert.scheduledActionType === "pressureChange" &&
                                            alert.recommendationKey?.startsWith("scheduled-")
                                            ? {
                                                tankNumber: String(alert.tankNumber),
                                                batchNumber: String(alert.batchNumber ?? ""),
                                                recommendationId: alert.recommendationKey,
                                                pressureDirection: alert.pressureDirection,
                                                targetPressure: alert.targetPressure,
                                            }
                                            : undefined,
                                        anchorRect: event.currentTarget.getBoundingClientRect().toJSON(),
                                    } }))}><ui.Icon size={16} aria-hidden="true" />{noteType === "לחץ" && alert.pressureSuggestion
                                        ? (alert.pressureSuggestion === "lower" ? "דווח הורדת לחץ" : "דווח העלאת לחץ")
                                        : ui.label}</button> : null;
                                })()}
                                {alert.scheduledActionType === "other" && alert.recommendationKey?.startsWith("scheduled-") && (
                                    <button type="button" className="health-quick-report-button"
                                        disabled={ignoreSavingId === alert.id}
                                        onClick={() => void completeFreeform(alert.recommendationKey!, alert.id)}>✓ בוצע</button>
                                )}
                                {alert.dismissible && (
                                    <button
                                        type="button"
                                        className="health-ignore-button"
                                        disabled={ignoreSavingId === alert.id}
                                        onClick={() => void ignoreAlert(alert)}
                                        title="התעלם מההמלצה להיום"
                                        aria-label={`התעלם מההמלצה למיכל ${alert.tankNumber} להיום`}
                                    >
                                        <LightbulbOff size={17} aria-hidden="true" />
                                    </button>
                                )}
                            </article>
                        ))
                    )}
                </div>
            )}
        </section>
        </>
    );
}
