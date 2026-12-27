import { resolveBrewMaterialSheetWrites } from "../../SERVICES/brewing/materialSheetWriteMapping";
import type { MaterialSheetWriteIntent } from "../../SERVICES/brewing/materialSheetWriteMapping";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BrewRecipe } from "../../SERVICES/brewing/brewRecipe";
import {
  loadBrewingExecution,
  saveBrewingExecutionLocal,
  loadBrewingExecutionFromFirestore,
  subscribeToBrewingExecution,
  saveBrewingExecutionToFirestore,
  saveBrewAcidHistoryToFirestore,
  saveBrewingProgressToFirestore,
  replaceBrewingExecutionBlockFields,
  setBrewingExecutionActiveBlock,
  setBrewingExecutionActiveStep,
  setBrewingExecutionField,
  type BrewExecution,
} from "../../SERVICES/brewing/brewExecution";
import type { BrewRun } from "../../SERVICES/brewing/brewRun";
import { mergeBrewRemotePreservingLocalEdits, reconcileBrewStartupFields, equivalentBrewingFieldValue, mergeBrewSheetEditDelta, persistConfirmedBrewMaterials, shouldPersistBrewUnmount, hasUnsavedBrewFields } from "../../SERVICES/brewing/brewSyncGuards";
import { recordedBrewPosition, reviewedStepsFromRecordedWork } from "../../SERVICES/brewing/brewValidationProgress";
import { confidentPmClockCorrection, currentRecordedBrewStage } from "../../SERVICES/brewing/brewChronology";
import { autoBoilKey, brewClockPath, canAutoMoveBoilClock, planHopSchedule, planBoilTransferTimes } from "../../SERVICES/brewing/brewBoilSchedule";
import { mashWaterFromSheetRow } from "../../SERVICES/brewing/mashWaterSheetRow";
import { resolveBrewPrepSheetTargets, type BrewPrepSheetTargets } from "../../SERVICES/brewing/brewPrepSheetMapping";
import { serverReadBrewSheetRange } from "../../SERVICES/brewing/brewingSheetServer";
import { persistBrewBeforeExit } from "../../SERVICES/brewing/brewExitPersistence";
import {
  readBrewSheetRange,
  resetBrewSheetBaseline,
  writeBrewSheetCells,
} from "../../SERVICES/brewing/brewSheet";
import BeerLoader from "../general/Loading";
import { CalculatorIconButton, CalculatorModal } from "../tools/BrewingMeasurementCalculators";
import { calculateWeightedStartingPlato } from "../../SERVICES/brewing/startingPlato";
import { shouldRecalculateHopAmount } from "../../SERVICES/brewing/hopVolumeRecalculation";
import { applyHydrometerResult, type HydrometerDestination, type HydrometerField } from "../../SERVICES/brewing/hydrometerResultTarget";
import {
  activeLot,
  type IngredientDefinition,
  type IngredientLot,
} from "../../SERVICES/brewing/ingredientLibrary";
import {
  loadMashAcidHistoryPreview,
  type MashAcidHistoryRow,
} from "../../SERVICES/brewing/mashAcidHistory";
import { getAllBrewsSummary } from "../../SERVICES/getAndPost/getAllBrews";

type Props = {
  run: BrewRun;
  recipe: BrewRecipe;
  ingredients: IngredientDefinition[];
  onClose: () => void;
};

type StageDef = {
  key: string;
  label: string;
  rowOffset: number;
  showTemp?: boolean;
  showNote?: boolean;
  showEnd?: boolean;
  startLabel?: string;
  defaultMinutes?: number;
  targetRecipeStepId?: string;
};

type SyncMismatch = {
  blockIndex: number;
  key: string;
  label: string;
  appValue: string;
  sheetValue: string;
};

type ValidationNotice = {
  kind: "warning" | "error";
  text: string;
  key?: string;
};

type StepId =
  | "water"
  | "mash"
  | "lautering"
  | "boil"
  | "transfer"
  | "summary";

const STEPS: Array<{ id: StepId; label: string }> = [
  { id: "water", label: "תאריך, מים וחומרי גלם" },
  { id: "mash", label: "מאש" },
  { id: "lautering", label: "לאוטר" },
  { id: "boil", label: "רתיחה וכשות" },
  { id: "transfer", label: "WP והוצאה לתסיסה" },
  { id: "summary", label: "סיכום" },
];

const MASH_STAGES: StageDef[] = [
  {
    key: "mashIn",
    label: "הכנסת לתת",
    rowOffset: 0,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "mashIn",
  },
  {
    key: "rest1",
    label: "השריה 1",
    rowOffset: 2,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "rest1",
  },
  {
    key: "heat1",
    label: "חימום 1",
    rowOffset: 4,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "heat1",
  },
  {
    key: "rest2",
    label: "השריה 2",
    rowOffset: 6,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "rest2",
  },
  {
    key: "heat2",
    label: "חימום 2",
    rowOffset: 8,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "heat2",
  },
  {
    key: "rest3",
    label: "השריה 3",
    // Synthetic fallback offsets keep these keys unique. Real three-rest
    // Sheets are written through the discovered row metadata.
    rowOffset: 100,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "rest3",
  },
  {
    key: "heat3",
    label: "חימום 3",
    rowOffset: 102,
    showTemp: true,
    showNote: true,
    targetRecipeStepId: "heat3",
  },
];

const LAUTER_STAGES: StageDef[] = [
  {
    key: "transferLt",
    label: "העברה ל-L.T.",
    rowOffset: 10,
    showTemp: true,
    targetRecipeStepId: "mashOut",
  },
  {
    key: "restLt",
    label: "מנוחה L.T.",
    rowOffset: 12,
    defaultMinutes: 10,
  },
  {
    key: "circulation",
    label: "סחרור L.T.",
    rowOffset: 14,
    defaultMinutes: 10,
  },
  {
    key: "outToBoil",
    label: "הוצאה לבישול",
    rowOffset: 15,
    showEnd: false,
  },
];

const END_TRANSFER_STAGE: StageDef = {
  key: "endTransfer",
  label: "סוף העברה",
  rowOffset: 26,
  showEnd: false,
  startLabel: "שעה",
};

const BOIL_STAGES: StageDef[] = [
  { key: "boil", label: "תחילת רתיחה", rowOffset: 28, showEnd: false },
  { key: "hop1", label: "הוספת כשות 1", rowOffset: 30, showEnd: false },
  { key: "hop2", label: "הוספת כשות 2", rowOffset: 32, showEnd: false },
  { key: "hop3", label: "הוספת כשות 3", rowOffset: 34, showEnd: false },
];

const WP_STAGE: StageDef = {
  key: "wp",
  label: "WP",
  rowOffset: 38,
  defaultMinutes: 20,
};

const OUT_STAGE: StageDef = {
  key: "outToFermentor",
  label: "הוצאה לתסיסה",
  rowOffset: 40,
};

const TIMELINE_STAGES: StageDef[] = [
  ...MASH_STAGES,
  ...LAUTER_STAGES,
  END_TRANSFER_STAGE,
  ...BOIL_STAGES,
  WP_STAGE,
  OUT_STAGE,
];

function blockBaseRow(
  tankType: BrewRun["tankType"],
  blockIndex: number,
): number {
  const rows =
    tankType === "single" ? [9] : tankType === "double" ? [9, 59] : [9, 59, 106];
  return rows[blockIndex - 1] || rows[0];
}

function getBlockCount(tankType: BrewRun["tankType"]) {
  return tankType === "single" ? 1 : tankType === "double" ? 2 : 3;
}

function blockHeaderRow(
  tankType: BrewRun["tankType"],
  blockIndex: number,
): number {
  const rows =
    tankType === "single"
      ? [4]
      : tankType === "double"
        ? [4, 54]
        : [4, 54, 102];
  return rows[blockIndex - 1] || rows[0];
}

function fermentationStartingRow(
  tankType: BrewRun["tankType"],
): number {
  return tankType === "single" ? 59 : tankType === "double" ? 106 : 156;
}

