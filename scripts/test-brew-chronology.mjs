import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/SERVICES/brewing/brewChronology.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { currentRecordedBrewStage, confidentPmClockCorrection } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);
const stages = [
  { key: "mashIn", label: "הכנסת לתת" },
  { key: "endTransfer", label: "סוף העברה" },
  { key: "boil", label: "רתיחה" },
  { key: "hop1", label: "הוספת כשות 1" },
  { key: "wp", label: "WP" },
  { key: "outToFermentor", label: "הוצאה לתסיסה" },
];

test("brew B's actual boil outranks brew A's finished fermentation transfer", () => {
  const blocks = {
    1: { fields: { brewDate: "2026-11-04", "mashIn.start": "09:54",
      "outToFermentor.start": "16:33", "outToFermentor.end": "17:01" } },
    2: { fields: { brewDate: "2026-11-04", "mashIn.start": "17:16",
      "endTransfer.start": "22:11", "boil.start": "22:21", "hop1.start": "22:21",
      "wp.start": "23:21", "outToFermentor.start": "23:41" } },
    3: { fields: {} },
  };
  const latest = currentRecordedBrewStage(blocks, stages, 3, "04/11/2026",
    new Date(2026, 10, 4, 22, 33));
  assert.equal(latest?.blockIndex, 2);
  assert.equal(latest?.start, "22:21");
  assert.notEqual(latest?.stage.key, "outToFermentor",
    "planned future transfer must not count as already reached");
});

test("an open B brew remains active before its future boil starts", () => {
  const blocks = {
    1: { fields: { brewDate: "2026-11-04", "outToFermentor.start": "16:33" } },
    2: { fields: { brewDate: "2026-11-04", "mashIn.start": "17:16",
      "endTransfer.start": "22:11", "boil.start": "22:21" } },
  };
  const latest = currentRecordedBrewStage(blocks, stages, 2, "04/11/2026",
    new Date(2026, 10, 4, 22, 15));
  assert.equal(latest?.blockIndex, 2);
  assert.equal(latest?.stage.key, "endTransfer");
});

test("B's rinse is more recent than A's finished transfer", () => {
  const withRinse = [
    { key: "mashIn", label: "הכנסת לתת" },
    { key: "rinse4", label: "שטיפה 4" },
    { key: "outToFermentor", label: "הוצאה לתסיסה" },
  ];
  const latest = currentRecordedBrewStage({
    1: { fields: { brewDate: "2026-11-04",
      "outToFermentor.start": "16:33", "outToFermentor.end": "17:01" } },
    2: { fields: { brewDate: "2026-11-04",
      "mashIn.start": "17:16", "rinse4.start": "21:32" } },
  }, withRinse, 2, "2026-11-04", new Date(2026, 10, 4, 21, 40));
  assert.equal(latest?.blockIndex, 2);
  assert.equal(latest?.stage.key, "rinse4");
});

test("real #1616-style rinseN.time entries outrank the out-to-boil stage", () => {
  const rinseStages = [
    { key: "outToBoil", label: "הוצאה לבישול" },
    ...Array.from({ length: 7 }, (_, index) =>
      ({ key: `rinse${index + 1}`, label: `שטיפה ${index + 1}` })),
  ];
  const blocks = {
    1: { fields: {
      brewDate: "2026-11-09",
      "outToBoil.start": "08:08",
      "rinse1.time": "08:42",
      "rinse2.time": "09:13",
      "rinse3.time": "09:40",
      "rinse4.time": "10:13",
      "rinse5.time": "10:32",
    } },
  };
  const latest = currentRecordedBrewStage(
    blocks, rinseStages, 1, "09/11/2026", new Date(2026, 10, 9, 10, 51),
  );
  assert.equal(latest?.stage.key, "rinse5");
  assert.equal(latest?.start, "10:32");
  assert.equal(latest?.blockIndex, 1);

  const beforeLastRinse = currentRecordedBrewStage(
    blocks, rinseStages, 1, "09/11/2026", new Date(2026, 10, 9, 10, 20),
  );
  assert.equal(beforeLastRinse?.stage.key, "rinse4", "future rinse times are not reached");
});

