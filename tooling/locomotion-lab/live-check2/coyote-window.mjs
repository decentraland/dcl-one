const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Coyote window in practice: press time after the last frame at the top height vs outcome (coyote = launch within
// 0.12 s of the press; air = held, then launch), Unity (traces/geo-unity/ledge) vs a harness sweep (coyote-sweep.sh).
// node live-check2/coyote-window.mjs <label> [root rel. to locomotion, default live-check2/sim/cw-<label>]  -> live-check2/out/coyote-window-<label>.txt
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const label = process.argv[2];
const broot = process.argv[3] ?? `live-check2/sim/cw-${label}`;
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
function sample(file) {
  const L = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const h = L[0], fr = L.filter((l) => l.type === 'frame');
  if (!/coyote-p|dj-ledge-press0\.(35|45|55)/.test(h.scenario)) return null;
  const yo = h.client === 'bevy' ? 0 : 0.08, top = /dj-/.test(h.scenario) ? 4.7 : +h.scenario.match(/-h([\d.]+)-/)[1];
  const Y = (f) => f.pos[1] - yo;
  const vy = (i) => (i > 0 ? (fr[i].pos[1] - fr[i - 1].pos[1]) / fr[i].dt : 0);
  const k = fr.findIndex((f) => Y(f) < top - 0.1);
  const lastTop = fr.findLastIndex((f, i) => (k < 0 || i <= k) && Y(f) > top - 0.01);
  const p = fr.findIndex((f, i) => i > 0 && f.in.jump && !fr[i - 1].in.jump);
  if (p < 0 || lastTop < 0) return null;
  const j = fr.findIndex((f, i) => i > p && vy(i) > 1);
  const dt = j >= 0 ? fr[j].t - fr[p].t : null;
  const out = dt == null ? 'none' : dt <= 0.12 ? 'coyote' : dt <= 0.4 ? 'air' : 'none';
  const cross = fr.findIndex((f) => f.pos[0] < 130); // the centre passes the edge (x 130, walking west)
  return { d: fr[p].t - fr[lastTop].t, e: cross >= 0 ? fr[p].t - fr[cross].t : null, out };
}
function summary(S0, name, key) {
  const S = S0.map((s) => ({ ...s, d: s[key] })).filter((s) => s.d != null);
  const pos = S.filter((s) => s.d > 0);
  const c = pos.filter((s) => s.out === 'coyote').map((s) => s.d), a = pos.filter((s) => s.out === 'air').map((s) => s.d);
  let t = `${name}, s after ${key === 'd' ? 'the last frame at the top height' : 'the centre passed the edge'}: ${S.length} presses (${pos.length} after); latest coyote ${c.length ? Math.max(...c).toFixed(3) : '-'} s, earliest air ${a.length ? Math.min(...a).toFixed(3) : '-'} s\n  coyote / air\n`;
  for (let b = 0.06; b < 0.2; b += 0.02) {
    const n = (o) => pos.filter((s) => s.out === o && s.d >= b && s.d < b + 0.02).length;
    t += `  ${b.toFixed(2)}-${(b + 0.02).toFixed(2)}  ${n('coyote')} / ${n('air')}\n`;
  }
  return t;
}
const U = walk(`${ROOT}/traces/geo-unity/ledge`).map(sample).filter(Boolean);
const B = walk(`${ROOT}/${broot}`).map(sample).filter(Boolean);
let txt = '';
for (const key of ['d', 'e']) txt += summary(U, 'Unity (recorded)', key) + summary(B, `${label} (${broot})`, key);
fs.writeFileSync(`${ROOT}/live-check2/out/coyote-window-${label}.txt`, txt);
console.log(txt);
