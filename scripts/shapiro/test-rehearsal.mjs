import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomUUID, createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRuntime, syntheticMeasurements } from './synthetic-measurements.mjs';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(host)) throw Error('Local Firestore emulator required');
const project='demo-fermentors';
const base='projects/'+project+'/databases/(default)/documents';
function request(path,method='get',payload) {
  const raw=execFileSync('curl',['-q','--noproxy','*','-gsS','--max-time','10','-w','\n%{http_code}',
    '-H','Authorization: Bearer owner','-H','Content-Type: application/json','-X',method.toUpperCase(),
    ...(payload?['--data-binary',payload]:[]),'http://'+host+'/v1/'+base+path],{encoding:'utf8'});
  return {getContentText:()=>raw.slice(0,-4), getResponseCode:()=>Number(raw.slice(-3))};
}
function data(path,fields) {
  const r=fields?request(path,'patch',JSON.stringify({fields})):request(path);
  assert.equal(r.getResponseCode(),200,r.getContentText());
  return JSON.parse(r.getContentText());
}
const stringValue = value => ({stringValue:value});
function emulatorApp(files) {
  const state=createRuntime(files);

  const {app}=state;
  app.FIREBASE_PROJECT_ID=project;
  app.ScriptApp.getOAuthToken=()=>'fixture';
  app.UrlFetchApp={fetch:(url,options={})=>{
    const prefix='https://firestore.googleapis.com/v1/'+base;
    if(!url.startsWith(prefix)) throw Error('Non-emulator service not allowed');
    const path=url.slice(prefix.length);
    const [key,query]=path.split('?');
    const params=new URLSearchParams(query);
    // The emulator PATCH handler reads a timestamp precondition as base version zero
    // (1.19.8 and 1.23.0). Preserve the exact mask and timestamp via its Commit API.
    // Never remove the concurrency check or retry a rejected conditional operation.
    if (options.method==='patch' && params.has('currentDocument.updateTime')) {
      const fields=JSON.parse(options.payload).fields;
      const fieldPaths=params.getAll('updateMask.fieldPaths');
      assert.deepEqual([...fieldPaths].sort(),Object.keys(fields).sort());
      const updateTime=params.get('currentDocument.updateTime');
      assert.ok(updateTime && Number.isFinite(Date.parse(updateTime)));
      const committed=request(':commit','post',JSON.stringify({writes:[{
        update:{name:base+key,fields},updateMask:{fieldPaths},currentDocument:{updateTime},
      }]}));
      if(committed.getResponseCode()!==200) return committed;
      return request(key);
    }
    return request(path,options.method,options.payload);
  }};
  return state;
}

test('authenticated handler simulation, recovery after handoff and real emulator history',()=>{
  const {confirmed,row}=syntheticMeasurements();
  if (process.env.SYNTHETIC_READBACK) {
    assert.deepEqual(JSON.parse(process.env.SYNTHETIC_READBACK),row);
  }
  const {app}=emulatorApp(['server/sheetSyncOutbox.js']);
  const requestId='migration-test-2';
  data('/fermentors/10',{batchNumber:stringValue('9901'),latestSheetSyncRequestId:stringValue(requestId)});
  const job=data('/sheetSyncJobs/'+requestId,{requestId:stringValue(requestId),action:stringValue(confirmed.action),
    readingsJson:stringValue(JSON.stringify([{tankId:'10',batchNumber:'9901'}]))});
  for(let pass=0;pass<2;pass++) app.sheetSyncReconcileMeasurements_(job,confirmed);
  const history=data('/brews/9901/measurements').documents;
  assert.equal(history.length,1);
  assert.equal(history[0].fields.temp.doubleValue,6.5);
  assert.equal(history[0].fields.notes.stringValue,row[7]);
  app.sheetSyncDeleteJob_(requestId);
  assert.equal(request('/sheetSyncJobs/'+requestId).getResponseCode(),404);
});