function isoDateFromSheet(value: string): string {
  const text = String(value || "").trim();
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  if (!match) return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";

  const year =
    match[3].length === 2
      ? String(2000 + Number(match[3]))
      : match[3];
  return `${year}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
}

function sheetDateFromIso(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "";
}

function shortIsraeliDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  return match ? `${match[3]}/${match[2]}/${match[1].slice(-2)}` : "";
}

function formatIsraeliDateTyping(value: string): string {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 8);
  if (digits.length < 2) return digits;
  if (digits.length === 2) return `${digits}/`;
  if (digits.length < 4) {
    return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  }
  if (digits.length === 4) {
    return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/`;
  }

  const yearDigits =
    digits.length <= 6 ? digits.slice(4, 6) : digits.slice(4, 8);
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${yearDigits}`;
}

function isoDateFromUserInput(value: string): string | null {
  const text = String(value || "").trim();
  if (!text) return "";

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return text;
  }

  const match = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/.exec(text);
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const rawYear = Number(match[3]);
  const year = match[3].length === 2 ? 2000 + rawYear : rawYear;
  const date = new Date(year, month - 1, day);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function minutesFromMidnight(value: string): number | null {
  const normalized = normalizeUserTime(value);
  if (normalized === null || !normalized) return null;
  const [hour, minute] = normalized.split(":").map(Number);
  return hour * 60 + minute;
}

function forwardMinutes(from: string, to: string): number | null {
  const start = minutesFromMidnight(from);
  const end = minutesFromMidnight(to);
  if (start === null || end === null) return null;
  return (end - start + 24 * 60) % (24 * 60);
}

function syncTimeLabel(value: Date | null): string {
  if (!value) return "טרם";
  return value.toLocaleTimeString("he-IL", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function hhmmNow() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

function addMinutesToTime(value: string, minutes: number): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return value;
  const total = (Number(match[1]) * 60 + Number(match[2]) + minutes) % (24 * 60);
  const normalized = total < 0 ? total + 24 * 60 : total;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function formatTimeWhileTyping(value: string): string {
  const raw = value.replace(/\s/g, "").replace(".", ":");
  if (!raw) return "";

  // Keep an explicitly typed colon and otherwise insert it after two digits.
  // Limit the field to HH:MM while still allowing compact 1845 input.
  if (raw.includes(":")) {
    const [hours = "", minutes = ""] = raw.split(":");
    return `${hours.replace(/\D/g, "").slice(0, 2)}:${minutes.replace(/\D/g, "").slice(0, 2)}`;
  }

  const digits = raw.replace(/\D/g, "").slice(0, 4);
  // Keep one- and two-digit drafts editable (including Backspace), then
  // format as soon as the minute digits arrive. Three-digit shorthand such
  // as 845 means 08:45, while 184 remains 18:4 until another digit arrives.
  if (digits.length <= 2) return digits;
  if (digits.length === 3) {
    const compactHour = Number(digits.slice(0, 1));
    const compactMinute = Number(digits.slice(1));
    if (Number(digits.slice(0, 2)) > 23 && compactHour <= 9 && compactMinute <= 59) {
      return `${String(compactHour).padStart(2, "0")}:${digits.slice(1)}`;
    }
    // Ambiguous prefixes such as 184 may become 18:45 when a fourth
    // digit arrives, or 01:84 (invalid) if completed now. Keep them raw
    // until blur or the next keystroke instead of guessing.
    return digits;
  }
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

function normalizeUserTime(value: string): string | null {
  const text = value.trim().replace(".", ":");
  if (!text) return "";

  const compact = /^(\d{3,4})$/.exec(text);
  const candidate = compact
    ? `${compact[1].slice(0, -2)}:${compact[1].slice(-2)}`
    : text;

  const match = /^(\d{1,2}):(\d{2})$/.exec(candidate);
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function num(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function roundToFive(value: number): number {
  return Math.round(value / 5) * 5;
}

function tankHeightCalibration(
  tankNumberValue: string,
  tankType: BrewRun["tankType"],
): { base: number; cmPer100: number; label: string; note?: string } | null {
  const tankNumber = Number(tankNumberValue);

  if (tankNumber === 6) {
    return { base: 1300, cmPer100: 7.6, label: "מיכל 6" };
  }

  if (tankType === "double") {
    return { base: 1250, cmPer100: 9, label: "מיכל כפול" };
  }

  if (tankType === "triple") {
    if (tankNumber === 11) {
      return {
        base: 2250,
        cmPer100: 5,
        label: "מיכל משולש 11",
        note: "ברירת המחדל כוללת את תיקון ה־50 ל׳ של מיכל 11",
      };
    }
    return { base: 2300, cmPer100: 5, label: "מיכל משולש" };
  }

  return null;
}

function normalizedTime(value: unknown): string {
  const text = String(value ?? "").trim();
  const match = text.match(
    /(?:^|\s)(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?(?:\s|$)/i,
  );
  if (!match) return "";

  let hour = Number(match[1]);
  const suffix = String(match[3] || "").toUpperCase();
  if (suffix === "PM" && hour < 12) hour += 12;
  if (suffix === "AM" && hour === 12) hour = 0;

  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

function numericText(value: unknown): string {
  const text = String(value ?? "").replace(",", ".").trim();
  const match = text.match(/-?\d+(?:\.\d+)?/);
  return match ? match[0] : "";
}

function sheetCell(
  rows: string[][],
  rowOffset: number,
  column: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H",
): string {
  const columnIndex = {
    A: 0,
    B: 1,
    C: 2,
    D: 3,
    E: 4,
    F: 5,
    G: 6,
    H: 7,
  }[column];
  return String(rows[rowOffset]?.[columnIndex] ?? "").trim();
}

function fieldsFromSheetRows(
  rows: string[][],
  _usesGrant: boolean,
  recipe?: BrewRecipe,
  ingredientLibrary: IngredientDefinition[] = [],
  baseOffset = 0,
  sheetStartRow = 1,
): Record<string, string> {
  const pulled: Record<string, string> = {};
  const cell = (
    rowOffset: number,
    column: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H",
  ) => sheetCell(rows, baseOffset + rowOffset, column);

  const brewDate = isoDateFromSheet(sheetCell(rows, 0, "H"));
  if (brewDate) pulled.brewDate = brewDate;
  pulled["__sheetRow.header"] = String(sheetStartRow);

  // Do not read process stages from fixed offsets. Extra mash rests shift
  // every subsequent stage; semantic labels below are authoritative.

  // Water values are read only after locating the labeled HLT and MASH IN
  // rows. An empty semantic cell must not inherit data from a guessed offset.

  if (!pulled["transferLt.start"]) {
    const mashOutEnd = pulled["heat3.end"] || pulled["heat2.end"];
    if (mashOutEnd) pulled["transferLt.start"] = mashOutEnd;
  }

  const mashMeta = cell(0, "H");
  const mashVolume =
    mashMeta.match(/נפח\s*מאש\s*([\d.,]+)/i)?.[1] || "";
  const mashPh =
    mashMeta.match(/pH\s*([\d.,]+)/i)?.[1] || "";
  if (mashVolume) pulled.mashVolume = mashVolume.replace(",", ".");
  if (mashPh) pulled.mashPh = mashPh.replace(",", ".");
  const mashInNote =
    mashMeta.match(/הערה:\s*(.+)$/i)?.[1]?.trim() || "";
  if (mashInNote) pulled["mashIn.note"] = mashInNote;

  // Acid rows are resolved from their H3PO4 labels below.
  // The out-to-boil row moves in recipes with extra mash rests.
  // Never infer its pH from an absolute offset; resolve it semantically below.

  // Boil pH is resolved from its named process row below.
  // Fermentor transfer position also varies by recipe; use the labeled row.

  // Correction notes are located by their explicit semantic prefixes rather
  // than by their original (pre-extra-rest) row numbers.
  rows.forEach((row) => {
    String(row[4] || "").split(/\r?\n/).forEach((line) => {
      const mashMatch = /^הערת מאש:\s*(.*)$/i.exec(line.trim());
      if (mashMatch) pulled["mashIn.note"] = mashMatch[1].trim();
      const generalMatch = /^הערה כללית:\s*(.*)$/i.exec(line.trim());
      if (generalMatch) pulled.generalNote = generalMatch[1].trim();
    });
  });

  // Rinse rows move when a recipe has a different mash layout (for example
  // Wheat with a third rest). Never infer rinse data from fixed row offsets;
  // the semantic "שטיפה N" rows below are the only Sheet source for rinses.

  // Sugar, volume, and hops are read from labeled rows rather than recipe-
  // dependent positions. Unmatched fields are left untouched, never guessed.

  // Different beer-style templates do not share the IPA row offsets.
  // Re-read important values by the visible row labels and override the
  // fixed-offset fallback above when a matching label is present.
  const colIndex = { A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6, H: 7 } as const;
  const dynamicValue = (rowIndex: number, column: keyof typeof colIndex) =>
    rowIndex >= 0 ? String(rows[rowIndex]?.[colIndex[column]] ?? "").trim() : "";
  const findDynamicRow = (
    column: keyof typeof colIndex,
    pattern: RegExp,
  ) => rows.findIndex((row) => pattern.test(String(row[colIndex[column]] ?? "").trim()));

  const dynamicStages: Array<{
    key: string;
    pattern: RegExp;
    temp?: boolean;
    note?: boolean;
  }> = [
    { key: "mashIn", pattern: /^הכנסת לתת$/i, temp: true },
    { key: "rest1", pattern: /^השריה\s*1$/i, temp: true, note: true },
    { key: "heat1", pattern: /^חימום\s*1$/i, temp: true, note: true },
    { key: "rest2", pattern: /^השריה\s*2$/i, temp: true, note: true },
    { key: "heat2", pattern: /^חימום\s*2$/i, temp: true, note: true },
    { key: "rest3", pattern: /^השריה\s*3$/i, temp: true, note: true },
    { key: "heat3", pattern: /^חימום\s*3$/i, temp: true, note: true },
    { key: "transferLt", pattern: /^העברה\s+ל.*L\.?T\.?/i, temp: true },
    { key: "restLt", pattern: /^מנוחה\s*L\.?T\.?/i },
    { key: "circulation", pattern: /^סחרור/i },
    { key: "outToBoil", pattern: /^(?:הוצאה|יציאה)\s+לבישול$/i },
    { key: "endTransfer", pattern: /^סוף העברה$/i },
    { key: "boil", pattern: /^(?:תחילת\s+)?רתיחה(?:\s+100°?C)?$/i },
    { key: "hop1", pattern: /^הוספת כ(?:שות|שת)\s*1$/i },
    { key: "hop2", pattern: /^הוספת כ(?:שות|שת)\s*2$/i },
    { key: "hop3", pattern: /^הוספת כ(?:שות|שת)\s*3$/i },
    { key: "hop4", pattern: /^הוספת כ(?:שות|שת)\s*4$/i },
    { key: "hop5", pattern: /^הוספת כ(?:שות|שת)\s*5$/i },
    { key: "wp", pattern: /סוף רתיחה.*תחילת\s*WP/i },
    { key: "outToFermentor", pattern: /^הוצאה לתסיסה$/i },
  ];

  dynamicStages.forEach((stage) => {
    const rowIndex = findDynamicRow("D", stage.pattern);
    if (rowIndex < 0) return;
    pulled[`__sheetRow.stage.${stage.key}`] = String(
      sheetStartRow + rowIndex,
    );
    const startCell = dynamicValue(rowIndex, "E");
    const endCell = dynamicValue(rowIndex, "F");
    const start = normalizedTime(startCell);
    const end = normalizedTime(endCell);
    if (start) pulled[stage.key + ".start"] = start;
    if (end) pulled[stage.key + ".end"] = end;
    if (stage.key === "outToFermentor" && startCell.includes("-")) {
      const pieces = startCell.split("-").map((part) => normalizedTime(part));
      if (pieces[0]) pulled["outToFermentor.start"] = pieces[0];
      if (pieces[1]) pulled["outToFermentor.end"] = pieces[1];
    }
    if (stage.temp) {
      const temp = numericText(dynamicValue(rowIndex, "G"));
      if (temp) pulled[stage.key + ".temp"] = temp;
    }
    if (stage.note) {
      const note = dynamicValue(rowIndex, "H");
      if (note) pulled[stage.key + ".note"] = note;
    }
  });

  const rawHopHeaderRow = rows.findIndex((row) => {
    const a = String(row[0] ?? "").trim();
    const b = String(row[1] ?? "").trim();
    const c = String(row[2] ?? "").trim();
    return /^כמות$/i.test(a) && /אחוז.*אלפ/i.test(b) && /סוג/i.test(c);
  });
  if (rawHopHeaderRow >= 0) {
    for (let index = 1; index <= 5; index += 1) {
      pulled[`__sheetRow.rawHop.${index}`] = String(
        sheetStartRow + rawHopHeaderRow + index,
      );
      const amount = numericText(dynamicValue(rawHopHeaderRow + index, "A"));
      const alpha = numericText(dynamicValue(rawHopHeaderRow + index, "B"));
      const label = dynamicValue(rawHopHeaderRow + index, "C");
      if (amount) pulled[`hop${index}.amountGrams`] = amount;
      if (alpha) pulled[`hop${index}.alphaOverride`] = alpha;
      if (label) pulled[`sheetRawMaterial.hop${index}`] = [
        label,
        alpha ? `aa ${alpha}%` : "",
      ].filter(Boolean).join(" · ");
    }
  }

  const hltRow = findDynamicRow("A", /^HLT$/i);
  if (hltRow >= 0) {
    pulled["__sheetRow.water.hlt"] = String(sheetStartRow + hltRow);
    const amount = numericText(dynamicValue(hltRow, "B"));
    const temp = numericText(dynamicValue(hltRow, "C"));
    if (amount) pulled.hltWaterAmount = amount;
    if (temp) pulled.hltWaterTemp = temp;
  }

  const mashWaterRow = findDynamicRow("A", /^MASH\s*IN$/i);
  if (mashWaterRow >= 0) {
    pulled["__sheetRow.water.mashIn"] = String(sheetStartRow + mashWaterRow);
    const water = mashWaterFromSheetRow(
      dynamicValue(mashWaterRow, "B"),
      dynamicValue(mashWaterRow, "C"),
      dynamicValue(mashWaterRow, "D"),
    );
    if (water.amount) pulled.lauterWaterAmount = water.amount;
    if (water.temperature) pulled.lauterWaterTemp = water.temperature;
  }

  const mashInRow = findDynamicRow("D", /^הכנסת לתת$/i);
  const firstRestRow = findDynamicRow("D", /^השריה\s*1$/i);
  if (mashInRow >= 0) {
    const endRow = firstRestRow > mashInRow ? firstRestRow : Math.min(rows.length - 1, mashInRow + 4);
    const mashText = rows
      .slice(mashInRow, endRow + 1)
      .map((_, offset) => dynamicValue(mashInRow + offset, "H"))
      .filter(Boolean)
      .join(" ");
    const volume = mashText.match(/(?:כמות|נפח)\s*(?:ב)?מאש\s*([\d.,]+)/i)?.[1];
    const ph = mashText.match(/pH\s*([\d.,]+)/i)?.[1];
    if (volume) pulled.mashVolume = volume.replace(",", ".");
    if (ph) pulled.mashPh = ph.replace(",", ".");
  }

  const outToBoilRow = findDynamicRow("D", /^(?:הוצאה|יציאה)\s+לבישול$/i);
  if (outToBoilRow >= 0) {
    const ph = numericText(dynamicValue(outToBoilRow, "H"));
    if (ph && Number(ph) >= 0 && Number(ph) <= 14) pulled.outToBoilPh = ph;
  }

  const boilRow = findDynamicRow("D", /^(?:תחילת\s+)?רתיחה(?:\s+100°?C)?$/i);
  if (boilRow >= 0) {
    const ph = numericText(dynamicValue(boilRow, "F"));
    if (ph && Number(ph) >= 0 && Number(ph) <= 14) pulled.boilPh = ph;
  }

  for (let rinseIndex = 1; rinseIndex <= 7; rinseIndex += 1) {
    const rinseRow = findDynamicRow("D", new RegExp("^שטיפה\\s*" + rinseIndex + "$", "i"));
    if (rinseRow < 0) continue;
    pulled[`__sheetRow.rinse.${rinseIndex}`] = String(
      sheetStartRow + rinseRow,
    );
    const time = normalizedTime(dynamicValue(rinseRow, "E"));
    const amount = numericText(dynamicValue(rinseRow, "F"));
    const temp = numericText(dynamicValue(rinseRow, "G"));
    const volumeText = dynamicValue(rinseRow, "H");
    if (time) pulled["rinse" + rinseIndex + ".time"] = time;
    if (amount) pulled["rinse" + rinseIndex + ".amount"] = amount;
    if (temp) pulled["rinse" + rinseIndex + ".temp"] = temp;
    const parts = volumeText.split("+").map((part) => numericText(part)).filter(Boolean);
    if (parts[0]) pulled["rinse" + rinseIndex + ".kettle"] = parts[0];
    if (parts[1]) pulled["rinse" + rinseIndex + ".grant"] = parts[1];
  }

  const sugarLabels: Array<[string, RegExp]> = [
    ["frPlato", /^F\.R\.?\s*$/i],
    ["lrPlato", /^L\.R\.?\s*$/i],
    ["kettlePlato", /^סיר בישול/i],
    ["endBoilPlato", /^סוף רתיחה$/i],
    ["fermentorSamplePlato", /^תחילת תסיסה$/i],
  ];
  sugarLabels.forEach(([key, pattern]) => {
    const rowIndex = findDynamicRow("A", pattern);
    if (rowIndex < 0) return;
    const sheetRow = String(sheetStartRow + rowIndex);
    pulled[`__sheetRow.sugar.${key}`] = sheetRow;
    // Volume values live in column C of the same semantic sugar row. Keep
    // explicit row aliases for their field keys so writes never fall back to
    // IPA fixed offsets on variable templates.
    if (key === "kettlePlato") pulled["__sheetRow.sugar.kettleVolume"] = sheetRow;
    if (key === "endBoilPlato") pulled["__sheetRow.sugar.endBoilVolume"] = sheetRow;
    if (key === "fermentorSamplePlato") pulled["__sheetRow.sugar.cumulativeTankVolume"] = sheetRow;
    const plato = numericText(dynamicValue(rowIndex, "B"));
    if (plato) pulled[key] = plato;
    const volume = numericText(dynamicValue(rowIndex, "C"));
    if (key === "kettlePlato" && volume) pulled.kettleVolume = volume;
    if (key === "endBoilPlato" && volume) pulled.endBoilVolume = volume;
    if (key === "fermentorSamplePlato" && volume) pulled.cumulativeTankVolume = volume;
  });

  const acidRows = rows
    .map((_, rowIndex) => ({
      rowIndex,
      type: dynamicValue(rowIndex, "C"),
      amount: numericText(dynamicValue(rowIndex, "A")),
    }))
    .filter((item) => /H3PO4/i.test(item.type));
  if (acidRows[0]) {
    pulled[`__sheetRow.acid.mash`] = String(
      sheetStartRow + acidRows[0].rowIndex,
    );
    if (acidRows[0].amount) pulled.mashAcid85 = acidRows[0].amount;
  }
  if (acidRows[1]) {
    pulled[`__sheetRow.acid.boil`] = String(
      sheetStartRow + acidRows[1].rowIndex,
    );
    if (acidRows[1].amount) pulled.boilAcid85 = acidRows[1].amount;
  }

  const wpRow = findDynamicRow("D", /סוף רתיחה.*תחילת\s*WP/i);
  if (wpRow >= 0) {
    const time = normalizedTime(dynamicValue(wpRow, "E"));
    if (time) { pulled["wp.start"] = time; pulled.endBoilTime = time; }
  }
  const outRow = findDynamicRow("D", /^הוצאה לתסיסה$/i);
  if (outRow >= 0) {
    const startCell = dynamicValue(outRow, "E");
    const start = normalizedTime(startCell);
    const end = normalizedTime(dynamicValue(outRow, "F"));
    if (start) { pulled["outToFermentor.start"] = start; if (!pulled["wp.end"]) pulled["wp.end"] = start; }
    if (end) pulled["outToFermentor.end"] = end;
    const ph = numericText(dynamicValue(outRow, "H"));
    if (ph && Number(ph) >= 0 && Number(ph) <= 14) pulled.outToFermentorPh = ph;
  }

  if (pulled["wp.start"]) pulled.endBoilTime = pulled["wp.start"];

  for (let index = 0; index < 5; index += 1) {
    const grainName = sheetCell(rows, 5 + index, "B");
    const grainSupplier = sheetCell(rows, 5 + index, "C");
    if (grainName || grainSupplier) {
      pulled[`sheetRawMaterial.grain${index + 1}`] = [
        grainName,
        grainSupplier,
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }

  for (let index = 0; index < 5; index += 1) {
    const alpha = cell(15 + index, "B");
    const hopName = cell(15 + index, "C");
    if (hopName) {
      pulled[`sheetRawMaterial.hop${index + 1}`] = [
        hopName,
        alpha ? `aa ${numericText(alpha) || alpha}%` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }

  // Yeast material rows move on variable mash layouts. Resolve the visible
  // "שמרים" section instead of assuming the legacy base + 23 coordinate.
  const yeastHeadingRow = findDynamicRow("A", /^שמרים$/i);
  const yeastColumnHeading = yeastHeadingRow >= 0 &&
    /^כמות$/i.test(dynamicValue(yeastHeadingRow + 1, "A")) &&
    /^סוג$/i.test(dynamicValue(yeastHeadingRow + 1, "B"));
  const yeastCandidateRow = yeastHeadingRow + (yeastColumnHeading ? 2 : 1);
  const yeastMaterialRow =
    yeastHeadingRow >= 0 && yeastCandidateRow < rows.length
      ? yeastCandidateRow
      : -1;
  if (yeastMaterialRow >= 0) {
    pulled["__sheetRow.material.yeast"] = String(
      sheetStartRow + yeastMaterialRow,
    );
  }
  const yeastName =
    yeastMaterialRow >= 0 ? dynamicValue(yeastMaterialRow, "B") : "";
  const yeastLot =
    yeastMaterialRow >= 0 ? dynamicValue(yeastMaterialRow, "C") : "";
  if (yeastName || yeastLot) {
    pulled["sheetRawMaterial.yeast"] = [yeastName, yeastLot]
      .filter(Boolean)
      .join(" · ");
  }

  if (recipe) {
    const expectedMaterials: Array<{
      ingredientId: string;
      source: string;
    }> = [];

    recipe.grains.forEach((grain, index) => {
      expectedMaterials.push({
        ingredientId: grain.ingredientId,
        source: [
          sheetCell(rows, 5 + index, "B"),
          sheetCell(rows, 5 + index, "C"),
        ].join(" "),
      });
    });

    recipe.hops
      .filter((hop) => hop.purpose !== "dryHop")
      .slice(0, 5)
      .forEach((hop, index) => {
        expectedMaterials.push({
          ingredientId: hop.ingredientId,
          source: [
            cell(15 + index, "B"),
            cell(15 + index, "C"),
          ].join(" "),
        });
      });

    if (recipe.yeast.ingredientId) {
      expectedMaterials.push({
        ingredientId: recipe.yeast.ingredientId,
        source: [
          yeastName,
          yeastLot,
        ].join(" "),
      });
    }

     expectedMaterials.forEach(({ ingredientId, source }) => {
      const cleanSource = source.trim().toLowerCase();
      if (!cleanSource) return;

      pulled[`sheetMaterial.${ingredientId}`] = source.trim();

      const ingredient = ingredientLibrary.find(
        (item) => item.id === ingredientId,
      );
      if (!ingredient) return;

      const matchingLot =
        ingredient.lots.find((lot) => {
          const lotNumber = String(lot.lotNumber || "").trim().toLowerCase();
          return lotNumber && cleanSource.includes(lotNumber);
        }) ||
        ingredient.lots.find((lot) => {
          const supplier = String(lot.supplier || "").trim().toLowerCase();
          return supplier && cleanSource.includes(supplier);
        }) ||
        (ingredient.lots.length === 1 ? ingredient.lots[0] : undefined);

      if (!matchingLot) return;

      pulled[`materialLot.${ingredient.id}`] = matchingLot.id;
    });

    // Sheet reconciliation may identify material lots, but confirmation is a
    // deliberate brewer action. Never infer materialsConfirmed from Sheet
    // contents; confirmMaterials() is the only path that may set it to "yes".
  }

  return pulled;
}

type SheetBlockBounds = {
  headerRow: number;
  baseRow: number;
  endRow: number;
};

function discoverSheetBlocks(
  rows: string[][],
  totalBlocks: number,
): SheetBlockBounds[] {
  // Find brew headers by their meaning, not by a specific template's
  // column positions. The workbook title may also contain "סוג" and
  // "אצווה"; require a brew-specific identifier (1605A/B/C).
  const headerIndexes = rows
    .map((row, index) => ({ index, cells: row.map((cell) => String(cell ?? "").trim()) }))
    .filter(({ cells }) => {
      const line = cells.join(" ");
      const hasStyle = cells.some((cell) => /^(?:סוג(?:\s+בירה)?|סגנון)\s*:?$/i.test(cell));
      const hasBatch = cells.some((cell) => /^אצווה\s*:?$/i.test(cell));
      const hasBrewSuffix = cells.some((cell) => /\b\d{3,6}\s*[ABC]\b/i.test(cell));
      return hasStyle && hasBatch && hasBrewSuffix && !/מספר\s*מיכל/.test(line);
    })
    .map(({ index }) => index);

  return headerIndexes.slice(0, totalBlocks).map((headerIndex, blockIndex) => {
    const nextHeader = headerIndexes[blockIndex + 1] ?? rows.length;
    let baseIndex = -1;
    for (let index = headerIndex; index < nextHeader; index += 1) {
      if (/^הכנסת לתת$/i.test(String(rows[index]?.[3] ?? "").trim())) {
        baseIndex = index;
        break;
      }
    }
    if (baseIndex < 0) return null;
    return {
      headerRow: headerIndex + 1,
      baseRow: baseIndex + 1,
      endRow: nextHeader,
    };
  }).filter((block): block is SheetBlockBounds => block !== null);
}

function fermentationYeastTimeFromFullSheet(rows: string[][]): string {
  const rowIndex = rows.findIndex((row) =>
    /^יום בישול/i.test(String(row[0] ?? "").trim()) &&
    /שעת הוספת שמרים/i.test(String(row[4] ?? "").trim()),
  );
  return rowIndex >= 0
    ? normalizedTime(String(rows[rowIndex]?.[6] ?? ""))
    : "";
}

export default function BrewFormStepper({
  run,
  recipe,
  ingredients,
  onClose,
}: Props) {
  const totalBlocks = getBlockCount(run.tankType);
  const [execution, setExecution] = useState<BrewExecution>(() => {
    const cached = loadBrewingExecution(run.batchNumber);
    const position = recordedBrewPosition(
      Number(run.action) === 0 ? run.brewProgress : null,
      cached.blocks,
      getBlockCount(run.tankType),
    );
    return { ...cached, activeBlockIndex: position.blockIndex, activeStepIndex: position.stepIndex };
  });
  const [activeStep, setActiveStepState] = useState(() => recordedBrewPosition(
    Number(run.action) === 0 ? run.brewProgress : null,
    loadBrewingExecution(run.batchNumber).blocks,
    getBlockCount(run.tankType),
  ).stepIndex);
  const [syncing, setSyncing] = useState("");
  const [pulling, setPulling] = useState(false);
  const [message, setMessage] = useState("");
  const [acidHistoryMode, setAcidHistoryMode] =
    useState<"mash" | "boil" | null>(null);
  const [acidHistoryLoading, setAcidHistoryLoading] = useState(false);
  const [acidHistoryError, setAcidHistoryError] = useState("");
  const [acidHistory, setAcidHistory] = useState<MashAcidHistoryRow[]>([]);
  const [boilCalcOpen, setBoilCalcOpen] = useState(false);
  const [hydrometerTarget, setHydrometerTarget] = useState<HydrometerDestination | null>(null);
  const [lastPushAt, setLastPushAt] = useState<Date | null>(null);
  const [lastPullAt, setLastPullAt] = useState<Date | null>(null);
  const [syncMismatches, setSyncMismatches] = useState<SyncMismatch[]>([]);
  // A snapshot can resolve a previously reported conflict after the modal
  // opens. Render only differences still present in the latest local fields.
  const visibleSyncMismatches = useMemo(() => syncMismatches.filter((row) =>
    !equivalentBrewingFieldValue(
      row.key,
      execution.blocks[String(row.blockIndex)]?.fields?.[row.key],
      row.sheetValue
    )
  ), [syncMismatches, execution.blocks]);
  const [syncError, setSyncError] = useState("");
  const [validationNotice, setValidationNotice] =
    useState<ValidationNotice | null>(null);
  const [validationConfirmText, setValidationConfirmText] = useState("");
  const [savingMaterialsBlock, setSavingMaterialsBlock] = useState<number | null>(null);
  const [materialsSaveError, setMaterialsSaveError] = useState("");
  const materialsSaveInFlight = useRef(false);
  const validationConfirmResolver = useRef<((approved: boolean) => void) | null>(
    null,
  );
  // Independent per-block progress: brewing B can overlap A without implying
  // that the unfinished transfer of A should already be validated.
  const [sessionReviewedSteps, setSessionReviewedSteps] = useState<Record<string, boolean>>({});
  const reviewedSteps = reviewedStepsFromRecordedWork(
    Number(run.action) === 0 ? run.brewProgress : null,
    execution.blocks,
    totalBlocks,
    STEPS.map((step) => step.id),
    sessionReviewedSteps,
  );
  const [heightCalcOpen, setHeightCalcOpen] = useState(false);
  const [heightCm, setHeightCm] = useState("");
  const [heightBaseLiters, setHeightBaseLiters] = useState("");
  const [boilTargetPlato, setBoilTargetPlato] = useState(
    String(recipe.targets.endBoilPlato || ""),
  );
  const [hopRecalcVolume, setHopRecalcVolume] = useState<number | null>(null);
  // onChange updates execution immediately, so onBlur cannot use `fields` to
  // discover the previously committed kettle volume. Keep that value separately.
  const committedKettleVolumeRef = useRef<Record<number, number | null>>({});
  const stageTimeBeforeEditRef = useRef<Record<string, string>>({});
  const lastPublishedProgressRef = useRef<string | null>(null);
  const initialProductionPullKey = useRef("");
  const lastHandledSheetEditRevision = useRef<number | null>(null);
  const firestoreSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSheetWrites = useRef(new Set<Promise<void>>());
  // Guard asynchronous on-demand row discovery against an older blur writing
  // over a newer value entered into the same brew/block/field.
  const prepCommitVersionRef = useRef<Record<string, number>>({});
  const latestExecutionRef = useRef(execution);
  const remoteBaselineRef = useRef<BrewExecution | null>(null);
  const isReadyToPersistRef = useRef(false);
  const closeInFlightRef = useRef(false);
  const formMountedRef = useRef(true);
  const [closingBrewForm, setClosingBrewForm] = useState(false);
  const [exitSaveError, setExitSaveError] = useState("");
  const latestLocalEditAt = useRef(0);
  const [firestoreHydrated, setFirestoreHydrated] = useState(false);
  const [initialSheetReconciled, setInitialSheetReconciled] = useState(false);
  useLayoutEffect(() => {
    latestExecutionRef.current = execution;
    // Firebase hydration is enough to save user edits. A slow/aborted Sheet
    // read must not disable Firestore autosaves even for a moment.
    isReadyToPersistRef.current = firestoreHydrated;
  }, [execution, firestoreHydrated]);
  const ingredientLibrary = ingredients;
  const [previousBatchDate, setPreviousBatchDate] = useState("");
  // Keep the uncommitted date visible while typing and across A/B/C navigation.
  // Only a validated ISO date belongs in brewingExecution/Firestore/Sheets.
  const [brewDateDrafts, setBrewDateDrafts] = useState<Record<number, string>>({});
  // Do not store per-keystroke numeric prefixes in Firestore. The two inputs
  // below previously produced "61" and "1" in brewingExecution while their
  // validated full values ("61.9", "15") reached the Sheet on blur.
  const [numericInputDrafts, setNumericInputDrafts] = useState<Record<string, string>>({});

  const currentBlock = Math.min(
    Math.max(execution.activeBlockIndex || 1, 1),
    totalBlocks,
  );
  const fields = execution.blocks[String(currentBlock)]?.fields || {};
  const baseRow = blockBaseRow(run.tankType, currentBlock);
  const visibleSteps =
    currentBlock === totalBlocks
      ? STEPS
      : STEPS.filter((step) => step.id !== "summary");
  const currentStep = visibleSteps[Math.min(activeStep, visibleSteps.length - 1)];

  function setActiveStep(value: number | ((current: number) => number)) {
    setActiveStepState((current) => {
      const next = typeof value === "function" ? value(current) : value;
      const bounded = Math.max(0, Math.min(visibleSteps.length - 1, next));
      setExecution((executionCurrent) => setBrewingExecutionActiveStep(executionCurrent, bounded));
      return bounded;
    });
  }

  useEffect(() => {
    // Sheet edits are persisted into the canonical brews/{batch}.brewingExecution
    // document, so an open production form updates live.
    return subscribeToBrewingExecution(run.batchNumber, (remote) => {
      const baseline = remoteBaselineRef.current;
      remoteBaselineRef.current = remote;
      // Reconcile each field independently: a newer unrelated Firestore/Sheet
      // update must not replace a field the brewer edited but hasn't saved.
      setExecution(previous => mergeBrewRemotePreservingLocalEdits(previous, baseline, remote));
    });
  }, [run.batchNumber]);

  useEffect(() => {
    let cancelled = false;
    setFirestoreHydrated(false);
    setInitialSheetReconciled(false);
    const hydrationStartedAt = Date.now();
    loadBrewingExecutionFromFirestore(run.batchNumber)
      .then((remote) => {
        if (cancelled) return;
        if (remote && latestLocalEditAt.current <= hydrationStartedAt) {
          remoteBaselineRef.current = remote;
          const position = recordedBrewPosition(
            Number(run.action) === 0 ? run.brewProgress : null,
            remote.blocks,
            getBlockCount(run.tankType),
          );
          setExecution({ ...remote, activeBlockIndex: position.blockIndex, activeStepIndex: position.stepIndex });
          setActiveStepState(position.stepIndex);
          setSessionReviewedSteps({});
          setValidationNotice(null);
        }
      })
      .catch((error) => console.warn("Failed loading brewing execution", error))
      .finally(() => {
        if (!cancelled) setFirestoreHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [run.batchNumber]);


  useEffect(() => {
    // Do not queue an older unconfirmed draft while an explicit material
    // confirmation is in flight. It could otherwise be written AFTER the
    // acknowledged approval and remove the marker again.
    if (!firestoreHydrated || savingMaterialsBlock !== null ||
        !hasUnsavedBrewFields(execution, remoteBaselineRef.current)) return;
    if (firestoreSaveTimer.current) clearTimeout(firestoreSaveTimer.current);
    firestoreSaveTimer.current = setTimeout(() => {
      void Promise.all([
        saveBrewingExecutionToFirestore(execution),
        saveBrewAcidHistoryToFirestore(execution, run.style),
      ]).catch((error) =>
        console.warn("Failed saving brewing execution/history", error),
      );
    }, 250);
    return () => {
      if (firestoreSaveTimer.current) clearTimeout(firestoreSaveTimer.current);
    };
  }, [execution, firestoreHydrated, run.style, savingMaterialsBlock]);

  // Switching main app tabs can unmount the form without pressing its Back
  // button. Persist the last rendered draft and dispatch a final write instead
  // of silently cancelling the outstanding 250ms debounced write.
  useEffect(() => {
    formMountedRef.current = true;
    return () => {
      formMountedRef.current = false;
      if (firestoreSaveTimer.current) clearTimeout(firestoreSaveTimer.current);
      // Material approval has its own acknowledged Firestore write. A stale
      // unmount snapshot must never queue behind it and undo "yes".
      if (!shouldPersistBrewUnmount(
        isReadyToPersistRef.current,
        closeInFlightRef.current,
        materialsSaveInFlight.current,
      )) return;
      const latest = saveBrewingExecutionLocal(latestExecutionRef.current);
      void saveBrewingExecutionToFirestore(latest).catch((error) =>
        console.error("Brew form unmount persistence failed", error),
      );
    };
  }, []);

  async function closeBrewSafely() {
    if (closeInFlightRef.current || savingMaterialsBlock !== null ||
        !firestoreHydrated || !initialSheetReconciled) return;
    closeInFlightRef.current = true;
    setClosingBrewForm(true);
    setExitSaveError("");
    if (firestoreSaveTimer.current) {
      clearTimeout(firestoreSaveTimer.current);
      firestoreSaveTimer.current = null;
    }
    try {
      // A Sheet write may still be in its independent 650ms batching queue.
      // Never reopen against an older Sheet while these writes are pending.
      await persistBrewBeforeExit(
        () => latestExecutionRef.current,
        Array.from(pendingSheetWrites.current),
        saveBrewingExecutionLocal,
        saveBrewingExecutionToFirestore,
        (snapshot) => saveBrewAcidHistoryToFirestore(snapshot, run.style),
      );
      onClose();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "שגיאת תקשורת";
      setExitSaveError(`שמירת הבישול לא הושלמה. הטופס נשאר פתוח כדי למנוע אובדן נתונים: ${reason}`);
      closeInFlightRef.current = false;
    } finally {
      setClosingBrewForm(false);
    }
  }

  const isIpaStyle = String(run.style || "").toUpperCase().includes("IPA");

  const brewMaterials = useMemo(() => {
    const refs = [
      ...recipe.grains.map((item) => ({
        id: item.ingredientId,
        category: "grain" as const,
      })),
      ...recipe.hops.map((item) => ({
        id: item.ingredientId,
        category: "hop" as const,
      })),
      ...(recipe.yeast.ingredientId
        ? [
            {
              id: recipe.yeast.ingredientId,
              category: "yeast" as const,
            },
          ]
        : []),
    ].filter((item) => !!item.id);

    const unique = Array.from(
      new Map(refs.map((item) => [item.id, item])).values(),
    );

    return unique.map(({ id, category }) => {
      const ingredient = ingredientLibrary.find((item) => item.id === id);
      if (ingredient) return ingredient;

      const sheetLabel = String(fields[`sheetMaterial.${id}`] || "").trim();
      return {
        id,
        name: sheetLabel || id,
        category,
        lots: [],
      } satisfies IngredientDefinition;
    });
  }, [recipe, ingredientLibrary, fields]);

  const sheetRawMaterials = useMemo(
    () =>
      Object.entries(fields)
        .filter(
          ([key, value]) =>
            key.startsWith("sheetRawMaterial.") &&
            String(value || "").trim() !== "",
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({
          key,
          value: String(value),
        })),
    [fields],
  );

  const boilHops = useMemo(
    () => recipe.hops.filter((hop) => hop.purpose !== "dryHop").slice(0, 5),
    [recipe.hops],
  );

  const dryHops = useMemo(
    () => recipe.hops.filter((hop) => hop.purpose === "dryHop"),
    [recipe.hops],
  );

  const startingPlato = useMemo(
    () =>
      calculateWeightedStartingPlato(
        Array.from({ length: totalBlocks }, (_, index) => {
          const blockFields = execution.blocks[String(index + 1)]?.fields || {};
          return {
            endBoilPlato: num(blockFields.endBoilPlato || ""),
            endBoilVolumeLiters: num(
              blockFields.endBoilVolume || "",
            ),
          };
        }),
      ),
    [execution.blocks, totalBlocks],
  );

  const closestHistoryKey = useMemo(() => {
    if (!acidHistoryMode || acidHistory.length === 0) return "";

    const currentPh =
      acidHistoryMode === "mash"
        ? num(fields.mashPh || "")
        : num(fields.boilPh || "");
    if (currentPh === null) return "";

    const currentVolume =
      acidHistoryMode === "mash"
        ? num(fields.mashVolume || "")
        : num(fields.kettleVolume || "");

    const ranked = acidHistory
      .map((row) => {
        const rowPh =
          acidHistoryMode === "mash"
            ? num(row.mashPh || "")
            : num(row.boilPh || "");
        const rowVolume =
          acidHistoryMode === "mash"
            ? num(row.mashVolume || "")
            : num(row.kettleVolume || "");

        if (rowPh === null) return null;

        return {
          key: `${row.batchNumber}-${row.brewLetter}`,
          phDistance: Math.abs(rowPh - currentPh),
          volumeDistance:
            currentVolume !== null && rowVolume !== null
              ? Math.abs(rowVolume - currentVolume)
              : Number.POSITIVE_INFINITY,
        };
      })
      .filter(
        (
          row,
        ): row is {
          key: string;
          phDistance: number;
          volumeDistance: number;
        } => !!row,
      )
      .sort(
        (a, b) =>
          a.phDistance - b.phDistance ||
          a.volumeDistance - b.volumeDistance,
      );

    return ranked[0]?.key || "";
  }, [
    acidHistory,
    acidHistoryMode,
    fields.boilPh,
    fields.kettleVolume,
    fields.mashPh,
    fields.mashVolume,
  ]);

  const boilRecommendation = useMemo(() => {
    const volume = num(fields.boilSampleVolume || "1200");
    const plato = num(fields.boilSamplePlato || "");
    const targetPlato = num(boilTargetPlato);
    const evaporationFactor = num(fields.boilEvaporationFactor || "100");
    if (
      volume === null ||
      plato === null ||
      evaporationFactor === null ||
      targetPlato === null || targetPlato <= 0
    ) {
      return null;
    }
    return (
      (volume * plato) / targetPlato +
      evaporationFactor
    );
  }, [
    boilTargetPlato,
    fields.boilSampleVolume,
    fields.boilSamplePlato,
    fields.boilEvaporationFactor,
    recipe.targets.endBoilPlato,
  ]);

  const visibleRinseCount = useMemo(() => {
    let highestWithData = 0;

    for (let index = 1; index <= 7; index += 1) {
      const keys = [
        `rinse${index}.time`,
        `rinse${index}.amount`,
        `rinse${index}.temp`,
        `rinse${index}.kettle`,
        `rinse${index}.grant`,
      ];
      if (keys.some((key) => String(fields[key] || "").trim() !== "")) {
        highestWithData = index;
      }
    }

    if (highestWithData === 0) return 1;

    const hasTime =
      String(fields[`rinse${highestWithData}.time`] || "").trim() !== "";

    return Math.min(7, hasTime ? highestWithData + 1 : highestWithData);
  }, [fields]);

  const missingItems = useMemo(() => {
    const labels: Array<[StepId, string]> = [
      ["water", "תאריך, מים וחומרי גלם"], ["mash", "מאש"], ["lautering", "לאוטר"],
      ["boil", "רתיחה וכשות"], ["transfer", "WP והוצאה לתסיסה"],
    ];
    return Array.from({ length: totalBlocks }, (_, index) => index + 1)
      .flatMap((blockIndex) => labels.map(([id, label]) => ({
        brewLabel: totalBlocks > 1 ? (["A", "B", "C"] as const)[blockIndex - 1] : "",
        label,
        count: stepMissingCountForBlock(blockIndex, id),
      })))
      .filter((item) => item.count > 0);
  }, [execution.blocks, totalBlocks, boilHops.length, recipe.lautering.usesGrant]);

  function blockFields(blockIndex: number): Record<string, string> {
    return execution.blocks[String(blockIndex)]?.fields || {};
  }

  function hasFieldForBlock(blockIndex: number, key: string): boolean {
    return String(blockFields(blockIndex)[key] ?? "").trim() !== "";
  }

  function hasField(key: string): boolean {
    return hasFieldForBlock(currentBlock, key);
  }

  function stepMissingCountForBlock(
    blockIndex: number,
    stepId: StepId,
  ): number {
    const has = (key: string) => hasFieldForBlock(blockIndex, key);

    if (stepId === "water") {
      return [
        "brewDate",
        "hltWaterAmount",
        "hltWaterTemp",
        "lauterWaterAmount",
        "lauterWaterTemp",
        "materialsConfirmed",
      ].filter((key) => !has(key)).length;
    }

    if (stepId === "mash") {
      const required = ["mashVolume", "mashPh", "mashAcid85"];
      // Count only mash stages that are actually rendered for this recipe.
      // Master recipes may have 2 or 3 rests; hidden rest3/heat3 fields must
      // never create an invisible "missing" warning.
      MASH_STAGES
        .filter(
          (stage) =>
            (stage.key !== "rest3" && stage.key !== "heat3") ||
            recipe.mash.steps.some(
              (recipeStep) => recipeStep.id === stage.targetRecipeStepId,
            ),
        )
        .forEach((stage) => {
          required.push(`${stage.key}.start`, `${stage.key}.end`);
          if (stage.showTemp) required.push(`${stage.key}.temp`);
        });
      return required.filter((key) => !has(key)).length;
    }

    if (stepId === "lautering") {
      const required = [
        "transferLt.start",
        "transferLt.end",
        "restLt.start",
        "restLt.end",
        "circulation.start",
        "circulation.end",
        "outToBoil.start",
        "outToBoilPh",
        "endTransfer.start",
        "lrPlato",
        "rinse1.time",
        "rinse1.temp",
        "rinse1.kettle",
      ];
      if (recipe.lautering.usesGrant) required.push("rinse1.grant");
      return required.filter((key) => !has(key)).length;
    }

    if (stepId === "boil") {
      const required = [
        "boil.start",
        "boilPh",
        "boilAcid85",
        "kettlePlato",
        "kettleVolume",
        "endBoilTime",
      ];
      for (let index = 1; index <= boilHops.length; index += 1) {
        required.push(`hop${index}.start`, `hop${index}.amountGrams`);
      }
      return required.filter((key) => !has(key)).length;
    }

    if (stepId === "transfer") {
      const required = [
        "wp.start",
        "wp.end",
        "outToFermentor.start",
        "outToFermentor.end",
        "endBoilPlato",
        "endBoilVolume",
        "outToFermentorPh",
      ];
      if (
        blockIndex > 1 ||
        totalBlocks === 1 ||
        (blockIndex === 1 && !isIpaStyle)
      ) {
        required.push("fermentorSamplePlato", "cumulativeTankVolume");
      }
      if (blockIndex === 1) required.push("yeastPitchTime");
      return required.filter((key) => !has(key)).length;
    }

    return (["water", "mash", "lautering", "boil", "transfer"] as StepId[])
      .reduce(
        (sum, id) => sum + stepMissingCountForBlock(blockIndex, id),
        0,
      );
  }

  function stepMissingCount(stepId: StepId): number {
    return stepMissingCountForBlock(currentBlock, stepId);
  }

  function blockMissingCount(blockIndex: number): number {
    return (["water", "mash", "lautering", "boil", "transfer"] as StepId[])
      .reduce(
        (sum, id) => sum + stepMissingCountForBlock(blockIndex, id),
        0,
      );
  }

  function isStepComplete(stepId: StepId): boolean {
    return stepMissingCount(stepId) === 0;
  }

  function reviewedKey(blockIndex: number, stepId: StepId) {
    return `${blockIndex}:${stepId}`;
  }

  function isStepReviewedForBlock(blockIndex: number, stepId: StepId) {
    return reviewedSteps[reviewedKey(blockIndex, stepId)] === true;
  }

  function isCurrentStepReviewed() {
    return isStepReviewedForBlock(currentBlock, currentStep.id);
  }

  function displayedFieldValue(key: string, fallback = "") {
    return localValue(key) || fallback;
  }

  function isDisplayedRequiredFieldMissing(key: string, fallback = "") {
    return isCurrentStepReviewed() && !String(displayedFieldValue(key, fallback)).trim();
  }

  function markStepsReviewed(blockIndex: number, stepIds: StepId[]) {
    if (!stepIds.length) return;
    setSessionReviewedSteps((current) => {
      const next = { ...current };
      stepIds.forEach((stepId) => {
        if (stepId !== "summary") next[reviewedKey(blockIndex, stepId)] = true;
      });
      return next;
    });
  }

  function blockHasReviewedMissing(blockIndex: number) {
    return (["water", "mash", "lautering", "boil", "transfer"] as StepId[]).some(
      (stepId) =>
        isStepReviewedForBlock(blockIndex, stepId) &&
        stepMissingCountForBlock(blockIndex, stepId) > 0,
    );
  }

  function writeSheet(
    key: string,
    writes: Array<{ range: string; value: string | number | boolean | null; expectedRowLabel?: "HLT" | "MASH IN"; semanticField?: "fermentation.brewDate" | "fermentation.startingPlato" | "fermentation.yeastPitchTime" }>,
  ) {
    if (!run.sheetId || writes.length === 0) return;

    setSyncing(key);
    setMessage("");
    const pending = writeBrewSheetCells(run.sheetId, writes);
    pendingSheetWrites.current.add(pending);
    void pending
      .then(() => {
        setLastPushAt(new Date());
        // A successful single-field write does not resolve unrelated Sheet
        // differences from other blocks or fields.
        setSyncMismatches((rows) => rows.filter((row) =>
          row.blockIndex !== currentBlock || row.key !== key
        ));
        setSyncError("");
      })
      .catch((error) => {
        const detail =
          error instanceof Error
            ? error.message
            : "שמירת הנתון ב-Sheet נכשלה.";
        setSyncError(detail);
        setMessage(detail);
      })
      .finally(() => {
        pendingSheetWrites.current.delete(pending);
        setSyncing("");
      });
  }

  async function commit(
    key: string,
    value: string,
    writes: Array<{ range: string; value: string | number | boolean | null; expectedRowLabel?: "HLT" | "MASH IN"; semanticField?: "fermentation.brewDate" | "fermentation.startingPlato" | "fermentation.yeastPitchTime" }>,
  ) {
    // A semantic row discovery may have completed while the operator was
    // typing. Merge the field into the latest state instead of replacing its
    // newly discovered row metadata with an old render-time snapshot.
    setExecution((previous) =>
      setBrewingExecutionField(previous, currentBlock, key, value),
    );
    writeSheet(key, writes);
  }

  function localValue(key: string) {
    return fields[key] || "";
  }

  function editBrewDate(rawValue: string, blockIndex: number) {
    // Mark typing as a local edit even before the value is validated on blur.
    // Otherwise an in-flight startup Sheet read can replace nearby edits.
    latestLocalEditAt.current = Date.now();
    const dateKey = `${blockIndex}:brewDate`;
    prepCommitVersionRef.current[dateKey] = (prepCommitVersionRef.current[dateKey] ?? 0) + 1;
    const formatted = formatIsraeliDateTyping(rawValue);
    setBrewDateDrafts((previous) => ({ ...previous, [blockIndex]: formatted }));
    setValidationNotice((previous) =>
      previous?.key === "brewDate" ? null : previous,
    );
  }

  function selectedMaterialLot(
    ingredient: IngredientDefinition,
  ): IngredientLot | undefined {
    const selectedId = localValue(`materialLot.${ingredient.id}`);
    return (
      ingredient.lots.find((lot) => lot.id === selectedId) ||
      activeLot(ingredient)
    );
  }

  function selectMaterialLot(ingredientId: string, lotId: string) {
    // Lot selection and approval are genuine edits, not mere navigation.
    // Guard against an in-flight Firestore hydration/echo replacing them.
    latestLocalEditAt.current = Date.now();
    let next = setBrewingExecutionField(
      execution,
      currentBlock,
      `materialLot.${ingredientId}`,
      lotId,
    );
    next = setBrewingExecutionField(
      next,
      currentBlock,
      "materialsConfirmed",
      "",
    );

    const hopIndex = boilHops.findIndex(
      (hop) => hop.ingredientId === ingredientId,
    );
    if (hopIndex >= 0) {
      next = setBrewingExecutionField(
        next,
        currentBlock,
        `hop${hopIndex + 1}.amountGrams`,
        "",
      );
    }

    setExecution(next);
  }

  useEffect(() => {
    let cancelled = false;

    getAllBrewsSummary()
      .then((rows) => {
        if (cancelled) return;
        const currentBatch = Number(run.batchNumber);
        if (!Number.isFinite(currentBatch)) {
          setPreviousBatchDate("");
          return;
        }

        const previous = rows
          .map((row) => ({
            batch: Number(String(row.batchNumber).replace("#", "").trim()),
            brewDate: String(row.brewDate || "").trim(),
          }))
          .filter(
            (row) =>
              Number.isFinite(row.batch) &&
              row.batch < currentBatch &&
              !!row.brewDate,
          )
          .sort((a, b) => b.batch - a.batch)[0];

        const normalized = previous
          ? isoDateFromSheet(previous.brewDate) ||
            isoDateFromUserInput(previous.brewDate) ||
            ""
          : "";
        setPreviousBatchDate(normalized);
      })
      .catch(() => {
        if (!cancelled) setPreviousBatchDate("");
      });

    return () => {
      cancelled = true;
    };
  }, [run.batchNumber]);

  async function commitBrewDate(rawValue: string, options: { manual?: boolean } = {}) {
    const value = isoDateFromUserInput(rawValue);
    if (value === null) {
      setValidationNotice({
        kind: "error",
        key: "brewDate",
        text: "תאריך הבישול חייב להיות בפורמט DD/MM/YY.",
      });
      return;
    }

    const dateCandidates: Array<{
      date: string;
      label: string;
    }> = [];

    if (previousBatchDate) {
      dateCandidates.push({
        date: previousBatchDate,
        label: "האצווה הקודמת",
      });
    }

    for (let index = 1; index < currentBlock; index += 1) {
      const blockDate = String(blockFields(index).brewDate || "").trim();
      if (!blockDate) continue;
      dateCandidates.push({
        date: blockDate,
        label: `בישול ${(["A", "B", "C"] as const)[index - 1]}`,
      });
    }

    dateCandidates.sort((a, b) => b.date.localeCompare(a.date));
    const minimumDate = dateCandidates[0];

    if (minimumDate && value < minimumDate.date) {
      setValidationNotice({
        kind: "error",
        key: "brewDate",
        text:
          `תאריך הבישול ${shortIsraeliDate(value)} מוקדם מתאריך ${minimumDate.label} (${shortIsraeliDate(minimumDate.date)}). הנתון לא נשמר.`,
      });
      return;
    }

    const dateBlock = currentBlock;
    const dateCommitKey = `${dateBlock}:brewDate`;
    const dateCommitVersion = (prepCommitVersionRef.current[dateCommitKey] ?? 0) + 1;
    prepCommitVersionRef.current[dateCommitKey] = dateCommitVersion;
    latestLocalEditAt.current = Date.now();
    // The blur can coincide with a remote update or a click on another brew
    // block. Always merge into the latest execution, never a render-time copy.
    setExecution((previous) => {
      let next = setBrewingExecutionField(previous, dateBlock, "brewDate", value);
      next = setBrewingExecutionField(next, dateBlock, "brewDate.manual", options.manual === false ? "" : value);
      return next;
    });
    setBrewDateDrafts((previous) => {
      if (!(dateBlock in previous)) return previous;
      const next = { ...previous };
      delete next[dateBlock];
      return next;
    });
    setValidationNotice((previous) => previous?.key === "brewDate" ? null : previous);

    // Keep an accepted brew day in the app even if mapping the target Sheet
    // takes time or fails. Read exact A/B/C header and fermentation labels
    // before writing; never route a date to a guessed legacy offset.
    if (!run.sheetId) return;
    try {
      const targets = await ensureLiveBrewPrepRows(dateBlock, "date");
      if (prepCommitVersionRef.current[dateCommitKey] !== dateCommitVersion) return;
      const display = sheetDateFromIso(value);
      const writes: Array<{
        range: string;
        value: string | number | boolean | null;
        semanticField?: "fermentation.brewDate";
      }> = [
        { range: `'גיליון1'!H${targets.headerRow}`, value: display },
      ];
      if (dateBlock === 1) {
        if (!targets.fermentationRow) throw new Error("חסר מיפוי יום בישול בדף התסיסה.");
        writes.push(
          { range: "'גיליון1'!H1", value: display },
          {
            range: `'גיליון1'!B${targets.fermentationRow}`,
            value: display,
            semanticField: "fermentation.brewDate",
          },
        );
      }
      writeSheet("brewDate", writes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setSyncError(`התאריך נשמר בטופס, אך הכתיבה ל-Sheet נכשלה: ${detail}`);
      setMessage(`תאריך הבישול נשמר באפליקציה. הסנכרון לגיליון דורש בדיקה: ${detail}`);
    }
  }

  async function confirmMaterials() {
    if (materialsSaveInFlight.current) return;
    materialsSaveInFlight.current = true;
    // Cancelling the existing debounce synchronously also covers the small
    // interval before React runs the effect cleanup after this click.
    if (firestoreSaveTimer.current) {
      clearTimeout(firestoreSaveTimer.current);
      firestoreSaveTimer.current = null;
    }
    const confirmingBlock = currentBlock;
    setSavingMaterialsBlock(confirmingBlock);
    setMaterialsSaveError("");
    latestLocalEditAt.current = Date.now();
    let nextExecution = execution;
    // The explicit approval is persisted independently of Sheet row metadata.
    const materialWriteIntents: MaterialSheetWriteIntent[] = [];

    try {
    recipe.grains.forEach((grain, index) => {
      const ingredient = ingredientLibrary.find(
        (item) => item.id === grain.ingredientId,
      );
      if (!ingredient) return;
      const lot = selectedMaterialLot(ingredient);
      if (!lot) return;

      nextExecution = setBrewingExecutionField(
        nextExecution,
        currentBlock,
        `materialLot.${ingredient.id}`,
        lot.id,
      );
      const typeAndLot = [
        ingredient.name,
        lot.lotNumber ? `#${lot.lotNumber}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      materialWriteIntents.push(
        { rowKey: "__sheetRow.stage.mashIn", rowOffset: index, column: "B", value: typeAndLot },
        { rowKey: "__sheetRow.stage.mashIn", rowOffset: index, column: "C", value: lot.supplier || "" },
      );
    });

    recipe.hops
      .filter((hop) => hop.purpose !== "dryHop")
      .forEach((hop, index) => {
        const ingredient = ingredientLibrary.find(
          (item) => item.id === hop.ingredientId,
        );
        if (!ingredient) return;
        const lot = selectedMaterialLot(ingredient);
        if (!lot) return;

        nextExecution = setBrewingExecutionField(
          nextExecution,
          currentBlock,
          `materialLot.${ingredient.id}`,
          lot.id,
        );
        const rowKey = `__sheetRow.rawHop.${index + 1}`;
        materialWriteIntents.push({
          rowKey,
          rowOffset: 0,
          column: "C",
          value: `${index + 1})${ingredient.name}${lot.lotNumber ? ` ${lot.lotNumber}` : ""}`,
        });
        if (lot.alpha !== undefined) {
          materialWriteIntents.push({
            rowKey,
            rowOffset: 0,
            column: "B",
            value: Number(lot.alpha),
          });
        }

        const amountKey = `hop${index + 1}.amountGrams`;
        if (!String(fields[amountKey] || "").trim()) {
          const dose = hopDose(hop);
          if (dose.grams !== null) {
            const grams = String(roundToFive(dose.grams));
            nextExecution = setBrewingExecutionField(
              nextExecution,
              currentBlock,
              amountKey,
              grams,
            );
            materialWriteIntents.push({
              rowKey,
              rowOffset: 0,
              column: "A",
              value: Number(grams),
            });
          }
        }
      });

    dryHops.forEach((hop) => {
      const ingredient = ingredientLibrary.find(
        (item) => item.id === hop.ingredientId,
      );
      if (!ingredient) return;
      const lot = selectedMaterialLot(ingredient);
      if (!lot) return;

      nextExecution = setBrewingExecutionField(
        nextExecution,
        currentBlock,
        `materialLot.${ingredient.id}`,
        lot.id,
      );
      // Do not pre-fill the reserved raw-hop row in the Sheet. The cellar
      // dry-hop action writes the actual grams + AA + hop type at execution time.
    });

    const yeast = ingredientLibrary.find(
      (item) => item.id === recipe.yeast.ingredientId,
    );
    if (currentBlock === 1 && yeast) {
      const lot = selectedMaterialLot(yeast);
      if (lot) {
        nextExecution = setBrewingExecutionField(
          nextExecution,
          currentBlock,
          `materialLot.${yeast.id}`,
          lot.id,
        );
        const yeastAmount =
          Math.max(0, Number(recipe.yeast.gramsPerBrew || 0)) * totalBlocks +
          Math.max(0, Number(recipe.yeast.extraPerBatch || 0));
        materialWriteIntents.push(
          { rowKey: "__sheetRow.material.yeast", rowOffset: 0, column: "A", value: yeastAmount || "" },
          { rowKey: "__sheetRow.material.yeast", rowOffset: 0, column: "B", value: yeast.name },
          {
            rowKey: "__sheetRow.material.yeast",
            rowOffset: 0,
            column: "C",
            value: [
              lot.lotNumber,
              lot.supplier,
              lot.bbe ? `BBE ${lot.bbe}` : "",
            ].filter(Boolean).join(" · "),
          },
        );
      }
    }

    // Do not update React to an unconfirmed draft here: its ordinary
    // autosave could race behind the confirmed write and erase approval.
    // The selected lot fields are included in this direct Firestore commit.
    const confirmed = await persistConfirmedBrewMaterials(
      nextExecution,
      confirmingBlock,
      saveBrewingExecutionToFirestore,
    );
    const key = String(confirmingBlock);
    const approvedLots = Object.fromEntries(
      Object.entries(confirmed.blocks[key]?.fields || {}).filter(
        ([field]) => field.startsWith("materialLot."),
      ),
    );
    setExecution((previous) => {
      if (previous.batchNumber !== confirmed.batchNumber) return previous;
      const block = previous.blocks[key] || { fields: {} };
      // A different A/B/C block may have been edited while the request was
      // in flight. Never replace the whole execution with a stale snapshot.
      return saveBrewingExecutionLocal({
        ...previous,
        blocks: {
          ...previous.blocks,
          [key]: {
            ...block,
            fields: {
              ...block.fields,
              ...approvedLots,
              materialsConfirmed: "yes",
            },
          },
        },
      });
    });
    // Sheet holds lots and quantities, not the approval flag itself.
    // Firestore is already acknowledged; no missing or stale Sheet mapping
    // can revoke approval or masquerade as a Firestore save failure.
    if (run.sheetId && materialWriteIntents.length) {
      try {
        const liveSheetRows = await readBrewSheetRange(run.sheetId, "'גיליון1'!A1:H220");
        const { writes, metadata } = resolveBrewMaterialSheetWrites(
          liveSheetRows,
          run.batchNumber,
          confirmingBlock,
          materialWriteIntents,
        );
        setExecution((previous) => {
          if (previous.batchNumber !== confirmed.batchNumber) return previous;
          const existing = previous.blocks[key] || { fields: {} };
          return {
            ...previous,
            blocks: {
              ...previous.blocks,
              [key]: {
                ...existing,
                fields: { ...existing.fields, ...metadata },
              },
            },
          };
        });
        writeSheet("materialsConfirmed", writes);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "שגיאת קריאת גיליון";
        setSyncError(`אישור חומרי הגלם נשמר ב-Firestore, אבל העדכון ב-Sheet לא הושלם: ${detail}. יש לבצע סנכרון חוזר.`);
      }
    }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "שגיאת תקשורת";
      setMaterialsSaveError(
        `אישור חומרי הגלם של בישול ${String.fromCharCode(64 + confirmingBlock)} לא נשמר ב-Firestore. יש לנסות שוב. ${detail}`,
      );
    } finally {
      materialsSaveInFlight.current = false;
      setSavingMaterialsBlock(null);
    }
  }

  function sheetRowFromMeta(key: string, fallbackRow: number): number {
    const value = Number(fields[key]);
    if (Number.isInteger(value) && value > 0) return value;
    // Never write to a guessed position in a Sheet with variable mash rows.
    if (run.sheetId) {
      throw new Error(`חסר מיפוי סמנטי עבור ${key}. השמירה ל-Sheet נחסמה כדי להגן על נתוני הבישול.`);
    }
    return fallbackRow;
  }

  async function ensureLiveBrewPrepRows(
    blockIndex: number,
    required: "water" | "date",
  ): Promise<BrewPrepSheetTargets> {
    // A browser-local Sheet metadata map may be absent after a failed or
    // edit-interrupted startup pull. Resolve ONLY immutable row identities
    // directly from the live Sheet, even if the brewer has another input
    // focused; never use a fallback offset or replace typed values.
    const sheetId = run.sheetId;
    if (!sheetId) throw new Error("חסר גיליון בישול לסנכרון.");
    const response = await serverReadBrewSheetRange(sheetId, "'גיליון1'!A1:H220");
    const targets = resolveBrewPrepSheetTargets(
      response.values ?? [], run.batchNumber, blockIndex, required,
    );
    const metadata: Record<string, string> = {
      "__sheetRow.header": String(targets.headerRow),
    };
    if (targets.hltRow) metadata["__sheetRow.water.hlt"] = String(targets.hltRow);
    if (targets.mashWaterRow) metadata["__sheetRow.water.mashIn"] = String(targets.mashWaterRow);
    if (targets.fermentationRow) metadata["__sheetRow.fermentation"] = String(targets.fermentationRow);

    setExecution((previous) => {
      if (previous.batchNumber !== String(run.batchNumber)) return previous;
      const id = String(blockIndex);
      const existing = previous.blocks[id] || { fields: {} };
      const nextFields = { ...existing.fields, ...metadata };
      if (Object.entries(metadata).every(([key, value]) => existing.fields[key] === value)) {
        return previous;
      }
      return {
        ...previous,
        blocks: {
          ...previous.blocks,
          [id]: { ...existing, fields: nextFields },
        },
      };
    });
    return targets;
  }

  function mappedFermentationRow() {
    return sheetRowFromMeta("__sheetRow.fermentation", fermentationStartingRow(run.tankType));
  }

  function rawHopSheetRow(index: number): number {
    return sheetRowFromMeta(
      `__sheetRow.rawHop.${index + 1}`,
      baseRow + 15 + index,
    );
  }

  async function sugarSheetRow(key: string, fallbackOffset: number): Promise<number> {
    // This function remains asynchronous for compatibility with its callers.
    // Its address comes only from the selected A/B/C block's persisted map.
    // A global first-match search would incorrectly write into brew A when
    // the current block is B or C (especially after an extra wheat rest).
    return sheetRowFromMeta(
      `__sheetRow.sugar.${key}`,
      baseRow + fallbackOffset,
    );
  }

  function acidSheetRow(
    type: "mash" | "boil",
    fallbackOffset: number,
  ): number {
    return sheetRowFromMeta(
      `__sheetRow.acid.${type}`,
      baseRow + fallbackOffset,
    );
  }

  function stageCell(
    rowOffset: number,
    column: "E" | "F" | "G" | "H",
  ) {
    const stage = TIMELINE_STAGES.find((item) => item.rowOffset === rowOffset);
    let row = baseRow + rowOffset;

    if (stage) {
      row = sheetRowFromMeta(`__sheetRow.stage.${stage.key}`, row);
    } else if (rowOffset >= 18 && rowOffset <= 24) {
      const rinseIndex = rowOffset - 17;
      row = sheetRowFromMeta(`__sheetRow.rinse.${rinseIndex}`, row);
    }

    // Never let a fallback offset spill from the final brew block into the
    // fermentation table. Triple templates have a shorter C block than A/B;
    // only discovered row metadata is allowed near that boundary.
    const fermentationRow = Number(fields["__sheetRow.fermentation"]) || fermentationStartingRow(run.tankType);
    if (row >= fermentationRow) {
      throw new Error(`כתיבת בישול נחסמה: ${column}${row} נמצא בתוך דף התסיסה.`);
    }

    return `'גיליון1'!${column}${row}`;
  }

  function knownDuration(stage: StageDef): number | null {
    if (Number.isFinite(stage.defaultMinutes) && Number(stage.defaultMinutes) > 0) {
      return Number(stage.defaultMinutes);
    }
    if (!stage.targetRecipeStepId) return null;
    const recipeStep = recipe.mash.steps.find(
      (step) => step.id === stage.targetRecipeStepId,
    );
    const minutes = Number(recipeStep?.minutes);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
  }

  function stageApplies(stage: StageDef): boolean {
    if (stage.key !== "rest3" && stage.key !== "heat3") return true;
    return recipe.mash.steps.some((step) => step.id === stage.targetRecipeStepId);
  }

  function nextTimelineStage(stage: StageDef): StageDef | null {
    const index = TIMELINE_STAGES.findIndex((item) => item.key === stage.key);
    if (index < 0) return null;
    return TIMELINE_STAGES.slice(index + 1).find(stageApplies) || null;
  }

  function stageCodeFor(stage: StageDef): number | null {
    if (stage.key === "mashIn") return 10;
    if (/^rest\d+$/.test(stage.key)) return 20;
    if (/^heat\d+$/.test(stage.key)) return 30;
    if (stage.key === "transferLt") return 40;
    if (stage.key === "restLt") return 50;
    if (stage.key === "circulation") return 60;
    if (stage.key === "outToBoil") return 70;
    if (/^rinse\d+$/.test(stage.key)) return 80;
    if (stage.key === "endTransfer") return 90;
    if (stage.key === "boil") return 100;
    if (stage.key === "outToFermentor") return 120;
    // Hop/WP rows are useful UI milestones but are not part of the legacy
    // server stage-code contract. Keep their name without inventing a code.
    return null;
  }

  // Rebuild progress from the remaining, persisted timeline values. The last
  // field the operator touched is not necessarily the last stage still recorded.
  // In particular deleting a test time must be able to move progress BACK.
  function publishRecordedProgress(nextExecution: BrewExecution) {
    // Latest chronological recorded operation across *all* A/B/C brews.
    // A later recipe stage in A must not mask a newer stage in B, and
    // precalculated future boil/transfer times must not count as reached.
    const recordedStages: StageDef[] = [
      ...MASH_STAGES,
      ...LAUTER_STAGES,
      ...Array.from({ length: 7 }, (_, index) => ({
        key: `rinse${index + 1}`,
        label: `שטיפה ${index + 1}`,
        rowOffset: 18 + index,
        showEnd: false,
      })),
      END_TRANSFER_STAGE,
      ...BOIL_STAGES,
      ...boilHops.slice(3).map((_, index) => ({
        key: `hop${index + 4}`,
        label: `הוספת כשות ${index + 4}`,
        rowOffset: 36 + index * 2,
        showEnd: false,
      })),
      WP_STAGE,
      OUT_STAGE,
    ];
    const latest = currentRecordedBrewStage(
      nextExecution.blocks,
      recordedStages,
      totalBlocks,
      run.brewDate || "",
    );
    const progress = {
      blockCount: totalBlocks,
      blockIndex: latest?.blockIndex ?? 1,
      stageCode: latest ? stageCodeFor(latest.stage) : null,
      stageName: latest?.stage.label ?? "",
      stageStartTimeText: latest?.start || null,
      stageEndTimeText: latest?.end || null,
    };
    const signature = JSON.stringify([
      progress.blockIndex, progress.stageName,
      progress.stageStartTimeText, progress.stageEndTimeText,
    ]);
    const serverProgress = run.brewProgress;
    const serverSignature = serverProgress && JSON.stringify([
      serverProgress.blockIndex ?? 1, serverProgress.stageName ?? "",
      serverProgress.stageStartTimeText || null, serverProgress.stageEndTimeText || null,
    ]);
    // Avoid an extra Firestore write when the live fermentor snapshot already
    // agrees with the recovered Sheet/form position. Never re-read to compare.
    if (signature === serverSignature || signature === lastPublishedProgressRef.current) return;
    lastPublishedProgressRef.current = signature;
    void saveBrewingProgressToFirestore(run.tankId, progress).catch((error) => {
      if (lastPublishedProgressRef.current === signature) lastPublishedProgressRef.current = null;
      console.warn("Failed reconciling live brewing progress", error);
    });
  }

  type PlannedStageSheetWrite = {
    stage: StageDef;
    column: "E" | "F" | "G";
    value: string | number | boolean | null;
  };

  function writePlannedStageSheetCells(
    key: string,
    planned: PlannedStageSheetWrite[],
  ) {
    try {
      const writes = planned.map(({ stage, column, value }) => ({
        range: stageCell(stage.rowOffset, column),
        value,
      }));
      writeSheet(key, writes);
    } catch (error) {
      // A bad or incomplete semantic row map must not block saving operator
      // input or auto-calculated times to the form/Firestore.
      const detail = error instanceof Error ? error.message : String(error);
      setSyncError(`הזמנים נשמרו בטופס, אך לא נכתבו ל-Sheet: ${detail}`);
      setMessage(`לא ניתן לסנכרן את זמני ${key} ל-Sheet.`);
    }
  }

  // Remove only values proven equal to the calculated cascade. Keep later
  // independently entered timestamps (which may belong to a real operation).
  function clearCalculatedSuccessors(
    stage: StageDef,
    origin: string,
    nextExecution: BrewExecution,
    writes: PlannedStageSheetWrite[],
  ): BrewExecution {
    let nextStage = nextTimelineStage(stage);
    let expected = origin;
    while (nextStage && expected) {
      const nextFields = nextExecution.blocks[String(currentBlock)]?.fields || {};
      if (String(nextFields[`${nextStage.key}.start`] || "") !== expected) break;
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, `${nextStage.key}.start`, "");
      writes.push({ stage: nextStage, column: "E", value: "" });
      const duration = knownDuration(nextStage);
      if (duration === null) break;
      const expectedEnd = addMinutesToTime(expected, duration);
      if (String(nextFields[`${nextStage.key}.end`] || "") !== expectedEnd) break;
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, `${nextStage.key}.end`, "");
      writes.push({ stage: nextStage, column: "F", value: "" });
      expected = expectedEnd;
      nextStage = nextTimelineStage(nextStage);
    }
    return nextExecution;
  }


  async function commitStageStart(stage: StageDef, value: string) {
    if (stage.key === "wp") return commitEndBoil(value);
    if (stage.key === "outToFermentor") {
      if (rejectTimelineTime("outToFermentor.start", value)) return;
      applyBoilClockPlan("outToFermentor.start", value, []);
      return;
    }
    if (
      rejectTimelineTime(`${stage.key}.start`, value, {
        ignoreNext: knownDuration(stage) !== null,
      })
    ) {
      return;
    }

    let nextExecution = setBrewingExecutionField(
      execution,
      currentBlock,
      `${stage.key}.start`,
      value,
    );

    const writes: PlannedStageSheetWrite[] = [{ stage, column: "E", value }];

    if (stage.key === "transferLt" && !String(fields["transferLt.temp"] || "").trim()) {
      nextExecution = setBrewingExecutionField(
        nextExecution,
        currentBlock,
        "transferLt.temp",
        "77.5",
      );
      writes.push({ stage, column: "G", value: "77.5°C" });
    }

    const duration = knownDuration(stage);
    if (!value) {
      const oldStart = String(stageTimeBeforeEditRef.current[`${currentBlock}:${stage.key}.start`] ?? fields[`${stage.key}.start`] ?? "").trim();
      const calculatedEnd = oldStart && duration !== null ? addMinutesToTime(oldStart, duration) : "";
      if (calculatedEnd &&
          String(fields[`${stage.key}.end`] || "").trim() === calculatedEnd) {
        nextExecution = setBrewingExecutionField(nextExecution, currentBlock, `${stage.key}.end`, "");
        writes.push({ stage, column: "F", value: "" });
        nextExecution = clearCalculatedSuccessors(stage, calculatedEnd, nextExecution, writes);
      }
    }
    if (value && duration !== null) {
      const calculatedEnd = addMinutesToTime(value, duration);
      const nextStage = nextTimelineStage(stage);

      nextExecution = setBrewingExecutionField(
        nextExecution,
        currentBlock,
        `${stage.key}.end`,
        calculatedEnd,
      );
      writes.push({ stage, column: "F", value: calculatedEnd });

      if (nextStage) {
        nextExecution = setBrewingExecutionField(
          nextExecution,
          currentBlock,
          `${nextStage.key}.start`,
          calculatedEnd,
        );
        writes.push({ stage: nextStage, column: "E", value: calculatedEnd });
      }
    }

    if (/^rest[1-3]$/.test(stage.key)) {
      if (value && duration === null) {
        setValidationNotice({
          kind: "warning",
          key: `${stage.key}.start`,
          text: `לא הוגדר משך למנוחה "${stage.label}" במתכון. שעת הסיום לא חושבה אוטומטית; יש להגדיר משך במתכון.`,
        });
      } else {
        setValidationNotice((previous) =>
          previous?.key === `${stage.key}.start` ? null : previous,
        );
      }
    }

    setExecution(nextExecution);
    publishRecordedProgress(nextExecution);
    writePlannedStageSheetCells(`${stage.key}.start`, writes);
  }

  async function commitStage(
    stage: StageDef,
    field: "end" | "temp",
    value: string,
  ) {
    if (field === "end") {
      if (stage.key === "wp") {
        if (rejectTimelineTime("wp.end", value)) return;
        const latestFields = latestExecutionRef.current.blocks[String(currentBlock)]?.fields || fields;
        const changes = canAutoMoveBoilClock(latestFields, "outToFermentor.start")
          ? [{ key: "outToFermentor.start", value }] : [];
        applyBoilClockPlan("wp.end", value, changes);
        return;
      }
      if (
        rejectTimelineTime(`${stage.key}.end`, value, {
          ignoreNext: true,
        })
      ) {
        return;
      }

      let nextExecution = setBrewingExecutionField(
        execution,
        currentBlock,
        `${stage.key}.end`,
        value,
      );
      const writes: PlannedStageSheetWrite[] = [
        { stage, column: "F", value },
      ];

      if (!value) {
        const priorEnd = String(stageTimeBeforeEditRef.current[`${currentBlock}:${stage.key}.end`] ?? fields[`${stage.key}.end`] ?? "").trim();
        if (priorEnd) nextExecution = clearCalculatedSuccessors(stage, priorEnd, nextExecution, writes);
      }
      let nextStage = value ? nextTimelineStage(stage) : null;
      let nextStart = value;

      while (nextStage) {
        nextExecution = setBrewingExecutionField(
          nextExecution,
          currentBlock,
          `${nextStage.key}.start`,
          nextStart,
        );
        writes.push({ stage: nextStage, column: "E", value: nextStart });

        const duration = knownDuration(nextStage);
        if (!nextStart || duration === null) break;

        const calculatedEnd = addMinutesToTime(nextStart, duration);
        nextExecution = setBrewingExecutionField(
          nextExecution,
          currentBlock,
          `${nextStage.key}.end`,
          calculatedEnd,
        );
        writes.push({ stage: nextStage, column: "F", value: calculatedEnd });

        nextStart = calculatedEnd;
        nextStage = nextTimelineStage(nextStage);
      }

      setExecution(nextExecution);
      publishRecordedProgress(nextExecution);
      writePlannedStageSheetCells(`${stage.key}.end`, writes);
      return;
    }

    if (!(await approveNumericValue(`${stage.key}.temp`, value))) return;
    const cellValue = value ? `${value}°C` : value;
    await commit(`${stage.key}.temp`, value, [
      { range: stageCell(stage.rowOffset, "G"), value: cellValue },
    ]);
  }

  function mashMetaText(nextFields: Record<string, string>) {
    return [
      nextFields.mashVolume
        ? `נפח מאש ${nextFields.mashVolume}`
        : "",
      nextFields.mashPh ? `pH ${nextFields.mashPh}` : "",
    ]
      .filter(Boolean)
      .join("   ");
  }

  async function commitCorrectionNote(
    key: "mashIn.note" | "generalNote",
    prefix: "הערת מאש" | "הערה כללית",
    value: string,
  ) {
    const clean = value.trim();
    const correctionsLabelRow =
      sheetRowFromMeta("__sheetRow.stage.outToFermentor", baseRow + 40) + 1;
    const nextBoundaryRow =
      currentBlock < totalBlocks
        ? Number(execution.blocks[String(currentBlock + 1)]?.fields?.["__sheetRow.header"]) ||
          blockHeaderRow(run.tankType, currentBlock + 1)
        : mappedFermentationRow() - 2;
    const startRow = correctionsLabelRow + 1;
    const endRow = Math.max(startRow, nextBoundaryRow - 1);
    const rows = run.sheetId
      ? await readBrewSheetRange(
          run.sheetId,
          `'גיליון1'!E${startRow}:E${endRow}`,
        )
      : [];

    const normalizedRows = Array.from({ length: endRow - startRow + 1 }, (_, index) =>
      String(rows[index]?.[0] || ""),
    );
    const prefixPattern = new RegExp(`^${prefix}:\\s*`, "i");
    const existingIndex = normalizedRows.findIndex((row) =>
      row.split(/\r?\n/).some((line) => prefixPattern.test(line.trim())),
    );

    let targetIndex = existingIndex;
    if (targetIndex < 0) {
      targetIndex = normalizedRows.findIndex((row) => !row.trim());
    }
    if (targetIndex < 0) {
      targetIndex = normalizedRows.length - 1;
    }

    const existing = normalizedRows[targetIndex];
    const lines = existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => !prefixPattern.test(line));
    if (clean) lines.push(`${prefix}: ${clean}`);

    await commit(key, clean, [
      {
        range: `'גיליון1'!E${startRow + targetIndex}`,
        value: lines.join("\n"),
      },
    ]);
  }

  async function commitStageNote(stage: StageDef, value: string) {
    const key = `${stage.key}.note`;
    if (stage.key === "mashIn") {
      await commitCorrectionNote("mashIn.note", "הערת מאש", value);
      return;
    }

    await commit(key, value, [
      { range: stageCell(stage.rowOffset, "H"), value },
    ]);
  }

  async function setNow(stage: StageDef, field: "start" | "end") {
    const value = hhmmNow();
    if (field === "start") {
      await commitStageStart(stage, value);
      return;
    }
    await commitStage(stage, "end", value);
  }

  function immediateHardNumericError(key: string, value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return "";

    const parsed = num(trimmed);
    if (parsed === null) return "";

    if (/Ph$/i.test(key) || key === "mashPh" || key === "boilPh") {
      if (parsed > 7) return `pH ${parsed} אינו ערך סביר לבישול (מקסימום 7).`;
      if (parsed < 0) return `pH ${parsed} אינו ערך סביר.`;
    }

    if (
      ["hltWaterAmount", "lauterWaterAmount"].includes(key) &&
      (parsed < 0 || parsed > 1550)
    ) {
      return `כמות מים ${parsed} ל׳ אינה סבירה (0–1550 ל׳).`;
    }

    if (/^hop\d+\.alphaOverride$/.test(key) && (parsed < 1 || parsed > 25)) {
      return `Alpha ${parsed}% אינו סביר לכשות (1–25%).`;
    }

    if (
      (key === "mashAcid85" || key === "boilAcid85") &&
      (parsed < 0 || parsed > 500)
    ) {
      return `כמות חומצה ${parsed} מ״ל אינה סבירה (0–500 מ״ל).`;
    }

    if (key === "lrPlato" && (parsed < 0 || parsed > 15)) {
      return `L.R. ${parsed}°P אינו סביר (טווח קשיח 0–15°P).`;
    }

    if (
      ["frPlato", "kettlePlato", "endBoilPlato", "fermentorSamplePlato"].includes(
        key,
      ) &&
      (parsed < 0 || parsed > 30)
    ) {
      return `Plato ${parsed} אינו סביר (מקסימום 30°P).`;
    }

    if (key === "mashVolume" && parsed > 2000) {
      return `נפח מאש ${parsed} ל׳ אינו סביר (מקסימום 2000 ל׳).`;
    }

    if (
      (key === "kettleVolume" || key === "endBoilVolume") &&
      parsed > 2500
    ) {
      return `נפח ${parsed} ל׳ אינו סביר (מקסימום 2500 ל׳).`;
    }

    if (/^rinse\d+\.amount$/.test(key) && (parsed < 0 || parsed > 500)) {
      return `כמות שטיפה ${parsed} ל׳ אינה סבירה (0–500 ל׳).`;
    }

    if (/^rinse\d+\.grant$/.test(key) && (parsed < 0 || parsed > 50)) {
      return `נפח Grant ${parsed} ל׳ אינו סביר (0–50 ל׳).`;
    }

    if (/^rinse\d+\.kettle$/.test(key) && (parsed < 0 || parsed > 1600)) {
      return `נפח Kettle ${parsed} ל׳ אינו סביר (0–1600 ל׳).`;
    }

    if (/^hop\d+\.amountGrams$/.test(key) && (parsed < 0 || parsed > 5000)) {
      return `כמות כשות ${parsed} גרם אינה סבירה.`;
    }

    if ((/Temp$/.test(key) || key.endsWith(".temp")) && (parsed < 0 || parsed > 100)) {
      return `טמפרטורה ${parsed}°C אינה סבירה.`;
    }

    if (key === "cumulativeTankVolume") {
      const absoluteMax =
        run.tankType === "single" ? 1700 : run.tankType === "double" ? 3100 : 4400;
      if (parsed > absoluteMax) {
        return `נפח מיכל ${parsed} ל׳ אינו סביר למיכל הזה.`;
      }

      const currentEndBoil = num(fields.endBoilVolume || "");
      const previous =
        currentBlock > 1
          ? num(blockFields(currentBlock - 1).cumulativeTankVolume || "")
          : 0;
      if (currentEndBoil !== null && previous !== null) {
        const added = parsed - previous;
        const maxExpectedAdded = currentEndBoil + 50;
        if (added > maxExpectedAdded) {
          return `נפח מצטבר ${parsed} ל׳ גבוה מדי ביחס לנפח סוף הרתיחה הנוכחי (${currentEndBoil} ל׳).`;
        }
      }
    }

    if (key === "endBoilVolume") {
      const dilution = dilutionValidation(parsed, undefined);
      if (dilution.hardError) return dilution.hardError;
    }

    return "";
  }

  async function askValidationConfirmation(text: string): Promise<boolean> {
    setValidationConfirmText(text);
    return new Promise<boolean>((resolve) => {
      validationConfirmResolver.current = resolve;
    });
  }

  function closeValidationConfirmation(approved: boolean) {
    const resolve = validationConfirmResolver.current;
    validationConfirmResolver.current = null;
    setValidationConfirmText("");
    resolve?.(approved);
  }

  function dilutionValidation(
    endVolumeOverride?: number | null,
    endPlatoOverride?: number | null,
  ): { hardError: string; warning: string } {
    const startVolume = num(fields.kettleVolume || "");
    const startPlato = num(fields.kettlePlato || "");
    const endVolume =
      endVolumeOverride === undefined
        ? num(fields.endBoilVolume || "")
        : endVolumeOverride;
    const endPlato =
      endPlatoOverride === undefined
        ? num(fields.endBoilPlato || "")
        : endPlatoOverride;

    if (
      startVolume === null ||
      endVolume === null ||
      endVolume <= startVolume
    ) {
      return { hardError: "", warning: "" };
    }

    if (startPlato === null || endPlato === null) {
      return {
        hardError: "",
        warning:
          `נפח סוף הרתיחה (${endVolume} ל׳) גבוה מנפח תחילת הרתיחה (${startVolume} ל׳). זה אפשרי בדילול; לאחר הזנת Plato סוף רתיחה תיבדק התאמת הדילול.`,
      };
    }

    if (endPlato >= startPlato) {
      return {
        hardError:
          `הנפח עלה מ-${startVolume} ל-${endVolume} ל׳ אבל ה-Plato לא ירד (${startPlato}→${endPlato}). הנתונים לא נראים כמו דילול.`,
        warning: "",
      };
    }

    const expected = (startPlato * startVolume) / endVolume;
    const delta = Math.abs(endPlato - expected);

    if (delta > 0.8) {
      return {
        hardError:
          `הנפח גדל ונראה שהיה דילול, אבל לפי ${startVolume} ל׳ ב-${startPlato}°P ה-Plato הצפוי אחרי ${endVolume} ל׳ הוא בערך ${expected.toFixed(2)}°P. הוזן ${endPlato}°P.`,
        warning: "",
      };
    }

    if (delta > 0.35) {
      return {
        hardError: "",
        warning:
          `הדילול אפשרי, אבל ה-Plato הצפוי לפי מאזן הסוכר הוא כ-${expected.toFixed(2)}°P והוזן ${endPlato}°P.`,
      };
    }

    return { hardError: "", warning: "" };
  }

  async function approveNumericValue(
    key: string,
    value: string,
  ): Promise<boolean> {
    const trimmed = value.trim();
    if (!trimmed) return true;

    const parsed = num(trimmed);
    if (parsed === null) {
      restoreCommittedField(key);
      setValidationNotice({
        kind: "error",
        text: "הערך חייב להיות מספר. הנתון לא נשמר.",
      });
      return false;
    }

    let hardError = "";
    let warning = "";

    if (/Ph$/i.test(key) || key === "mashPh" || key === "boilPh") {
      if (parsed < 4 || parsed > 7) {
        hardError = `pH ${parsed} אינו ערך סביר לבישול (טווח קשיח 4–7).`;
      } else if (parsed < 5 || parsed > 6.2) {
        warning = `pH ${parsed} חריג ביחס לבישולים האחרונים (רובם סביב 5.45–5.85).`;
      }
    } else if (key === "mashAcid85" || key === "boilAcid85") {
      if (parsed < 0 || parsed > 300) {
        hardError = `כמות חומצה ${parsed} מ״ל אינה סבירה (0–500 מ״ל).`;
      }
    } else if (
      key === "frPlato" ||
      key === "lrPlato" ||
      key === "kettlePlato" ||
      key === "endBoilPlato" ||
      key === "fermentorSamplePlato"
    ) {
      const minPlato = key === "lrPlato" ? 0 : 3;
      const maxPlato = key === "lrPlato" ? 15 : 30;
      if (parsed < minPlato || parsed > maxPlato) {
        hardError =
          key === "lrPlato"
            ? `L.R. ${parsed}°P אינו סביר (טווח קשיח 0–15°P).`
            : `Plato ${parsed} אינו סביר (טווח קשיח 3–30°P).`;
      } else if (key === "frPlato" && (parsed < 8 || parsed > 25)) {
        warning = `F.R. ${parsed}°P חריג ביחס לבישולים האחרונים.`;
      } else if (key === "lrPlato" && parsed > 8) {
        warning = `L.R. ${parsed}°P גבוה ביחס לבישולים הרגילים.`;
      } else if (
        ["kettlePlato", "endBoilPlato", "fermentorSamplePlato"].includes(key) &&
        recipe.targets.endBoilPlato > 0 &&
        Math.abs(parsed - recipe.targets.endBoilPlato) > 3
      ) {
        warning = `הערך ${parsed}°P רחוק ביותר מ-3°P מיעד סוף הרתיחה ${recipe.targets.endBoilPlato}°P.`;
      }

      if (key === "endBoilPlato") {
        const dilution = dilutionValidation(undefined, parsed);
        if (dilution.hardError) hardError = dilution.hardError;
        else if (dilution.warning) warning = dilution.warning;
      }

      if (
        key === "fermentorSamplePlato" &&
        num(fields.endBoilPlato || "") !== null &&
        Math.abs(parsed - Number(fields.endBoilPlato)) > 1
      ) {
        warning = `Plato ביציאה לתסיסה שונה ביותר מ-1°P מסוף הרתיחה (${fields.endBoilPlato}°P).`;
      }
    } else if (key === "mashVolume") {
      if (parsed < 500 || parsed > 2000) {
        hardError = `נפח מאש ${parsed} ל׳ אינו סביר (500–2000 ל׳).`;
      } else if (parsed < 700 || parsed > 1700) {
        warning = `נפח מאש ${parsed} ל׳ חריג ביחס להיסטוריה האחרונה.`;
      }
    } else if (key === "kettleVolume" || key === "endBoilVolume") {
      if (parsed < 500 || parsed > 2500) {
        hardError = `נפח ${parsed} ל׳ אינו סביר (500–2500 ל׳).`;
      } else if (parsed < 900 || parsed > 1900) {
        warning = `נפח ${parsed} ל׳ חריג ביחס לבישולים האחרונים.`;
      }

      if (key === "endBoilVolume") {
        const startVolume = num(fields.kettleVolume || "");
        if (startVolume !== null) {
          const loss = startVolume - parsed;
          if (parsed > startVolume) {
            const dilution = dilutionValidation(parsed, undefined);
            if (dilution.hardError) hardError = dilution.hardError;
            else if (dilution.warning) warning = dilution.warning;
          } else if (loss > 300 || loss / startVolume > 0.2) {
            warning = `אובדן של ${Math.round(loss)} ל׳ ברתיחה חריג מאוד.`;
          }
        }
      }
    } else if (key === "cumulativeTankVolume") {
      const absoluteMax =
        run.tankType === "single" ? 1700 : run.tankType === "double" ? 3100 : 4400;
      if (parsed < 400 || parsed > absoluteMax) {
        hardError = `נפח מיכל ${parsed} ל׳ אינו סביר למיכל הזה.`;
      }

      const currentEndBoil = num(fields.endBoilVolume || "");
      const previous =
        currentBlock > 1
          ? num(blockFields(currentBlock - 1).cumulativeTankVolume || "")
          : 0;

      if (!hardError && currentEndBoil !== null && previous !== null) {
        const added = parsed - previous;
        const minExpectedAdded = Math.max(0, currentEndBoil - 250);
        const maxExpectedAdded = currentEndBoil + 50;

        if (added < minExpectedAdded || added > maxExpectedAdded) {
          hardError =
            currentBlock > 1
              ? `נפח מצטבר ${parsed} ל׳ לא מתאים לבישול הנוכחי: מהבישול הקודם היו ${previous} ל׳ וסוף הרתיחה הנוכחי הוא ${currentEndBoil} ל׳. תוספת סבירה היא בערך ${minExpectedAdded}–${maxExpectedAdded} ל׳.`
              : `נפח תחילת תסיסה ${parsed} ל׳ לא מתאים לנפח סוף הרתיחה ${currentEndBoil} ל׳.`;
        }
      } else if (!hardError && currentBlock > 1 && previous === null) {
        const endBoilVolumes = Array.from(
          { length: currentBlock },
          (_, index) =>
            num(
              execution.blocks[String(index + 1)]?.fields?.endBoilVolume || "",
            ),
        );

        if (endBoilVolumes.every((volume) => volume !== null)) {
          const totalEndBoil = endBoilVolumes.reduce(
            (sum, volume) => sum + Number(volume),
            0,
          );
          const minExpected = Math.max(
            0,
            totalEndBoil - 180 * currentBlock,
          );
          const maxExpected = totalEndBoil + 20;

          if (parsed < minExpected || parsed > maxExpected) {
            hardError = `נפח מצטבר ${parsed} ל׳ לא מתאים לנפחי סוף הרתיחה של האצווה (סה״כ ${Math.round(totalEndBoil)} ל׳). טווח סביר בשלב הזה הוא בערך ${Math.round(minExpected)}–${Math.round(maxExpected)} ל׳.`;
          }
        }
      }
    } else if (/^rinse\d+\.amount$/.test(key)) {
      if (parsed < 0 || parsed > 500) {
        hardError = `כמות שטיפה ${parsed} ל׳ אינה סבירה (0–500 ל׳).`;
      } else if (parsed > 300) {
        warning = `כמות שטיפה ${parsed} ל׳ חריגה ביחס לשטיפות הרגילות.`;
      }
    } else if (/^rinse\d+\.(kettle|grant)$/.test(key)) {
      if (/\.grant$/.test(key) && (parsed < 0 || parsed > 50)) {
        hardError = `נפח Grant ${parsed} ל׳ אינו סביר (0–50 ל׳).`;
      } else if (/\.kettle$/.test(key) && (parsed < 0 || parsed > 1600)) {
        hardError = `נפח Kettle ${parsed} ל׳ אינו סביר (0–1600 ל׳).`;
      }
      const match = /^rinse(\d+)\.kettle$/.exec(key);
      if (match && Number(match[1]) > 1) {
        const previous = num(fields[`rinse${Number(match[1]) - 1}.kettle`] || "");
        if (previous !== null) {
          const jump = parsed - previous;
          if (jump < 0) {
            warning = "נפח ה-Kettle ירד לעומת השטיפה הקודמת.";
          } else if (jump > 500) {
            warning = `קפיצה של ${Math.round(jump)} ל׳ בין שטיפות חריגה.`;
          }
        }
      }
    } else if (/^hop\d+\.amountGrams$/.test(key)) {
      if (parsed < 0 || parsed > 5000) {
        hardError = `כמות כשות ${parsed} גרם אינה סבירה.`;
      }
    } else if (/Temp$/.test(key) || key.endsWith(".temp")) {
      if (parsed < 0 || parsed > 100) {
        hardError = `טמפרטורה ${parsed}°C אינה סבירה.`;
      } else if (key.endsWith(".temp")) {
        const stageKey = key.slice(0, -5);
        const stage = TIMELINE_STAGES.find((item) => item.key === stageKey);
        const stableStage =
          stage &&
          stage.targetRecipeStepId &&
          /^rest\d+$/i.test(stage.key);
        const target = stableStage
          ? recipe.mash.steps.find(
              (step) => step.id === stage!.targetRecipeStepId,
            )?.targetTemp
          : undefined;

        if (
          Number.isFinite(Number(target)) &&
          Math.abs(parsed - Number(target)) > 10
        ) {
          warning =
            `טמפרטורה ${parsed}°C רחוקה ביותר מ-10°C מיעד השלב (${target}°C).`;
        }
      }
    }

    if (hardError) {
      const approved = await askValidationConfirmation(
        `${hardError} כדאי לבדוק שאין TYPO לפני שממשיכים.`,
      );
      if (!approved) {
        restoreCommittedField(key);
        setValidationNotice({
          kind: "warning",
          text: `${hardError} השמירה בוטלה כדי לאפשר תיקון.`,
        });
        return false;
      }
      setValidationNotice({
        kind: "warning",
        text: `${hardError} הנתון נשמר לאחר אישור חריגה.`,
      });
      return true;
    }

    if (warning) {
      const approved = await askValidationConfirmation(warning);
      if (!approved) {
        restoreCommittedField(key);
        setValidationNotice({
          kind: "warning",
          text: `${warning} השמירה בוטלה כדי לאפשר תיקון.`,
        });
        return false;
      }
      setValidationNotice({
        kind: "warning",
        text: `${warning} הנתון נשמר לאחר אישור.`,
      });
      return true;
    }

    setValidationNotice(null);
    return true;
  }

  async function commitMashMeta(
    field: "mashVolume" | "mashPh",
    value: string,
  ) {
    if (!(await approveNumericValue(field, value))) return;
    const nextFields = { ...fields, [field]: value };
    await commit(field, value, [
      {
        range: stageCell(0, "H"),
        value: mashMetaText(nextFields),
      },
    ]);

    if (String(nextFields["mashIn.note"] || "").trim()) {
      await commitCorrectionNote(
        "mashIn.note",
        "הערת מאש",
        nextFields["mashIn.note"],
      );
    }
  }

  async function commitMashAcid(value: string) {
    if (!(await approveNumericValue("mashAcid85", value))) return;
    await commit("mashAcid85", value, [
      {
        range: `'גיליון1'!A${acidSheetRow("mash", 28)}`,
        value: num(value) ?? value,
      },
    ]);
  }

  async function commitWaterField(
    field:
      | "hltWaterAmount"
      | "hltWaterTemp"
      | "lauterWaterAmount"
      | "lauterWaterTemp",
    value: string,
  ) {
    const mapping = {
      hltWaterAmount: { source: "hlt", column: "B" },
      hltWaterTemp: { source: "hlt", column: "C" },
      lauterWaterAmount: { source: "mashIn", column: "B" },
      lauterWaterTemp: { source: "mashIn", column: "C" },
    } as const;
    const target = mapping[field];

    if (field.endsWith("Temp")) {
      if (!(await approveNumericValue(field, value))) return;
    } else if (value.trim()) {
      const parsedAmount = num(value);
      if (parsedAmount === null || parsedAmount < 0 || parsedAmount > 1550) {
        restoreCommittedField(field);
        setValidationNotice({
          kind: "error",
          text: `כמות מים "${value}" אינה סבירה (0–1550 ל׳). הנתון לא נשמר.`,
        });
        return;
      }
    }

    try {
      const waterBlock = currentBlock;
      const waterCommitKey = `${waterBlock}:${field}`;
      const waterCommitVersion = (prepCommitVersionRef.current[waterCommitKey] ?? 0) + 1;
      prepCommitVersionRef.current[waterCommitKey] = waterCommitVersion;
      const fieldRowKey = `__sheetRow.water.${target.source}`;
      const knownRow = Number(
        latestExecutionRef.current.blocks[String(waterBlock)]?.fields[fieldRowKey] ?? "",
      );
      const liveTargets = run.sheetId &&
          !(Number.isSafeInteger(knownRow) && knownRow > 0)
        ? await ensureLiveBrewPrepRows(waterBlock, "water")
        : null;
      if (prepCommitVersionRef.current[waterCommitKey] !== waterCommitVersion) return;
      const row = liveTargets
        ? (target.source === "hlt" ? liveTargets.hltRow : liveTargets.mashWaterRow)
        : (Number.isSafeInteger(knownRow) && knownRow > 0 ? knownRow : null);
      if (!row && run.sheetId) throw new Error(`חסר מיפוי סמנטי לשדה ${field}`);
      const writes: Array<{
        range: string;
        value: string | number | boolean | null;
        expectedRowLabel?: "HLT" | "MASH IN";
      }> = row ? [
        {
          range: `'גיליון1'!${target.column}${row}`,
          expectedRowLabel: target.source === "hlt" ? "HLT" : "MASH IN",
          value:
            field.endsWith("Temp") && value
              ? num(value) ?? value
              : value,
        },
      ] : [];
      // No guessed fallback. In a non-Sheet test or local session, preserve
      // the input without sending a write.
      await commit(field, value, writes);
    } catch (error) {
      // Missing semantic row metadata used to escape as an unhandled onBlur
      // rejection, while the React/Firestore form still showed a green check.
      const detail = error instanceof Error ? error.message : String(error);
      setSyncError(`שדה מים ${field} לא נכתב ל-Sheet: ${detail}`);
      setMessage(`הכתיבה לגיליון נכשלה. מנגנון התחזוקה ינסה להשלים נתונים חסרים באופן אוטומטי: ${detail}`);
      console.error("Brew water Sheet commit failed before enqueue", field, error);
    }
  }

  async function commitPh(key: string, value: string, range: string) {
    if (!(await approveNumericValue(key, value))) return;
    await commit(key, value, [
      { range, value: value ? `pH ${value}` : "" },
    ]);
  }

  function timelineOrder(): Array<{ key: string; label: string }> {
    const result: Array<{ key: string; label: string }> = [];

    [...MASH_STAGES, ...LAUTER_STAGES].forEach((stage) => {
      result.push({ key: `${stage.key}.start`, label: `${stage.label} – התחלה` });
      if (stage.showEnd !== false) {
        result.push({ key: `${stage.key}.end`, label: `${stage.label} – סיום` });
      }
    });

    for (let index = 1; index <= 7; index += 1) {
      result.push({ key: `rinse${index}.time`, label: `שטיפה ${index}` });
    }

    result.push({ key: "endTransfer.start", label: "סוף העברה" });
    result.push({ key: "boil.start", label: "תחילת רתיחה" });

    boilHops.forEach((_, index) => {
      result.push({
        key: `hop${index + 1}.start`,
        label: `כשות ${index + 1}`,
      });
    });

    result.push({ key: "endBoilTime", label: "סוף רתיחה" });
    result.push({ key: "wp.start", label: "תחילת WP" });
    result.push({ key: "wp.end", label: "סוף WP" });
    result.push({ key: "outToFermentor.start", label: "תחילת הוצאה לתסיסה" });
    if (currentBlock === 1) {
      result.push({ key: "yeastPitchTime", label: "הוספת שמרים" });
    }
    result.push({ key: "outToFermentor.end", label: "סיום הוצאה לתסיסה" });

    return result;
  }

  /** Only manual clock input is eligible for AM/PM correction. 'עכשיו'
   * and already saved historical times are never silently rewritten. */
  function correctTypedClock(key: string, raw: string): string {
    const value = normalizeUserTime(raw);
    if (!value) return raw;
    const order = brewClockPath(timelineOrder(), key);
    const index = order.findIndex((item) => item.key === key);
    if (index < 0) return raw;

    const latestFields = latestExecutionRef.current.blocks[String(currentBlock)]?.fields || fields;
    let previous: string | null = null;
    for (let i = index - 1; i >= 0; i--) {
      const time = String(latestFields[order[i].key] || "").trim();
      if (time) { previous = time; break; }
    }
    // The first step of brew B/C may follow the end of A/B.
    if (!previous && currentBlock > 1) {
      const earlier = latestExecutionRef.current.blocks[String(currentBlock - 1)]?.fields || {};
      const earlierOrder = timelineOrder();
      for (let i = earlierOrder.length - 1; i >= 0; i--) {
        const time = String(earlier[earlierOrder[i].key] || "").trim();
        if (time) { previous = time; break; }
      }
    }

    let next: string | null = null;
    for (let i = index + 1; i < order.length; i++) {
      const time = String(latestFields[order[i].key] || "").trim();
      if (time && !((key === "hop1.start" || key === "wp.end" || key === "endBoilTime" || key === "wp.start") && canAutoMoveBoilClock(latestFields, order[i].key))) { next = time; break; }
    }

    const corrected = confidentPmClockCorrection(value, previous, next);
    if (!corrected) return raw;

    setLocal(key, corrected);
    setValidationNotice({
      kind: "warning",
      key,
      text: `השעה הותאמה לפורמט 24 שעות: ${value} ← ${corrected}. ניתן לערוך אותה ידנית.`,
    });
    return corrected;
  }

  function validateTimelineTime(
    key: string,
    value: string,
    options: { ignoreNext?: boolean } = {},
  ): string {
    if (!value) return "";
    const order = brewClockPath(timelineOrder(), key);
    const currentIndex = order.findIndex((item) => item.key === key);
    if (currentIndex < 0) return "";

    let previous: { key: string; label: string; value: string } | null = null;
    for (let index = currentIndex - 1; index >= 0; index -= 1) {
      const candidate = String(fields[order[index].key] || "").trim();
      if (candidate) {
        previous = { ...order[index], value: candidate };
        break;
      }
    }

    let next: { key: string; label: string; value: string } | null = null;
    for (let index = currentIndex + 1; index < order.length; index += 1) {
      const candidate = String(fields[order[index].key] || "").trim();
      if (candidate) {
        // Editing the anchor is allowed to move its still-generated successors.
        // A recorded/manual successor remains a real validation boundary.
        if ((key === "hop1.start" || key === "wp.end" || key === "endBoilTime" || key === "wp.start") && canAutoMoveBoilClock(fields, order[index].key)) continue;
        next = { ...order[index], value: candidate };
        break;
      }
    }

    const maxForwardMinutes = 20 * 60;

    if (previous) {
      const delta = forwardMinutes(previous.value, value);
      if (delta !== null && delta > maxForwardMinutes) {
        return `${order[currentIndex].label} (${value}) מוקדם מ-${previous.label} (${previous.value}).`;
      }
    }

    if (next && !options.ignoreNext) {
      const delta = forwardMinutes(value, next.value);
      if (delta !== null && delta > maxForwardMinutes) {
        return `${order[currentIndex].label} (${value}) מאוחר מ-${next.label} (${next.value}).`;
      }
    }

    return "";
  }

  function rejectTimelineTime(
    key: string,
    value: string,
    options: { ignoreNext?: boolean } = {},
  ): boolean {
    const error = validateTimelineTime(key, value, options);
    if (!error) return false;

    restoreCommittedField(key);
    setValidationNotice({
      kind: "error",
      key,
      text: `${error} הנתון לא נשמר.`,
    });
    return true;
  }

  async function commitRinse(
    index: number,
    field: string,
    value: string,
  ) {
    const rowOffset = 18 + (index - 1);
    const key = `rinse${index}.${field}`;

    const withDefaultAmount = (
      currentExecution: BrewExecution,
      writes: Array<{ range: string; value: string | number | boolean | null }>,
    ) => {
      const amountKey = `rinse${index}.amount`;
      if (
        field !== "amount" &&
        String(value || "").trim() &&
        !String(fields[amountKey] || "").trim()
      ) {
        currentExecution = setBrewingExecutionField(
          currentExecution,
          currentBlock,
          amountKey,
          "150",
        );
        writes.push({
          range: stageCell(rowOffset, "F"),
          value: 150,
        });
      }
      return currentExecution;
    };

    if (field === "time") {
      if (rejectTimelineTime(key, value)) return;

      let nextExecution = setBrewingExecutionField(
        execution,
        currentBlock,
        key,
        value,
      );
      const writes: Array<{
        range: string;
        value: string | number | boolean | null;
      }> = [{ range: stageCell(rowOffset, "E"), value }];

      nextExecution = withDefaultAmount(nextExecution, writes);
      setExecution(nextExecution);
      publishRecordedProgress(nextExecution);
      await writeSheet(key, writes);
      return;
    }
    if (field === "amount") {
      if (!(await approveNumericValue(key, value))) return;
      return commit(key, value, [
        { range: stageCell(rowOffset, "F"), value: num(value) ?? value },
      ]);
    }
    if (field === "temp") {
      if (!(await approveNumericValue(key, value))) return;
      let nextExecution = setBrewingExecutionField(
        execution,
        currentBlock,
        key,
        value,
      );
      const writes: Array<{
        range: string;
        value: string | number | boolean | null;
      }> = [{
        range: stageCell(rowOffset, "G"),
        value: value ? `${value}°C` : "",
      }];
      nextExecution = withDefaultAmount(nextExecution, writes);
      setExecution(nextExecution);
      await writeSheet(key, writes);
      return;
    }

    if (field !== "kettle" && !(await approveNumericValue(key, value))) return;
    const nextFields = { ...fields, [key]: value };
    const kettle = nextFields[`rinse${index}.kettle`] || "";
    const grant = nextFields[`rinse${index}.grant`] || "";
    const display =
      recipe.lautering.usesGrant && grant ? `${kettle}+${grant}` : kettle;

    let nextExecution = setBrewingExecutionField(
      execution,
      currentBlock,
      key,
      value,
    );
    const writes: Array<{
      range: string;
      value: string | number | boolean | null;
    }> = [{ range: stageCell(rowOffset, "H"), value: display }];
    nextExecution = withDefaultAmount(nextExecution, writes);
    setExecution(nextExecution);
    await writeSheet(key, writes);
  }

  async function commitSugar(
    key: string,
    value: string,
    rowOffset: number,
    column: "B" | "C",
    options: { skipHopPrompt?: boolean; forceHopRecalc?: boolean } = {},
  ) {
    if (!(await approveNumericValue(key, value))) return;
    const parsed = num(value);
    const targetSheetRow = await sugarSheetRow(key, rowOffset);
    const writes: Array<{
      range: string;
      value: string | number | boolean | null;
      semanticField?: "fermentation.startingPlato";
    }> = [
      {
        range: `'גיליון1'!${column}${targetSheetRow}`,
        value: parsed === null ? "" : parsed,
      },
    ];

    const blockKey = currentBlock;
    const storedCommittedVolume = committedKettleVolumeRef.current[blockKey];
    const previousKettleVolume =
      storedCommittedVolume !== undefined
        ? storedCommittedVolume
        : num(loadBrewingExecution(run.batchNumber).blocks[String(currentBlock)]?.fields?.kettleVolume || "");
    const kettleVolumeActuallyChanged =
      parsed !== null && previousKettleVolume !== null && parsed !== previousKettleVolume;
    const shouldOfferHopRecalc =
      key === "kettleVolume" &&
      kettleVolumeActuallyChanged &&
      !options.skipHopPrompt &&
      boilHops.length > 0;

    if (shouldOfferHopRecalc) {
      // Persist the new volume, but defer hop recalculation until the user
      // explicitly chooses it in the modal.
      setHopRecalcVolume(parsed);
      await commitSugar(key, value, rowOffset, column, { skipHopPrompt: true });
      return;
    }

    if (key === "kettleVolume" && parsed !== null) {
      // On the first valid volume entry, always calculate ALL recipe hop
      // amounts. A copied Master may already contain stale positive amounts.
      // Subsequent volume changes request confirmation before replacing them.
      const isInitialVolume = previousKettleVolume === null;
      const calculatedHops = boilHops.map((hop, index) => ({
        key: `hop${index + 1}.amountGrams`,
        grams: hopDose(hop, parsed).grams,
        row: rawHopSheetRow(index),
      }));
      const replacements: Array<{ key: string; value: string }> = [];
      calculatedHops.forEach(({ key: hopKey, grams, row }) => {
        if (grams === null) return;
        const existingAmount = num(fields[hopKey] || "");
        if (!shouldRecalculateHopAmount(
          isInitialVolume ? null : previousKettleVolume,
          existingAmount,
          Boolean(options.forceHopRecalc),
        )) return;
        const gramsText = String(roundToFive(grams));
        replacements.push({ key: hopKey, value: gramsText });
        writes.push({ range: `'גיליון1'!A${row}`, value: Number(gramsText) });
      });

      latestLocalEditAt.current = Date.now();
      // Merge atomically into the latest React execution instead of
      // constructing several whole-execution snapshots from an old render.
      setExecution((previous) => {
        let next = setBrewingExecutionField(previous, blockKey, key, value);
        replacements.forEach(({ key: hopKey, value: grams }) => {
          next = setBrewingExecutionField(next, blockKey, hopKey, grams);
        });
        return next;
      });
      committedKettleVolumeRef.current[blockKey] = parsed;
      await writeSheet(key, writes);
      return;
    }

    // Keep the fermentation starting-Plato cell numeric and in sync with the
    // same calculation shown in the app. Never write a formula string.
    if (key === "endBoilPlato" || key === "endBoilVolume") {
      let projected = setBrewingExecutionField(execution, currentBlock, key, value);
      const projectedStartingPlato = calculateWeightedStartingPlato(
        Array.from({ length: totalBlocks }, (_, index) => {
          const blockFields = projected.blocks[String(index + 1)]?.fields || {};
          return {
            endBoilPlato: num(blockFields.endBoilPlato || ""),
            endBoilVolumeLiters: num(blockFields.endBoilVolume || ""),
          };
        }),
      );
      if (projectedStartingPlato.value !== null) {
        writes.push({
          range: `'גיליון1'!D${mappedFermentationRow()}`,
          value: Number(projectedStartingPlato.value.toFixed(2)),
          semanticField: "fermentation.startingPlato",
        });
      }
    }

    await commit(key, value, writes);
  }

  async function commitBoilAcid(value: string) {
    if (!(await approveNumericValue("boilAcid85", value))) return;
    await commit("boilAcid85", value, [
      {
        range: `'גיליון1'!A${acidSheetRow("boil", 29)}`,
        value: num(value) ?? value,
      },
    ]);
  }

  async function commitBoilStart(raw: string) {
    const value = normalizeUserTime(raw);
    if (value === null) {
      restoreCommittedField("boil.start");
      setValidationNotice({
        kind: "error",
        text: "יש להזין שעה בפורמט 24 שעות, למשל 10:35.",
      });
      return;
    }

    if (
      rejectTimelineTime("boil.start", value, {
        ignoreNext: true,
      })
    ) {
      return;
    }

    const nextExecution = setBrewingExecutionField(
      latestExecutionRef.current, currentBlock, "boil.start", value,
    );
    setExecution(nextExecution);
    publishRecordedProgress(nextExecution);
    await writeSheet("boil.start", [{ range: stageCell(28, "E"), value }]);
  }

  function boilClockCell(key: string): string {
    if (key === "endBoilTime" || key === "wp.start") return stageCell(38, "E");
    if (key === "wp.end") return stageCell(38, "F");
    if (key === "outToFermentor.start") return stageCell(40, "E");
    const index = Number(/^hop(\d+)\.start$/.exec(key)?.[1]);
    if (!Number.isInteger(index) || index < 1 || index > 5) throw new Error("Unknown hop clock " + key);
    // Hop rows 4/5 must use their own semantic label, not WP's offset.
    if (index >= 4) {
      const row = Number(fields[`__sheetRow.stage.hop${index}`]);
      const fermentationRow = Number(fields["__sheetRow.fermentation"]) || fermentationStartingRow(run.tankType);
      if (Number.isSafeInteger(row) && row > 0 && row < fermentationRow) return `'גיליון1'!E${row}`;
      if (index === 5 && run.sheetId) throw new Error("חסר מיפוי שורת כשות 5");
    }
    return stageCell(28 + index * 2, "E");
  }

  function applyBoilClockPlan(
    key: string, value: string, changes: Array<{ key: string; value: string }>,
    manualAliases: string[] = [],
  ) {
    let nextExecution = latestExecutionRef.current;
    const writes = new Map<string, string>();
    for (const manual of [key, ...manualAliases]) {
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, manual, value);
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, autoBoilKey(manual), "manual");
      writes.set(boilClockCell(manual), value);
    }
    for (const change of changes) {
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, change.key, change.value);
      nextExecution = setBrewingExecutionField(nextExecution, currentBlock, autoBoilKey(change.key), change.value);
      writes.set(boilClockCell(change.key), change.value);
    }
    setExecution(nextExecution);
    publishRecordedProgress(nextExecution);
    writeSheet(key, Array.from(writes, ([range, value]) => ({ range, value })));
  }

  async function commitBoilEvent(
    key: string,
    _rowOffset: number,
    raw: string,
  ) {
    const value = normalizeUserTime(raw);
    if (value === null) {
      restoreCommittedField(key);
      setValidationNotice({
        kind: "error",
        text: "יש להזין שעה בפורמט 24 שעות.",
      });
      return;
    }
    if (rejectTimelineTime(key, value)) return;

    const latestFields = latestExecutionRef.current.blocks[String(currentBlock)]?.fields || fields;
    const changes = key === "hop1.start"
      ? planHopSchedule(latestFields, value, boilHops.map(hop => Number(hop.boilMinutes ?? 0)))
      : [];
    applyBoilClockPlan(key, value, changes);
  }

  function hopDose(
    hop: BrewRecipe["hops"][number],
    kettleVolumeOverride?: number | null,
  ): { grams: number | null; gramsPerLiter: number | null; alpha: number | null } {
    const kettleVolume =
      kettleVolumeOverride === undefined
        ? num(fields.kettleVolume || "")
        : kettleVolumeOverride;
    const ingredient = ingredientLibrary.find(
      (item) => item.id === hop.ingredientId,
    );
    const lot = ingredient ? selectedMaterialLot(ingredient) : undefined;
    const hopIndex = boilHops.findIndex((item) => item.id === hop.id);
    const alphaOverride =
      hopIndex >= 0
        ? num(fields[`hop${hopIndex + 1}.alphaOverride`] || "")
        : null;
    const alpha =
      alphaOverride !== null
        ? alphaOverride
        : lot?.alpha !== undefined && Number.isFinite(Number(lot.alpha))
          ? Number(lot.alpha)
          : null;

    let gramsPerLiter = Number(hop.gramsPerLiter);
    if (!Number.isFinite(gramsPerLiter) || gramsPerLiter < 0) {
      gramsPerLiter = 0;
    }

    if (
      hop.purpose === "bitterness" &&
      alpha !== null &&
      alpha > 0 &&
      Number.isFinite(Number(hop.aa)) &&
      Number(hop.aa) > 0
    ) {
      gramsPerLiter =
        (gramsPerLiter * Number(hop.aa)) / alpha;
    }

    return {
      grams:
        kettleVolume === null ? null : gramsPerLiter * kettleVolume,
      gramsPerLiter,
      alpha,
    };
  }

  async function commitHopAmount(index: number, value: string) {
    const key = `hop${index + 1}.amountGrams`;
    if (!(await approveNumericValue(key, value))) return;

    const parsed = num(value);
    const rounded =
      parsed === null ? "" : String(roundToFive(parsed));

    await commit(key, rounded, [
      {
        range: `'גיליון1'!A${rawHopSheetRow(index)}`,
        value: rounded === "" ? "" : Number(rounded),
      },
    ]);
  }

  async function commitHopAlpha(index: number, value: string) {
    const key = `hop${index + 1}.alphaOverride`;
    const parsed = num(value);

    if (value.trim() && (parsed === null || parsed < 1 || parsed > 25)) {
      restoreCommittedField(key);
      setValidationNotice({
        kind: "error",
        text: `Alpha ${value}% אינו סביר לכשות (1–25%). הנתון לא נשמר.`,
      });
      return;
    }

    let nextExecution = setBrewingExecutionField(
      execution,
      currentBlock,
      key,
      value,
    );
    const writes: Array<{
      range: string;
      value: string | number | boolean | null;
    }> = [
      {
        range: `'גיליון1'!B${rawHopSheetRow(index)}`,
        value: parsed ?? "",
      },
    ];

    const hop = boilHops[index];
    const kettleVolume = num(fields.kettleVolume || "");
    if (
      hop?.purpose === "bitterness" &&
      parsed !== null &&
      parsed > 0 &&
      kettleVolume !== null &&
      Number.isFinite(Number(hop.aa)) &&
      Number(hop.aa) > 0
    ) {
      const gramsPerLiter =
        (Number(hop.gramsPerLiter || 0) * Number(hop.aa)) / parsed;
      const grams = roundToFive(gramsPerLiter * kettleVolume);
      const amountKey = `hop${index + 1}.amountGrams`;

      nextExecution = setBrewingExecutionField(
        nextExecution,
        currentBlock,
        amountKey,
        String(grams),
      );
      writes.push({
        range: `'גיליון1'!A${rawHopSheetRow(index)}`,
        value: grams,
      });
    }

    setExecution(nextExecution);
    await writeSheet(key, writes);
  }

  async function commitEndBoil(raw: string) {
    const value = normalizeUserTime(raw);
    if (value === null) {
      restoreCommittedField("endBoilTime");
      setValidationNotice({
        kind: "error",
        text: "יש להזין שעה בפורמט 24 שעות.",
      });
      return;
    }

    if (
      rejectTimelineTime("endBoilTime", value)
    ) {
      return;
    }

    const latestFields = latestExecutionRef.current.blocks[String(currentBlock)]?.fields || fields;
    applyBoilClockPlan("endBoilTime", value, planBoilTransferTimes(latestFields, value), ["wp.start"]);
  }

  async function commitYeastPitch(raw: string) {
    const value = normalizeUserTime(raw);
    if (value === null) {
      restoreCommittedField("yeastPitchTime");
      setValidationNotice({
        kind: "error",
        text: "יש להזין שעה בפורמט 24 שעות.",
      });
      return;
    }
    if (rejectTimelineTime("yeastPitchTime", value)) return;

    await commit("yeastPitchTime", value, [
      {
        range: `'גיליון1'!G${mappedFermentationRow()}`,
        value,
        semanticField: "fermentation.yeastPitchTime",
      },
    ]);
  }

  async function applyBoilRecommendation() {
    if (boilRecommendation === null) return;
    const value = String(roundToFive(boilRecommendation));

    // Applying the lautering boil-volume calculator is an explicit request to
    // use this value as the kettle volume. Commit it through the same path as
    // the boil-step input and force all recipe hop doses to be recalculated
    // from the newly calculated volume. Avoid setLocal()+commitSugar() here:
    // those back-to-back state writes can race and leave the boil view on the
    // previous execution snapshot.
    await commitSugar("kettleVolume", value, 38, "C", {
      skipHopPrompt: true,
      forceHopRecalc: true,
    });
    setBoilCalcOpen(false);
  }

  function isSheetBackedExecutionKey(key: string): boolean {
    return (
      key === "brewDate" ||
      key === "yeastPitchTime" ||
      key === "hltWaterAmount" ||
      key === "hltWaterTemp" ||
      key === "lauterWaterAmount" ||
      key === "lauterWaterTemp" ||
      key === "mashVolume" ||
      key === "mashPh" ||
      key === "mashAcid85" ||
      key === "boilAcid85" ||
      key === "outToBoilPh" ||
      key === "boilPh" ||
      key === "outToFermentorPh" ||
      key === "frPlato" ||
      key === "lrPlato" ||
      key === "kettlePlato" ||
      key === "kettleVolume" ||
      key === "endBoilPlato" ||
      key === "endBoilVolume" ||
      key === "fermentorSamplePlato" ||
      key === "cumulativeTankVolume" ||
      key === "endBoilTime" ||
      key === "generalNote" ||
      key === "materialsConfirmed" ||
      key.startsWith("materialLot.") ||
      key.startsWith("sheetMaterial.") ||
      key.startsWith("sheetRawMaterial.") ||
      /^rinse[1-7]\.(time|amount|temp|kettle|grant)$/.test(key) ||
      /^hop[1-4]\.(amountGrams|alphaOverride)$/.test(key) ||
      /^(mashIn|rest1|heat1|rest2|heat2|rest3|heat3|transferLt|restLt|circulation|outToBoil|endTransfer|boil|hop1|hop2|hop3|hop4|hop5|wp|outToFermentor)\.(start|end|temp|note)$/.test(
        key,
      )
    );
  }





  function positionAtLiveBrew(nextExecution: BrewExecution): BrewExecution {
    // Prefer credible live progress; fall back to timestamps actually recorded
    // in the Sheet. Never trust the last screen someone opened for inspection.
    const position = recordedBrewPosition(
      Number(run.action) === 0 ? run.brewProgress : null,
      nextExecution.blocks,
      totalBlocks,
    );
    setActiveStepState(position.stepIndex);
    return { ...nextExecution, activeBlockIndex: position.blockIndex, activeStepIndex: position.stepIndex };
  }

  async function syncFromSheet(
    positionAfterPull = false,
    options: { silent?: boolean } = {},
  ) {
    if (!run.sheetId) return false;

    const silent = Boolean(options.silent);
    if (!silent) {
      setPulling(true);
      setMessage("");
    }

    try {
      let nextExecution = latestExecutionRef.current;
      const remoteAtReadStart = remoteBaselineRef.current;

      // A pull is authoritative for Sheet-backed fields. Drop any cached
      // expectedValue snapshot first so the full read below becomes the new
      // conflict baseline, including cells edited directly in Google Sheets.
      resetBrewSheetBaseline(run.sheetId);
      const readStartedAt = Date.now();
      const fullSheetRows = await readBrewSheetRange(
        run.sheetId,
        "'גיליון1'!A1:H220",
      );
      if (!formMountedRef.current) return false;
      const discoveredBlocks = discoverSheetBlocks(fullSheetRows, totalBlocks);

      // Semantic row addresses are not process values. Even if a brewer
      // edits a field (or Firestore receives a newer A/B block) while this
      // startup read is in flight, salvaging ONLY exact row coordinates is
      // safe. The old early return discarded the entire map, leaving 1610's
      // material approval and following stage inputs unable to write.
      if (discoveredBlocks.length === totalBlocks) {
        const mappedByBlock: Record<string, Record<string, string>> = {};
        let validated = true;
        for (let index = 1; index <= totalBlocks; index += 1) {
          const discovered = discoveredBlocks[index - 1];
          const expectedBrew = `${run.batchNumber}${String.fromCharCode(64 + index)}`;
          const headerValues = fullSheetRows[discovered.headerRow - 1] || [];
          if (!headerValues.some((value) =>
            String(value ?? "").replace(/\s+/g, "").toUpperCase() === expectedBrew.toUpperCase()
          )) {
            validated = false;
            break;
          }
          const pulled = fieldsFromSheetRows(
            fullSheetRows.slice(discovered.headerRow - 1, discovered.endRow),
            recipe.lautering.usesGrant,
            recipe,
            ingredientLibrary,
            discovered.baseRow - discovered.headerRow,
            discovered.headerRow,
          );
          if (!pulled["__sheetRow.stage.mashIn"]) {
            validated = false;
            break;
          }
          mappedByBlock[String(index)] = Object.fromEntries(
            Object.entries(pulled).filter(([field]) => field.startsWith("__sheetRow.")),
          );
        }
        if (validated) {
          setExecution((previous) => {
            const blocks = { ...previous.blocks };
            let changed = false;
            for (const [blockId, metadata] of Object.entries(mappedByBlock)) {
              const oldBlock = blocks[blockId] || { fields: {} };
              const nextFields = { ...oldBlock.fields, ...metadata };
              if (Object.entries(metadata).some(([field, value]) => oldBlock.fields[field] !== value)) {
                blocks[blockId] = { ...oldBlock, fields: nextFields };
                changed = true;
              }
            }
            return changed ? { ...previous, blocks } : previous;
          });
        }
      }

      // If process values changed mid-read, abandon the stale *values*,
      // but retain safely rediscovered addresses from the same live Sheet.
      if (latestLocalEditAt.current > readStartedAt ||
          remoteBaselineRef.current !== remoteAtReadStart ||
          pendingSheetWrites.current.size > 0) {
        return false;
      }
      const fermentationIndex = fullSheetRows.findIndex((row) =>
        /^יום בישול/i.test(String(row[0] ?? "").trim()) &&
        /שעת הוספת שמרים/i.test(String(row[4] ?? "").trim()),
      );

      const startupConflicts: SyncMismatch[] = [];
      for (let index = 1; index <= totalBlocks; index += 1) {
        const discovered = discoveredBlocks[index - 1];
        if (!discovered) {
          throw new Error(`לא זוהתה כותרת סמנטית לבישול ${index}. השחזור נעצר כדי למנוע שיוך נתונים שגוי.`);
        }
        const headerRow = discovered.headerRow;
        const baseRowForSheet = discovered.baseRow;
        const endRow = discovered.endRow;
        const rows = fullSheetRows.slice(headerRow - 1, endRow);
        const pulled = fieldsFromSheetRows(
          rows,
          recipe.lautering.usesGrant,
          recipe,
          ingredientLibrary,
          baseRowForSheet - headerRow,
          headerRow,
        );

        if (fermentationIndex >= 0) {
          pulled["__sheetRow.fermentation"] = String(fermentationIndex + 1);
        }
        if (index === 1) {
          const yeastTime = fermentationYeastTimeFromFullSheet(fullSheetRows);
          if (yeastTime) pulled.yeastPitchTime = yeastTime;
        }

        const existing =
          nextExecution.blocks[String(index)]?.fields || {};
        const localOnlyFields = Object.fromEntries(
          Object.entries(existing).filter(
            ([key]) => !isSheetBackedExecutionKey(key),
          ),
        );

        // A silent startup read is recovery only, never a broad overwrite of
        // acknowledged Firestore data. Explicit pulls can still use the Sheet
        // as an authoritative source when the brewer chooses to reconcile.
        const startup = reconcileBrewStartupFields(existing, pulled);
        const mappingDiscoveryOnly = positionAfterPull && silent;
        if (mappingDiscoveryOnly) {
          startupConflicts.push(
            ...startup.conflicts
              .filter(({ key }) => isSheetBackedExecutionKey(key) &&
                !key.startsWith("sheetRawMaterial.") && !key.startsWith("sheetMaterial."))
              .map(({ key, appValue, sheetValue }) => ({
                blockIndex: index,
                key,
                label: key,
                appValue,
                sheetValue,
              })),
          );
        }

        const preservedMaterialFields = Object.fromEntries(
          Object.entries(existing).filter(([key, value]) => {
            if (!String(value || "").trim()) return false;
            return key === "materialsConfirmed" ||
              (key.startsWith("materialLot.") && !pulled[key]);
          }),
        );
        nextExecution = replaceBrewingExecutionBlockFields(
          nextExecution,
          index,
          mappingDiscoveryOnly
            ? startup.fields
            : { ...existing, ...localOnlyFields, ...preservedMaterialFields, ...pulled },
        );
      }

      if (positionAfterPull) {
        nextExecution = positionAtLiveBrew(nextExecution);
      }

      setExecution(nextExecution);
      setLastPullAt(new Date());
      setSyncMismatches(startupConflicts);
      setSyncError("");
      setInitialSheetReconciled(true);
      // Persist reconciliation explicitly; do not rely on a later render/effect.
      await saveBrewingExecutionToFirestore(nextExecution);
      // The Sheet is already in memory from this recovery read. Heal a stale
      // dashboard progress stage without any additional Sheet/Firestore reads;
      // publishRecordedProgress deduplicates an unchanged live snapshot.
      if (Number(run.action) === 0) publishRecordedProgress(nextExecution);
      if (!silent) {
        setMessage("✓ הנתונים נמשכו עכשיו מה-Sheet אל האפליקציה.");
      }
      return true;
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : "סנכרון הנתונים מה-Sheet נכשל.";
      if (!silent) {
        setSyncError(detail);
        setMessage(detail);
      } else {
        console.warn("Background Sheet reconciliation failed", error);
      }
      return false;
    } finally {
      if (!silent) setPulling(false);
    }
  }

  function applySheetEditDelta(current: BrewExecution): BrewExecution | null {
    const range = String(run.brewSheetEditRange || "").replace(/^[^!]+!/, "").replace(/\$/g, "");
    const match = /^([A-H])(\d+)$/.exec(range);
    if (!match) return null;

    const column = match[1];
    const row = Number(match[2]);
    const rawValue = String(run.brewSheetEditValue ?? "");
    let next = current;

    for (let index = 1; index <= totalBlocks; index += 1) {
      const fields = next.blocks[String(index)]?.fields || {};
      const set = (key: string, value: string) => {
        next = setBrewingExecutionField(next, index, key, value);
      };

      for (let rinse = 1; rinse <= 7; rinse += 1) {
        if (Number(fields[`__sheetRow.rinse.${rinse}`] || 0) !== row) continue;
        if (column === "E") set(`rinse${rinse}.time`, normalizedTime(rawValue) || "");
        else if (column === "F") set(`rinse${rinse}.amount`, numericText(rawValue));
        else if (column === "G") set(`rinse${rinse}.temp`, numericText(rawValue));
        else if (column === "H") {
          const parts = rawValue.split("+").map((part) => numericText(part));
          set(`rinse${rinse}.kettle`, parts[0] || "");
          if (recipe.lautering.usesGrant) set(`rinse${rinse}.grant`, parts[1] || "");
        } else return null;
        return next;
      }

      for (const stage of TIMELINE_STAGES) {
        if (Number(fields[`__sheetRow.stage.${stage.key}`] || 0) !== row) continue;
        if (column === "E") set(`${stage.key}.start`, normalizedTime(rawValue) || "");
        else if (column === "F") set(`${stage.key}.end`, normalizedTime(rawValue) || "");
        else if (column === "G" && stage.showTemp) set(`${stage.key}.temp`, numericText(rawValue));
        else if (column === "H" &&
          (stage.key === "outToBoil" || stage.key === "outToFermentor")) {
          const ph = numericText(rawValue);
          if (ph && Number(ph) > 0 && Number(ph) <= 14) {
            set(stage.key === "outToBoil" ? "outToBoilPh" : "outToFermentorPh", ph);
          } else if (!rawValue.trim()) {
            set(stage.key === "outToBoil" ? "outToBoilPh" : "outToFermentorPh", "");
          } else return null;
        }
        else if (column === "H" && stage.showNote) set(`${stage.key}.note`, rawValue.trim());
        else return null;
        return next;
      }

      for (let hop = 1; hop <= 5; hop += 1) {
        if (Number(fields[`__sheetRow.rawHop.${hop}`] || 0) !== row) continue;
        if (column === "A") set(`hop${hop}.amountGrams`, numericText(rawValue));
        else if (column === "B") set(`hop${hop}.alphaOverride`, numericText(rawValue));
        else if (column === "C") set(`hop${hop}.label`, rawValue.trim());
        else return null;
        return next;
      }

      // Header date and mash metadata are Sheet-backed too. These cells do
      // not have dedicated process-row labels, so resolve them from the
      // semantic row metadata discovered during the full pull.
      if (Number(fields["__sheetRow.header"] || 0) === row && column === "H") {
        const iso = isoDateFromSheet(rawValue);
        if (!iso && rawValue.trim()) return null;
        set("brewDate", iso);
        return next;
      }

      const mashInRow = Number(fields["__sheetRow.stage.mashIn"] || 0);
      if (mashInRow === row && column === "H") {
        const volume = /נפח\s*מאש\s*([\d.,]+)/i.exec(rawValue);
        const ph = /pH\s*([\d.,]+)/i.exec(rawValue);
        if (volume) set("mashVolume", numericText(volume[1]));
        if (ph) set("mashPh", numericText(ph[1]));
        return next;
      }

      for (const water of [
        ["hlt", "hltWaterAmount", "hltWaterTemp"],
        ["mashIn", "lauterWaterAmount", "lauterWaterTemp"],
      ]) {
        if (Number(fields[`__sheetRow.water.${water[0]}`] || 0) !== row) continue;
        if (column === "B") set(water[1], numericText(rawValue));
        else if (column === "C") set(water[2], numericText(rawValue));
        else return null;
        return next;
      }

      for (const key of ["frPlato", "lrPlato", "kettlePlato", "endBoilPlato", "fermentorSamplePlato"]) {
        if (Number(fields[`__sheetRow.sugar.${key}`] || 0) !== row) continue;
        if (column === "B") set(key, numericText(rawValue));
        else if (column === "C" && key === "kettlePlato") set("kettleVolume", numericText(rawValue));
        else if (column === "C" && key === "endBoilPlato") set("endBoilVolume", numericText(rawValue));
        else if (column === "C" && key === "fermentorSamplePlato") set("cumulativeTankVolume", numericText(rawValue));
        else return null;
        return next;
      }

      if (Number(fields["__sheetRow.acid.mash"] || 0) === row && column === "A") {
        set("mashAcid85", numericText(rawValue));
        return next;
      }
      if (Number(fields["__sheetRow.acid.boil"] || 0) === row && column === "A") {
        set("boilAcid85", numericText(rawValue));
        return next;
      }
    }

    return null;
  }

  useEffect(() => {
    if (!firestoreHydrated || !run.sheetId || run.source !== "production") return;

    const revision = Number(run.brewSheetEditRevision || 0);
    if (!revision) return;

    // Initial hydration below establishes the dynamic row map. If an edit
    // revision is already present when the form mounts, remember it; a newer
    // revision will then be consumed as a single-cell delta.
    if (lastHandledSheetEditRevision.current === null) {
      lastHandledSheetEditRevision.current = revision;
      if (initialProductionPullKey.current === run.batchNumber) {
        const firstDelta = applySheetEditDelta(execution);
        if (firstDelta) {
          setExecution(firstDelta);
          resetBrewSheetBaseline(run.sheetId);
          // Initial semantic Sheet pull persists the complete hydrated execution.
        }
      }
      return;
    }
    if (lastHandledSheetEditRevision.current === revision) return;

    lastHandledSheetEditRevision.current = revision;
    // Apply only the changed cell. Re-importing all blocks for a one-cell edit
    // was the source of unexpected jumps in previously entered lautering data.
    const baseline = loadBrewingExecution(run.batchNumber);
    const delta = applySheetEditDelta(baseline);
    if (delta) {
      // Reconcile only cells modified by this onEdit revision. Preserve any
      // unrelated (possibly still focused) input in the current React state.
      setExecution((previous) => mergeBrewSheetEditDelta(previous, baseline, delta));
      resetBrewSheetBaseline(run.sheetId);
      // The autosave effect persists only the guarded merged state, never a
      // delta based on potentially stale browser storage.
    } else {
      // Preserve the currently entered values if this template contains an
      // unknown/ambiguous cell. Never silently replace a whole block.
      console.warn("Brew Sheet edit could not be mapped safely", {
        batch: run.batchNumber,
        range: run.brewSheetEditRange,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firestoreHydrated, run.sheetId, run.source, run.brewSheetEditRevision]);

  useEffect(() => {
    if (!firestoreHydrated || initialProductionPullKey.current === run.batchNumber) {
      return;
    }
    if (!run.sheetId) {
      setInitialSheetReconciled(true);
      return;
    }

    initialProductionPullKey.current = run.batchNumber;
    // Reconcile on every fresh form mount, even when semantic row metadata
    // already exists. A previously mapped execution can still contain stale
    // values imported from legacy fixed offsets. Sheet-backed values are
    // authoritative; syncFromSheet preserves local-only confirmations and
    // aborts if an in-session edit occurs during the read.
    void syncFromSheet(true, { silent: true }).then((ok) => {
      if (!ok) {
        // An intentionally interrupted Sheet read must never disable all
        // Firestore autosaves for the rest of this form session.
        console.warn("Initial brew Sheet read interrupted; continuing with Firestore", run.batchNumber);
        setInitialSheetReconciled(true);
      }
    });
    // Live onEdit revision events are the synchronization trigger. A periodic
    // full pull races with local autosave and may replace freshly entered
    // values without any corresponding Sheet edit.
    // The maintenance service remains responsible for missed-edit recovery.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firestoreHydrated, run.batchNumber, run.sheetId]);

  async function selectBlock(index: number) {
    // Clicking B/C immediately after editing A must not restore an older
    // render snapshot over the date just committed by the blur handler.
    setExecution((previous) =>
      setBrewingExecutionActiveStep(setBrewingExecutionActiveBlock(previous, index), 0)
    );
    setActiveStepState(0);
    setMessage("");
  }

  function openHydrometer(field: HydrometerField) {
    // The modal can stay open while Firestore changes the selected block.
    // Pin the original destination instead of using currentBlock on Apply.
    setHydrometerTarget({ batchNumber: run.batchNumber, blockIndex: currentBlock, field });
  }

  function numericDraftValue(key: "lauterWaterTemp" | "frPlato"): string {
    return numericInputDrafts[`${currentBlock}:${key}`] ?? localValue(key);
  }

  function editNumericDraft(key: "lauterWaterTemp" | "frPlato", value: string) {
    latestLocalEditAt.current = Date.now();
    if (key === "lauterWaterTemp") {
      const commitKey = `${currentBlock}:${key}`;
      prepCommitVersionRef.current[commitKey] = (prepCommitVersionRef.current[commitKey] ?? 0) + 1;
    }
    setNumericInputDrafts((previous) => ({
      ...previous,
      [`${currentBlock}:${key}`]: value,
    }));
    // No setExecution / Firestore autosave while text is incomplete.
    setValidationNotice((previous) =>
      previous?.kind === "error" && previous.key === key ? null : previous
    );
  }

  function clearNumericDraft(blockIndex: number, key: "lauterWaterTemp" | "frPlato", value: string) {
    const id = `${blockIndex}:${key}`;
    setNumericInputDrafts((previous) => {
      if (previous[id] !== value) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  function setLocal(key: string, value: string) {
    const hardError = immediateHardNumericError(key, value);
    if (hardError) {
      setValidationNotice({
        kind: "error",
        key,
        text: `${hardError} הנתון לא יישמר.`,
      });
    } else {
      setValidationNotice((previous) =>
        previous?.kind === "error" && previous.key === key
          ? null
          : previous,
      );
    }

    const blockKey = String(currentBlock);
    latestLocalEditAt.current = Date.now();
    if (key === "hltWaterAmount" || key === "hltWaterTemp" ||
        key === "lauterWaterAmount" || key === "lauterWaterTemp") {
      const pendingKey = `${currentBlock}:${key}`;
      prepCommitVersionRef.current[pendingKey] = (prepCommitVersionRef.current[pendingKey] ?? 0) + 1;
    }
    // Editing text must not overwrite the last committed localStorage value:
    // validation can still restore that value on blur.
    setExecution((previous) => ({
      ...previous,
      updatedAt: new Date().toISOString(),
      blocks: {
        ...previous.blocks,
        [blockKey]: {
          fields: {
            ...(previous.blocks[blockKey]?.fields || {}),
            [key]: value,
          },
        },
      },
    }));
  }

  function restoreCommittedField(key: string) {
    const committed = loadBrewingExecution(run.batchNumber);
    const value =
      committed.blocks[String(currentBlock)]?.fields?.[key] || "";
    const blockKey = String(currentBlock);

    setExecution((previous) => ({
      ...previous,
      blocks: {
        ...previous.blocks,
        [blockKey]: {
          fields: {
            ...(previous.blocks[blockKey]?.fields || {}),
            [key]: value,
          },
        },
      },
    }));
  }

  function rememberBoilClockBeforeEdit(key: string) {
    stageTimeBeforeEditRef.current[`${currentBlock}:${key}`] = localValue(key);
  }

  function changedBoilClockOnBlur(key: string, raw: string): boolean {
    const editKey = `${currentBlock}:${key}`;
    const before = stageTimeBeforeEditRef.current[editKey];
    delete stageTimeBeforeEditRef.current[editKey];
    return before === undefined || normalizeUserTime(raw) !== normalizeUserTime(before);
  }

  async function commitTypedStageTime(
    stage: StageDef,
    field: "start" | "end",
    raw: string,
  ) {
    if ((stage.key === "wp" || (stage.key === "outToFermentor" && field === "start")) &&
        !changedBoilClockOnBlur(`${stage.key}.${field}`, raw)) return;
    const normalized = normalizeUserTime(correctTypedClock(`${stage.key}.${field}`, raw));
    if (normalized === null) {
      restoreCommittedField(`${stage.key}.${field}`);
      setValidationNotice({
        kind: "error",
        text: "יש להזין שעה בפורמט 24 שעות, למשל 08:22 או 1845.",
      });
      return;
    }

    setMessage("");
    setLocal(`${stage.key}.${field}`, normalized);
    if (field === "start") {
      await commitStageStart(stage, normalized);
    } else {
      await commitStage(stage, "end", normalized);
    }
  }

  async function openAcidHistory(mode: "mash" | "boil", forceRefresh = false) {
    setAcidHistoryMode(mode);
    setAcidHistoryLoading(true);
    setAcidHistoryError("");
    try {
      const currentBrewLetter = String.fromCharCode(
        64 + Math.max(1, Math.min(3, execution.activeBlockIndex || 1)),
      ) as "A" | "B" | "C";
      const rows = await loadMashAcidHistoryPreview(
        run.style,
        run.batchNumber,
        currentBrewLetter,
        forceRefresh,
      );
      setAcidHistory(rows);
    } catch (error) {
      setAcidHistoryError(
        error instanceof Error
          ? error.message
          : "טעינת היסטוריית החומצה נכשלה.",
      );
    } finally {
      setAcidHistoryLoading(false);
    }
  }

  const [lauterClockTick, setLauterClockTick] = useState(0);
  useEffect(() => {
    if (currentStep.id !== "lautering" || localValue("endTransfer.start") || !localValue("outToBoil.start")) return;
    const timer = window.setInterval(() => setLauterClockTick((value) => value + 1), 30000);
    return () => window.clearInterval(timer);
  }, [currentStep.id, currentBlock, fields["endTransfer.start"], fields["outToBoil.start"]]);

  function liveLauterDurationText(): string {
    void lauterClockTick;
    if (localValue("endTransfer.start")) return "";
    const start = localValue("outToBoil.start");
    if (!start) return "";
    const minutes = forwardMinutes(start, hhmmNow());
    if (minutes === null || minutes > 8 * 60) return "";
    return `זמן מתחילת לאוטר: ${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  }

  function transferDurationText(): string {
    const start = localValue("outToBoil.start");
    const end = localValue("endTransfer.start");
    if (!start || !end) return "";

    const minutes = forwardMinutes(start, end);
    if (minutes === null || minutes > 8 * 60) return "";
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    return `מהוצאה לבישול עד סוף העברה: ${String(hours).padStart(2, "0")}:${String(remainingMinutes).padStart(2, "0")}`;
  }

  function renderStageRows(stages: StageDef[]) {
    return (
      <div className="brew-stage-list">
        {stages
          .filter((stage) => {
            if (stage.key !== "rest3" && stage.key !== "heat3") return true;
            return recipe.mash.steps.some(
              (step) => step.id === stage.targetRecipeStepId,
            );
          })
          .map((stage) => {
          const target = stage.targetRecipeStepId
            ? recipe.mash.steps.find(
                (step) => step.id === stage.targetRecipeStepId,
              )
            : undefined;
          const duration = knownDuration(stage);
          const showEnd = stage.showEnd !== false;

          return (
            <div
              className={[
                "brew-stage-row",
                !showEnd ? "brew-stage-row-no-end" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              key={stage.key}
            >
              <div className="brew-stage-label">
                <strong>{stage.label}</strong>
                {target && (
                  <small dir="rtl">
                    יעד <bdi dir="ltr">{target.targetTemp}°C</bdi>
                    {duration && <> · <bdi dir="ltr">{duration} דק׳</bdi></>}
                  </small>
                )}
                {!target && duration && (
                  <small>{duration} דק׳</small>
                )}
                {stage.key === "endTransfer" && transferDurationText() && (
                  <small className="brew-stage-duration">
                    {transferDurationText()}
                  </small>
                )}
              </div>

              <label className="brew-stage-start">
                {stage.startLabel || "התחלה"}
                <div className="brew-time-input">
                  <input
                    type="text"
                    inputMode="tel"
                    dir="ltr"
                    placeholder="HH:MM"
                    required
                    className={
                      isCurrentStepReviewed() && !hasField(`${stage.key}.start`)
                        ? "brew-input-missing"
                        : ""
                    }
                    value={localValue(`${stage.key}.start`)}
                    onFocus={() => {
                      stageTimeBeforeEditRef.current[`${currentBlock}:${stage.key}.start`] = localValue(`${stage.key}.start`);
                    }}
                    onChange={(e) =>
                      setLocal(`${stage.key}.start`, formatTimeWhileTyping(e.target.value))
                    }
                    onBlur={(e) =>
                      void commitTypedStageTime(
                        stage,
                        "start",
                        e.target.value,
                      )
                    }
                  />
                  <button
                    type="button"
                    onClick={() => void setNow(stage, "start")}
                  >
                    עכשיו
                  </button>
                </div>
              </label>

              {showEnd && (
                <label className="brew-stage-end">
                  סיום
                  <div className="brew-time-input">
                    <input
                      type="text"
                      inputMode="tel"
                      dir="ltr"
                      placeholder="HH:MM"
                      required
                      className={
                        isCurrentStepReviewed() && !hasField(`${stage.key}.end`)
                          ? "brew-input-missing"
                          : ""
                      }
                      value={localValue(`${stage.key}.end`)}
                      onFocus={() => {
                        stageTimeBeforeEditRef.current[`${currentBlock}:${stage.key}.end`] = localValue(`${stage.key}.end`);
                      }}
                      onChange={(e) =>
                        setLocal(`${stage.key}.end`, formatTimeWhileTyping(e.target.value))
                      }
                      onBlur={(e) =>
                        void commitTypedStageTime(
                          stage,
                          "end",
                          e.target.value,
                        )
                      }
                    />
                    <button
                      type="button"
                      onClick={() => void setNow(stage, "end")}
                    >
                      עכשיו
                    </button>
                  </div>
                </label>
              )}

              {stage.showTemp && (
                <label className="brew-stage-temp">
                  טמפ׳
                  <input
                    type="number"
                    step="0.1"
                    required
                    className={
                      isDisplayedRequiredFieldMissing(
                        `${stage.key}.temp`,
                        stage.key === "transferLt" ? "77.5" : "",
                      )
                        ? "brew-input-missing"
                        : ""
                    }
                    value={displayedFieldValue(
                      `${stage.key}.temp`,
                      stage.key === "transferLt" ? "77.5" : "",
                    )}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) =>
                      setLocal(`${stage.key}.temp`, e.target.value)
                    }
                    onBlur={(e) =>
                      void commitStage(stage, "temp", e.target.value)
                    }
                  />
                </label>
              )}

              {stage.key === "outToBoil" && (
                <label className="brew-stage-ph">
                  pH
                  <input
                    type="number"
                    step="0.01"
                    required
                    value={localValue("outToBoilPh")}
                    onChange={(e) =>
                      setLocal("outToBoilPh", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitPh(
                        "outToBoilPh",
                        e.target.value,
                        stageCell(15, "H"),
                      )
                    }
                  />
                </label>
              )}

              {stage.showNote && (
                <label className="brew-stage-note">
                  הערה
                  <input
                    value={localValue(`${stage.key}.note`)}
                    onChange={(e) =>
                      setLocal(`${stage.key}.note`, e.target.value)
                    }
                    onBlur={(e) =>
                      void commitStageNote(stage, e.target.value)
                    }
                  />
                </label>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <section className="brew-stepper" style={{ position: "relative" }}>
      {closingBrewForm && (
        <div className="brew-firestore-loading-overlay" aria-live="polite" aria-busy="true"
          style={{ position: "absolute", inset: 0, zIndex: 60, display: "flex",
            alignItems: "center", justifyContent: "center", minHeight: "60vh",
            background: "rgba(255,255,255,0.87)", borderRadius: "inherit" }}>
          <BeerLoader size="spinner" message="משלים שמירת נתוני הבישול ל־Sheet ול־Firestore…" />
        </div>
      )}
      {!firestoreHydrated && (
        <div
          className="brew-firestore-loading-overlay"
          aria-live="polite"
          aria-busy="true"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 50,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "60vh",
            background: "rgba(255, 255, 255, 0.86)",
            backdropFilter: "blur(2px)",
            borderRadius: "inherit",
          }}
        >
          <BeerLoader size="spinner" message="טוען את נתוני הבישול…" />
        </div>
      )}
      <div className="brew-stepper-head">
        <div>
          <button
            type="button"
            className="brew-back-button brew-button-secondary"
            disabled={savingMaterialsBlock !== null || closingBrewForm ||
              !firestoreHydrated || !initialSheetReconciled}
            onClick={() => void closeBrewSafely()}
          >
            חזרה לאצוות
          </button>
          <h2>
            אצווה {run.batchNumber} · {run.style} · מיכל {run.tankNumber}
          </h2>
          <div className="brew-sync-line">
            <span>
              בישול {currentBlock}/{totalBlocks} · מתכון v{recipe.version}
            </span>
            {syncing ? (
              <BeerLoader size="spinner" message="שומר ל-Sheet…" />
            ) : pulling ? (
              <BeerLoader size="spinner" message="קורא מה-Sheet…" />
            ) : (
              <div className="brew-sync-directions">
                <span>
                  כתיבה ל-Sheet: {syncTimeLabel(lastPushAt)}
                </span>
                <span>
                  קריאה מה-Sheet: {syncTimeLabel(lastPullAt)}
                </span>

              </div>
            )}
          </div>
        </div>


      </div>

      {syncError && (
        <div className="brewing-message brewing-message-error">
          סנכרון ל-Sheet נכשל: {syncError}
        </div>
      )}
      {materialsSaveError && (
        <div className="brewing-message brewing-message-error" role="alert">
          {materialsSaveError}
        </div>
      )}
      {exitSaveError && (
        <div className="brewing-message brewing-message-error" role="alert">
          {exitSaveError}
        </div>
      )}
      {message && <div className="brewing-message">{message}</div>}

      {visibleSyncMismatches.length > 0 && (
        <details className="brew-sync-diff" open>
          <summary>
            פירוט {visibleSyncMismatches.length} הפערים
          </summary>
          <div className="brew-sync-diff-scroll">
            <table>
              <thead>
                <tr>
                  <th>בישול</th>
                  <th>שדה</th>
                  <th>באפליקציה</th>
                  <th>ב-Sheet</th>
                </tr>
              </thead>
              <tbody>
                {visibleSyncMismatches.map((item) => (
                  <tr key={`${item.blockIndex}-${item.key}`}>
                    <td>{(["A", "B", "C"] as const)[item.blockIndex - 1]}</td>
                    <td>{item.label}</td>
                    <td>{item.appValue}</td>
                    <td>{item.sheetValue}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <div className="brew-block-tabs">
        {Array.from({ length: totalBlocks }, (_, index) => index + 1).map(
          (index) => {
            const missing = blockMissingCount(index);
            const complete = missing === 0;
            const reviewedMissing =
              !complete && blockHasReviewedMissing(index);
            return (
              <button
                type="button"
                key={index}
                className={[
                  currentBlock === index ? "active" : "",
                  complete ? "complete" : reviewedMissing ? "warning" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={
                  complete
                    ? `בישול ${(["A", "B", "C"] as const)[index - 1]} הושלם`
                    : reviewedMissing
                      ? `חסרים ${missing} נתונים בבישול ${(["A", "B", "C"] as const)[index - 1]}`
                      : `בישול ${(["A", "B", "C"] as const)[index - 1]} טרם נבדק`
                }
                onClick={() => {
                  // Looking at another brew does not imply its earlier stages
                  // were completed or reviewed.
                  void selectBlock(index);
                }}
              >
                <span>בישול {(["A", "B", "C"] as const)[index - 1]}</span>
                <em>
                  {complete ? "✓" : reviewedMissing ? `⚠ ${missing}` : ""}
                </em>
              </button>
            );
          },
        )}
      </div>

      <nav className="brew-step-progress" aria-label="שלבי טופס הבישול">
        {visibleSteps.map((step, index) => {
          const complete = isStepComplete(step.id);
          const missing = stepMissingCount(step.id);
          const reviewed = isStepReviewedForBlock(currentBlock, step.id);
          const reviewedMissing = reviewed && !complete;

          return (
            <button
              type="button"
              key={step.id}
              className={[
                index === activeStep ? "active" : "",
                complete ? "complete" : reviewedMissing ? "warning" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              title={
                complete
                  ? `${step.label}: הושלם`
                  : reviewedMissing
                    ? `${step.label}: חסרים ${missing} נתונים`
                    : `${step.label}: טרם נבדק`
              }
              onClick={() => {
                // Inspecting a future step must not validate intervening stages.
                setActiveStep(index);
              }}
            >
              <span className="brew-step-marker" aria-hidden="true">
                <b>{index + 1}</b>
                <em>{complete ? "✓" : reviewedMissing ? "⚠" : ""}</em>
              </span>
              <strong>{step.label}</strong>
            </button>
          );
        })}
      </nav>

      <section
        className={[
          "brew-step-panel",
          isCurrentStepReviewed() && !isStepComplete(currentStep.id)
            ? "brew-show-missing"
            : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div className="brew-step-panel-head">
          <div>
            <span>
              שלב {activeStep + 1} מתוך {visibleSteps.length}
            </span>
            <h3>{currentStep.label}</h3>
          </div>
        </div>

        {validationNotice && (
          <div
            className={`brew-validation-notice ${validationNotice.kind}`}
            role="alert"
          >
            <span>{validationNotice.kind === "error" ? "⛔" : "⚠️"}</span>
            <strong>{validationNotice.text}</strong>
            <button
              type="button"
              aria-label="סגור הודעת ולידציה"
              onClick={() => setValidationNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        {currentStep.id === "water" && (
          <div className="brew-prep-step">
            <article className="brew-prep-date-card">
              <div>
                <strong>תאריך בישול</strong>
                
              </div>
              <label>
                תאריך
                <input
                  type="text"
                  inputMode="tel"
                  dir="ltr"
                  placeholder="DD/MM/YY"
                  required
                  value={brewDateDrafts[currentBlock] ?? shortIsraeliDate(localValue("brewDate"))}
                  onChange={(e) => editBrewDate(e.target.value, currentBlock)}
                  onBlur={(e) => void commitBrewDate(e.currentTarget.value)}
                />
              </label>
            </article>

            <div className="brew-water-grid">
              <article className="brew-water-card">
                <div>
                  <strong>HLT</strong>
                  <small>מצב המים בתחילת הבישול</small>
                </div>
                <label>
                  כמות מים
                  <input
                    required
                    value={localValue("hltWaterAmount")}
                    onChange={(e) =>
                      setLocal("hltWaterAmount", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitWaterField(
                        "hltWaterAmount",
                        e.target.value,
                      )
                    }
                  />
                </label>
                <label>
                  טמפ׳ °C
                  <input
                    type="number"
                    step="0.1"
                    required
                    value={localValue("hltWaterTemp")}
                    onChange={(e) =>
                      setLocal("hltWaterTemp", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitWaterField(
                        "hltWaterTemp",
                        e.target.value,
                      )
                    }
                  />
                </label>
              </article>

              <article className="brew-water-card">
                <div>
                  <strong>MASH IN / מי מאש</strong>
                  <small>יעד לפי המתכון: {recipe.mash.waterLiters} ל׳</small>
                </div>
                <label>
                  כמות מים
                  <input
                    required
                    value={localValue("lauterWaterAmount")}
                    onChange={(e) =>
                      setLocal("lauterWaterAmount", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitWaterField(
                        "lauterWaterAmount",
                        e.target.value,
                      )
                    }
                  />
                </label>
                <label>
                  טמפ׳ °C
                  <input
                    type="number"
                    step="0.1"
                    required
                    value={numericDraftValue("lauterWaterTemp")}
                    onChange={(e) =>
                      editNumericDraft("lauterWaterTemp", e.target.value)
                    }
                    onBlur={(e) => {
                      const value = e.currentTarget.value;
                      const blockIndex = currentBlock;
                      void commitWaterField("lauterWaterTemp", value).finally(
                        () => clearNumericDraft(blockIndex, "lauterWaterTemp", value)
                      );
                    }}
                  />
                </label>
              </article>
            </div>

            <article
              className={[
                "brew-material-confirmation",
                isStepReviewedForBlock(currentBlock, "water") &&
                !hasField("materialsConfirmed")
                  ? "brew-required-missing"
                  : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <div className="brew-section-title">
                <div>
                  <h4>חומרי גלם</h4>
                  <span>
                    ברירת המחדל היא האצווה שמסומנת כעת בשימוש בספרייה.
                  </span>
                </div>
                <small>
                  אפשר להחליף lot לפני האישור.
                </small>
              </div>

              <div className="brew-material-list">
                {brewMaterials.length === 0 &&
                  sheetRawMaterials.length === 0 && (
                    <div className="brew-material-empty">
                      לא נמצאו חומרי גלם לא במתכון ולא ב-Sheet.
                    </div>
                  )}

                {brewMaterials.length === 0 &&
                  sheetRawMaterials.map((item) => (
                    <div
                      className="brew-material-row brew-material-row-readonly"
                      key={item.key}
                    >
                      <span>
                        <strong>{item.value}</strong>
                        <small>נקרא מה-Sheet</small>
                      </span>
                    </div>
                  ))}

                {brewMaterials.map((ingredient) => {
                  const selected = selectedMaterialLot(ingredient);
                  return (
                    <label
                      className="brew-material-row"
                      key={ingredient.id}
                    >
                      <span>
                        <strong>{ingredient.name}</strong>
                        <small>
                          {ingredient.category === "grain"
                            ? "לתת"
                            : ingredient.category === "hop"
                              ? "כשות"
                              : ingredient.category === "yeast"
                                ? "שמרים"
                                : "חומר גלם"}
                        </small>
                      </span>
                      <select
                        value={selected?.id || ""}
                        disabled={ingredient.lots.length === 0 || savingMaterialsBlock !== null}
                        onChange={(e) =>
                          selectMaterialLot(
                            ingredient.id,
                            e.target.value,
                          )
                        }
                      >
                        {ingredient.lots.length === 0 ? (
                          <option value="">
                            מופיע ב-Sheet · חסר בספרייה במכשיר
                          </option>
                        ) : (
                          ingredient.lots.map((lot) => (
                            <option key={lot.id} value={lot.id}>
                              {[
                                lot.lotNumber || "ללא מספר lot",
                                lot.supplier || "",
                                lot.alpha !== undefined
                                  ? "aa " + lot.alpha + "%"
                                  : "",
                                lot.status === "current"
                                  ? "בשימוש"
                                  : lot.status === "next"
                                    ? "ממתין לשימוש"
                                    : lot.status === "ended"
                                      ? "נגמר"
                                      : "",
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </option>
                          ))
                        )}
                      </select>
                    </label>
                  );
                })}
              </div>

              <div className="brew-material-confirm-actions">
                <button
                  type="button"
                  className={
                    hasField("materialsConfirmed")
                      ? "brew-button-secondary"
                      : "btn-primary"
                  }
                  onClick={() => void confirmMaterials()}
                  disabled={
                    savingMaterialsBlock !== null ||
                    brewMaterials.length === 0 ||
                    brewMaterials.some((ingredient) => ingredient.lots.length === 0)
                  }
                >
                  {savingMaterialsBlock === currentBlock
                    ? "שומר אישור חומרי גלם…"
                    : hasField("materialsConfirmed")
                      ? "✓ חומרי הגלם אושרו — אשר מחדש"
                      : "אשר אצוות חומרי גלם"}
                </button>
                
              </div>
            </article>
          </div>
        )}

        {currentStep.id === "mash" && (
          <>
            {currentBlock > 1 && (
              <div className="brew-step-context-bar">
                <span>
                  סיום הוצאה לתסיסה · בישול {["A", "B", "C"][currentBlock - 2]}
                </span>
                <strong>
                  {blockFields(currentBlock - 1)["outToFermentor.end"] || "—"}
                </strong>
              </div>
            )}

            {renderStageRows([MASH_STAGES[0]])}

            <div className="brew-mash-meta-row">
              <label>
                נפח מאש
                <input
                  type="number"
                  required
                  className={
                    isCurrentStepReviewed() && !hasField("mashVolume")
                      ? "brew-input-missing"
                      : ""
                  }
                  value={localValue("mashVolume")}
                  onChange={(e) =>
                    setLocal("mashVolume", e.target.value)
                  }
                  onBlur={(e) =>
                    void commitMashMeta("mashVolume", e.target.value)
                  }
                />
              </label>

              <label>
                pH מאש
                <input
                  type="number"
                  step="0.01"
                  required
                  className={
                    isCurrentStepReviewed() && !hasField("mashPh")
                      ? "brew-input-missing"
                      : ""
                  }
                  value={localValue("mashPh")}
                  onChange={(e) => setLocal("mashPh", e.target.value)}
                  onBlur={(e) =>
                    void commitMashMeta("mashPh", e.target.value)
                  }
                />
              </label>

              <div className="brew-acid-field">
                <label>
                  כמות H3PO4 85% (ML)
                  <input
                    type="number"
                    step="0.1"
                    required
                    className={
                      isCurrentStepReviewed() && !hasField("mashAcid85")
                        ? "brew-input-missing"
                        : ""
                    }
                    value={localValue("mashAcid85")}
                    onChange={(e) =>
                      setLocal("mashAcid85", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitMashAcid(e.target.value)
                    }
                  />
                </label>
                <button
                  type="button"
                  className="brew-button-secondary brew-acid-history-button"
                  onClick={() => void openAcidHistory("mash")}
                >
                  3 אצוות אחרונות
                </button>
              </div>
            </div>

            {renderStageRows(MASH_STAGES.slice(1))}
          </>
        )}

        {currentStep.id === "lautering" && (
          <>
            <div className="brew-step-context-bar">
              <span>חימום למאש אווט</span>
              <strong>
                {localValue("heat2.start") || "—"}–{localValue("heat2.end") || "—"}
              </strong>
              <small>
                יעד{" "}
                {recipe.mash.steps.find((step) => step.id === "mashOut")?.targetTemp ?? "—"}°C
              </small>
            </div>

            {renderStageRows(LAUTER_STAGES)}

            <div className="brew-lauter-reading-row">
              <label>
                F.R.
                <div className="brew-field-with-action">
                  <input
                  type="number"
                  step="0.01"
                  value={numericDraftValue("frPlato")}
                  onChange={(e) => editNumericDraft("frPlato", e.target.value)}
                  onBlur={(e) => {
                    const value = e.currentTarget.value;
                    const blockIndex = currentBlock;
                    void commitSugar("frPlato", value, 36, "B").finally(
                      () => clearNumericDraft(blockIndex, "frPlato", value)
                    );
                  }}
                />
                  <CalculatorIconButton label="תיקון טמפרטורה לפלאטו" onClick={() => openHydrometer("frPlato")} />
                </div>
              </label>
            </div>

            <div className="brew-lauter-subsection">
              <div className="brew-section-title">
                <div>
                  <h4>שטיפות</h4>

                </div>
                <small>
                  שטיפה חדשה נפתחת אוטומטית כשהקודמת מלאה
                </small>
              </div>

              <div className="brew-rinse-grid">
                {Array.from(
                  { length: visibleRinseCount },
                  (_, index) => index + 1,
                ).map((index) => (
                  <div className="brew-rinse-row" key={index}>
                    <strong>שטיפה {index}{index === visibleRinseCount && liveLauterDurationText() ? <small className="brew-stage-duration"> · {liveLauterDurationText()}</small> : null}</strong>

                    <label>
                      שעה
                      <div className="brew-time-input">
                        <input
                          type="text"
                          inputMode="tel"
                          dir="ltr"
                          placeholder="HH:MM"
                          required={index === 1}
                          value={localValue(`rinse${index}.time`)}
                          onChange={(e) =>
                            setLocal(
                              `rinse${index}.time`,
                              formatTimeWhileTyping(e.target.value),
                            )
                          }
                          onBlur={(e) => {
                            const value = normalizeUserTime(correctTypedClock(`rinse${index}.time`, e.target.value));
                            if (value === null) {
                              restoreCommittedField(`rinse${index}.time`);
                              setValidationNotice({
                                kind: "error",
                                text: "יש להזין שעה בפורמט 24 שעות, למשל 08:22 או 1845.",
                              });
                              return;
                            }
                            setLocal(`rinse${index}.time`, value);
                            void commitRinse(index, "time", value);
                          }}
                        />
                        <button
                          type="button"
                          onClick={() =>
                            void commitRinse(index, "time", hhmmNow())
                          }
                        >
                          עכשיו
                        </button>
                      </div>
                    </label>

                    <label>
                      ליטר
                      <input
                        type="number"
                        value={localValue(`rinse${index}.amount`) || "150"}
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) =>
                          setLocal(
                            `rinse${index}.amount`,
                            e.target.value,
                          )
                        }
                        onBlur={(e) =>
                          void commitRinse(
                            index,
                            "amount",
                            e.target.value,
                          )
                        }
                      />
                    </label>

                    <label>
                      °C
                      <input
                        type="number"
                        step="0.1"
                        required={index === 1}
                        value={localValue(`rinse${index}.temp`)}
                        onChange={(e) =>
                          setLocal(
                            `rinse${index}.temp`,
                            e.target.value,
                          )
                        }
                        onBlur={(e) =>
                          void commitRinse(
                            index,
                            "temp",
                            e.target.value,
                          )
                        }
                      />
                    </label>

                    <label>
                      נפח ב-Kettle
                      <input
                        type="text"
                        required={index === 1}
                        value={localValue(`rinse${index}.kettle`)}
                        onChange={(e) =>
                          setLocal(
                            `rinse${index}.kettle`,
                            e.target.value,
                          )
                        }
                        onBlur={(e) =>
                          void commitRinse(
                            index,
                            "kettle",
                            e.target.value,
                          )
                        }
                      />
                    </label>

                    {recipe.lautering.usesGrant && (
                      <label>
                        Grant
                        <input
                          type="number"
                          required={index === 1}
                          value={localValue(
                            `rinse${index}.grant`,
                          )}
                          onChange={(e) =>
                            setLocal(
                              `rinse${index}.grant`,
                              formatTimeWhileTyping(e.target.value),
                            )
                          }
                          onBlur={(e) =>
                            void commitRinse(
                              index,
                              "grant",
                              formatTimeWhileTyping(e.target.value),
                            )
                          }
                        />
                      </label>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="brew-lauter-calc-row">
              <button
                type="button"
                className="brew-button-secondary"
                onClick={() => setBoilCalcOpen(true)}
              >
                מחשבון נפח רתיחה
              </button>
            </div>

            <div className="brew-lauter-end-transfer">
              {renderStageRows([END_TRANSFER_STAGE])}
              <div className="brew-lauter-reading-row">
                <label>
                  L.R.
                  <div className="brew-field-with-action">
                  <input
                    type="number"
                    step="0.01"
                    required
                    className={
                      isCurrentStepReviewed() && !hasField("lrPlato")
                        ? "brew-input-missing"
                        : ""
                    }
                    value={localValue("lrPlato")}
                    onChange={(e) => setLocal("lrPlato", e.target.value)}
                    onBlur={(e) =>
                      void commitSugar("lrPlato", e.target.value, 37, "B")
                    }
                  />
                  <CalculatorIconButton label="תיקון טמפרטורה לפלאטו" onClick={() => openHydrometer("lrPlato")} />
                </div>
                </label>
              </div>
            </div>
          </>
        )}

        {currentStep.id === "boil" && (
          <>
            <div className="brew-step-context-bar">
              <span>סוף העברה</span>
              <strong>{localValue("endTransfer.start") || "—"}</strong>
            </div>

            <div className="brew-boil-opening-grid">
              <label>
                Plato בסיר
                <div className="brew-field-with-action">
                  <input
                  type="number"
                  step="0.01"
                  required
                  value={localValue("kettlePlato")}
                  onChange={(e) => setLocal("kettlePlato", e.target.value)}
                  onBlur={(e) =>
                    void commitSugar("kettlePlato", e.target.value, 38, "B")
                  }
                />
                  <CalculatorIconButton label="תיקון טמפרטורה לפלאטו" onClick={() => openHydrometer("kettlePlato")} />
                </div>
              </label>

              <label>
                נפח בסיר
                <div className="brew-field-with-action">
                  <input
                    type="number"
                    required
                  value={localValue("kettleVolume")}
                    onFocus={() => {
                      // Capture the pre-edit value before onChange changes
                      // React state and Firestore/local cache.
                      committedKettleVolumeRef.current[currentBlock] =
                        num(fields.kettleVolume || "");
                    }}
                    onChange={(e) => setLocal("kettleVolume", e.target.value)}
                    onBlur={(e) =>
                      void commitSugar("kettleVolume", e.target.value, 38, "C")
                    }
                  />
                  <button
                    type="button"
                    className="brew-button-secondary"
                    onClick={() => setBoilCalcOpen(true)}
                  >
                    מחשבון נפח רתיחה
                  </button>
                </div>
              </label>
            </div>

            <div className="brew-boil-start-row">
              <label>
                תחילת רתיחה
                <div className="brew-time-input">
                  <input
                    type="text"
                    inputMode="tel"
                    dir="ltr"
                    placeholder="HH:MM"
                    required
                  value={localValue("boil.start")}
                    onChange={(e) => setLocal("boil.start", e.target.value)}
                    onBlur={(e) => void commitBoilStart(correctTypedClock("boil.start", e.target.value))}
                  />
                  <button
                    type="button"
                    onClick={() => void commitBoilStart(hhmmNow())}
                  >
                    עכשיו
                  </button>
                </div>
              </label>

              <label>
                pH תחילת רתיחה
                <input
                  type="number"
                  step="0.01"
                  required
                  value={localValue("boilPh")}
                  onChange={(e) => setLocal("boilPh", e.target.value)}
                  onBlur={(e) =>
                    void commitPh("boilPh", e.target.value, stageCell(28, "F"))
                  }
                />
              </label>

              <label>
                תוספת H3PO4 85% (ML)
                <input
                  type="number"
                  step="0.1"
                  required
                  value={localValue("boilAcid85")}
                  onChange={(e) => setLocal("boilAcid85", e.target.value)}
                  onBlur={(e) => void commitBoilAcid(e.target.value)}
                />
              </label>

              <button
                type="button"
                className="brew-button-secondary brew-acid-history-button"
                onClick={() => void openAcidHistory("boil")}
              >
                השוואה לבישולים קודמים
              </button>
            </div>

            <div className="brew-boil-timeline">
              {boilHops.map((hop, index) => {
                const key = `hop${index + 1}.start`;
                const rowOffset = 30 + index * 2;
                const purpose =
                  hop.purpose === "bitterness"
                    ? "מרירות"
                    : hop.purpose === "aroma"
                      ? "ארומה"
                      : "ווירפול";
                return (
                  <div className="brew-boil-event-row" key={hop.id}>
                    <div>
                      <strong>כשות {index + 1} · {purpose}</strong>
                      <small>
                        {hop.boilMinutes ?? 0} דק׳ לסוף הרתיחה
                      </small>
                    </div>
                    <label>
                      שעה
                      <input
                        type="text"
                        inputMode="tel"
                        dir="ltr"
                        placeholder="HH:MM"
                        required
                        value={localValue(key)}
                        onFocus={() => rememberBoilClockBeforeEdit(key)}
                        onChange={(e) => setLocal(key, e.target.value)}
                        onBlur={(e) => {
                          if (changedBoilClockOnBlur(key, e.target.value))
                            void commitBoilEvent(key, rowOffset, correctTypedClock(key, e.target.value));
                        }}
                      />
                      {index === 0 && <button type="button" onClick={() => void commitBoilEvent(key, rowOffset, hhmmNow())}>עכשיו</button>}
                    </label>
                    {(() => {
                      const dose = hopDose(hop);
                      const amountKey = `hop${index + 1}.amountGrams`;
                      const suggested =
                        dose.grams === null
                          ? ""
                          : String(roundToFive(dose.grams));
                      return (
                        <>
                          <label>
                            כמות כשות (גרם)
                            <input
                              type="number"
                              step="1"
                              required
                              className={
                                isCurrentStepReviewed() && !hasField(amountKey)
                                  ? "brew-input-missing"
                                  : ""
                              }
                              value={localValue(amountKey) || suggested}
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) =>
                                setLocal(amountKey, e.target.value)
                              }
                              onBlur={(e) =>
                                void commitHopAmount(
                                  index,
                                  e.target.value || suggested,
                                )
                              }
                            />
                          </label>
                          {hop.purpose === "bitterness" && (
                            <label className="brew-hop-alpha-field">
                              Alpha %
                              <input
                                type="number"
                                step="0.1"
                                min="1"
                                max="25"
                                value={
                                  localValue(`hop${index + 1}.alphaOverride`) ||
                                  (dose.alpha === null ? "" : String(dose.alpha))
                                }
                                onChange={(e) =>
                                  setLocal(
                                    `hop${index + 1}.alphaOverride`,
                                    e.target.value,
                                  )
                                }
                                onBlur={(e) =>
                                  void commitHopAlpha(index, e.target.value)
                                }
                              />
                            </label>
                          )}
                          <small className="brew-hop-dose-meta">
                            {dose.gramsPerLiter === null
                              ? "—"
                              : `${dose.gramsPerLiter.toFixed(3)} ג׳/ל׳`}
                            {hop.purpose !== "bitterness" && (
                              <>
                                {" · "}
                                {dose.alpha === null
                                  ? "aa —"
                                  : `aa ${dose.alpha}%`}
                              </>
                            )}
                          </small>
                        </>
                      );
                    })()}
                  </div>
                );
              })}

              <div className="brew-boil-event-row brew-boil-end-row">
                <div>
                  <strong>סוף רתיחה</strong>
                  <small>{boilHops.length ? `${boilHops[0].boilMinutes ?? 0} דק׳ מכשות 1` : "הזנה ידנית"}</small>
                </div>
                <label>
                  שעה
                  <input
                    type="text"
                    inputMode="tel"
                    dir="ltr"
                    placeholder="HH:MM"
                    required
                    value={localValue("endBoilTime")}
                    onFocus={() => rememberBoilClockBeforeEdit("endBoilTime")}
                    onChange={(e) => setLocal("endBoilTime", e.target.value)}
                    onBlur={(e) => {
                      if (changedBoilClockOnBlur("endBoilTime", e.target.value))
                        void commitEndBoil(correctTypedClock("endBoilTime", e.target.value));
                    }}
                  />
                </label>
              </div>
            </div>
          </>
        )}

        {currentStep.id === "transfer" && (
          <>
            <div className="brew-step-context-bar">
              <span>סוף רתיחה</span>
              <strong>
                {localValue("endBoilTime") || localValue("wp.start") || "—"}
              </strong>
              <small>תחילת WP שווה לזמן סוף הרתיחה</small>
            </div>

            <div className="brew-boil-opening-grid">
              <label>
                סוף רתיחה °P
                <div className="brew-field-with-action">
                  <input
                  type="number"
                  step="0.01"
                  required
                  value={localValue("endBoilPlato")}
                  onChange={(e) => setLocal("endBoilPlato", e.target.value)}
                  onBlur={(e) =>
                    void commitSugar("endBoilPlato", e.target.value, 39, "B")
                  }
                />
                  <CalculatorIconButton label="תיקון טמפרטורה לפלאטו" onClick={() => openHydrometer("endBoilPlato")} />
                </div>
              </label>
              <label>
                נפח סוף רתיחה
                <input
                  type="number"
                  required
                  value={localValue("endBoilVolume")}
                  onChange={(e) => setLocal("endBoilVolume", e.target.value)}
                  onBlur={(e) =>
                    void commitSugar("endBoilVolume", e.target.value, 39, "C")
                  }
                />
              </label>
            </div>

            {renderStageRows([WP_STAGE, OUT_STAGE])}

            {currentBlock === 1 && (
              <div className="brew-yeast-pitch-row">
                <label>
                  שעת הוספת שמרים
                  <div className="brew-time-input">
                    <input
                      type="text"
                      inputMode="tel"
                      dir="ltr"
                      placeholder="HH:MM"
                      required
                  value={localValue("yeastPitchTime")}
                      onChange={(e) =>
                        setLocal("yeastPitchTime", formatTimeWhileTyping(e.target.value))
                      }
                      onBlur={(e) => void commitYeastPitch(correctTypedClock("yeastPitchTime", e.target.value))}
                    />
                    <button
                      type="button"
                      onClick={() => void commitYeastPitch(hhmmNow())}
                    >
                      עכשיו
                    </button>
                  </div>
                </label>
                <small>נכתב גם בתחילת דף התסיסה</small>
              </div>
            )}

            <div className="brew-starting-plato-live">
              <span>סוכר תחילי מחושב</span>
              <strong>
                {startingPlato.value === null
                  ? "—"
                  : `${startingPlato.value.toFixed(2)}°P`}
              </strong>
              <small>
                {startingPlato.value === null
                  ? "ממתין לסוף רתיחה + נפח מצטבר"
                  : startingPlato.isPartial
                    ? `זמני · ${startingPlato.completedBlocks}/${totalBlocks} בישולים · לפי °P סוף רתיחה + 0.05`
                    : "סופי · ממוצע משוקלל לפי °P סוף רתיחה + 0.05 ונפחים מצטברים"}
              </small>
            </div>

            <div className="brew-sugar-grid">
              <label>
                תחילת תסיסה °P
                <div className="brew-field-with-action">
                  <input
                  type="number"
                  step="0.01"
                  required
                  value={localValue("fermentorSamplePlato")}
                  onChange={(e) =>
                    setLocal("fermentorSamplePlato", e.target.value)
                  }
                  onBlur={(e) =>
                    void commitSugar(
                      "fermentorSamplePlato",
                      e.target.value,
                      40,
                      "B",
                    )
                  }
                />
                  <CalculatorIconButton label="תיקון טמפרטורה לפלאטו" onClick={() => openHydrometer("fermentorSamplePlato")} />
                </div>
              </label>

              <label>
                נפח תחילת תסיסה
                <div className="brew-volume-with-action">
                  <input
                    type="number"
                    required={
                      currentBlock > 1 ||
                      totalBlocks === 1 ||
                      (currentBlock === 1 && !isIpaStyle)
                    }
                    value={localValue("cumulativeTankVolume")}
                    onChange={(e) =>
                      setLocal("cumulativeTankVolume", e.target.value)
                    }
                    onBlur={(e) =>
                      void commitSugar(
                        "cumulativeTankVolume",
                        e.target.value,
                        40,
                        "C",
                      )
                    }
                  />
                  <button
                    type="button"
                    className="brew-button-secondary"
                    onClick={() => {
                      const calibration = tankHeightCalibration(
                        String(run.tankNumber),
                        run.tankType,
                      );
                      setHeightCm("");
                      setHeightBaseLiters(
                        calibration ? String(calibration.base) : "",
                      );
                      setHeightCalcOpen(true);
                    }}
                  >
                    מחשבון גובה
                  </button>
                </div>
              </label>

              <label>
                pH בהוצאה לתסיסה
                <input
                  type="number"
                  step="0.01"
                  required
                  value={localValue("outToFermentorPh")}
                  onChange={(e) =>
                    setLocal("outToFermentorPh", e.target.value)
                  }
                  onBlur={(e) =>
                    void commitPh(
                      "outToFermentorPh",
                      e.target.value,
                      stageCell(40, "H"),
                    )
                  }
                />
              </label>
            </div>

            <label className="brew-general-note">
              הערה כללית / תיקונים
              <textarea
                rows={3}
                value={localValue("generalNote")}
                placeholder="הערה שתישמר באזור תיקונים ב-Sheet"
                onChange={(e) => setLocal("generalNote", e.target.value)}
                onBlur={(e) =>
                  void commitCorrectionNote(
                    "generalNote",
                    "הערה כללית",
                    e.target.value,
                  )
                }
              />
            </label>
          </>
        )}

        {currentStep.id === "summary" && (
          <div className="brew-step-summary">
            <div className="brew-summary-card">
              <span>בישול</span>
              <strong>
                {currentBlock}/{totalBlocks}
              </strong>
            </div>

            <div className="brew-summary-card">
              <span>סוכר תחילי מחושב</span>
              <strong>
                {startingPlato.value === null
                  ? "—"
                  : `${startingPlato.value.toFixed(2)}°P`}
              </strong>
            </div>

            <div className="brew-summary-missing">
              <h4>
                {missingItems.length > 0
                  ? "חסרים " + missingItems.reduce((sum, item) => sum + item.count, 0) + " נתונים"
                  : "כל נתוני הבישול הושלמו"}
              </h4>

              {missingItems.length > 0 && (
                <ul>
                  {missingItems.map((item) => (
                    <li key={`${item.brewLabel}-${item.label}`} dir="rtl">
                      {item.brewLabel && <>בישול <bdi dir="ltr">{item.brewLabel}</bdi> · </>}
                      <bdi dir="auto">{item.label}</bdi> — חסרים <bdi dir="ltr">{item.count}</bdi>
                    </li>
                  ))}
                </ul>
              )}

              <p>
                החוסרים אינם חוסמים מעבר, שמירה או יציאה מהבישול.
              </p>
            </div>


          </div>
        )}
      </section>

      {validationConfirmText && (
        <div className="brew-modal-backdrop" role="presentation">
          <section
            className="brew-validation-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="brew-validation-confirm-title"
          >
            <div className="brew-modal-header">
              <div>
                <h2 id="brew-validation-confirm-title">בדיקת נתון</h2>
                <p>הנתון חריג, אבל ייתכן שהוא נכון.</p>
              </div>
              <button
                type="button"
                className="brew-modal-close brew-button-icon"
                onClick={() => closeValidationConfirmation(false)}
                aria-label="סגירה"
              >
                ×
              </button>
            </div>

            <p className="brew-validation-confirm-text">
              {validationConfirmText}
            </p>

            <div className="brew-modal-actions">
              <button
                type="button"
                className="brew-button-secondary"
                onClick={() => closeValidationConfirmation(false)}
              >
                חזור לתיקון
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => closeValidationConfirmation(true)}
              >
                שמור בכל זאת
              </button>
            </div>
          </section>
        </div>
      )}

      {acidHistoryMode && (
        <div
          className="brew-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setAcidHistoryMode(null);
            }
          }}
        >
          <section
            className="brew-acid-history-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="brew-acid-history-title"
          >
            <div className="brew-modal-header">
              <div>
                <h2 id="brew-acid-history-title">
                  {acidHistoryMode === "mash"
                    ? "השוואת חומצה במאש"
                    : "השוואת חומצה ברתיחה"}{" "}
                  · {run.style}
                </h2>
                <p>3 אצוות אחרונות · עד 9 בישולים</p>
                <button type="button" disabled={acidHistoryLoading} onClick={() => void openAcidHistory(acidHistoryMode, true)}>רענן היסטוריה</button>
              </div>
              <button
                type="button"
                className="brew-modal-close brew-button-icon"
                onClick={() => setAcidHistoryMode(null)}
                aria-label="סגירה"
              >
                ×
              </button>
            </div>

            {acidHistoryMode === "mash" && (
              <div className="brew-acid-current-context">
                <div>
                  <span>pH מאש נוכחי</span>
                  <strong>{localValue("mashPh") || "—"}</strong>
                </div>
                <div>
                  <span>נפח מאש נוכחי</span>
                  <strong>
                    {localValue("mashVolume")
                      ? localValue("mashVolume") + " ל׳"
                      : "—"}
                  </strong>
                </div>
              </div>
            )}

            {acidHistoryMode === "boil" && (
              <div className="brew-acid-current-context">
                <div>
                  <span>pH מאש נוכחי</span>
                  <strong>{localValue("mashPh") || "—"}</strong>
                </div>
                <div>
                  <span>מ״ל חומצה במאש</span>
                  <strong>
                    {localValue("mashAcid85")
                      ? localValue("mashAcid85") + " ML"
                      : "—"}
                  </strong>
                </div>
                <div>
                  <span>pH הוצאה לבישול</span>
                  <strong>{localValue("outToBoilPh") || "—"}</strong>
                </div>
                <div>
                  <span>נפח רתיחה</span>
                  <strong>
                    {localValue("kettleVolume")
                      ? localValue("kettleVolume") + " ל׳"
                      : "—"}
                  </strong>
                </div>
                <div>
                  <span>pH תחילת רתיחה</span>
                  <strong>{localValue("boilPh") || "—"}</strong>
                </div>
              </div>
            )}

            {acidHistoryLoading ? (
              <div className="brew-modal-loader">
                <BeerLoader size="small" message="טוען בישולים קודמים…" />
              </div>
            ) : acidHistoryError ? (
              <div className="brewing-message brewing-message-error">
                {acidHistoryError}
              </div>
            ) : acidHistory.length === 0 ? (
              <div className="brew-acid-history-empty">
                לא נמצאו נתונים קודמים לסגנון הזה.
              </div>
            ) : (
              <div className="brew-acid-history-scroll">
                <table className="brew-acid-history-table">
                  <thead>
                    <tr>
                      <th>אצווה</th>
                      <th>תאריך</th>
                      <th>pH מאש</th>
                      <th>נפח מאש</th>
                      <th>מ״ל חומצה במאש</th>
                      <th>pH הוצאה לבישול</th>
                      {acidHistoryMode === "boil" && (
                        <>
                          <th>נפח רתיחה</th>
                          <th>pH תחילת רתיחה</th>
                          <th>מ״ל חומצה ברתיחה</th>
                          <th>pH בהוצאה לתסיסה</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {acidHistory.map((row) => (
                      <tr
                        key={`${row.batchNumber}-${row.brewLetter}`}
                        className={
                          closestHistoryKey ===
                          `${row.batchNumber}-${row.brewLetter}`
                            ? "brew-history-closest"
                            : ""
                        }
                      >
                        <td>
                          <a
                            href={row.sheetUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            #{row.batchNumber}{row.brewLetter}
                          </a>
                        </td>
                        <td>{row.brewDate || "—"}</td>
                        <td>{row.mashPh || "—"}</td>
                        <td>{row.mashVolume || "—"}</td>
                        <td>{row.acidMl || "—"}</td>
                        <td>{row.outToBoilPh || "—"}</td>
                        {acidHistoryMode === "boil" && (
                          <>
                            <td>{row.kettleVolume ? row.kettleVolume + " ל׳" : "—"}</td>
                            <td>{row.boilPh || "—"}</td>
                            <td>{row.boilAcidMl || "—"}</td>
                            <td>{row.outToFermentorPh || "—"}</td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {hopRecalcVolume !== null && (
        <div className="brew-modal-backdrop" role="presentation">
          <section className="brew-validation-confirm-modal" role="dialog" aria-modal="true">
            <div className="brew-modal-header">
              <div>
                <h2>לעדכן את כמויות הכשות?</h2>
                <p>נפח הרתיחה השתנה ל־{hopRecalcVolume} ל׳. שינוי הנפח משפיע על חישוב הכשות.</p>
              </div>
            </div>
            <div className="brew-modal-actions">
              <button
                type="button"
                className="brew-button-secondary"
                onClick={() => setHopRecalcVolume(null)}
              >
                לא, להשאיר כמויות קיימות
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  const volume = hopRecalcVolume;
                  setHopRecalcVolume(null);
                  void commitSugar("kettleVolume", String(volume), 38, "C", {
                    skipHopPrompt: true,
                    forceHopRecalc: true,
                  });
                }}
              >
                כן, לחשב כשות מחדש
              </button>
            </div>
          </section>
        </div>
      )}

      {heightCalcOpen && (
        <div
          className="brew-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setHeightCalcOpen(false);
            }
          }}
        >
          <section
            className="brew-boil-calc-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="brew-height-calc-title"
          >
            {(() => {
              const spec = tankHeightCalibration(
                String(run.tankNumber),
                run.tankType,
              );
              const height = num(heightCm);
              const base = num(heightBaseLiters);
              const calculated =
                spec && height !== null && base !== null
                  ? Math.round(base + (100 * height) / spec.cmPer100)
                  : null;

              return (
                <>
                  <div className="brew-modal-header">
                    <div>
                      <h2 id="brew-height-calc-title">מחשבון גובה מיכל {run.tankNumber}</h2>
                      <p>
                        {spec
                          ? `${spec.label} · כל ${spec.cmPer100} ס״מ = 100 ל׳${spec.note ? ` · ${spec.note}` : ""}`
                          : "אין במסמך הכיול נוסחת גובה למיכל בודד."}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="brew-modal-close brew-button-icon"
                      onClick={() => setHeightCalcOpen(false)}
                      aria-label="סגירה"
                    >
                      ×
                    </button>
                  </div>

                  {spec && (
                    <>
                      <div className="brew-boil-calc-fields">
                        <label>
                          בסיס נפח (ל׳)
                          <input
                            type="number"
                            step="1"
                            value={heightBaseLiters}
                            onChange={(e) =>
                              setHeightBaseLiters(e.target.value)
                            }
                          />
                        </label>
                        <label>
                          גובה מדידה (ס״מ)
                          <input
                            type="number"
                            step="0.1"
                            autoFocus
                            value={heightCm}
                            onChange={(e) => setHeightCm(e.target.value)}
                          />
                        </label>
                      </div>

                      <div className="brew-calc-result">
                        <span>נפח מחושב</span>
                        <strong>
                          {calculated === null ? "—" : `${calculated} ל׳`}
                        </strong>
                        {calculated !== null && <small>מעוגל לליטר שלם</small>}
                      </div>
                    </>
                  )}

                  <div className="brew-modal-actions">
                    <button
                      type="button"
                      className="brew-button-secondary"
                      onClick={() => setHeightCalcOpen(false)}
                    >
                      סגור
                    </button>
                    {spec && (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={calculated === null}
                        onClick={() => {
                          if (calculated === null) return;
                          const value = String(calculated);
                          setHeightCalcOpen(false);
                          setHeightCm("");
                          setHeightBaseLiters("");
                          setLocal("cumulativeTankVolume", value);
                          void commitSugar(
                            "cumulativeTankVolume",
                            value,
                            40,
                            "C",
                          );
                        }}
                      >
                        השתמש בנפח
                      </button>
                    )}
                  </div>
                </>
              );
            })()}
          </section>
        </div>
      )}

      {boilCalcOpen && (
        <div
          className="brew-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setBoilCalcOpen(false);
            }
          }}
        >
          <section
            className="brew-boil-calc-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="brew-boil-calc-title"
          >
            <div className="brew-modal-header">
              <div>
                <h2 id="brew-boil-calc-title">מחשבון נפח רתיחה</h2>
                <p>
                  יעד המתכון: {recipe.targets.endBoilPlato}°P · ניתן לשינוי לבישול הנוכחי
                </p>
              </div>
              <button
                type="button"
                className="brew-modal-close brew-button-icon"
                onClick={() => setBoilCalcOpen(false)}
                aria-label="סגירה"
              >
                ×
              </button>
            </div>

            <div className="brew-boil-calc-fields">
              <label>
                Plato יעד סוף רתיחה
                <input
                  type="number"
                  step="0.01"
                  value={boilTargetPlato}
                  onChange={(e) => setBoilTargetPlato(e.target.value)}
                />
              </label>
              <label>
                נפח בזמן הדגימה
                <input
                  type="number"
                  value={localValue("boilSampleVolume") || "1200"}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) =>
                    setLocal("boilSampleVolume", e.target.value)
                  }
                />
              </label>
              <label>
                Plato בדגימה
                <div className="brew-field-with-calculator">
                  <input
                    type="number"
                    step="0.01"
                    value={localValue("boilSamplePlato")}
                    onChange={(e) =>
                      setLocal("boilSamplePlato", e.target.value)
                    }
                  />
                  <CalculatorIconButton
                    label="תיקון טמפרטורה לפלאטו"
                    onClick={() => openHydrometer("boilSamplePlato")}
                  />
                </div>
              </label>
              <label>
                פקטור אידוי (ל׳)
                <input
                  type="number"
                  value={localValue("boilEvaporationFactor") || "100"}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) =>
                    setLocal("boilEvaporationFactor", e.target.value)
                  }
                />
              </label>
            </div>

            <div className="brew-calc-result">
              <span>נפח יעד</span>
              <strong>
                {boilRecommendation === null
                  ? "—"
                  : roundToFive(boilRecommendation) + " ל׳"}
              </strong>
              {boilRecommendation !== null && <small>מעוגל ל־5 ל׳</small>}
            </div>

            <div className="brew-modal-actions">
              <button
                type="button"
                className="brew-button-secondary"
                onClick={() => setBoilCalcOpen(false)}
              >
                סגור
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={boilRecommendation === null}
                onClick={() => void applyBoilRecommendation()}
              >
                השתמש בנפח היעד
              </button>
            </div>
          </section>
        </div>
      )}

      {hydrometerTarget && (
        <CalculatorModal
          kind="hydrometer"
          onClose={() => setHydrometerTarget(null)}
          onUse={async (result) => {
            const target = hydrometerTarget;
            if (target.blockIndex !== currentBlock || target.batchNumber !== run.batchNumber) {
              setHydrometerTarget(null);
              setMessage("הבישול השתנה מאז פתיחת מחשבון ההידרומטר. יש לפתוח אותו שוב בשדה הרצוי.");
              return;
            }
            try {
              // Reject missing semantic row mappings before showing success or
              // updating local state; never fall back to an IPA-specific offset.
              const prepared = applyHydrometerResult(execution, target, result, {
                sheetBacked: Boolean(run.sheetId),
                totalBlocks,
              });
              if (target.field !== "boilSamplePlato" &&
                  !(await approveNumericValue(target.field, prepared.value))) return;

              // Validation may open an asynchronous warning. Keep the exact
              // A/B/C destination captured at opening and merge the result into
              // the latest React state instead of an old execution snapshot.
              latestLocalEditAt.current = Date.now();
              setExecution((previous) => {
                const nextBlocks = {
                  ...previous.blocks,
                  [String(target.blockIndex)]: {
                    ...previous.blocks[String(target.blockIndex)],
                    fields: {
                      ...(previous.blocks[String(target.blockIndex)]?.fields || {}),
                      [target.field]: prepared.value,
                    },
                  },
                };
                return saveBrewingExecutionLocal({ ...previous, blocks: nextBlocks });
              });
              setHydrometerTarget(null);
              if (prepared.writes.length > 0) writeSheet(target.field, prepared.writes);
            } catch (error) {
              const detail = error instanceof Error ? error.message : "לא ניתן לשמור את תוצאת ההידרומטר.";
              setMessage(detail);
              setSyncError(detail);
            }
          }}
        />
      )}

      <div className="brew-step-footer">
        <button
          type="button"
          className="brew-button-secondary"
          onClick={() =>
            setActiveStep((value) => Math.max(0, value - 1))
          }
          disabled={activeStep === 0}
        >
          הקודם
        </button>

        <span>{currentStep.label}</span>

        <button
          type="button"
          className="btn-primary brew-button-primary"
          onClick={() => {
            const isLastVisibleStep =
              activeStep >= visibleSteps.length - 1;

            markStepsReviewed(currentBlock, [currentStep.id]);

            if (!isLastVisibleStep) {
              // "Next" explicitly reviews this step, but browsing ahead does
              // not advance the recorded progress boundary.
              setActiveStep((value) =>
                Math.min(visibleSteps.length - 1, value + 1),
              );
              return;
            }

            if (currentBlock < totalBlocks) {
              markStepsReviewed(
                currentBlock,
                visibleSteps.map((step) => step.id),
              );
              void selectBlock(currentBlock + 1);
              return;
            }

            if (currentStep.id === "summary") {
              void closeBrewSafely();
            }
          }}
        >
          {activeStep < visibleSteps.length - 1
            ? "הבא"
            : currentBlock < totalBlocks
              ? `מעבר לבישול ${(["A", "B", "C"] as const)[currentBlock]}`
              : currentStep.id === "summary"
                ? "סיום בישול"
                : "הבא"}
        </button>
      </div>
    </section>
  );
}
