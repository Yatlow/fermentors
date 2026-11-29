// ============================================================
// BREW ACTION SERVICE
// ============================================================
//
// ACTION FLOW:
//
// 0 -> Check current sheet only.
//      If brewDate exists and brewDate >= today:
//      ACTION becomes 1.
//
// 1 -> Check Firebase fermentor.tankStatus.
//      If TRUE:
//      ACTION becomes 3.
//
// 3 -> Controlled by GUI.
// 4 -> Controlled by GUI.
//
// 5 -> Search BREW_FOLDER_ID recursively, including
//      all subfolders.
//      Find next valid brew by filename batch number.
//      Check actual tank number using extractBrew().
//      If found:
//        - upload brew to Firebase
//        - replace fermentor.sheetUrl
//        - ACTION becomes 0
//
// ============================================================
//
// PERFORMANCE:
//
// 1. Drive folder is scanned only when the Drive snapshot says
//    that something changed.
//
// 2. The candidate snapshot is stored in ScriptProperties.
//
// 3. No CacheService.
// 4. No cache chunking.
// 5. extractBrew() is memoized per execution.
// 6. All ACTION 5 tanks share the same candidate list.
// ============================================================


// ============================================================
// ACTION 5 SNAPSHOT
// ============================================================




// ============================================================
// MAIN SERVICE
// ============================================================

function brewActionService() {

  Logger.log("========================================");
  Logger.log("START BREW ACTION SERVICE");
  Logger.log("========================================");

  const fermentors = getAllFermentorsFromFirebase();

  Logger.log("Fermentors found: " + fermentors.length);

  // ACTION 5 now discovers app-created brews from Firestore first.
  // Keep Drive discovery lazy: only legacy/manual Sheets that are not represented
  // in pendingBrews should ever trigger the expensive recursive folder scan.
  const action5Context = {
    pendingBrews: null,
    candidates: null,
    brewExtractCache: {},
    activeBatches: action5ActiveBatches_(fermentors)
  };

  let action0Processed = 0;
  let action1Processed = 0;
  let action5Processed = 0;

  fermentors.forEach(function (fermentor) {

    const tankNumber = fermentor.tankNumber;
    const action = parseAction(fermentor.action);

    try {

      if (action === 0) {
        action0Processed++;
        processAction0(fermentor);
        return;
      }

      if (action === 1) {
        action1Processed++;
        processAction1(fermentor);
        return;
      }

      if (action === 5) {
        action5Processed++;

        processAction5(
          fermentor,
          action5Context
        );

        return;
      }

      // ACTION 3 / 4 -> GUI controlled.

    } catch (error) {

      Logger.log(
        "ERROR processing tank " +
        tankNumber +
        ": " +
        error.message
      );

      Logger.log(error.stack);
    }
  });

  Logger.log("========================================");
  Logger.log("ACTION 0 processed: " + action0Processed);
  Logger.log("ACTION 1 processed: " + action1Processed);
  Logger.log("ACTION 5 processed: " + action5Processed);
  Logger.log("BREW ACTION SERVICE FINISHED");
  Logger.log("========================================");
}


// ============================================================
// ACTION 0
// ============================================================

/** A blank ACTION-0 brew needs no Firestore reconciliation unless an
 * earlier stage or block timestamp was actually published for this batch.
 * Header counts and date defaults are not evidence of a started brew.
 */
function brewActionHasPreviousStage_(progress) {
  if (!progress || typeof progress !== "object") return false;
  return !!(
    progress.stageName ||
    progress.stageCode != null ||
    progress.blockIndex != null ||
    progress.stageStartTime ||
    progress.stageEndTime ||
    progress.stageStartTimeText ||
    progress.stageEndTimeText ||
    (Array.isArray(progress.blockStarts) && progress.blockStarts.length > 0)
  );
}

