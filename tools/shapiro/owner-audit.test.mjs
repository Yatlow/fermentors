import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntime} from '../../scripts/shapiro/synthetic-measurements.mjs';

function audit(files,pairs) {
  const {app,props}=createRuntime([...files,'tools/shapiro/owner-audit.gs'],new Map(pairs));
  app.Utilities.newBlob=s=>({getBytes:()=>Buffer.from(s)});
  let log;
  app.console={log:s=>{log=s;}};
  return {app,props,read() {
    const copy=JSON.stringify([...props]);
    const value=app.shapiroOwnerAudit_();
    assert.equal(JSON.stringify([...props]),copy);
    assert.equal(log,JSON.stringify(value));
    assert.ok(!log.includes('private-fixture'));
    return value;
  }};
}
test('owner report classifies live, expired, interrupted and pending state without outputting contents',()=>{
  const now=Date.now();
  const old=now-2*86400000;
  const a=audit(['server/asyncLogTrigger.js'],[
    ['post_idempotency:private-fixture',JSON.stringify({state:'done',savedAt:now,response:{}})],
    ['post_idempotency:b',JSON.stringify({state:'done',savedAt:old,response:{}})],
    ['post_idempotency:c',JSON.stringify({state:'in_progress',startedAt:old})],
    ['post_idempotency:d','broken'],
    ['packaging_request:private-fixture',JSON.stringify({savedAt:old,result:{}})],
    ['async_log_v1:private-fixture','private-fixture'],
    ['fc_cycle_lease_v2',JSON.stringify({startedAt:now})],
    ['QUALITY_EMAILJS_PRIVATE_KEY','private-fixture'],['unknown-private-fixture','private-fixture'],
  ]);
  const result=a.read();
  assert.equal(result.emailEnabled,false);
  assert.equal(result.emailKeyPresent,true);
  for(const label of ['keepPostReceipts','expired','interruptedRequests','invalidReceipts',
    'keepPackagingReceipts','unflushedLogs','activeCycle','reviewUnclassified']) {
    assert.equal(result.totals[label],1);
  }
});
test('owner report detects mismatched sheet mappings and legacy owners',()=>{
  const a=audit(['cellar-listener/Code.js'],[
    ['cellar_listener:private-fixture',JSON.stringify({spreadsheetId:'private-fixture',tankNumber:'2'})]
  ]);
  a.app.ScriptApp.newTrigger('cellarSheetOnEdit').forSpreadsheet('unmapped').onEdit().create();
  a.app.ScriptApp.newTrigger('unknown-private-fixture').timeBased().everyHours(1).create();
  const result=a.read();
  assert.equal(result.totalTriggers,2);
  for(const key of ['reviewOtherTriggers','orphanedMappings','unmappedEdit']) assert.equal(result.totals[key],1);
});
test('owner report preserves independent maintenance schedules and flags duplicate timers',()=>{
  const a=audit(['server/asyncLogTrigger.js'],[]);
  const scheduled=['runAsyncMaintenance_', 'syncCalendarToFirestore', 'clearPackagingCache',
    'cleanOldCalendarEvents','resetChangeCache','calculateWeeklyStyleAverages','syncActiveHistoricalMeasurements'];
  for(const name of scheduled) a.app.ScriptApp.newTrigger(name).timeBased().everyHours(1).create();
  const {totals}=a.read();
  for (const name of scheduled) assert.equal(totals[name],1);
  assert.equal(totals.reviewOtherTriggers,undefined);
  assert.equal(totals.duplicateScheduledTriggers,undefined);
  a.app.ScriptApp.newTrigger(scheduled[1]).timeBased().everyHours(1).create();
  assert.equal(a.read().totals.duplicateScheduledTriggers,1);
});
