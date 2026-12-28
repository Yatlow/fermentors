// Pure fixture. The real Apps Script handlers run with in-memory Google services.
// No trigger, outbound call or production id is provided to this context.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

export function createRuntime(files, props = new Map()) {
  const properties = {
    getProperty: key => props.get(key) ?? null,
    getProperties: () => Object.fromEntries(props),
    setProperty: (key,value) => props.set(key,value),
    deleteProperty: key => props.delete(key),
  };
  const triggers = [];
  const ScriptApp = {
    getProjectTriggers: () => [...triggers],
    deleteTrigger: trigger => { assert.ok(triggers.includes(trigger)); triggers.splice(triggers.indexOf(trigger),1); },
    newTrigger: handler => {
      const meta = {handler, getHandlerFunction: () => handler, getTriggerSourceId: () => meta.id || ''};
      return {
        timeBased() { return this; },
        everyMinutes(n) { meta.minutes=n; return this; },
        everyHours(n) { meta.hours=n; return this; },
        forSpreadsheet(id) { meta.id=id; return this; },
        onEdit() { return this; },
        create() { triggers.push(meta); return meta; },
      };
    },
  };
  const cache = new Map();
  const app = vm.createContext({
    console:{log(){},warn(){},error(){}}, Logger:{log(){}}, ScriptApp,
    PropertiesService:{getScriptProperties:() => properties},
    CacheService:{getScriptCache:() => ({get:k=>cache.get(k),put:(k,v)=>cache.set(k,v)})},
    Utilities:{getUuid:()=>crypto.randomUUID(),formatDate:(_date,zone,format) => {
      assert.equal(zone,'Asia/Jerusalem');
      return format==='yyyy-MM-dd'?'2026-12-15':'12:20';
    }},
    LockService:{getScriptLock:()=>({waitLock(){},tryLock:()=>true,releaseLock(){}})},
    ContentService:{MimeType:{JSON:'json'},createTextOutput:body=>({setMimeType:()=>body})},
    authenticateFirebaseRequest_:token => {
      if (token !== 'fixture') throw Error('Unauthorized');
      return {email:'operator@example.invalid'};
    },
  });
  for (const filename of files) {
    vm.runInContext(readFileSync(filename,'utf8'), app, {filename});
  }
  return {app,props,triggers};
}

export function syntheticMeasurements() {
  const files = ['post','sheetsApiFastPath','batchDataExtractionService','addFermentationMeasurement',
    'operationReceipt','asyncLogTrigger'].map(n=>'server/'+n+'.js');
  const header = ['תאריך','שעה','סוכר','טמפרטורה','לחץ','pH','גיזוז','הערות'];
  const writes = [];
  let row;
  const submit = (runtime,id,reading) => {
    const {app} = runtime;
    app.Sheets = {Spreadsheets:{Values:{
      get(sheet,range) {
        assert.equal(sheet,'fixture');
        if (range==='A:H') return {values:row?[header,row]:[header]};
        assert.equal(range,'A2:H2');
        return {values:[row]};
      },
      update(body,sheet,range,options) {
        assert.equal(sheet,'fixture'); assert.equal(range,'A2:H2'); assert.ok(!row);
        row = Array.from(body.values[0]);
        writes.push({valueInputOption:options.valueInputOption,data:[{...body,range}]});
      },
      batchUpdate(body,sheet) {
        assert.equal(sheet,'fixture'); assert.ok(row);
        for (const update of body.data) {
          assert.match(update.range,/^[C-H]2$/);
          row[update.range.charCodeAt(0)-65]=update.values[0][0];
        }
        writes.push(body);
      },
    }}};
    const payload = {idToken:'fixture',action:'addFermentationMeasurements',requestId:id,
      readings:[{tankId:'10',tankNumber:10,sheetUrl:'fixture',batchNumber:'9901',...reading}]};
    const result = JSON.parse(app.doPost({postData:{contents:JSON.stringify(payload)}}));
    assert.ok(result.success && result.results[0].success,JSON.stringify(result));
    return result;
  };
  const old = createRuntime(files);
  const first = {temp:7.5, pressure:0.8, plato:3.1, notes:'בדיקה'};
  const initial = submit(old,'migration-test-1',first);
  assert.equal(initial.results[0].result.overwritten,false);
  assert.equal(old.triggers.length,1);
  assert.equal(old.triggers[0].minutes,5);
  const preserved = new Map([...old.props].filter(([k])=>k.startsWith('post_idempotency:')));
  const next = createRuntime(files,preserved);
  assert.equal(submit(next,'migration-test-1',first).duplicate,true);
  assert.equal(writes.length,1);
  const confirmed = submit(next,'migration-test-2',{temp:6.5,notes:'עדכון'});
  assert.equal(confirmed.results[0].result.overwritten,true);
  assert.equal(submit(next,'migration-test-2',{temp:6.5,notes:'עדכון'}).duplicate,true);
  assert.equal(writes.length,2);
  assert.equal(next.triggers.length,1);
  assert.deepEqual(row,['15/12/2026','12:20',3.1,6.5,0.8,'','','בדיקה | עדכון']);
  return JSON.parse(JSON.stringify({header,writes,row,confirmed}));
}
