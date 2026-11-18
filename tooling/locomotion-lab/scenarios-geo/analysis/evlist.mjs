// Event list per trace for a suite dir: node evlist.mjs <suite-subpath e.g. hard-landing> [id-regex]
import { TR, walk, load, writeOut } from './lib.mjs';
import { events, fmtEv } from './events.mjs';
const [sub, re] = process.argv.slice(2);
let out = '';
for (const f of walk(`${TR}/${sub}`)) {
  const t = load(f);
  if (re && !new RegExp(re).test(t.id)) continue;
  out += `${t.id} r${t.rep}: ${fmtEv(events(t))}\n`;
}
writeOut(`evlist-${sub.replace(/\//g, '_')}${re ? '-' + re.replace(/\W/g, '') : ''}.txt`, out);
console.log(out);
