import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const ctx=vm.createContext({});
vm.runInContext(readFileSync(new URL('./state-transfer.gs',import.meta.url),'utf8'),ctx);
const {shapiroStatePlan_:plan,shapiroStateValidateImport_:validate}=ctx;
const now=1700000000000;
const valid={'planning_snapshot_v3:week':'1','shipment_reconciled_week_v1:week':'complete','wfr_sheet_events_v2:sheet':'{"event":null}','brewing_created_file:file':String(now-1),'daily_measurement_migration_20261014_done':'1','post_idempotency:action:id':JSON.stringify({state:'done',savedAt:now-1,response:{ok:true}}),'packaging_request:id':JSON.stringify({savedAt:now-1,result:{ok:true}})};
test('preserve durable markers, completed receipts; no secrets, caches or mappings',()=>{
 const r=plan({...valid,QUALITY_WEBHOOK_SECRET:'never copy',CELLAR_LISTENER_SECRET:'never copy','brew_edit_tank:sheet':'2','fc_success_v1:sheet':'1'},now,[]);
 assert.equal(r.safe,true); assert.deepEqual(Object.keys(r.keep),Object.keys(valid)); assert.equal(r.counts.configNotCopied,2);
});
test('block in-flight, malformed, unflushed and unknown; expire completed receipts',()=>{
 const r=plan({'post_idempotency:x':JSON.stringify({state:'in_progress',startedAt:now-1}),'packaging_request:x':'bad','async_log_v1:x':'[]','unknown_key:id':'private','post_idempotency:expired':JSON.stringify({state:'done',savedAt:now-86400001,response:{ok:true}})},now,[]);
 assert.equal(r.safe,false);assert.equal(r.counts.blocked,4);assert.equal(r.counts.expired,1);assert.equal(r.unknown.unknown_key,1);
 assert.equal(plan({'unknown_key:id':'private'},now,['unknown_key:id']).safe,true);
});
const bundle={schema:1,source:'1ALuoqrBwhSVlIdJ56DCYFxmJhT9RRgoW0wD2dL6zXgUQsF1HVzR8J8QK',target:'1gMoMFhhvszpAuFYJw_rDP2UOpqbGBYXvt6GngHOFEe9Va_L_j139GIaV',capturedAt:now,properties:valid};
test('import refuses wrong project, expired bundle, unexpected config and collisions',()=>{
 const bytes=s=>Buffer.byteLength(s);
 assert.equal(validate(bundle,{QUALITY_EMAILJS_ENABLED:'false'},now,bytes).safe,true);
 assert.throws(()=>validate({...bundle,target:'wrong'},{},now,bytes));
 assert.throws(()=>validate(bundle,{},now+3600001,bytes));
 assert.throws(()=>validate({...bundle,properties:{...valid,QUALITY_WEBHOOK_SECRET:'bad'}},{},now,bytes));
 assert.throws(()=>validate(bundle,{'planning_snapshot_v3:week':'0'},now,bytes));
 assert.throws(()=>validate(bundle,{unrelated:'x'.repeat(420000)},now,bytes));
});
