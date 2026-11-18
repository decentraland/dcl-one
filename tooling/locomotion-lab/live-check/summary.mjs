const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Per-class table: Unity-match counts (live, harness replay on the live frames, the earlier prediction = harness on the
// pre-fix live frames, pre-fix live), live/harness verdict disagreements, median per-trace RMS position error (x,y) harness vs live.
import fs from 'node:fs';
const O = LAB + '/live-check/out', SS = LAB + '/stairs-slopes/out';
const J = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const V = { live: { ...J(`${O}/verdicts-live.json`), ...J(`${O}/hardland-verdicts-live.json`) }, harness: { ...J(`${O}/verdicts-harness.json`), ...J(`${O}/hardland-verdicts-harness.json`) },
  pred: J(`${O}/verdicts-old-replay.json`), prefix: { ...J(`${SS}/verdicts-live.json`), ...J(`${O}/hardland-verdicts-prefix-live.json`) } };
const pdN = J(`${O}/posdiff-new.json`), pdO = J(`${O}/posdiff-old.json`);
function cls(id) {
  let m = id.match(/stairs-r[\d.]+-(up|down)-(walk|jog|run)/);
  if (m) return `stairs ${m[1]} ${m[2] === 'walk' ? 'walk' : 'jog/run'}`;
  m = id.match(/slope-a(\d+)-/);
  if (m) { const k = /stand4/.test(id) ? 'stand' : /S-walk-down/.test(id) ? 'S' : /-down-/.test(id) ? 'down' : /-up-/.test(id) ? 'up' : /across/.test(id) ? 'across' : 'jump'; return `slopes ${k} ${+m[1] >= 47 ? '>=47' : '<=46'}`; }
  if (/^hl-h10/.test(id)) return 'stun h10';
  if (/^hl-h4/.test(id)) return 'stun h4.7';
}
const idOf = (rel) => rel.split('/').pop().replace(/__fps.*$/, '');
const med = (A) => { const s = [...A].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const rows = new Map();
for (const id of Object.keys(V.live)) {
  const c = cls(id); if (!rows.has(c)) rows.set(c, { n: 0, live: 0, harness: 0, pred: 0, prefix: 0, dis: [], eN: [], eO: [] });
  const r = rows.get(c); r.n++;
  for (const k of ['live', 'harness', 'pred', 'prefix']) if (V[k][id] === 'M') r[k]++;
  if (V.live[id] !== V.harness[id]) r.dis.push(`${id} (live ${V.live[id]}, harness ${V.harness[id]})`);
}
for (const p of pdN) rows.get(cls(idOf(p.rel)))?.eN.push(p.rms);
for (const p of pdO) rows.get(cls(idOf(p.rel)))?.eO.push(p.rms);
let out = 'class                  n   live  harness  pred  prefix-live  disagree  err m (harness vs live, median per-trace RMS x,y)\n';
const tot = { n: 0, live: 0, harness: 0, pred: 0, prefix: 0, dis: 0 };
for (const [c, r] of rows) {
  out += `${c.padEnd(20)} ${String(r.n).padStart(3)}  ${String(r.live).padStart(5)}  ${String(r.harness).padStart(7)}  ${String(r.pred === 0 && /stun/.test(c) ? '-' : r.pred).padStart(4)}  ${String(r.prefix).padStart(11)}  ${String(r.dis.length).padStart(8)}  ${med(r.eN)?.toFixed(3)}  (max ${Math.max(...r.eN).toFixed(2)})\n`;
  for (const k of ['n', 'live', 'harness', 'pred', 'prefix']) tot[k] += r[k]; tot.dis += r.dis.length;
}
out += `${'total'.padEnd(20)} ${String(tot.n).padStart(3)}  ${String(tot.live).padStart(5)}  ${String(tot.harness).padStart(7)}  ${String(tot.pred).padStart(4)}  ${String(tot.prefix).padStart(11)}  ${String(tot.dis).padStart(8)}  ${med(pdN.map((p) => p.rms)).toFixed(3)}  (max ${Math.max(...pdN.map((p) => p.rms)).toFixed(2)})\n\nDisagreements:\n`;
for (const r of rows.values()) for (const d of r.dis) out += `  ${d}\n`;
fs.writeFileSync(`${O}/summary.txt`, out);
console.log(out);
