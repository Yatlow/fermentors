// Editor-only helper, intentionally outside both clasp source directories.
// No writes, trigger repair, file export or network calls. Counts only.
// Run as the actual trigger owner. This cannot see triggers owned by another account.
function shapiroOwnerAudit_() {
  const p = PropertiesService.getScriptProperties().getProperties();
  const triggers = ScriptApp.getProjectTriggers();
  const now = Date.now();
  const totals = {};
  const count = key => { totals[key] = (totals[key] || 0) + 1; };
  const main = typeof runAsyncMaintenance_ === 'function';
  const listener = typeof hourlyCellarListenerMaintenance === 'function';
  if (main === listener) throw Error('Unrecognized project');
  const known = new Set(main ? ['runAsyncMaintenance_', 'brewingSheetOnEdit',
    'syncCalendarToFirestore','cleanOldCalendarEvents','clearPackagingCache',
    'resetChangeCache','calculateWeeklyStyleAverages','syncActiveHistoricalMeasurements'] :
    ['cellarSheetOnEdit','hourlyCellarListenerMaintenance']);
  const mapped = new Set();
  const installed = new Set();
  const prefix = main ? 'brew_edit_tank:' : 'cellar_listener:';
  const bytes = s => Utilities.newBlob(String(s)).getBytes().length;
  let size = 0;
  for (const key of Object.keys(p)) {
    const value = p[key];
    size += bytes(key) + bytes(value);
    if (/^(post_idempotency:|packaging_request:)/.test(key)) {
      const post = key.startsWith('post_idempotency:');
      try {
        const record = JSON.parse(value);
        const at = Number(record.savedAt || record.startedAt);
        if (!(at > 0 && at <= now)) throw Error();
        if (post && record.state === 'in_progress') {
          count(now - at <= 120000 ? 'activeRequests' : 'interruptedRequests');
        } else if (now - at > (post ? 1 : 14) * 86400000) count('expired');
        else if (post ? record.state === 'done' && record.response : record.result) {
          count(post ? 'keepPostReceipts' : 'keepPackagingReceipts');
        } else count('invalidReceipts');
      } catch (e) { count('invalidReceipts'); }
    } else if (key.startsWith(prefix)) {
      const id = key.slice(prefix.length);
      try {
        const map = main ? {tankNumber:value} : JSON.parse(value);
        const tank = Number(map.tankNumber);
        if (!id || !Number.isInteger(tank) || tank<2 || tank>19 || (!main && map.spreadsheetId !== id)) throw Error();
        mapped.add(id);
      } catch(e) { count('invalidMappings'); }
    } else if (key === 'fc_cycle_lease_v2') {
      try {
        const start = Number(JSON.parse(value).startedAt);
        if (!start || start>now) throw Error();
        count(now-start < 540000 ? 'activeCycle' : 'expiredCycle');
      } catch (e) { count('invalidLease'); }
    } else if (key.startsWith('async_log_v1:')) count('unflushedLogs');
    else if (/^(QUALITY_|CELLAR_LISTENER_|BREWING_)/.test(key)) count('config');
    else if (/^async_.*trigger_installed|^cellar_listener_ensure:|^brew_drive_change_token_|^brew_drive_snapshot_|^cellar_listener_status_last_at/.test(key)) count('rebuild');
    else if (/^(shipment_reconciled_week_|planning_snapshot_|wfr_sheet_events_|daily_measurement_|brewing_created_file:)/.test(key)) count('keepMarkers');
    else if (/^(fermentor:|packaging:|measurement:|brewProgress:|fc_success_v|fc_sheet_revision_|historical_measurements_hash_|wfr_sheet_revision_|smart_full_|wfr_recent_|brew_sheet_hourly_|weekly_style_|packaging_operations_cleanup_|operation_receipts_cleanup_|transient_cleanup_)/.test(key)) count('cacheOrWatermark');
    else count('reviewUnclassified');
  }
  for (const trigger of triggers) {
    const handler = trigger.getHandlerFunction();
    if (!known.has(handler)) { count('reviewOtherTriggers'); continue; }
    count(handler);
    if (!handler.endsWith('OnEdit') && totals[handler]>1) count('duplicateScheduledTriggers');
    if (handler.endsWith('OnEdit')) {
      const id = String(trigger.getTriggerSourceId() || '');
      if (!id || installed.has(id)) count('invalidOrDuplicateEdit');
      if (!mapped.has(id)) count('unmappedEdit');
      installed.add(id);
    }
  }
  for (const id of mapped) if (!installed.has(id)) count('orphanedMappings');
  const summary = {
    project: main ? 'main' : 'listener', capturedAt: new Date(now).toISOString(),
    totalTriggers: triggers.length, mappedSheets: mapped.size, properties: Object.keys(p).length,
    estimatedBytes:size, nearSoftLimit:size>=420000, totals,
    listenerSecretPresent:Boolean(String(p.CELLAR_LISTENER_SECRET || '').trim())
  };
  if (main) {
    summary.emailEnabled = p.QUALITY_EMAILJS_ENABLED === 'true';
    summary.emailKeyPresent = Boolean(p.QUALITY_EMAILJS_PRIVATE_KEY);
    summary.webhookConfigured = String(p.QUALITY_WEBHOOK_SECRET || '').length >= 48;
    summary.listenerRouteIsShapiro = p.CELLAR_LISTENER_WEBAPP_URL === 'https://script.google.com/macros/s/AKfycbxdldUogDSqjUM_Ojg-lEw_7sYOh2ofhQe7VbOdYb7869WffTpTWGo3hBtCjpgZcN6d/exec';
  }
  console.log(JSON.stringify(summary));
  return summary;
}