function processAction0(fermentor) {

  const tankNumber =
    String(fermentor.tankNumber || "").trim();

  const sheetUrl =
    String(fermentor.sheetUrl || "").trim();

  if (!sheetUrl) {
    Logger.log(
      "CRITICAL ACTION 0 invariant violation: tank " +
      tankNumber +
      " has no sheetUrl. ACTION 5 must assign the Sheet atomically before ACTION 0."
    );
    return;
  }

  let stageInfo;

  try {

    stageInfo =
      extractBrewStageInfo(sheetUrl, fermentor);

  } catch (error) {

    Logger.log(
      "extractBrewStageInfo failed: " +
      error.message
    );

    return;
  }

  if (!stageInfo) return;

  // Empty/unstarted brews are the normal case for ACTION 0. PR #269
  // accidentally treated every such tank as a progress reset and could issue
  // avoidable Firestore reads/writes in the five-minute maintenance hot path.
  // Only reconcile an empty Sheet when an actual prior stage/block start needs
  // clearing. Keep the genuine backwards-transition use case intact.
  if (!stageInfo.lastBlock) {
    if (!brewActionHasPreviousStage_(fermentor.brewProgress)) {
      Logger.log("ACTION 0 tank " + tankNumber + ": no recorded stage to clear; skipping progress IO.");
      return;
    }

    try {
      updateFermentorBrewProgress(tankNumber, stageInfo, function () {
        return brewActionTankStillCurrent_(fermentor);
      });
    } catch (error) {
      Logger.log("Empty-stage reconciliation failed: " + error.message);
    }
    return;
  }

  let action0StateValidated = false;

  try {

    updateFermentorBrewProgress(
      tankNumber,
      stageInfo,
      function () {
        const current = brewActionTankStillCurrent_(fermentor);
        action0StateValidated = current;
        return current;
      }
    );

  } catch (error) {

    Logger.log(
      "updateFermentorBrewProgress failed: " +
      error.message
    );
  }

  // ACTION 0 -> 1 is driven only by the canonical fermentation-volume
  // extraction used by the dashboard/sync. Process times and brew dates are
  // useful for progress display, but must never guess that beer reached the tank.
  let canonicalBrew = null;
  try {
    canonicalBrew = extractBrew(sheetUrl);
  } catch (error) {
    Logger.log(
      "Tank " + tankNumber +
      ": canonical fermentation volume read failed - staying ACTION 0: " +
      error.message
    );
    return;
  }

  const fermentationVolume = canonicalBrew
    ? Number(canonicalBrew.beerVolume)
    : NaN;

  if (Number.isFinite(fermentationVolume) && fermentationVolume > 0) {
    // If brewProgress did not need a write, no stale GET has happened yet.
    // Validate only now, immediately before the ACTION transition.
    if (!action0StateValidated && !brewActionTankStillCurrent_(fermentor)) {
      Logger.log("Tank " + tankNumber + ": ACTION 0 became stale before transition; skipping ACTION write.");
      return;
    }
    updateFermentorAction(
      tankNumber,
      1,
      true
    );
    return;
  }

  Logger.log(
    "Tank " + tankNumber +
    ": no fermentation volume yet - staying ACTION 0."
  );
}