test('a second worker cannot claim a stale version of the same job',()=>{
  const {app}=emulatorApp(['server/sheetSyncOutbox.js','server/brewSheetCreationOutbox.js']);
  const path='/brewSheetCreationJobs/9903';
  const pending=data(path,{state:stringValue('queued')});
  assert.equal(app.brewCreatePatchJob_('9903',{state:'creating'},pending.updateTime),true);
  assert.equal(app.brewCreatePatchJob_('9903',{state:'ready'},pending.updateTime),false);
  assert.equal(data(path).fields.state.stringValue,'creating');
});

test('brew retry after lost response reuses the original file, publishes one pending brew',()=>{
  const {app}=emulatorApp(['server/sheetSyncOutbox.js','server/brewSheetCreationOutbox.js']);
  const path='/brewSheetCreationJobs/9902';
  data(path,{state:stringValue('queued'),batchNumber:stringValue('9902'),tankType:stringValue('single'),tankNumber:stringValue('11')});
  let copies=0;
  app.brewingSheetCreate_=()=>{copies++;return {id:'fixture',name:'test',url:'fixture'};};
  app.SpreadsheetApp={openById:()=>({getSheets:()=>[{getDataRange:()=>({getDisplayValues:()=>[
    ['','סוג:','','אצווה:'],['','','','הכנסת לתת'],['','','','הוצאה לבישול'],
  ]})}]})};
  app.DriveApp={getFileById:id=>{assert.equal(id,'fixture');return {};}};
  const publish=app.brewCreatePublishPending_;
  app.brewCreatePublishPending_=(...args)=>{publish(...args);throw Error('Simulated dropped acknowledgement');};
  assert.equal(app.processPendingBrewSheetCreationJobs_('9902').failed,1);
  assert.equal(data(path).fields.fileId.stringValue,'fixture');
  app.brewCreatePublishPending_=publish;
  assert.equal(app.processPendingBrewSheetCreationJobs_('9902').ready,1);
  assert.equal(app.processPendingBrewSheetCreationJobs_('9902').found,0);
  assert.equal(copies,1);
  assert.equal(data('/pendingBrews/9902').fields.fileId.stringValue,'fixture');
  assert.equal(data(path).fields.state.stringValue,'ready');
  assert.equal(JSON.parse(data('/brews/9902').fields.brewSheetRowMapJson.stringValue).blocks['1']['__sheetRow.stage.mashIn'],'2');
});

test('brew and cellar edit handlers follow tank transitions exactly once',()=>{
  const main=createRuntime(['server/BREWING_SHEET_SERVICE.js','server/asyncLogTrigger.js']);
  main.app.parseAction=Number;
  const listener=createRuntime(['cellar-listener/Code.js']);
  const tanks=Array.from({length:19},(_,i)=>({id:String(i+1),
    data:{tankNumber:i+1,action:i===1?0:1,batchNumber:'9901',sheetUrl:'fixture'+i}}));
  listener.app.listFermentors_=()=>tanks;
  listener.app.publishCellarListenerStatusSafe_=()=>{};
  function reconcile() {
    main.app.ensureAsyncLogTrigger_();
    main.app.brewingSheetReconcileEditTriggers_(tanks);
    listener.app.setupCellarListenerService();
  }
  reconcile();reconcile();
  assert.equal(main.triggers.length,2);
  assert.equal(main.triggers.find(t=>t.handler==='brewingSheetOnEdit').id,'fixture1');
  assert.equal(listener.triggers.length,18);
  assert.equal(listener.triggers.filter(t=>t.hours===1).length,1);
  tanks[1].data.action=1;
  reconcile();reconcile();
  assert.deepEqual(main.triggers.map(t=>t.minutes),[5]);
  assert.equal(listener.triggers.length,19);
  assert.equal(listener.app.cellarListenerStatus_().listenerCount,18);
  assert.equal(listener.props.has('cellar_listener:fixture0'),false);
  tanks[1].data.action=3;
  reconcile();
  assert.equal(listener.props.has('cellar_listener:fixture1'),false);
  assert.equal(listener.triggers.length,18);
});

