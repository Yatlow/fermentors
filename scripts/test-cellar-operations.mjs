import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import vm from "node:vm";
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const pure = async (path, prelude = "") => {
    const js = ts.transpileModule(read(path), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText.replace(/import\s*\{[^}]*\}\s*from\s*["'][^"']+["'];/g, "");
    return import("data:text/javascript;base64," + Buffer.from(prelude + js).toString("base64"));
};
const { dueScheduledForTank, scheduledRecommendationCompletionDate } = await pure("../src/SERVICES/cellering/scheduledCellarRecommendations.ts");
const { selectRecentAcidHistory } = await pure("../src/SERVICES/brewing/mashAcidHistory.ts");
const { matchesTankQuality } = await pure("../src/SERVICES/dashboard/tankQualityFilter.ts", `
function isCarbonationOutOfRange(value) {return {outOfSpec: value < 2.4 || value > 2.5};}
function isPressureOutOfRange(value) {return {onSpec: value >= 1.5 && value <= 1.7};}
`);

test("overdue and due-today scheduled instructions retain batch identity; future and completed rows do not appear", () => {
    const row = (id, dueDate, status = "active", batchNumber = "1634") => ({
        id, dueDate, status, batchNumber, tankNumber: "8", actionType: "other",
    });
    const rows = [row("past", "2026-12-25"), row("today", "2026-12-27"),
        row("future", "2026-12-28"), row("done", "2026-12-26", "completed"),
        row("old-batch", "2026-12-25", "active", "1633")];
    assert.deepEqual(dueScheduledForTank(rows, 8, "#1634", "2026-12-27").map(x => x.id), ["past", "today"]);
    assert.deepEqual(dueScheduledForTank(rows, 8, "1634", "2026-12-28").map(x => x.id), ["past", "today", "future"]);
});

test("fulfilled manager pressure instruction does not reopen on a later day", () => {
    const row = { id: "p", dueDate: "2026-12-25", status: "active", actionType: "pressureChange", targetPressure: 1.2, createdByIsCellarManager: true };
    const rows = [
        { id: "2026-12-25_0900", notes: "הורדת לחץ ל: 1.2 bar" },
        { id: "2026-12-26_0900", notes: "העלאת לחץ ל: 1.5 bar" },
    ];
    assert.equal(scheduledRecommendationCompletionDate(row, rows), "2026-12-25");
    assert.equal(scheduledRecommendationCompletionDate(row, [
        rows[0], { id: "2026-12-25_1000", notes: "העלאת לחץ ל: 1.5 bar" },
    ]), null);
});

test("latest three distinct IPA batches are sorted before truncation, with future and current active blocks excluded", () => {
    const row = (batchNumber, brewLetter, mashPh = "5.3") => ({ batchNumber, brewLetter, mashPh });
    const rows = [
        row("1600", "A"), row("1635", "A"), row("1634", "B"), row("1634", "A"),
        row("1633", "A"), row("1633", "B"), row("#1633", "A"),
        row("1632", "A"), row("1631", "A"), row("1634", "C"), row("1634", "C", ""),
    ];
    assert.deepEqual(selectRecentAcidHistory(rows, "#1634", "B").map(r => r.batchNumber + r.brewLetter),
        ["1634A", "1633B", "1633A", "1632A"]);
});

test("quality filter excludes empty tanks, missing readings and open fermentation pressure", () => {
    const warm = { tankNumber: 8, action: 1, stage: { name: "בתסיסה" }, currentData: { pressure: 1.3 } };
    const cold = { tankNumber: 9, action: 1, stage: { name: "קר" }, currentData: { carbonation: 2.2, pressure: 0.6 } };
    assert.equal(matchesTankQuality(warm, {}, "pressure"), true);
    assert.equal(matchesTankQuality(cold, {}, "carb"), true);
    assert.equal(matchesTankQuality(cold, {}, "pressure"), false);
    assert.equal(matchesTankQuality(cold, {}, "either"), true);
    assert.equal(matchesTankQuality({...warm, currentData: { pressure: 0 }}, {}, "pressure"), false);
    assert.equal(matchesTankQuality({...cold, currentData: { carbonation: "" }}, {}, "either"), false);
    assert.equal(matchesTankQuality({...cold, action: 3}, {}, "either"), false);
});

