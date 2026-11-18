const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Per-frame position error, harness replay (live-check/sim/<label>) vs the live traces it replays (<live root>).
// node live-check/posdiff.mjs <label> <live root rel. to locomotion> [regex] [--frames] [--json out]
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const args = process.argv.slice(2);
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const [label, liveRoot, re] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--json');
const showFrames = args.includes('--frames');
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
const simRoot = `${ROOT}/live-check2/sim/${label}`;
const rows = [];
for (const f of walk(simRoot).sort()) {
  const rel = path.relative(simRoot, f).split(path.sep).join('/');
  if (re && !new RegExp(re).test(rel)) continue;
  const live = `${ROOT}/${liveRoot}/${rel}`;
  if (!fs.existsSync(live)) continue;
  const S = load(f), B = load(live);
  const n = Math.min(S.length, B.length);
  let mx = 0, my = 0, s2 = 0, mxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = S[i].pos[0] - B[i].pos[0], dy = S[i].pos[1] - B[i].pos[1], d = Math.hypot(dx, dy);
    mx = Math.max(mx, Math.abs(dx)); my = Math.max(my, Math.abs(dy)); mxy = Math.max(mxy, d); s2 += d * d;
    if (showFrames) console.log(`${i} t${B[i].t.toFixed(3)} dt${B[i].dt.toFixed(4)} live x${B[i].pos[0].toFixed(3)} y${B[i].pos[1].toFixed(3)} vr${B[i].extra.vel_requested.map((v) => v.toFixed(2)).join(',')} g${+B[i].grounded}${B[i].extra.scene_tick} | sim x${S[i].pos[0].toFixed(3)} y${S[i].pos[1].toFixed(3)} vr${S[i].extra.vel_requested.map((v) => v.toFixed(2)).join(',')} g${+S[i].grounded}${S[i].extra.scene_tick}`);
  }
  rows.push({ rel, n, mx, my, rms: Math.sqrt(s2 / n), max: mxy, end: [B[n - 1].pos[0], B[n - 1].pos[1], S[n - 1].pos[0], S[n - 1].pos[1]] });
}
if (!showFrames) for (const r of rows) console.log(`${r.rel.padEnd(56)} rms ${r.rms.toFixed(3)} max ${r.max.toFixed(3)} (dx ${r.mx.toFixed(3)} dy ${r.my.toFixed(3)})  end live ${r.end[0].toFixed(2)},${r.end[1].toFixed(2)} sim ${r.end[2].toFixed(2)},${r.end[3].toFixed(2)}`);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
