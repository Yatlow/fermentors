import test from 'node:test';
import assert from 'node:assert/strict';
import {planTriggers} from './trigger-plan.mjs';
test('preserves all eight timer duties and routes edit targets',()=>{
 const p=planTriggers([{spreadsheetId:'a',tankNumber:2,action:0},{spreadsheetId:'b',tankNumber:3,action:1}]);
 assert.equal(p.mainTimers.length,7);
 assert.equal(p.listenerTimers.length,1);
 assert.equal(p.main[0].handler,'brewingSheetOnEdit');
 assert.equal(p.listener[0].handler,'cellarSheetOnEdit');
 assert.deepEqual(p.mainTimers.find(t=>t[0]==='calculateWeeklyStyleAverages'),['calculateWeeklyStyleAverages','weekday','SATURDAY',9]);
});
test('rejects duplicate and invalid targets',()=>{
 const a={spreadsheetId:'a',tankNumber:2,action:0};
 assert.throws(()=>planTriggers([a,a]));
 assert.throws(()=>planTriggers([{...a,action:2}]));
 assert.throws(()=>planTriggers([{...a,tankNumber:1}]));
});