test('packaging handoff preserves the separate 14-day record and avoids a second row',()=>{
  const files=['server/logPackagingToMasterSheet.js'];
  const old=createRuntime(files);
  let writes=0;
  old.app.Sheets={Spreadsheets:{Values:{get:()=>({values:[['headers']]}),update:()=>{writes++;}}}};
  old.app.getMasterPackagingSheetTitle_=()=>'fixture';
  old.app.logToSheet=()=>{};
  const job={requestId:'fixture',productLabel:'fixture',quantity:5,batchNumber:'9901'};
  assert.equal(old.app.logPackagingToMasterSheet(job).row,2);
  const latest=createRuntime(files,new Map(old.props));
  assert.equal(latest.app.logPackagingToMasterSheet(job).duplicate,true);
  assert.equal(writes,1);
});

for (const mode of ['disabled','sent','uncertain']) {
  test('quality route with intercepted mail and duplicate delivery: '+mode, async()=>{
    const {app,props}=emulatorApp(['server/post.js']);
    const worker=readFileSync('server/QUALITY_REPORT_SERVICE.js','utf8')
      .replace("const Q_PROJECT = 'fermenter-dashboard-bada3';","const Q_PROJECT = 'demo-fermentors';");
    vm.runInContext(worker,app);
    const secret=randomUUID()+randomUUID();
    props.set('QUALITY_WEBHOOK_SECRET',secret);
    props.set('QUALITY_EMAILJS_ENABLED',String(mode!=='disabled'));
    props.set('QUALITY_EMAILJS_PRIVATE_KEY','synthetic');
    app.Utilities.computeHmacSha256Signature=(message,key)=>Array.from(createHmac('sha256',key).update(message).digest());
    app.Utilities.formatDate=()=>'15/12/2026';
    const id=randomUUID();
    const path='/qualitySubmissions/'+id;
    data(path,{status:stringValue('queued'),report:{mapValue:{fields:{
      customer:stringValue('fixture'),beer:stringValue('test'),batch:stringValue('9901'),
      reporter:stringValue('test'),type:stringValue('test'),description:stringValue('fixture'),packageType:stringValue('test')
    }}}});
    let sent=0, status='';
    const rows=[];
    const statusCell={getDisplayValue:()=>status,setValue:s=>{status=s;}};
    app.SpreadsheetApp={flush(){},openById:()=>({getSheetByName:()=>({getRange:()=>statusCell})})};
    app.qReadSheet_=()=>({sheet:{getRange:()=>({setValues:r=>rows.push(...r)})},rows,last:5});
    const emulatorFetch=app.UrlFetchApp.fetch;
    app.UrlFetchApp.fetch=(url,options)=>{
      if(url!=='https://api.emailjs.com/api/v1.0/email/send') return emulatorFetch(url,options);
      const mail=JSON.parse(options.payload);
      assert.ok(mail.template_params.resEmail==='brewcrew@shapirobeer.co.il');
      assert.ok(mail.template_params.title.includes('#1'));
      sent++;
      if(mode==='uncertain')throw Error('Synthetic email timeout');
      return {getResponseCode:()=>200};
    };
    const client=vm.createContext({createHmac,createHash,AbortSignal,console,dispatchSecret:{value:()=>secret},
      appsScriptEndpoint:{value:()=>'https://script.google.com/macros/s/fixture/exec'},
      fetch:async(_url,opt)=>({ok:true,json:async()=>JSON.parse(app.doPost({postData:{contents:opt.body}}))})});
    const src=readFileSync('functions/index.mjs','utf8');
    vm.runInContext(src.slice(src.indexOf('async function dispatchNow('),src.indexOf('export const qualityReport=')),client);
    const first=await client.dispatchNow(id);
    assert.equal(first?.ticket,'1');
    assert.equal((await client.dispatchNow(id))?.ticket,'1');
    assert.equal(rows.length,1);
    assert.equal(sent,mode==='disabled'?0:1);
    const fields=data(path).fields;
    assert.equal(fields.status.stringValue,'completed');
    assert.equal(fields.notificationStatus.stringValue,mode);
  });
}
