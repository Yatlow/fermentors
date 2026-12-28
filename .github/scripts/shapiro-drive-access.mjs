// Read only metadata for the default files already referenced by the deployment.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const source = name => readFileSync('server/'+name+'.js','utf8');
const constant = (file,name) => source(file).match(new RegExp('const '+name+'\\s*=\\s*[\\x22\\x27]([a-zA-Z0-9_-]+)'))?.[1];
const resources = [
  ['brew destination',constant('batchDataExtractionService','BREW_FOLDER_ID'),'folder','canAddChildren'],
  ['media destination',constant('QUALITY_REPORT_SERVICE','Q_MEDIA_ROOT'),'folder','canAddChildren'],
  ['quality',constant('QUALITY_REPORT_SERVICE','Q_SHEET_ID'),'spreadsheet','canEdit'],
  ['logs',constant('post','LOG_SHEET_ID'),'spreadsheet','canEdit'],
  ['packaging',constant('logPackagingToMasterSheet','MASTER_PACKAGING_SPREADSHEET_ID'),'spreadsheet','canEdit'],
];
for (const type of ['SINGLE','DOUBLE','TRIPLE']) {
  const id=source('BREWING_SHEET_SERVICE').split('getProperty("BREWING_TEMPLATE_'+type+'_ID")')[1]?.match(/^\s*\|\|\s*"([\w-]+)"/)?.[1];
  resources.push([type+' template',id,'spreadsheet','canCopy']);
}
if (resources.some(r=>!r[1]) || new Set(resources.map(r=>r[1])).size!==8) throw Error('Unexpected resource configuration');
if (process.argv[2]!=='--config-only') {
  const {initAuth,getUserInfo}=await import(join(process.argv[2],'@google/clasp/build/src/auth/auth.js'));
  const {credentials}=await initAuth({authFilePath:process.argv[3]}).catch(()=>{throw Error('Staging authorization unavailable');});
  if ((await getUserInfo(credentials))?.email!=='app@shapirobeer.co.il') throw Error('Unexpected identity');
  for (const [label,id,type,capability] of resources) {
    try {
      const {data}=await credentials.request({
        method:'GET', maxRedirects:0,
        url:'https://www.googleapis.com/drive/v3/files/'+id+'?supportsAllDrives=true&fields=trashed,mimeType,capabilities('+capability+')'
      });
      if (data.trashed!==false || data.mimeType!=='application/vnd.google-apps.'+type ||
          data.capabilities?.[capability]!==true) throw Error();
      console.log(label+' '+capability+' verified');
    } catch(error) {
      console.error(label+' default failed '+capability+' ('+(Number(error?.response?.status)||'metadata')+')');
      process.exitCode=1;
    }
  }
}
