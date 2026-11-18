const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Per-frame position difference: harness traces (sim/<label>) vs the live Bevy traces (traces/geo-bevy).
// node ledge-wall/posdiff.mjs <label> [regex] [--frames]
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const [label, re] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const showFrames = process.argv.includes('--frames');
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
const simRoot = `${ROOT}/ledge-wall/sim/${label}`;
let rows = [];
for (const f of walk(simRoot).sort()) {
  const rel = path.relative(simRoot, f).split(path.sep).join('/');
  if (re && !new RegExp(re).test(rel)) continue;
  const live = `${ROOT}/traces/geo-bevy/${rel}`;
  if (!fs.existsSync(live)) continue;
  const S = load(f), B = load(live);
  const n = Math.min(S.length, B.length);
  let mx = 0, my = 0, sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    const dx = S[i].pos[0] - B[i].pos[0], dy = S[i].pos[1] - B[i].pos[1];
    mx = Math.max(mx, Math.abs(dx)); my = Math.max(my, Math.abs(dy)); sx += dx * dx; sy += dy * dy;
    if (showFrames) console.log(`${i} t${B[i].t.toFixed(3)} live x${B[i].pos[0].toFixed(3)} y${B[i].pos[1].toFixed(3)} vr${B[i].extra.vel_requested.map((v) => v.toFixed(2)).join(',')} g${+B[i].grounded}${B[i].extra.scene_tick} | sim x${S[i].pos[0].toFixed(3)} y${S[i].pos[1].toFixed(3)} vr${S[i].extra.vel_requested.map((v) => v.toFixed(2)).join(',')} g${+S[i].grounded}${S[i].extra.scene_tick}`);
  }
  const end = `end x ${B[n - 1].pos[0].toFixed(2)}/${S[n - 1].pos[0].toFixed(2)} y ${B[n - 1].pos[1].toFixed(2)}/${S[n - 1].pos[1].toFixed(2)}`;
  rows.push({ rel, mx, my, rx: Math.sqrt(sx / n), ry: Math.sqrt(sy / n), end });
}
for (const r of rows) console.log(`${r.rel.padEnd(52)} max dx ${r.mx.toFixed(3)} dy ${r.my.toFixed(3)}  rms dx ${r.rx.toFixed(3)} dy ${r.ry.toFixed(3)}  ${r.end}`);
if (!re) {
  const q = (A, p) => { const s = [...A].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  const rms = rows.map((r) => Math.hypot(r.rx, r.ry));
  for (const suite of ['ledge', 'wall', 'hard-landing']) {
    const R = rows.filter((r) => r.rel.startsWith(suite + '/')).map((r) => Math.hypot(r.rx, r.ry));
    console.log(`${suite}: ${R.length} traces, position rms per run median ${q(R, 0.5).toFixed(3)} m, p90 ${q(R, 0.9).toFixed(3)}`);
  }
}
