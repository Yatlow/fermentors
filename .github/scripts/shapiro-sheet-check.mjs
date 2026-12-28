// Only a spreadsheet created by this process may be read, changed or moved to Trash.
// Never let the caller supply a file ID, URL or an alternate Google account.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';

const [claspDir, authFilePath, fixture] = process.argv.slice(2);
const {initAuth,getUserInfo}=await import(join(claspDir,'@google/clasp/build/src/auth/auth.js'));
const {header,writes,row} = JSON.parse(readFileSync(fixture,'utf8'));
if (writes.length!==2 || header.length!==8 || row.length!==8 ||
    writes.some(w=>w.data.some(d=>!/^([C-H]2|A2:H2)$/.test(d.range)))) throw Error('Invalid fixture');
let step='authentication';
async function main() {
  const {credentials}=await initAuth({authFilePath});
  if ((await getUserInfo(credentials))?.email !== 'app@shapirobeer.co.il') throw Error();
  const sheets='https://sheets.googleapis.com/v4/spreadsheets';
  const request = async (method,url,data) =>
    (await credentials.request({url,method,data,retry:false,maxRedirects:0})).data;
  step='create isolated spreadsheet';
  const name = 'Shapiro migration test ' + crypto.randomUUID();
  const fresh = await request('POST',sheets,{
    properties:{title:name,locale:'en_GB',timeZone:'Asia/Jerusalem'},
    sheets:[{properties:{title:'Isolated'}}],
  });
  const id=fresh.spreadsheetId;
  if (!/^[\w-]{12,}$/.test(id||'') || fresh.properties.title!==name) throw Error();
  const url=sheets+'/'+id+'/values';
  try {
    step='write synthetic header';
    await request('PUT',url+'/A1:H1?valueInputOption=RAW',{values:[header]});
    for (const [index,write] of writes.entries()) {
      step='write synthetic measurement '+(index+1);
      // Keep the test date/time as text to avoid locale-dependent display differences.
      const data=write.data.map(entry=>({...entry,values:entry.values.map(r=>r.map((v,i)=>
        entry.range==='A2:H2' && i<2 ? "'"+v:v))}));
      await request('POST',url+':batchUpdate',{...write,data});
      step='read back synthetic measurement '+(index+1);
      const {values}=await request('GET',url+'/A1:H3?valueRenderOption=UNFORMATTED_VALUE');
      if (values.length!==2 || !isDeepStrictEqual(values[0],header) ||
          !isDeepStrictEqual(values[1],index===0?writes[0].data[0].values[0]:row)) throw Error();
      console.log('Sheets round trip '+(index+1)+' passed');
    }
  } finally {
    const prior=step;
    step='trash the disposable test spreadsheet';
    const result=await request('PATCH','https://www.googleapis.com/drive/v3/files/'+id+'?fields=trashed',{trashed:true});
    if (!result.trashed) throw Error();
    console.log('Test spreadsheet moved to Trash');
    step=prior;
  }
}
// Google errors may contain request details. Never emit their contents.
main().catch(error=>{
  const status=Number(error?.response?.status);
  const reason=error?.response?.data?.error?.details?.find(d=>d.reason)?.reason;
  console.error('Failed at '+step+' ('+(status||'validation')+')'+
    (['SERVICE_DISABLED','ACCESS_TOKEN_SCOPE_INSUFFICIENT','PERMISSION_DENIED'].includes(reason)?' '+reason:''));
  process.exitCode=1;
});
