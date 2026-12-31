// Only report counts. Remote sources, paths and hashes stay on the ephemeral runner.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

function snapshot(dir) {
  const result = new Map();
  for (const path of readdirSync(dir, {recursive: true})) {
    if (path === '.clasp.json') continue;
    const name = path.replace(/\.gs$/, '.js');
    if (result.has(name) || !/^(?:[^/]+\.js|appsscript\.json)$/.test(name)) {
      throw new Error('Unexpected source layout');
    }
    const value = readFileSync(join(dir, path), 'utf8').replace(/\r\n/g, '\n').trimEnd();
    result.set(name, name === 'appsscript.json' ? JSON.parse(value) : value);
  }
  return result;
}

const [source, ...copies] = process.argv.slice(2);
if (!['server', 'cellar-listener'].includes(source) || !copies.length) throw Error('Missing comparison inputs');
const reference = snapshot(source);
if (!reference.has('appsscript.json') || !reference.has(source === 'server' ? 'sharedShipmentPicking.generated.js' : 'Code.js')) throw Error('Incomplete build');
for (const dir of copies) {
  const other = snapshot(dir);
  const missing = [...reference.keys()].filter(key => !other.has(key));
  const extra = [...other.keys()].filter(key => !reference.has(key));
  const changed = [...reference.keys()].filter(key => other.has(key) && !isDeepStrictEqual(reference.get(key), other.get(key)));
  if (missing.length || extra.length || changed.length) {
    throw Error(source + ' drift: missing=' + missing.length + ', extra=' + extra.length +
      ', code=' + changed.filter(k => k.endsWith('.js')).length +
      ', bundle=' + changed.includes('sharedShipmentPicking.generated.js') +
      ', manifest=' + changed.includes('appsscript.json'));
  }
}
console.log(source + ': ' + reference.size + ' files matched in ' + copies.length + ' remote snapshots');
