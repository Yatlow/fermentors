import {
  collection,
  doc,
  documentId,
  limit,
  orderBy,
  getDocs,
  query,
  setDoc,
  where,
} from "firebase/firestore";
import { db } from "../../firebase";
import { serverLoadBrewAcidHistory } from "./brewingSheetServer";

export type MashAcidHistoryRow = {
  batchNumber: string;
  brewLetter: "A" | "B" | "C";
  brewDate: string;
  mashPh: string;
  mashVolume: string;
  acidMl: string;
  outToBoilPh: string;
  boilPh: string;
  kettleVolume: string;
  boilAcidMl: string;
  outToFermentorPh: string;
  sheetName: string;
  sheetUrl: string;
};

const CACHE_PREFIX = "fermentors:brewing:acid-history:v7:";
const CACHE_TTL_MS = 5 * 60 * 1000;


export function acidStyleAliases(style: string): string[] {
  const key = String(style || "").trim().toLowerCase().replace(/\s+(משולש|כפול|בודד)$/, "");
  if (key === "חיטה" || key === "wheat") return ["חיטה", "wheat"];
  if (key === "פייל" || key === "pale" || key === "pale ale") return ["פייל", "pale", "pale ale"];
  if (["הופי", "hoppy", "הופי לאגר", "hoppy lager"].includes(key)) return ["הופי", "hoppy", "הופי לאגר", "hoppy lager"];
  if (key === "לאגר" || key === "lager") return ["לאגר", "lager"];
  if (key === "סטאוט" || key === "stout") return ["סטאוט", "stout"];
  if (key === "ipa") return ["ipa"];
  return [key];
}
function cacheKey(style: string, currentBatch: string) {
  return CACHE_PREFIX + acidStyleAliases(style)[0] + ":" + currentBatch;
}

function loadCached(style: string, currentBatch: string): MashAcidHistoryRow[] | null {
  try {
    const raw = window.localStorage.getItem(cacheKey(style, currentBatch));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      savedAt?: number;
      rows?: MashAcidHistoryRow[];
    };
    if (
      !parsed.savedAt ||
      Date.now() - parsed.savedAt > CACHE_TTL_MS ||
      !Array.isArray(parsed.rows)
    ) {
      return null;
    }
    return parsed.rows;
  } catch {
    return null;
  }
}

function saveCached(style: string, currentBatch: string, rows: MashAcidHistoryRow[]) {
  try {
    window.localStorage.setItem(
      cacheKey(style, currentBatch),
      JSON.stringify({ savedAt: Date.now(), rows }),
    );
  } catch {
    // Local storage is a convenience cache only.
  }
}

async function loadFirestoreAcidHistory(
  style: string,
  currentBatch: string,
): Promise<MashAcidHistoryRow[]> {
  const base = collection(db, "brewAcidHistory");
  // Document IDs are canonical batchNumber-letter (four digit batch numbers).
  // Firestore orders before limiting; the style's descending single-field
  // index includes descending document ID, so no new composite index is needed.
  const aliases = acidStyleAliases(style);
  const upper = currentBatch + "-C";
  try {
    const snapshot = await getDocs(query(
      base,
      where("styleKey", "in", aliases),
      where(documentId(), "<=", upper),
      orderBy(documentId(), "desc"),
      limit(30),
    ));
    return snapshot.docs.map((item) => item.data() as MashAcidHistoryRow);
  } catch (error) {
    // Some existing Firestore projects may have disabled the relevant index.
    // Use a bounded document-ID query (always indexed) and the normal legacy
    // fallback rather than requiring a new index during the account transition.
    if ((error as { code?: string }).code !== "failed-precondition") throw error;
    const snapshot = await getDocs(query(base, where(documentId(), "<=", upper),
      orderBy(documentId(), "desc"), limit(90)));
    return snapshot.docs.map(item => item.data() as MashAcidHistoryRow & { styleKey?: string })
      .filter(row => aliases.includes(String(row.styleKey ?? "").toLowerCase()));
  }

}