test("blank print form renders exactly 18 tanks and seven paired measurement/operation columns", () => {
    const html = read("../public/weekly-cellar-sheet.html");
    const elements = Object.fromEntries(["start", "blank", "heading", "tanks", "print"].map(id => [id, { value: "", checked: id === "blank", innerHTML: "", addEventListener() {} }]));
    vm.runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
        document: { getElementById: id => elements[id] }, Date, Number, Array, String, window: { print() {} },
    });
    assert.equal((elements.tanks.innerHTML.match(/class="reading"/g) ?? []).length, 18);
    assert.equal((elements.tanks.innerHTML.match(/class="actions"/g) ?? []).length, 18);
    assert.equal((elements.heading.innerHTML.match(/class="date day-end"/g) ?? []).length, 7);
    assert.match(elements.tanks.innerHTML, /scope="row">2<\/th>/);
    assert.match(elements.tanks.innerHTML, /scope="row">19<\/th>/);
    assert.match(html, /size: A4 landscape/);
    const app = read("../src/App.tsx");
    const toolsNavigation = app.split('{selectedView === "ניהול" && <div className="status-filter">')[1].split('</div>}')[0];
    assert.match(toolsNavigation, /weekly-cellar-sheet\.html/);
    assert.doesNotMatch(read("../src/components/cellering/DailyPressureAndTemp.tsx"), /weekly-cellar-sheet\.html/);
});

test("history and manual completion remain separate from today's KPI analysis", () => {
    const dashboard = read("../src/components/dashboard/HealthDashboard.tsx");
    assert.match(dashboard, /historyDate && <CellarActionHistory/);
    assert.match(dashboard, /completeScheduledFreeform\(row, tank\)/);
    assert.match(dashboard, /analysis.analyzedDay === calendarDay \? analysis.completedActions/);
    const history = read("../src/SERVICES/cellering/cellarActionHistory.ts");
    assert.match(history, /where\(documentId\(\), ">=", day\)/);
    assert.doesNotMatch(history, /setDoc|updateDoc|deleteDoc/);
});

const { cellarHistoryMinDate, cellarHistoryDateError } = await pure("../src/SERVICES/cellering/cellarHistoryDatePolicy.ts");
test("history range validates mobile picker values and rollover, including invalid dates", () => {
    assert.equal(cellarHistoryMinDate("2026-12-31"), "2026-12-01");
    assert.equal(cellarHistoryDateError("2026-12-01", "2026-12-31"), "");
    assert.equal(cellarHistoryDateError("2026-12-31", "2026-12-31"), "");
    assert.match(cellarHistoryDateError("2026-11-30", "2026-12-31"), /30 ימים/);
    assert.match(cellarHistoryDateError("2027-01-01", "2026-12-31"), /30 ימים/);
    assert.match(cellarHistoryDateError("2026-02-30", "2026-03-01"), /תאריך תקין/);
    assert.match(cellarHistoryDateError("2026-12-01", "2027-01-01"), /30 ימים/);
    const dashboard = read("../src/components/dashboard/HealthDashboard.tsx");
    assert.match(dashboard, /setHistoryError\(error\)/);
    assert.match(dashboard, /if \(!error\) setHistoryDate/);
    assert.match(dashboard, /historyError && <div role="alert">/);
});

