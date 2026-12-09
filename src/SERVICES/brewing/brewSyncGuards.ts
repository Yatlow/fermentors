// Keep this pure helper independent of Firebase/React so the isolated
// regression runner can compile it without importing the browser runtime.
export type BrewSyncExecution = {
  batchNumber: string;
  activeBlockIndex: number;
  activeStepIndex?: number;
  reviewedSteps?: Record<string, boolean>;
  updatedAt: string;
  blocks: Record<string, { fields: Record<string, string> }>;
};
type BrewExecution = BrewSyncExecution;

/**
 * A browser cache can carry a new timestamp from navigation alone. Compare
 * against actual typing in this form session, not the cached updatedAt.
 */
export function shouldAcceptRemoteBrewingExecution(
  remote: BrewExecution,
  latestSessionEditAt: number,
): boolean {
  if (!latestSessionEditAt) return true;
  const remoteAt = Date.parse(remote.updatedAt || "");
  return Number.isFinite(remoteAt) && remoteAt >= latestSessionEditAt;
}

/** Apply only the cells the Sheet edit really changed and only if the user
 * has not independently edited that field since the baseline was captured. */
export function mergeBrewSheetEditDelta(
  previous: BrewExecution,
  baseline: BrewExecution,
  delta: BrewExecution,
  updatedAt: string = new Date().toISOString(),
): BrewExecution {
  if (previous.batchNumber !== baseline.batchNumber ||
      delta.batchNumber !== baseline.batchNumber) return previous;
  const blocks = { ...previous.blocks };
  let changed = false;
  for (const [blockId, block] of Object.entries(delta.blocks || {})) {
    const oldFields = baseline.blocks[blockId]?.fields || {};
    const currentFields = previous.blocks[blockId]?.fields || {};
    const fields = { ...currentFields };
    let blockChanged = false;
    for (const [key, value] of Object.entries(block.fields || {})) {
      if (value !== oldFields[key] && currentFields[key] === oldFields[key]) {
        fields[key] = value;
        // A Sheet edit to a calculated clock is an operator override, including deletion.
        const autoKey = "__autoBoil." + key;
        if (/^hop[1-5]\.start$|^endBoilTime$|^wp\.(start|end)$|^outToFermentor\.start$/.test(key)) {
          fields[autoKey] = "manual";
        }
        changed = true;
        blockChanged = true;
      }
    }
    if (blockChanged) blocks[blockId] = { fields };
  }
  return changed ? { ...previous, blocks, updatedAt } : previous;
}


/** Explicit materials approval is NOT a Sheet-derived value. Only record the
 * confirmation after the Firestore write has acknowledged it. This avoids
 * showing a successful approval that existed solely in a debounced local cache
 * and could be discarded on form close.
 *
 * A/B/C confirmations are stored independently in their own fields map.
 */
export async function persistConfirmedBrewMaterials<T extends BrewSyncExecution>(
  execution: T,
  blockIndex: number,
  persist: (confirmed: T) => Promise<void>,
): Promise<T> {
  if (!Number.isInteger(blockIndex) || blockIndex < 1 || blockIndex > 3) {
    throw new Error("Invalid brew block for materials confirmation");
  }
  const block = String(blockIndex);
  const confirmed = {
    ...execution,
    updatedAt: new Date().toISOString(),
    blocks: {
      ...execution.blocks,
      [block]: {
        ...execution.blocks[block],
        fields: {
          ...(execution.blocks[block]?.fields || {}),
          materialsConfirmed: "yes",
        },
      },
    },
  } as T;
  // If this fails, the caller must not mark the confirmation as saved.
  await persist(confirmed);
  return confirmed;
}


/** Only genuinely different values should produce startup sync conflicts.
 * Google Sheets formats the same numeric/time value differently (70.60 vs
 * 70.6, 8:42 vs 08:42); never treat formatting as missing operator work.
 * Limit numeric normalization to known brewing quantity keys so lot IDs and
 * other textual identifiers are never coalesced accidentally.
 */
export function equivalentBrewingFieldValue(key: string, appValue: unknown, sheetValue: unknown): boolean {
  const app = String(appValue ?? "").trim();
  const sheet = String(sheetValue ?? "").trim();
  if (app === sheet) return true;
  if (!app || !sheet) return false;

  if (/^(?:\d{1,2}):(?:\d{2})$/.test(app) &&
      /^(?:\d{1,2}):(?:\d{2})$/.test(sheet) &&
      /(?:\.(?:start|end|time)|Time)$/.test(key)) {
    const [ah, am] = app.split(":").map(Number);
    const [sh, sm] = sheet.split(":").map(Number);
    return ah < 24 && sh < 24 && am < 60 && sm < 60 && ah === sh && am === sm;
  }

  if (/(?:Amount|Temp|Volume|Plato|Ph|pH|Acid85|Grams|\.(?:temp|amount|kettle|grant|alphaOverride))$/.test(key) &&
      /^[-+]?\d+(?:[.,]\d+)?$/.test(app) &&
      /^[-+]?\d+(?:[.,]\d+)?$/.test(sheet)) {
    return Number(app.replace(",", ".")) === Number(sheet.replace(",", "."));
  }
  return false;
}

/** Recover only highly recognizable incomplete typing snapshots.
 * In older forms, each keystroke was written to Firestore before onBlur. A
 * subsequent Sheet ACK could contain the full value while Firestore retained
 * a numeric prefix. Keep real (non-prefix) disagreements as conflicts.
 * This helper is only used during an existing, edit-guarded startup Sheet pull.
 */