async function persistLegacyRows(
  style: string,
  rows: MashAcidHistoryRow[],
): Promise<void> {
  const styleKey = acidStyleAliases(style)[0];
  await Promise.all(
    rows.map((row) => {
      const batch = Number(String(row.batchNumber).replace("#", ""));
      const letterRank = { A: 1, B: 2, C: 3 }[row.brewLetter] || 0;
      return setDoc(
        doc(db, "brewAcidHistory", `${batch}-${row.brewLetter}`),
        {
          ...row,
          batchNumber: String(batch),
          styleKey,
          sortKey: Number.isFinite(batch) ? batch * 10 + letterRank : 0,
          source: "legacy-sheet",
        },
        { merge: true },
      );
    }),
  );
}

export function selectRecentAcidHistory(
  rows: MashAcidHistoryRow[],
  currentBatchNumber: string,
  currentBrewLetter: "A" | "B" | "C",
): MashAcidHistoryRow[] {
  const current = Number(String(currentBatchNumber).replace("#", "").trim());
  const seen = new Set<string>();
  const batches = new Set<number>();
  const batchOf = (row: MashAcidHistoryRow) => Number(String(row.batchNumber).replace("#", "").trim());
  return [...rows].sort((a, b) => batchOf(b) - batchOf(a) || b.brewLetter.localeCompare(a.brewLetter))
    .filter((row) => {
      const batch = batchOf(row);
      if (!Number.isFinite(batch) || batch <= 0 || batch > current ||
        (batch === current && row.brewLetter >= currentBrewLetter)) return false;
      if (![row.mashPh, row.acidMl, row.outToBoilPh, row.boilPh, row.boilAcidMl, row.outToFermentorPh]
        .some((value) => String(value ?? "").trim() !== "" && Number.isFinite(Number(value)))) return false;
      const id = `${batch}:${row.brewLetter}`;
      if (seen.has(id) || (!batches.has(batch) && batches.size >= 3)) return false;
      seen.add(id);
      batches.add(batch);
      return true;
    });
}

export async function loadMashAcidHistoryPreview(
  style: string,
  currentBatchNumber: string,
  currentBrewLetter: "A" | "B" | "C",
  forceRefresh = false,
): Promise<MashAcidHistoryRow[]> {
  const currentBatch = String(currentBatchNumber || "").replace("#", "").trim();
  if (!forceRefresh) {
    const cached = loadCached(style, currentBatch);
    if (cached) return selectRecentAcidHistory(cached, currentBatch, currentBrewLetter);
  }

  const firestoreRows = await loadFirestoreAcidHistory(style, currentBatch);
  const selected = selectRecentAcidHistory(firestoreRows, currentBatch, currentBrewLetter);
  const distinct = new Set(selected.map(row => Number(String(row.batchNumber).replace("#", ""))));
  const newest = Math.max(0, ...distinct);
  let rows = firestoreRows;
  // Recover missing/old history using the EXISTING sheet endpoint only when
  // the compact history is sparse or suspiciously old, or on explicit refresh.
  if (forceRefresh || distinct.size < 3 || Number(currentBatch) - newest > 20) {
    try {
      const legacyRows = (await serverLoadBrewAcidHistory(style, currentBatchNumber)) as MashAcidHistoryRow[];
      const rowKey = (row: MashAcidHistoryRow) => `${Number(String(row.batchNumber).replace("#", ""))}:${row.brewLetter}`;
      const known = new Set(firestoreRows.map(rowKey));
      const missing = legacyRows.filter(row => !known.has(rowKey(row)));
      rows = [...firestoreRows, ...missing];
      if (missing.length && !window.location.hostname.includes("--pr")) {
        void persistLegacyRows(style, missing).catch(error =>
          console.warn("Failed caching legacy acid history in Firestore", error));
      }
    } catch (error) {
      if (!selected.length) throw error;
      console.warn("Could not refresh acid history from Sheets", error);
      return selected;
    }
  }
  // Cache unfiltered rows, not a subset with a specific active block removed.
  saveCached(style, currentBatch, rows);
  return selectRecentAcidHistory(rows, currentBatch, currentBrewLetter);
}