function brewActionTankStillCurrent_(fermentor) {
  const fermentorId = String(fermentor.tankNumber || fermentor.uid || "").trim();
  if (!fermentorId) return false;
  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/fermentors/" +
    encodeURIComponent(fermentorId);
  const response = UrlFetchApp.fetch(url, {
    method: "get",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (FC_CYCLE_CONTEXT_ && FC_CYCLE_CONTEXT_.io) {
    FC_CYCLE_CONTEXT_.io.firestoreReads++;
    FC_CYCLE_CONTEXT_.io.action0StaleReads++;
  }
  if (response.getResponseCode() !== 200) return false;
  const fields = (JSON.parse(response.getContentText()) || {}).fields || {};
  const action = Number((fields.action || {}).integerValue);
  const batch = parseBatchNumber(
    (fields.batchNumber || {}).stringValue || (fields.batchNumber || {}).integerValue
  );
  const sheetUrl =
    (fields.sheetUrl || {}).stringValue || "";
  return action === 0 &&
    batch === parseBatchNumber(fermentor.batchNumber) &&
    String(sheetUrl).trim() === String(fermentor.sheetUrl || "").trim();
}

// ============================================================
// ACTION 1
// ============================================================

function processAction1(fermentor) {

  const tankNumber =
    String(fermentor.tankNumber || "").trim();

  // Listener lifecycle is NOT reconciled here. ACTION 0 -> 1 performs an
  // immediate best-effort install, while the dedicated listener project's
  // hourly reconciliation self-heals missed installs from Firestore. Retrying
  // the remote web app for every ACTION-1 tank made a slow/broken endpoint
  // serialize into multi-minute full cycles.
  const tankStatus =
    fermentor.tankStatus;

  const tankStatusIsTrue =
    tankStatus === true ||
    String(tankStatus)
      .trim()
      .toUpperCase() === "TRUE";

  if (tankStatusIsTrue) {

    updateFermentorAction(
      tankNumber,
      3
    );
  }
}


// ============================================================
// ACTION 5
// ============================================================

function processAction5(
  fermentor,
  context
) {

  const tankNumber =
    String(fermentor.tankNumber || "").trim();

  const currentBatch =
    parseBatchNumber(
      fermentor.batchNumber
    );

  // Missing history is safe only for an explicitly empty sanitized tank.
  if (currentBatch === null && (String(fermentor.batchNumber || "").trim() ||
    String(fermentor.sheetUrl || "").trim() || fermentor.tankStatus !== true)) {
    Logger.log("ACTION 5 Tank " + tankNumber + ": invalid current batch.");
    return;
  }

  context = context || { pendingBrews: null, candidates: null, brewExtractCache: {} };

  if (context.pendingBrews === null) {
    context.pendingBrews = getPendingBrewsForAction5_();
  }

  let nextBrew = findNextPendingBrewForTank_(
    tankNumber,
    currentBatch,
    fermentor.sheetUrl,
    (context.pendingBrews || []).filter(function (brew) {
      return !context.activeBatches || !context.activeBatches.has(String(parseBatchNumber(brew.batchNumber)));
    })
  );
  const fromPendingBrews = !!nextBrew;

  if (nextBrew) {
    Logger.log("ACTION 5: using pendingBrews for tank " + tankNumber + " -> batch " + nextBrew.batchNumber);
  } else if (currentBatch !== null) {
    // Legacy/manual Sheets have no pendingBrews document. Only then pay for
    // Drive Changes + recursive folder discovery, once per execution.
    if (context.candidates === null) {
      context.candidates = getBrewFolderCandidatesCached(currentBatch);
      Logger.log("ACTION 5 legacy Drive candidates prepared: " + context.candidates.length);
    }
    nextBrew = findNextBrewForTankRecursive(
      tankNumber,
      currentBatch,
      context.candidates,
      context.brewExtractCache
    );
  }

  if (!nextBrew) {

    Logger.log(
      "ACTION 5 Tank " +
      tankNumber +
      ": no matching future brew found."
    );

    return;
  }

  if (context.activeBatches && context.activeBatches.has(String(parseBatchNumber(nextBrew.batchNumber)))) return;

  // Upload the brew/history first, but deliberately suppress the helper's
  // legacy fermentor side effect. ACTION 5 owns the tank transition and commits
  // all tank fields in one Firestore PATCH below.
  // A cancellation can trash the Sheet while this maintenance execution is
  // still holding a stale Drive candidate. Do not resurrect that cancelled brew.
  try {
    const nextFileId = typeof brewingSheetExtractId_ === "function"
      ? brewingSheetExtractId_(nextBrew.sheetUrl)
      : String(nextBrew.sheetUrl || "").trim();
    if (nextFileId && DriveApp.getFileById(nextFileId).isTrashed()) {
      Logger.log("ACTION 5 skipped trashed/cancelled brew " + nextBrew.batchNumber);
      return;
    }
  } catch (fileError) {
    Logger.log("ACTION 5 candidate no longer available: " + fileError.message);
    return;
  }

  const uploadedBrew =
    uploadBrewToFirebase(
      nextBrew.sheetUrl,
      { skipFermentorUpdate: true }
    );

  if (!uploadedBrew || parseBatchNumber(uploadedBrew.batchNumber) !== parseBatchNumber(nextBrew.batchNumber) ||
      !tankNumbersEqual(uploadedBrew.tankNumber, tankNumber)) {
    throw new Error("ACTION 5 candidate identity changed for tank " + tankNumber);
  }

  // Bind recipe intent to this exact batch at the atomic tank transition.
  // Legacy/manual Sheets have no metadata and retain the old style fallback.
  uploadedBrew.dryHopRequired = typeof nextBrew.dryHopRequired === "boolean"
    ? nextBrew.dryHopRequired : null;
  uploadedBrew.dryHopTargetPlato = Number.isFinite(Number(nextBrew.dryHopTargetPlato)) &&
    Number(nextBrew.dryHopTargetPlato) > 0 ? Number(nextBrew.dryHopTargetPlato) : null;

  const transitioned = updateFermentorForNextBrew_(
    tankNumber,
    uploadedBrew,
    nextBrew.sheetUrl,
    currentBatch
  );
  if (transitioned === false) return;
  if (context.activeBatches) context.activeBatches.add(String(parseBatchNumber(nextBrew.batchNumber)));

  if (fromPendingBrews) {
    deleteConsumedPendingBrew_(nextBrew.batchNumber);
  }

  Logger.log(
    "ACTION 5 completed successfully for tank " +
    tankNumber +
    " -> batch " +
    nextBrew.batchNumber
  );
}


// ============================================================
// ACTION 5: FIRESTORE-FIRST DISCOVERY
// ============================================================

function getPendingBrewsForAction5_() {
  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/pendingBrews?pageSize=1000";

  const response = UrlFetchApp.fetch(url, {
    method: "get",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error("ACTION 5: failed loading pendingBrews: " + code);
  }

  const data = JSON.parse(response.getContentText() || "{}");
  return (data.documents || []).map(function (document) {
    const fields = document.fields || {};
    const result = {};
    Object.keys(fields).forEach(function (key) {
      result[key] = normalizeFirestoreValue(fields[key]);
    });
    return result;
  });
}

function deleteConsumedPendingBrew_(batchNumber) {
  const batch = String(batchNumber || "").replace("#", "").trim();
  if (!batch) return;

  // pendingBrews is a queue entry and is consumed by the successful 5 -> 0
  // transition. Keep the ready creation-job record: the worker may still be
  // finishing its final state write, and deleting it here can race with that
  // write and recreate a stale job.
  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/pendingBrews/" +
    encodeURIComponent(batch);

  const response = UrlFetchApp.fetch(url, {
    method: "delete",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  const code = response.getResponseCode();
  if ((code < 200 || code >= 300) && code !== 404) {
    Logger.log(
      "ACTION 5 cleanup failed for pendingBrews/" +
      batch +
      ": " +
      code +
      " " +
      response.getContentText()
    );
  }
}


function action5ActiveBatches_(fermentors) {
  const active = new Set();
  (fermentors || []).forEach(function (entry) {
    const tank = entry.data || entry;
    const action = parseAction(tank.action);
    const batch = parseBatchNumber(tank.batchNumber);
    if ((action === 0 || action === 1) && batch !== null) active.add(String(batch));
  });
  return active;
}

function findNextPendingBrewForTank_(tankNumber, currentBatch, currentSheetUrl, pendingBrews) {
  const targetTank = normalizeTankNumber(tankNumber);
  const currentSheetId = typeof brewingSheetExtractId_ === "function"
    ? brewingSheetExtractId_(currentSheetUrl || "")
    : String(currentSheetUrl || "").trim();
  return (pendingBrews || [])
    .filter(function (brew) {
      const batch = parseBatchNumber(brew.batchNumber);
      const pendingSheetUrl = String(brew.sheetUrl || "").trim();
      const pendingSheetId = typeof brewingSheetExtractId_ === "function"
        ? brewingSheetExtractId_(pendingSheetUrl)
        : pendingSheetUrl;
      // Normally the next batch must be newer. Recovery exception: if a failed
      // assignment already copied the pending batch number onto an ACTION-5
      // tank but the tank still points at a different Sheet, allow that exact
      // batch to finish the atomic 5 -> 0 transition. Never reassign the same
      // completed Sheet after fermentation.
      const isNewer = batch !== null && batch > 0 &&
        (currentBatch === null ? !currentSheetId : batch > currentBatch);
      const isInterruptedSameBatch = batch !== null &&
        batch === currentBatch &&
        !!pendingSheetId &&
        pendingSheetId !== currentSheetId;
      return (isNewer || isInterruptedSameBatch) &&
        tankNumbersEqual(brew.tankNumber, targetTank) &&
        pendingSheetUrl;
    })
    .sort(function (a, b) {
      return parseBatchNumber(a.batchNumber) - parseBatchNumber(b.batchNumber);
    })
    .map(function (brew) {
      const batch = parseBatchNumber(brew.batchNumber);
      return {
        found: true,
        batchNumber: String(batch),
        tankNumber: tankNumber,
        beerStyle: brew.beerStyle || "",
        brewDate: brew.brewDate || null,
        beerVolume: brew.beerVolume || null,
        startingPlato: brew.startingPlato || null,
        sheetUrl: String(brew.sheetUrl || ""),
        fileId: String(brew.fileId || ""),
        fileName: String(brew.fileName || ""),
        dryHopRequired: typeof brew.dryHopRequired === "boolean" ? brew.dryHopRequired : null,
        dryHopTargetPlato: brew.dryHopTargetPlato ?? null
      };
    })[0] || null;
}


// ============================================================
// FIND NEXT BREW
// ============================================================

function findNextBrewForTankRecursive(
  tankNumber,
  currentBatch,
  candidates,
  brewExtractCache
) {

  Logger.log(
    "ACTION 5 SEARCH Tank: " +
    tankNumber
  );

  if (!candidates) {
    candidates =
      getBrewFolderCandidatesCached();
  }

  if (!brewExtractCache) {
    brewExtractCache = {};
  }

  const targetTank =
    normalizeTankNumber(
      tankNumber
    );

  for (
    let i = 0;
    i < candidates.length;
    i++
  ) {

    const candidate =
      candidates[i];

    if (
      candidate.batch <= currentBatch
    ) {
      continue;
    }

    let brew;

    try {

      brew =
        extractBrewCached(
          candidate.fileId,
          brewExtractCache
        );

    } catch (error) {

      Logger.log(
        "extractBrew failed for " +
        candidate.fileName +
        ": " +
        error.message
      );

      continue;
    }

    if (!brew) {
      continue;
    }

    const extractedTank =
      normalizeTankNumber(
        brew.tankNumber
      );

    if (
      !tankNumbersEqual(
        extractedTank,
        targetTank
      )
    ) {
      continue;
    }

    return {
      found: true,

      batchNumber:
        String(candidate.batch),

      tankNumber:
        tankNumber,

      beerStyle:
        brew.beerStyle,

      brewDate:
        brew.brewDate,

      beerVolume:
        brew.beerVolume,

      startingPlato:
        brew.startingPlato,

      sheetUrl:
        buildSheetUrl(
          candidate.fileId
        ),

      fileId:
        candidate.fileId,

      fileName:
        candidate.fileName
    };
  }

  return null;
}


// ============================================================
// extractBrew MEMOIZATION
// ============================================================

function extractBrewCached(
  fileId,
  brewExtractCache
) {

  if (
    Object.prototype.hasOwnProperty.call(
      brewExtractCache,
      fileId
    )
  ) {

    return brewExtractCache[fileId];
  }

  const brew =
    extractBrew(fileId);

  brewExtractCache[fileId] =
    brew;

  return brew;
}


// ============================================================
// BREW FOLDER SNAPSHOT
// ============================================================
//
// IMPORTANT:
//
// This function does NOT use CacheService.
//
// It asks Drive Changes API:
//
// "Has anything changed since our last token?"
//
// If NO:
//     return saved snapshot.
//
// If YES:
//     perform ONE full recursive scan
//     and replace snapshot.
//
// ============================================================

function getBrewFolderCandidatesCached(minBatchExclusive) {

  const props =
    PropertiesService.getScriptProperties();

  const snapshotJson =
    props.getProperty(
      BREW_CANDIDATES_SNAPSHOT_KEY
    );

  const changeToken =
    props.getProperty(
      BREW_DRIVE_CHANGE_TOKEN_KEY
    );

  // ----------------------------------------------------------
  // FIRST RUN
  // ----------------------------------------------------------

  if (!snapshotJson || !changeToken) {

    Logger.log(
      "ACTION 5: no Drive snapshot yet - first scan."
    );

    const candidates =
      performFullBrewFolderScan_();

    saveBrewCandidatesSnapshot_(
      candidates
    );

    const newToken =
      getCurrentDriveChangeToken_();

    props.setProperty(
      BREW_DRIVE_CHANGE_TOKEN_KEY,
      newToken
    );

    Logger.log(
      "ACTION 5: initial Drive snapshot saved."
    );

    return candidates;
  }

  // ----------------------------------------------------------
  // EXISTING SNAPSHOT
  // ----------------------------------------------------------

  Logger.log(
    "ACTION 5: checking Drive Changes API..."
  );

  let changesResult;

  try {

    changesResult =
      checkDriveChangesSinceToken_(
        changeToken
      );

  } catch (error) {

    Logger.log(
      "ACTION 5: Drive Changes API failed: " +
      error.message
    );

    // IMPORTANT:
    // Do NOT silently perform a full scan.
    //
    // Otherwise an API configuration problem makes every
    // 5-minute cycle expensive.
    //
    // Keep using the last known snapshot.
    Logger.log(
      "ACTION 5: keeping existing snapshot. " +
      "No full scan performed."
    );

    return filterBrewCandidatesAfterBatch_(
      JSON.parse(snapshotJson),
      minBatchExclusive
    );
  }

  // ----------------------------------------------------------
  // NO CHANGES
  // ----------------------------------------------------------

  if (!changesResult.hasChanges) {

    Logger.log(
      "ACTION 5: Drive folder unchanged - using snapshot."
    );

    return filterBrewCandidatesAfterBatch_(
      JSON.parse(snapshotJson),
      minBatchExclusive
    );
  }

  // ----------------------------------------------------------
  // CHANGES DETECTED
  // ----------------------------------------------------------

  Logger.log(
    "ACTION 5: Drive changes detected (" +
    changesResult.changeCount +
    ") - rebuilding snapshot."
  );

  const candidates =
    performFullBrewFolderScan_();

  saveBrewCandidatesSnapshot_(
    candidates
  );

  props.setProperty(
    BREW_DRIVE_CHANGE_TOKEN_KEY,
    changesResult.newStartPageToken
  );

  Logger.log(
    "ACTION 5: snapshot updated. Candidates: " +
    candidates.length
  );

  return filterBrewCandidatesAfterBatch_(
    candidates,
    minBatchExclusive
  );
}


function filterBrewCandidatesAfterBatch_(candidates, minBatchExclusive) {
  const floor = parseBatchNumber(minBatchExclusive);
  if (floor === null) return candidates || [];
  return (candidates || []).filter(function (candidate) {
    return Number(candidate.batch) > floor;
  });
}


// ============================================================
// FULL SCAN
// ============================================================

function performFullBrewFolderScan_() {

  const started =
    new Date().getTime();

  Logger.log(
    "ACTION 5: STARTING FULL BREW FOLDER SCAN"
  );

  const candidates =
    scanBrewFolderCandidates();

  const duration =
    (
      new Date().getTime() -
      started
    ) / 1000;

  Logger.log(
    "ACTION 5: FULL BREW FOLDER SCAN FINISHED in " +
    duration +
    "s"
  );

  return candidates;
}


// ============================================================
// SAVE SNAPSHOT
// ============================================================

function saveBrewCandidatesSnapshot_(
  candidates
) {

  const props =
    PropertiesService.getScriptProperties();

  props.setProperty(
    BREW_CANDIDATES_SNAPSHOT_KEY,
    JSON.stringify(candidates)
  );

  Logger.log(
    "ACTION 5: saved " +
    candidates.length +
    " candidates to snapshot."
  );
}


// ============================================================
// DRIVE CHANGES API
// ============================================================
//
// Drive API v3:
//
// Drive.Changes.list(pageToken)
//
// Valid partial response:
//
// nextPageToken,
// newStartPageToken,
// changes(fileId,removed)
//
// The file ID belongs to the change resource as `fileId`.
// We intentionally do NOT request `changes(id)`.
//
// ============================================================

function checkDriveChangesSinceToken_(
  pageToken
) {

  let token =
    pageToken;

  let changeCount = 0;

  while (token) {

    const response =
      Drive.Changes.list(token, {

        pageSize: 1000,

        includeItemsFromAllDrives: true,

        supportsAllDrives: true,

        includeRemoved: true,

        fields:
          "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,trashed,parents))"
      });

    const changes =
      response.changes || [];

    // Drive Changes is account-wide. Only invalidate the legacy brew snapshot
    // when the changed item can affect BREW_FOLDER_ID. Ordinary edits to brew
    // Sheets do not change candidate membership (fileId/name/batch), so they
    // must not trigger a 1,400-file recursive scan.
    changes.forEach(function (change) {
      const file = change.file || null;
      if (change.removed) {
        // A removed item has no reliable parent metadata. Only care if it was
        // actually part of the saved candidate snapshot; stale non-candidate
        // files cannot affect ACTION 5 discovery.
        const saved = JSON.parse(
          PropertiesService.getScriptProperties().getProperty(BREW_CANDIDATES_SNAPSHOT_KEY) || "[]"
        );
        if (saved.some(function (candidate) { return candidate.fileId === change.fileId; })) {
          changeCount++;
        }
        return;
      }
      if (!file || file.trashed) return;

      const isSheet = file.mimeType === "application/vnd.google-apps.spreadsheet";
      if (!isSheet) return;

      // Existing candidate: only a rename can change its parsed batch number.
      const saved = JSON.parse(
        PropertiesService.getScriptProperties().getProperty(BREW_CANDIDATES_SNAPSHOT_KEY) || "[]"
      );
      const existing = saved.filter(function (candidate) {
        return candidate.fileId === change.fileId;
      })[0];
      if (existing) {
        if (existing.fileName !== file.name) changeCount++;
        return;
      }

      // New/moved legacy Sheet: only rebuild when it has a valid brew filename
      // and is somewhere under the brew root. Parent traversal is intentionally
      // limited to this rare path, never to normal Sheet edits.
      if (extractBatchFromFilename(file.name) === null) return;
      if (isFileUnderBrewFolder_(file.id, file.parents || [])) changeCount++;
    });

    if (
      response.newStartPageToken
    ) {

      return {
        hasChanges:
          changeCount > 0,

        changeCount:
          changeCount,

        newStartPageToken:
          response.newStartPageToken
      };
    }

    token =
      response.nextPageToken;
  }

  throw new Error(
    "Drive Changes API returned no newStartPageToken."
  );
}


function isFileUnderBrewFolder_(fileId, initialParents) {
  const rootId = String(BREW_FOLDER_ID);
  let parents = (initialParents || []).slice();
  const visited = {};

  while (parents.length) {
    const parentId = String(parents.shift());
    if (!parentId || visited[parentId]) continue;
    if (parentId === rootId) return true;
    visited[parentId] = true;

    try {
      const parent = Drive.Files.get(parentId, {
        supportsAllDrives: true,
        fields: "id,parents"
      });
      (parent.parents || []).forEach(function (id) {
        if (!visited[String(id)]) parents.push(String(id));
      });
    } catch (error) {
      Logger.log("ACTION 5: parent lookup failed for " + parentId + ": " + error.message);
    }
  }

  return false;
}


// ============================================================
// GET CURRENT DRIVE CHANGE TOKEN
// ============================================================

function getCurrentDriveChangeToken_() {

  const response =
    Drive.Changes.getStartPageToken({

      supportsAllDrives: true

    });

  if (
    !response ||
    !response.startPageToken
  ) {

    throw new Error(
      "Could not get Drive startPageToken."
    );
  }

  return response.startPageToken;
}


// ============================================================
// FULL DRIVE SCAN
// ============================================================

function scanBrewFolderCandidates() {

  const rootFolder =
    DriveApp.getFolderById(
      BREW_FOLDER_ID
    );

  const files = [];

  collectGoogleSheetsRecursive(
    rootFolder,
    files
  );

  Logger.log(
    "Total Google Sheets found recursively: " +
    files.length
  );

  const candidates = [];

  files.forEach(function (file) {

    const fileName =
      file.getName();

    const batch =
      extractBatchFromFilename(
        fileName
      );

    if (batch === null) {
      return;
    }

    candidates.push({

      fileId:
        file.getId(),

      fileName:
        fileName,

      batch:
        batch
    });
  });

  candidates.sort(
    function (a, b) {
      return a.batch - b.batch;
    }
  );

  Logger.log(
    "Candidates with valid batch numbers: " +
    candidates.length
  );

  return candidates;
}


// ============================================================
// FORCE SNAPSHOT RESET
// ============================================================

function resetBrewDriveSnapshot() {

  const props =
    PropertiesService.getScriptProperties();

  props.deleteProperty(
    BREW_CANDIDATES_SNAPSHOT_KEY
  );

  props.deleteProperty(
    BREW_DRIVE_CHANGE_TOKEN_KEY
  );

  Logger.log(
    "ACTION 5: Drive snapshot reset."
  );
}


// ============================================================
// BUILD SHEET URL
// ============================================================

function buildSheetUrl(fileId) {

  return (
    "https://docs.google.com/spreadsheets/d/" +
    fileId +
    "/edit"
  );
}


// ============================================================
// RECURSIVE DRIVE SCAN
// ============================================================

function collectGoogleSheetsRecursive(
  folder,
  result
) {

  const files =
    folder.getFiles();

  while (files.hasNext()) {

    const file =
      files.next();

    if (
      file.getMimeType() ===
      MimeType.GOOGLE_SHEETS
    ) {

      result.push(file);
    }
  }

  const folders =
    folder.getFolders();

  while (folders.hasNext()) {

    collectGoogleSheetsRecursive(
      folders.next(),
      result
    );
  }
}


// ============================================================
// EXTRACT BATCH FROM FILENAME
// ============================================================

function extractBatchFromFilename(
  fileName
) {

  if (!fileName) {
    return null;
  }

  const text =
    String(fileName).trim();

  let match =
    text.match(
      /(\d{4,})\s*#/
    );

  if (match) {

    const batch =
      Number(match[1]);

    if (
      Number.isFinite(batch)
    ) {

      return batch;
    }
  }

  match =
    text.match(
      /#\s*(\d{4,})/
    );

  if (match) {

    const batch =
      Number(match[1]);

    if (
      Number.isFinite(batch)
    ) {

      return batch;
    }
  }

  return null;
}


// ============================================================
// NORMALIZE TANK
// ============================================================

function normalizeTankNumber(
  value
) {

  if (
    value === null ||
    value === undefined
  ) {

    return "";
  }

  return String(value)
    .trim()
    .replace(
      /^מיכל\s*/i,
      ""
    )
    .trim();
}


// ============================================================
// COMPARE TANK NUMBERS
// ============================================================

function tankNumbersEqual(
  a,
  b
) {

  const left =
    normalizeTankNumber(a);

  const right =
    normalizeTankNumber(b);

  if (!left || !right) {
    return false;
  }

  if (left === right) {
    return true;
  }

  const leftNumber =
    Number(left);

  const rightNumber =
    Number(right);

  if (
    Number.isFinite(leftNumber) &&
    Number.isFinite(rightNumber)
  ) {

    return (
      leftNumber === rightNumber
    );
  }

  return false;
}


// ============================================================
// PARSE ACTION
// ============================================================

function parseAction(value) {

  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {

    return null;
  }

  const number =
    Number(value);

  if (
    !Number.isFinite(number)
  ) {

    return null;
  }

  return number;
}


// ============================================================
// FIRESTORE: FERMENTORS
// ============================================================

function getAllFermentorsFromFirebase() {

  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/fermentors";

  const response =
    UrlFetchApp.fetch(url, {

      method: "get",

      headers: {
        Authorization:
          "Bearer " +
          ScriptApp.getOAuthToken()
      },

      muteHttpExceptions: true

    });

  const code =
    response.getResponseCode();

  if (
    code < 200 ||
    code >= 300
  ) {

    throw new Error(
      "Failed to get fermentors: " +
      code +
      " " +
      response.getContentText()
    );
  }

  const data =
    JSON.parse(
      response.getContentText()
    );

  const documents =
    data.documents || [];

  return documents.map(
    function (document) {

      const result = {};

      const fields =
        document.fields || {};

      for (
        const key in fields
      ) {

        result[key] =
          normalizeFirestoreValue(
            fields[key]
          );
      }

      if (!result.uid) {

        const parts =
          String(
            document.name || ""
          ).split("/");

        result.uid =
          parts[
            parts.length - 1
          ] || null;
      }

      return result;
    }
  );
}


// ============================================================
// ACTION 5: ATOMIC FERMENTOR TRANSITION
// ============================================================

function updateFermentorForNextBrew_(
  tankNumber,
  brew,
  sheetUrl,
  expectedCurrentBatch
) {

  if (!brew) {
    throw new Error("ACTION 5: missing uploaded brew data.");
  }

  const fermentorId = String(tankNumber).trim();
  const nextBatch = parseBatchNumber(brew.batchNumber);

  if (nextBatch === null) {
    throw new Error("ACTION 5: invalid next batch.");
  }

  if (!tankNumbersEqual(brew.tankNumber, fermentorId)) {
    throw new Error(
      "ACTION 5: extracted brew tank " +
      brew.tankNumber +
      " does not match fermentor " +
      fermentorId
    );
  }

  const payload = {
    action: 0,
    stage: 0,
    tankStatus: false,
    batchNumber: brew.batchNumber,
    beerStyle: brew.beerStyle || null,
    brewDate: brew.brewDate || null,
    beerVolume: brew.beerVolume || null,
    startingPlato: brew.startingPlato || null,
    sheetUrl: sheetUrl,
    dryHopRequired: brew.dryHopRequired ?? null,
    dryHopTargetPlato: brew.dryHopTargetPlato ?? null
  };

  // Re-read immediately before the destructive transition. The cycle may have
  // spent time scanning Drive/uploading history, during which a user could
  // change the tank. Never overwrite a newer manual state with stale ACTION-5
  // data.
  const currentUrl =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/fermentors/" +
    encodeURIComponent(fermentorId);

  const currentResponse = UrlFetchApp.fetch(currentUrl, {
    method: "get",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (currentResponse.getResponseCode() !== 200) {
    throw new Error("ACTION 5: failed to re-read fermentor " + fermentorId);
  }
  const currentDocument = JSON.parse(currentResponse.getContentText());
  const currentFields = currentDocument.fields || {};
  const currentAction = Number((currentFields.action || {}).integerValue);
  const currentBatch = parseBatchNumber(
    (currentFields.batchNumber || {}).stringValue ||
    (currentFields.batchNumber || {}).integerValue
  );
  if (currentAction !== 5 || currentBatch !== expectedCurrentBatch ||
      (expectedCurrentBatch === null && (
        (currentFields.tankStatus || {}).booleanValue !== true ||
        String((currentFields.sheetUrl || {}).stringValue || "").trim() ||
        String((currentFields.batchNumber || {}).stringValue || "").trim()
      ))) {
    Logger.log(
      "ACTION 5 aborted for tank " + fermentorId +
      ": tank changed while next brew was being prepared."
    );
    return false;
  }

  const fields = toFirestoreFields(payload);

  // Preserve the complete pre-assignment tank state. If an ACTION-0 brew is
  // cancelled before it starts, the UI can restore the exact cellar state
  // rather than reconstructing it from brew history.
  const previousFields = Object.assign({}, currentFields);
  delete previousFields.preBrewSnapshot;
  fields.preBrewSnapshot = { mapValue: { fields: {
    version: { integerValue: "1" },
    assignedBatch: { stringValue: String(nextBatch) },
    assignedSheetUrl: { stringValue: String(sheetUrl) },
    state: { mapValue: { fields: previousFields } }
  } } };

  // currentData belongs to the completed batch. Deleting it in the same PATCH
  // prevents a new waiting brew from temporarily inheriting old measurements.
  const masks = [
    "action",
    "stage",
    "tankStatus",
    "batchNumber",
    "beerStyle",
    "brewDate",
    "beerVolume",
    "startingPlato",
    "sheetUrl",
    "dryHopRequired",
    "dryHopTargetPlato",
    "cellarState",
    "preBrewSnapshot",
    // currentData and brewProgress belong to the completed batch. Deleting
    // both in the same PATCH prevents the newly assigned waiting brew from
    // inheriting stale cellar measurements or a stale brewing-stage label.
    "currentData",
    "brewProgress",
    // These are batch-scoped. Never inherit the old brew's grace anchor.
    "fermentationTransferCompletedAt",
    "fermentationTransferBatchNumber"
  ];

  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/fermentors/" +
    encodeURIComponent(fermentorId) +
    "?" +
    masks.map(function (path) {
      return "updateMask.fieldPaths=" + encodeURIComponent(path);
    }).join("&") +
    (currentDocument.updateTime ? "&currentDocument.updateTime=" + encodeURIComponent(currentDocument.updateTime) : "");

  const response = UrlFetchApp.fetch(url, {
    method: "patch",
    contentType: "application/json",
    headers: {
      Authorization: "Bearer " + ScriptApp.getOAuthToken()
    },
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true
  });

  const code = response.getResponseCode();

  if (code < 200 || code >= 300) {
    throw new Error(
      "ACTION 5 fermentor transition failed for tank " +
      fermentorId +
      ": " +
      code +
      " " +
      response.getContentText()
    );
  }

  Logger.log(
    "ACTION 5 atomically moved tank " +
    fermentorId +
    " to batch " +
    nextBatch
  );
  return true;
}


// ============================================================
// UPDATE ACTION
// ============================================================

function updateFermentorAction(
  tankNumber,
  action,
  markFermentationStart
) {

  const fermentorId =
    String(tankNumber).trim();

  const url =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE_PROJECT_ID +
    "/databases/(default)/documents/fermentors/" +
    encodeURIComponent(
      fermentorId
    ) +
    "?updateMask.fieldPaths=action" +
    (markFermentationStart ? "&updateMask.fieldPaths=fermentationStartedAt&updateMask.fieldPaths=preBrewSnapshot" : "");

  const document = {
    fields: {
      action:
        toFirestoreValue(action)
    }
  };

  if (markFermentationStart) {
    document.fields.fermentationStartedAt = {
      timestampValue: new Date().toISOString()
    };
  }

  const response =
    UrlFetchApp.fetch(url, {

      method: "patch",

      contentType:
        "application/json",

      headers: {
        Authorization:
          "Bearer " +
          ScriptApp.getOAuthToken()
      },

      payload:
        JSON.stringify(document),

      muteHttpExceptions:
        true

    });

  const code =
    response.getResponseCode();

  if (code >= 200 && code < 300 && FC_CYCLE_CONTEXT_ && FC_CYCLE_CONTEXT_.io) {
    FC_CYCLE_CONTEXT_.io.firestoreWrites++;
    FC_CYCLE_CONTEXT_.io.actionWrites++;
  }

  if (
    code < 200 ||
    code >= 300
  ) {

    throw new Error(
      "Failed to update ACTION for tank " +
      fermentorId +
      ": " +
      code +
      " " +
      response.getContentText()
    );
  }

  Logger.log(
    "Updated tank " +
    fermentorId +
    " ACTION -> " +
    action
  );

  // ACTION 0 -> 1: install the dedicated cellar listener immediately.
  // ACTION 1 -> 3: remove it immediately. Listener failures must never roll
  // back or block the authoritative Firestore ACTION transition; hourly
  // reconciliation in the listener project self-heals any missed API call.
  cellarListenerSafeSyncForAction_(fermentorId, action);
}

