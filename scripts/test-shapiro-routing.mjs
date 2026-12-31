// Exercise the exact browser fallback and catch split routing before Hosting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';

const read = name => fs.readFileSync(name, 'utf8');
const workflow = name => read('.github/workflows/' + name + '.yml');
const urlPattern = /https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/g;
const live = read('src/config/runtimeConfig.ts').match(urlPattern)?.[0];
const preview = workflow('firebase-hosting-pull-request').match(urlPattern)?.[0];
assert.ok(live && preview && live !== preview);
assert.ok(workflow('firebase-hosting-pull-request').includes("number == 330 && '" + preview + "' || ''"));
assert.ok(workflow('firebase-hosting-merge').includes('needs: verify_backend'));
assert.ok(workflow('firebase-hosting-merge').includes('VITE_APPS_SCRIPT_URL: ' + live));
assert.ok(workflow('quality-report-deploy').includes('in ' + live + ')'));
assert.ok(workflow('apps-script-deploy').includes('promote server ' +
  JSON.parse(read('server/.clasp.json')).scriptId + ' ' + live.split('/').at(-2)));
assert.ok(workflow('apps-script-deploy').includes('promote cellar-listener ' +
  JSON.parse(read('cellar-listener/.clasp.json')).scriptId + ' '));
for (const file of fs.readdirSync('src', { recursive: true })) {
  if (/\.[tj]sx?$/.test(file) && !file.endsWith('runtimeConfig.ts')) {
    assert.equal(read(join('src', file)).match(urlPattern), null, 'Hard-coded route in ' + file);
  }
}
if (process.argv.includes('--built')) {
  const urls = new Set(fs.readdirSync('dist/assets').filter(p => p.endsWith('.js'))
    .flatMap(p => read(join('dist/assets', p)).match(urlPattern) || []));
  assert.equal(urls.size, 1, 'Multiple or missing built Apps Script endpoints');
  assert.ok(urls.has(live), 'Unexpected built Apps Script endpoint');
}

const compile = file => ts.transpileModule(read(file), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
for (const url of [preview,live]) {
  const requests = [];
  const client = {};
  const auth = { currentUser: {getIdToken: async () => 'synthetic'} };
  const browser = {
    console, performance, AbortController, crypto, window:{setTimeout,clearTimeout},
    fetch: async (target, options) => {
      requests.push([target, JSON.parse(options.body)]);
      return {ok:true, text:async () => JSON.stringify({success:true, result:{rawValue:180}})};
    },
  };
  vm.runInNewContext(compile('src/SERVICES/getAndPost/appsScriptClient.ts'), {
    ...browser, exports:client, require:name => name.endsWith('/firebase') ? {auth} : {runtimeConfig:{appsScriptUrl:url}},
  });
  let measurements = [];
  const packaging = {};
  vm.runInNewContext(compile('src/SERVICES/cellering/resolveFinalPackagingTotal.ts'), {
    ...browser, exports:packaging, require:name => name.endsWith('appsScriptClient') ? client :
      {getMeasurementsByBatch:async () => measurements},
  });
  const tank = {sheetUrl:'fixture',beerVolume:1000,batchNumber:'test'};
  const result = await packaging.resolveFinalPackagingTotal('bottles',tank,720);
  assert.equal(result.totalLiters,900);
  assert.equal(result.shrinkagePercent,-10);
  const [target, body] = requests[0];
  assert.equal(target,url);
  assert.equal(body.idToken,'synthetic');
  assert.equal(body.action,'checkLegacyPackagingCell');
  assert.equal(body.cellType,'kegs');
  assert.ok(body.requestId);
  measurements = [{notes:'סה"כ 180 ליטר'}];
  assert.equal((await packaging.resolveFinalPackagingTotal('bottles',tank,720)).totalLiters,900);
  assert.equal(requests.length,1,'History must suppress the fallback');
}
console.log('Shapiro release routing and authenticated packaging fallback verified');
