// Cutover-only, editor-installed helper. Never ship in server/ or expose as a web action.
// Read only until the operator invokes the two guarded underscore functions after approval.
const SHAPIRO_STATE_SOURCE_ = '1ALuoqrBwhSVlIdJ56DCYFxmJhT9RRgoW0wD2dL6zXgUQsF1HVzR8J8QK';
const SHAPIRO_STATE_TARGET_ = '1gMoMFhhvszpAuFYJw_rDP2UOpqbGBYXvt6GngHOFEe9Va_L_j139GIaV';
function shapiroStatePlan_(properties, now, reviewedDiscardKeys) {
  const keep = Object.create(null), counts = {};
  const reviewed = new Set(reviewedDiscardKeys || []);
  const unknown = Object.create(null);
  const count = k => { counts[k] = (counts[k] || 0) + 1; };
  const family = k => k.split(':')[0].replace(/\d{6,}.*/g,'[id]').replace(/[A-Za-z0-9_-]{35,}/g,'[redacted]');
  for (const [key,value] of Object.entries(properties)) {
    if (typeof value !== 'string') { count('blocked'); continue; }
    let preserve = false;
    try {
      if (/^(post_idempotency:|packaging_request:)/.test(key)) {
        const post = key.startsWith('post_idempotency:');
        const r = JSON.parse(value);
        const at = Number(r.savedAt || r.startedAt);
        if (!(at>0&&at<=now) || (post&&r.state==='in_progress')) throw Error();
        if (now-at>(post?1:14)*86400000) { count('expired'); continue; }
        if (!(post?r.state==='done'&&r.response:r.result)) throw Error();
        preserve=true; count('receipts');
      } else if (key.startsWith('planning_snapshot_v3:')) {
        if (value!=='1') throw Error();
        preserve=true; count('markers');
      } else if (key.startsWith('shipment_reconciled_week_v1:')) {
        if (value!=='complete') throw Error();
        preserve=true; count('markers');
      } else if (key.startsWith('brewing_created_file:')) {
        if (!/^\d+$/.test(value)||!(Number(value)>0&&Number(value)<=now)) throw Error();
        preserve=true; count('markers');
      } else if (key.startsWith('wfr_sheet_events_v2:')) {
        const m=JSON.parse(value);
        if (!m||typeof m!=='object'||Array.isArray(m)||Object.values(m).some(v=>v!==null&&typeof v!=='string')) throw Error();
        preserve=true; count('markers');
      } else if (/^daily_measurement_(migration|newest_correction)_20261014(?:_|$)/.test(key)) {
        // One-off migration/correction markers: preserve verbatim; never run these jobs again.
        preserve=true; count('markers');
      } else if (/^(QUALITY_|CELLAR_LISTENER_|BREWING_)/.test(key)) {
        count('configNotCopied');
      } else if (key.startsWith('async_log_v1:')) {
        count('blocked'); count('unflushedLog');
      } else if (key==='fc_cycle_lease_v2') {
        const at=Number(JSON.parse(value).startedAt);
        if (!(at>0&&at<=now)||now-at<540000) throw Error();
        count('expiredLease');
      } else if (/^(brew_edit_tank:|cellar_listener:|async_.*trigger_installed|cellar_listener_ensure:|brew_drive_change_token_|brew_drive_snapshot_|cellar_listener_status_last_at|fermentor:|packaging:|measurement:|brewProgress:|fc_success_v|fc_sheet_revision_|historical_measurements_hash_|wfr_sheet_revision_|smart_full_|wfr_recent_|brew_sheet_hourly_|weekly_style_|packaging_operations_cleanup_|operation_receipts_cleanup_|transient_cleanup_)/.test(key)) {
        count('rebuildNotCopied');
      } else if (reviewed.has(key)) {
        count('explicitlyReviewedNotCopied');
      } else {
        count('blocked'); count('unknown'); const f=family(key); unknown[f]=(unknown[f]||0)+1;
      }
      if (preserve) keep[key]=value;
    } catch(e) { count('blocked'); count('malformedOrActive'); }
  }
  return {keep,counts,unknown,safe:!counts.blocked};
}
function shapiroStateDryRun() {
  if (ScriptApp.getScriptId()!==SHAPIRO_STATE_SOURCE_) throw Error('Run on old main only');
  const plan=shapiroStatePlan_(PropertiesService.getScriptProperties().getProperties(),Date.now(),[]);
  // Names grouped and redacted, counts only. Never log values or individual IDs.
  console.log(JSON.stringify({counts:plan.counts,unknown:plan.unknown,safe:plan.safe}));
}
function shapiroStateDigest_(serialized) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,serialized,Utilities.Charset.UTF_8)
    .map(n=>('0'+((n+256)%256).toString(16)).slice(-2)).join('');
}
function shapiroStateAssert_(id,email) {
  if(ScriptApp.getScriptId()!==id||Session.getEffectiveUser().getEmail()!==email) throw Error('Wrong project or owner');
  if(ScriptApp.getProjectTriggers().length!==0) throw Error('Triggers must be stopped first');
}
// Only call after the approved write freeze, queue drain and old triggers stopped.
// reviewedDiscardKeys: explicit exact keys from a private owner review, not wildcards.
// Creates one PRIVATE, filtered Drive file (no configuration/secrets, leases or mappings).
function shapiroExportState_(confirmation,reviewedDiscardKeys) {
  if(confirmation!=='APPROVED_CUTOVER_WRITE_FREEZE') throw Error('Cutover not approved');
  shapiroStateAssert_(SHAPIRO_STATE_SOURCE_,'yisrael@atlow.co.il');
  const lock=LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const now=Date.now();
    const plan=shapiroStatePlan_(PropertiesService.getScriptProperties().getProperties(),now,reviewedDiscardKeys);
    if(!plan.safe) throw Error('Unsafe state: drain or review unknown keys before export');
    const serialized=JSON.stringify({schema:1,source:SHAPIRO_STATE_SOURCE_,target:SHAPIRO_STATE_TARGET_,capturedAt:now,properties:plan.keep});
    const digest=shapiroStateDigest_(serialized);
    const file=DriveApp.createFile('SHAPIRO_FILTERED_STATE_'+new Date(now).toISOString()+'.json',serialized,MimeType.PLAIN_TEXT);
    // Keep private; owner intentionally shares only this filtered file with the new account.
    const report={fileId:file.getId(),sha256:digest,counts:plan.counts};
    console.log(JSON.stringify(report)); return report;
  } finally { lock.releaseLock(); }
}
function shapiroStateValidateImport_(bundle,existing,now,bytes) {
  if(bundle.schema!==1||bundle.source!==SHAPIRO_STATE_SOURCE_||bundle.target!==SHAPIRO_STATE_TARGET_||
     !(bundle.capturedAt>0&&bundle.capturedAt<=now&&now-bundle.capturedAt<=3600000)||
     !bundle.properties||typeof bundle.properties!=='object'||Array.isArray(bundle.properties)) throw Error('Wrong/stale bundle');
  const plan=shapiroStatePlan_(bundle.properties,bundle.capturedAt,[]);
  if(!plan.safe||Object.keys(plan.keep).length!==Object.keys(bundle.properties).length) throw Error('Unexpected key or value in bundle');
  const combined=Object.assign(Object.create(null),existing);
  for(const [k,v] of Object.entries(plan.keep)) {
    if(Object.prototype.hasOwnProperty.call(existing,k)&&existing[k]!==v) throw Error('Existing state collision');
    if(bytes(v)>9000) throw Error('Property exceeds safe size');
    combined[k]=v;
  }
  if(Object.entries(combined).reduce((n,[k,v])=>n+bytes(k)+bytes(v),0)>=420000) throw Error('Property capacity safety limit');
  return plan;
}
// Use dryRun=true after restricted share and digest verification; false ONLY after approval.
// The caller must still verify frozen clients and all old-owner workers are stopped.
function shapiroImportState_(fileId,digest,dryRun,confirmation) {
  if(typeof dryRun!=='boolean'||!/^([a-f0-9]{64})$/.test(digest)) throw Error('Explicit dryRun and SHA-256 required');
  if(!dryRun&&confirmation!=='APPROVED_CUTOVER_WRITE_FREEZE') throw Error('Cutover not approved');
  shapiroStateAssert_(SHAPIRO_STATE_TARGET_,'app@shapirobeer.co.il');
  const lock=LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const props=PropertiesService.getScriptProperties(), existing=props.getProperties();
    if(existing.QUALITY_EMAILJS_ENABLED!=='false'||!existing.CELLAR_LISTENER_SECRET||!existing.QUALITY_WEBHOOK_SECRET) throw Error('New project not safely configured');
    const serialized=DriveApp.getFileById(fileId).getBlob().getDataAsString('UTF-8');
    if(shapiroStateDigest_(serialized)!==digest) throw Error('Digest mismatch');
    const bytes=s=>Utilities.newBlob(String(s)).getBytes().length;
    const plan=shapiroStateValidateImport_(JSON.parse(serialized),existing,Date.now(),bytes);
    if(!dryRun) {
      props.setProperties(plan.keep,false);
      const check=props.getProperties();
      for(const [k,v] of Object.entries(plan.keep)) if(check[k]!==v) throw Error('State verification failed');
      for(const [k,v] of Object.entries(existing)) if(check[k]!==v) throw Error('Existing configuration changed');
    }
    const report={dryRun,counts:plan.counts,retained:Object.keys(plan.keep).length};
    console.log(JSON.stringify(report)); return report;
  } finally { lock.releaseLock(); }
}
