const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Checks the movement scene's `LOCO {...}` console lines collected by sim.ts (LOCO_OUT=1) against the engine's parser
// (movement_trace.rs locomotion_line: after `LOG `, the web text as is or the native JSON-quoted string, `LOCO ` then a
// JSON object) and the state fields the trace documents. node ledge-wall/loco-check.mjs <sim label>
import fs from 'node:fs';
import path from 'node:path';
const dir = `${LAB}/ledge-wall/sim/${process.argv[2]}`;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.loco.txt') ? [path.join(d, e.name)] : []));
const parse = (message) => { // locomotion_line, in JS
  let text = message.startsWith('LOG ') ? message.slice(4) : null; if (text === null) return null;
  if (text.startsWith('"')) { try { text = JSON.parse(text); } catch { return null; } }
  if (!text.startsWith('LOCO ')) return null;
  try { const v = JSON.parse(text.slice(5)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
};
const KEYS = ['t', 'gait', 'grounded', 'jump_count', 'glide', 'stunned', 'sliding'];
const ENUM = { gait: ['idle', 'walk', 'jog', 'run'], glide: ['closed', 'opening', 'gliding', 'closing'] };
let files = 0, lines = 0, bad = 0, dup = 0, secs = 0;
const seen = { gait: new Set(), glide: new Set(), jump_count: new Set(), stunned: new Set(), sliding: new Set(), grounded: new Set() };
const where = { stunned: new Set(), sliding: new Set(), glide: new Set() };
for (const f of walk(dir)) {
  files++;
  const L = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  const trace = fs.readFileSync(f.replace(/\.loco\.txt$/, '.jsonl'), 'utf8').split('\n').filter(Boolean);
  secs += JSON.parse(trace.at(-1)).t ?? 0;
  let prev = null, prevT = -Infinity;
  for (const l of L) {
    lines++;
    const web = parse('LOG ' + l), native = parse('LOG ' + JSON.stringify(l));
    const ok = web && native && JSON.stringify(web) === JSON.stringify(native) && JSON.stringify(Object.keys(web)) === JSON.stringify(KEYS)
      && Number.isInteger(web.t) && web.t > prevT && ENUM.gait.includes(web.gait) && ENUM.glide.includes(web.glide)
      && Number.isInteger(web.jump_count) && web.jump_count >= 0 && [web.grounded, web.stunned, web.sliding].every((b) => typeof b === 'boolean');
    if (!ok) { bad++; if (bad < 5) console.log('BAD', f, l); continue; }
    const st = JSON.stringify({ ...web, t: 0 });
    if (st === prev) dup++;
    prev = st; prevT = web.t;
    for (const k of Object.keys(seen)) seen[k].add(web[k]);
    const id = path.basename(f).replace(/__.*/, '');
    if (web.stunned) where.stunned.add(id); if (web.sliding) where.sliding.add(id.replace(/-r\d.*/, '')); if (web.glide !== 'closed') where.glide.add(id);
  }
}
console.log(`${files} runs, ${lines} lines (${(lines / secs).toFixed(1)} per s of trace), parser rejects ${bad}, repeated states ${dup}`);
for (const k of Object.keys(seen)) console.log(`  ${k}: ${[...seen[k]].sort().join(', ')}`);
console.log(`  stunned in: ${[...where.stunned].sort().join(', ')}`);
console.log(`  sliding in: ${[...where.sliding].sort().slice(0, 30).join(', ')}${where.sliding.size > 30 ? ' ...' : ''}`);