const atomic = await pure("../src/SERVICES/getAndPost/pushCurrentDataToFirestore.ts", `
const db = {};
const auth = { currentUser: { uid: "test-user", email: "test@example.test" } };
const doc = (_db, ...parts) => parts.join("/");
const serverTimestamp = () => "server-time";
let records = new Map();
let queue = Promise.resolve();
let failCommit = false;
let optimistic = [];
export function reset(row, tank, fail = false) {
    records = new Map([["scheduledCellarRecommendations/decision", row], ["fermentors/tank-doc", tank]]);
    optimistic = [];
    failCommit = fail;
}
export function snapshot() { return { records: Object.fromEntries(records), optimistic }; }
const applyOptimisticMeasurementUpdate = (batch, measurement) => optimistic.push({batch, measurement});
const runTransaction = (_db, fn) => {
    // Serialize competing clients at commit, modeling Firestore's conflict retry.
    const pending = queue.then(async () => {
        const writes = [];
        const result = await fn({
            get: async ref => ({data: () => records.get(ref)}),
            set: (ref, value, options) => writes.push([ref, value, Boolean(options?.merge)]),
            update: (ref, value) => writes.push([ref, value, true]),
        });
        if (failCommit) throw new Error("commit failed");
        for (const [ref, value, merge] of writes) {
            const old = records.get(ref) ?? {};
            records.set(ref, merge ? {...old, ...value, ...(value.currentData ? {currentData: {...old.currentData, ...value.currentData}} : {})} : value);
        }
        return result;
    });
    queue = pending.catch(() => {});
    return pending;
};
`);
const reading = { id: "2026-12-31_0935", tankId: "tank-doc", tankNumber: 8, batchNumber: "#1634", sheetUrl: "https://example.test/sheet", notes: "בוצע: בדיקת אטימות הברז" };
const recommendation = { id: "decision", resolvedDate: "2026-12-31" };
const scheduled = { actionType: "other", status: "active", dueDate: "2026-12-30", tankNumber: "8", batchNumber: "1634", note: "בדיקת אטימות הברז" };
const liveTank = { tankNumber: 8, batchNumber: "1634", sheetUrl: reading.sheetUrl, currentData: {temp: 2, pressure: 0.7} };
test("two devices completing one free-text instruction enqueue only one durable report", async () => {
    atomic.reset(scheduled, liveTank);
    const results = await Promise.all(["job-1", "job-2"].map(id =>
        atomic.persistScheduledFreeformReading(reading, id, recommendation)));
    assert.deepEqual(results, [true, false]);
    const state = atomic.snapshot();
    assert.equal(state.records["scheduledCellarRecommendations/decision"].status, "completed");
    assert.equal(state.records["scheduledCellarRecommendations/decision"].resolvedDate, recommendation.resolvedDate);
    assert.equal(Object.keys(state.records).filter(ref => ref.startsWith("sheetSyncJobs/")).length, 1);
    const job = state.records["sheetSyncJobs/job-1"];
    assert.equal(job.action, "addFermentationMeasurements");
    assert.equal(job.state, "pending");
    assert.equal(JSON.parse(job.readingsJson)[0].notes, reading.notes);
    assert.equal(JSON.parse(job.readingsJson)[0].batchNumber, reading.batchNumber);
    assert.equal(state.records["fermentors/tank-doc"].currentData.temp, 2);
    assert.equal(state.records["fermentors/tank-doc"].currentData.pressure, 0.7);
    assert.equal(state.records["fermentors/tank-doc"].currentData.notes, reading.notes);
    assert.equal(state.optimistic.length, 1);
    assert.equal(state.optimistic[0].measurement.notes, reading.notes);
});

test("a failed transaction or stale tank does not mark an instruction complete", async () => {
    atomic.reset(scheduled, liveTank, true);
    await assert.rejects(atomic.persistScheduledFreeformReading(reading, "failed", recommendation), /commit failed/);
    assert.equal(atomic.snapshot().records["scheduledCellarRecommendations/decision"].status, "active");
    assert.equal(atomic.snapshot().records["sheetSyncJobs/failed"], undefined);
    atomic.reset(scheduled, {...liveTank, batchNumber: "1635"});
    await assert.rejects(atomic.persistScheduledFreeformReading(reading, "stale", recommendation), /המיכל או האצווה השתנו/);
    assert.equal(atomic.snapshot().records["scheduledCellarRecommendations/decision"].status, "active");
    assert.equal(atomic.snapshot().records["sheetSyncJobs/stale"], undefined);
    atomic.reset({...scheduled, status: "cancelled"}, liveTank);
    await assert.rejects(atomic.persistScheduledFreeformReading(reading, "cancelled", recommendation), /בוטלה/);
});

test("free-text completion uses the same report path from the dashboard and tank panel, and retries do not call Sheets again", async () => {
    const service = read("../src/SERVICES/cellering/completeScheduledFreeform.ts");
    const panel = read("../src/components/dashboard/ScheduledCellarRecommendationsPanel.tsx");
    assert.match(panel, /completeScheduledFreeform\(row, tank\)/);
    assert.match(service, /notes: scheduledFreeformNote\(row.note\)/);
    assert.match(service, /writeReadingsToSheets\(\[reading\], \{ scheduledFreeform:/);
    const writer = await pure("../src/SERVICES/getAndPost/writeReadingToSheets.ts", `
const createAppsScriptRequestId = () => "no-duplicate";
const persistScheduledFreeformReading = async () => false;
const callAppsScriptPost = () => { throw new Error("duplicate Sheet write"); };
`);
    const results = await writer.writeReadingsToSheets([reading], { scheduledFreeform: recommendation });
    assert.equal(results[0].success, true);
});