export function recoverIncompleteBrewInput(
  key: string,
  appValue: unknown,
  sheetValue: unknown,
): string | null {
  if (key !== "lauterWaterTemp" && key !== "frPlato") return null;
  const app = String(appValue ?? "").trim().replace(",", ".");
  const sheet = String(sheetValue ?? "").trim().replace(",", ".");
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(app) ||
      !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(sheet) ||
      !sheet.startsWith(app) || sheet.length <= app.length) return null;
  const n = Number(sheet);
  if (key === "lauterWaterTemp") {
    // "61" -> "61.9": decimal digits were not finished in the old cache.
    // Never replace a committed temperature with an unrelated number.
    return sheet[app.length] === "." && n >= 0 && n <= 100 ? sheet : null;
  }
  // "1" -> "15": an incomplete F.R. was below the application's valid
  // Plato range and thus could never have been a confirmed reading.
  return Number(app) < 3 && n >= 3 && n <= 30 ? sheet : null;
}

/** Reopening a brew is a recovery read, not an instruction to overwrite a
 * populated Firestore field with a possibly stale Sheet snapshot. We still
 * import missing values and refresh semantic row addresses.
 */
export function reconcileBrewStartupFields(
  existing: Readonly<Record<string, string>>,
  sheet: Readonly<Record<string, string>>,
): { fields: Record<string, string>; conflicts: Array<{ key: string; appValue: string; sheetValue: string }> } {
  const fields = { ...existing };
  const conflicts: Array<{ key: string; appValue: string; sheetValue: string }> = [];
  for (const [key, sheetValue] of Object.entries(sheet)) {
    if (key.startsWith("__sheetRow.")) {
      fields[key] = sheetValue;
      continue;
    }
    // Only the brewer can approve lots. An imported Sheet cannot synthesize
    // or erase an explicit confirmation for A, B or C.
    if (key === "materialsConfirmed" || key.startsWith("materialLot.")) continue;
    const appValue = String(existing[key] ?? "");
    const incoming = String(sheetValue ?? "");
    if (!incoming.trim()) continue;
    if (!appValue.trim()) {
      fields[key] = incoming;
    } else if (recoverIncompleteBrewInput(key, appValue, incoming) !== null) {
      // One-time correction of a legacy partially auto-saved input, using
      // the already-read authoritative Sheet. Never touch in-session edits.
      fields[key] = incoming;
    } else if (!equivalentBrewingFieldValue(key, appValue, incoming)) {
      // A live Sheet onEdit event is the supported path for later Sheet edits.
      // Silent startup must not reverse an acknowledged application edit.
      conflicts.push({ key, appValue, sheetValue: incoming });
    }
  }
  return { fields, conflicts };
}

/** Three-way Firestore reconcile: a remote change can update unrelated
 * blocks/fields, but must not replace a local value changed since the last
 * acknowledged remote snapshot. Comparing timestamps alone isn't enough.
 */
export function mergeBrewRemotePreservingLocalEdits<T extends BrewSyncExecution>(
  previous: T,
  baseline: T | null,
  remote: T,
): T {
  if (previous.batchNumber !== remote.batchNumber || !baseline ||
      baseline.batchNumber !== remote.batchNumber) {
    return {
      ...remote,
      activeBlockIndex: previous.activeBlockIndex,
      activeStepIndex: previous.activeStepIndex,
    };
  }
  const blocks = { ...remote.blocks };
  for (const [blockId, oldBlock] of Object.entries(previous.blocks || {})) {
    const original = baseline.blocks[blockId]?.fields || {};
    const remoteFields = remote.blocks[blockId]?.fields || {};
    const fields = { ...remoteFields };
    for (const [key, localValue] of Object.entries(oldBlock.fields || {})) {
      if (localValue !== original[key]) fields[key] = localValue;
    }
    if (Object.keys(fields).length) blocks[blockId] = { fields };
  }
  const result = {
    ...remote,
    blocks,
    activeBlockIndex: previous.activeBlockIndex,
    activeStepIndex: previous.activeStepIndex,
  };
  return JSON.stringify(result) === JSON.stringify(previous) ? previous : result as T;
}


/** A detached form may flush its draft, except when another explicit commit
 * (especially per-block material approval) is still pending. In that case a
 * stale unmount snapshot would be queued AFTER the new commit and undo it. */
export function shouldPersistBrewUnmount(
  firestoreHydrated: boolean,
  isClosing: boolean,
  materialConfirmationInFlight: boolean,
): boolean {
  return firestoreHydrated && !isClosing && !materialConfirmationInFlight;
}


/** Prevent a navigation-only or hydration-only render from scheduling a
 * Firestore write, which can race and invalidate the startup Sheet read.
 * Only a real process/material field difference justifies an autosave.
 */
export function hasUnsavedBrewFields(
  execution: BrewSyncExecution,
  lastRemote: BrewSyncExecution | null,
): boolean {
  if (!lastRemote || lastRemote.batchNumber !== execution.batchNumber) {
    return Object.values(execution.blocks || {}).some(block =>
      Object.entries(block.fields || {}).some(([key, value]) =>
        !key.startsWith("__sheetRow.") && String(value ?? "").trim() !== ""
      )
    );
  }
  return Object.entries(execution.blocks || {}).some(([blockId, block]) =>
    Object.entries(block.fields || {}).some(([field, value]) =>
      !field.startsWith("__sheetRow.") &&
      value !== lastRemote.blocks[blockId]?.fields?.[field]
    )
  );
}
