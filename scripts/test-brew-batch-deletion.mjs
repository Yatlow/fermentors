import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const source = read("../src/SERVICES/brewing/brewDeletionPolicy.ts");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { batchDeletionBlockReason: reason, getBrewRestorePlan, buildBrewRestoreFields } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);
const tank = (action = 0, extra = {}) => ({
  id: "tank-4",
  batchNumber: "1601",
  action,
  brewProgress: null,
  ...extra,
});

test("unstarted assigned batch may be deleted and recreated", () => {
  assert.equal(reason("1601", [tank()], false, "tank-4"), null);
  assert.equal(reason("#1601", [tank()], false, "tank-4"), null);
});
test("a truly pending batch may be deleted", () => {
  assert.equal(reason("1601", [tank(5, { batchNumber: "1600" })], false), null);
});
test("pending deletion is blocked if another device already assigned the batch", () => {
  assert.match(reason("1601", [tank()], false), /משובצת/);
});
test("assigned batch must still belong to the expected tank", () => {
  assert.match(reason("1601", [tank(0, { id: "tank-9" })], false, "tank-4"), /השתנה/);
});
test("started fermentation blocks batch deletion", () => {
  assert.match(reason("1601", [tank(1)], false, "tank-4"), /הבישול כבר התחיל/);
});
test("reported brewing step blocks deletion even if action still zero", () => {
  assert.match(reason("1601", [tank(0, { brewProgress: { stageName: "מאש" } })], false, "tank-4"), /הבישול כבר התחיל/);
});
test("measurements block deletion in all states", () => {
  assert.match(reason("1601", [], true), /מדידות/);
  assert.match(reason("1601", [tank()], true, "tank-4"), /מדידות/);
});
test("duplicate active tank assignments must not be deleted", () => {
  assert.match(reason("1601", [tank(), tank(0, { id: "tank-9" })], false, "tank-4"), /השתנה/);
});
test("missing batch number is rejected", () => {
  assert.match(reason("", [], false), /חסר/);
});

test("batch rename is removed end-to-end, while manual tank reassignment is untouched", () => {
  const view = read("../src/components/brewing/BrewingView.tsx");
  const client = read("../src/SERVICES/brewing/brewingSheetServer.ts");
  const post = read("../server/post.js");
  const service = read("../server/BREWING_SHEET_SERVICE.js");
  const reassignment = read("../src/components/tools/ManualBatchAssignment.tsx");
  assert.doesNotMatch(view, /ערוך מספר אצווה|saveProductionBatchEdit|editBatchDraft|serverRenameBrewSheet/);
  assert.doesNotMatch(client + post + service, /BrewSheetRenameBatch|brewingSheetRenameBatch_|serverRenameBrewSheet/);
  assert.match(reassignment, /assignAndRefreshTank/);
  assert.match(view, /await assertBatchCanBeDeleted\(run\.batchNumber\)/);
  assert.match(view, /await assertBatchCanBeDeleted\(run\.batchNumber, tank\.id\)/);
  assert.equal((view.match(/const cleanup = writeBatch\(db\)/g) || []).length, 1);
  assert.equal((view.match(/await cleanup\.commit\(\)/g) || []).length, 1);
  assert.match(view, /await runTransaction\(db/);
  assert.match(view, /serverTrashBrewSheet\(run\.sheetId\)/);
  assert.match(view, /serverTrashBrewSheet\(run\.sheetId, audit\)/);
  assert.match(view, /\+ יצירת בישול חדש/);
});

test("snapshot survives current cellar synchronization and restores only batch fields", () => {
  const state = { batchNumber: "1610", sheetUrl: "old", action: 5, tankStatus: true, currentData: { kegs: 10 }, cellarState: { batchNumber: "1610" }, tankNumber: "5" };
  const tank = { cellarState: { batchNumber: "1627", signature: "new" }, preBrewSnapshot: { version: 1, assignedBatch: "1627", assignedSheetUrl: "new", state } };
  const plan = getBrewRestorePlan(tank, "1627", "new");
  assert.equal(plan.source, "preBrewSnapshot");
  const fields = buildBrewRestoreFields(plan, "DELETE");
  assert.equal(fields.batchNumber, "1610");
  assert.deepEqual(fields.cellarState, { batchNumber: "1610" });
  assert.equal(fields.preBrewSnapshot, "DELETE");
  assert.equal(fields.brewProgress, "DELETE");
  assert.equal(fields.tankNumber, undefined);
  assert.equal(getBrewRestorePlan(tank, "1627", "different"), null);
  assert.equal(getBrewRestorePlan(tank, "1628", "new"), null);
});
test("legacy full snapshot works; derived cellar state does not", () => {
  assert.equal(getBrewRestorePlan({ cellarState: { batchNumber: "1610", action: 5, tankStatus: true, sheetUrl: "old" } }, "1627", "new").source, "legacySnapshot");
  assert.equal(getBrewRestorePlan({ cellarState: { batchNumber: "1610", signature: "s" } }, "1627", "new"), null);
});
test("known genuinely empty previous state may be restored without invented batch", () => {
  const plan = getBrewRestorePlan({ preBrewSnapshot: { version: 1, assignedBatch: "1627", assignedSheetUrl: "new", state: { action: 5, tankStatus: true, batchNumber: "", sheetUrl: "" } } }, "1627", "new");
  assert.ok(plan);
  assert.equal(buildBrewRestoreFields(plan, "DELETE").batchNumber, "");
});
