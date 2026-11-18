const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node parity-fixes/tools/diag-scenarios.mjs: parity scenarios (format 1, *.json under the scenario folders) whose
// events hold a diagonal (fwd and right both non-zero) at any time, with the time spent diagonal and whether keys are
// held at a jump press while diagonal (an air jump launch along a diagonal).
import * as fs from 'node:fs';
import * as path from 'node:path';
const ROOT = LAB;
const DIRS = ['scenarios', 'scenarios-fps', 'scenarios-geo', 'scenarios-jump', 'scenarios-kbd', 'scenarios-free',
  'double-jump/scenarios-dj', 'double-jump/scenarios-dj-ledge', 'double-jump/scenarios-dj-off', 'glider/scenarios-glide',
  'glider/scenarios-dj-off', 'freeplay/unity/scenarios', 'stages/S1-horizontal-60/scenarios',
  'stages/S2-horizontal-30-144/scenarios', 'stages/S3-dj-60/scenarios', 'stages/S3-jumps-60/scenarios'];
const walk = (p, out) => { if (!fs.existsSync(p)) return out; for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q, out); else if (e.name.endsWith('.json')) out.push(q); } return out; };
const rows = [];
let total = 0;
for (const d of DIRS) {
  for (const f of walk(path.join(ROOT, d), [])) {
    let s; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (s.format !== 1 || !Array.isArray(s.events)) continue;
    total++;
    const ev = [...s.events].sort((a, b) => a.t - b.t);
    let cur = { fwd: 0, right: 0, jump: false }, diagT = 0, diagJumps = 0, last = 0;
    for (const e of ev) {
      if ((cur.fwd && cur.right)) diagT += e.t - last;
      const next = { fwd: e.fwd ?? cur.fwd, right: e.right ?? cur.right, jump: e.jump ?? cur.jump };
      if (next.jump && !cur.jump && next.fwd && next.right) diagJumps++;
      cur = next; last = e.t;
    }
    if (cur.fwd && cur.right) diagT += (s.duration ?? last) - last;
    if (diagT > 0 || diagJumps > 0) rows.push({ dir: d, id: s.id ?? path.basename(f, '.json'), diagT, diagJumps, file: path.relative(ROOT, f).replaceAll('\\', '/') });
  }
}
console.log(`${rows.length} of ${total} format-1 scenarios hold a diagonal`);
const byDir = {};
for (const r of rows) (byDir[r.dir] ??= []).push(r);
for (const [d, rs] of Object.entries(byDir)) {
  console.log(`\n${d}: ${rs.length}`);
  for (const r of rs) console.log(`  ${r.id.padEnd(48)} diagonal ${r.diagT.toFixed(2)} s${r.diagJumps ? `, jump presses on a diagonal ${r.diagJumps}` : ''}`);
}
