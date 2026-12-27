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
    assert.match(dashboard, /setScheduledCellarRecommendationStatus\(row.id, "completed"\)/);
    assert.match(dashboard, /analysis.analyzedDay === calendarDay \? analysis.completedActions/);
    const history = read("../src/SERVICES/cellering/cellarActionHistory.ts");
    assert.match(history, /where\(documentId\(\), ">=", day\)/);
    assert.doesNotMatch(history, /setDoc|updateDoc|deleteDoc/);
});
