import test from 'node:test';
import assert from 'node:assert/strict';
import {planReceipts} from './receipt-plan.mjs';
test('preserve replay receipts and exclude credentials',()=>{
 const now=Date.now(), day=86400000;
 const p={'post_idempotency:a':JSON.stringify({state:'done',savedAt:now,response:{ok:true}}),'post_idempotency:b':JSON.stringify({state:'done',savedAt:now-2*day,response:{}}),'packaging_request:c':JSON.stringify({savedAt:now-13*day,result:{}}),QUALITY_WEBHOOK_SECRET:'fixture'};
 const r=planReceipts(p,now);
 assert.deepEqual(Object.keys(r.keep),['post_idempotency:a','packaging_request:c']);
 assert.equal(r.counts.expired,1); assert.equal(r.safeForReceiptTransfer,true);
});
test('block interrupted or malformed receipts even when old',()=>{
 const now=Date.now();
 const r=planReceipts({'post_idempotency:a':JSON.stringify({state:'in_progress',startedAt:now-3*86400000}),'packaging_request:b':'bad'},now);
 assert.equal(r.counts.blocked,2); assert.equal(r.safeForReceiptTransfer,false);
});