test("sheet recovery can self-heal a stale brewProgress without a new query", () => {
  const form = readFileSync(new URL("../src/components/brewing/BrewFormStepper.tsx", import.meta.url), "utf8");
  assert.match(form, /if \(Number\(run.action\) === 0\) publishRecordedProgress\(nextExecution\)/);
  assert.match(form, /signature === serverSignature \|\| signature === lastPublishedProgressRef.current/);
  const publish = form.slice(form.indexOf("function publishRecordedProgress("), form.indexOf("type PlannedStageSheetWrite = "));
  assert.doesNotMatch(publish, /getDoc\(|getDocs\(|onSnapshot\(/, "recovery reuses the sheet data already loaded");
});

test("a real overnight time crossover stays on the next calendar day", () => {
  const overnightStages = [
    { key: "mashIn", label: "מאש" },
    { key: "rest1", label: "השריה" },
  ];
  const latest = currentRecordedBrewStage({
    1: { fields: { brewDate: "04/11/2026", "mashIn.start": "23:50",
      "mashIn.end": "00:20", "rest1.start": "00:20" } },
  }, overnightStages, 1, "04/11/2026", new Date(2026, 10, 5, 0, 35));
  assert.equal(latest?.stage.key, "rest1");
});

test("the next undated block can start after midnight", () => {
  const latest = currentRecordedBrewStage({
    1: { fields: { brewDate: "2026-11-04", "mashIn.start": "21:40" } },
    2: { fields: { "mashIn.start": "01:00" } },
  }, stages, 2, "2026-11-04", new Date(2026, 10, 5, 1, 30));
  assert.equal(latest?.blockIndex, 2);
});

test("high-confidence 12-hour entry is corrected using neighboring process times", () => {
  assert.equal(confidentPmClockCorrection("10:11", "21:32", "22:21"), "22:11");
  assert.equal(confidentPmClockCorrection("10:11", "21:32", "10:21"), "22:11",
    "the next stage may also be mistyped with a 12-hour clock");
  assert.equal(confidentPmClockCorrection("10:11", "21:32"), "22:11");
  assert.equal(confidentPmClockCorrection("06:15", "17:45"), "18:15");
});

test("real midnight, implausible and already-24h times are never auto-changed", () => {
  assert.equal(confidentPmClockCorrection("00:20", "23:50"), null);
  assert.equal(confidentPmClockCorrection("09:05", "21:32"), null);
  assert.equal(confidentPmClockCorrection("10:11", "08:00"), null);
  assert.equal(confidentPmClockCorrection("22:11", "21:32"), null);
});

test("form writes the corrected time via the same Sheet + Firestore path", () => {
  const form = readFileSync(new URL("../src/components/brewing/BrewFormStepper.tsx", import.meta.url), "utf8");
  assert.match(form, /currentRecordedBrewStage\(/);
  assert.match(form, /const corrected = confidentPmClockCorrection\(value, previous, next\)/);
  assert.match(form, /onBlur=\{\(e\) => void commitBoilStart\(correctTypedClock\(/);
  assert.match(form, /normalizeUserTime\(correctTypedClock\(`rinse\$\{index\}\.time`/);
  assert.match(form, /setLocal\(key, corrected\)/);
  const rinse = form.slice(form.indexOf("async function commitRinse("), form.indexOf("async function commitBoilStart("));
  const boil = form.slice(form.indexOf("async function commitBoilStart("), form.indexOf("async function commitBoilEvent("));
  assert.match(rinse, /publishRecordedProgress\(nextExecution\)/);
  assert.match(boil, /publishRecordedProgress\(nextExecution\)/);
});

test("fermentation table defaults newest-first; timeline opens latest without repeated snaps", () => {
  const table = readFileSync(new URL("../src/components/dashboard/FermentationTable.tsx", import.meta.url), "utf8");
  const timeline = readFileSync(new URL("../src/components/dashboard/BatchTimeline.tsx", import.meta.url), "utf8");
  assert.match(table, /useState\(true\)/);
  assert.match(table, /newestFirst \? -1 : 1/);
  assert.match(table, /setNewestFirst\(\(current\) => !current\)/);
  assert.match(timeline, /initiallyPositionedTimeline\.current === timelineIdentity/);
  assert.match(timeline, /scrollToLatest\("instant"\)/);
  assert.match(timeline, /לאירוע האחרון/);
});

const scheduleSource = readFileSync(new URL("../src/SERVICES/brewing/brewBoilSchedule.ts", import.meta.url), "utf8");
const scheduleJs = ts.transpileModule(scheduleSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { autoBoilKey, brewClockPath, planHopSchedule } = await import(
  "data:text/javascript;base64," + Buffer.from(scheduleJs).toString("base64")
);

test("winter #1600 A: independent boil/transfer clocks and 60/15 minute hops", () => {
  const order = ["outToBoil.start", "rinse1.time", "endTransfer.start", "boil.start", "hop1.start", "hop2.start", "endBoilTime", "wp.start"].map(key => ({ key }));
  assert.deepEqual(brewClockPath(order, "boil.start").map(x => x.key), ["outToBoil.start", "boil.start"]);
  assert.deepEqual(brewClockPath(order, "endTransfer.start").map(x => x.key), ["outToBoil.start", "rinse1.time", "endTransfer.start"]);
  assert.deepEqual(brewClockPath(order, "hop1.start").map(x => x.key), ["outToBoil.start", "hop1.start", "hop2.start", "endBoilTime", "wp.start"]);
  const fields = { "boil.start": "14:32", "endTransfer.start": "16:20" };
  const result = Object.fromEntries(planHopSchedule(fields, "17:10", [60, 15]).map(x => [x.key, x.value]));
  assert.deepEqual(result, { "hop2.start": "17:55", endBoilTime: "18:10", "wp.start": "18:10", "wp.end": "18:30", "outToFermentor.start": "18:30" });
});

test("winter #1600 B: midnight dates and no false rollover after transfer", () => {
  const fields = { brewDate: "2026-09-29", "outToBoil.start": "22:02", "endTransfer.start": "01:17", "boil.start": "22:19", "hop1.start": "03:29", "hop2.start": "04:14", "wp.start": "04:29", "outToFermentor.start": "04:49" };
  const winterStages = ["outToBoil", "endTransfer", "boil", "hop1", "hop2", "wp", "outToFermentor"].map(key => ({ key, label: key }));
  const latest = currentRecordedBrewStage({1:{fields}}, winterStages, 1, "29/09/2026", new Date(2026, 8, 30, 1, 30));
  assert.equal(latest.stage.key, "endTransfer");
  const later = currentRecordedBrewStage({1:{fields}}, winterStages, 1, "29/09/2026", new Date(2026, 8, 30, 4, 40));
  assert.equal(later.stage.key, "wp");
  assert.equal(new Date(later.recordedAt).getDate(), 30);
});

test("legacy #1447/manual values are never replaced; only generated values move", () => {
  const fields = { "hop2.start": "00:44", endBoilTime: "00:59", "wp.start": "00:59", "wp.end": "01:19", "outToFermentor.start": "01:19" };
  assert.deepEqual(planHopSchedule(fields, "23:50", [60, 15]), []);
  const generated = { "hop2.start": "00:44", [autoBoilKey("hop2.start")]: "00:44" };
  const changes = Object.fromEntries(planHopSchedule(generated, "23:50", [60, 15]).map(x => [x.key, x.value]));
  assert.equal(changes["hop2.start"], "00:35");
  assert.equal(changes.endBoilTime, "00:50");
  assert.equal(changes["wp.end"], "01:10");
  assert.equal(planHopSchedule({...generated, "hop2.start":"00:47"}, "23:50", [60, 15]).some(x => x.key === "hop2.start"), false);
});

test("ordinary hoppy lager #1601 schedule unchanged when first hop equals boil start", () => {
  const changes = Object.fromEntries(planHopSchedule({}, "10:21", [60, 0]).map(x => [x.key, x.value]));
  assert.equal(changes["hop2.start"], "11:21");
  assert.equal(changes.endBoilTime, "11:21");
  assert.equal(changes["outToFermentor.start"], "11:41");
});

test("end-boil and WP start are aliases, not chronology constraints on one another", () => {
  const order = ["hop1.start", "endBoilTime", "wp.start", "wp.end"].map(key => ({key}));
  assert.deepEqual(brewClockPath(order, "endBoilTime").map(x => x.key), ["hop1.start", "endBoilTime", "wp.end"]);
  assert.deepEqual(brewClockPath(order, "wp.start").map(x => x.key), ["hop1.start", "wp.start", "wp.end"]);
});
test("focusing and leaving a generated clock without editing does not confirm it as manual", () => {
  const form = readFileSync(new URL("../src/components/brewing/BrewFormStepper.tsx", import.meta.url), "utf8");
  assert.match(form, /onFocus=\{\(\) => rememberBoilClockBeforeEdit\(key\)\}/);
  assert.match(form, /if \(changedBoilClockOnBlur\(key, e\.target\.value\)\)/);
  assert.match(form, /!changedBoilClockOnBlur\(/);
});
