#!/usr/bin/env node
// node cmp-live.mjs <trace.jsonl | dir> [...]: a live format-1 trace of a free-run scenario (Unity or Bevy) against the
// recorded window it came from and the simulator's prediction (sim-out/<id>.sim.json, conv run). Scenario t minus the
// case's lead-in = window t. Per trace: worst / end horizontal and vertical gap to the recording and to the sim, the
// airborne stretches (takeoff, landing, apex, landing place) side by side. Kata qmt7.
import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const free = path.dirname(here);
const files = process.argv.slice(2).flatMap((p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(p, f)) : [p]));
const r2 = (x) => +x.toFixed(2);
function airs(fr) {
  const res = [];
  for (let i = 1; i < fr.length; i++) {
    if (fr[i].grounded || !fr[i - 1].grounded) continue;
    let e = i; while (e + 1 < fr.length && !fr[e + 1].grounded) e++;
    const L = Math.min(e + 1, fr.length - 1);
    if (fr[L].t - fr[i].t >= 0.1) res.push(`${r2(fr[i].t)}-${fr[L].grounded ? r2(fr[L].t) : '…'} apex ${r2(Math.max(...fr.slice(i, L + 1).map((x) => x.pos[1])))} at ${fr[L].pos.map(r2).join(',')}`);
    i = e;
  }
  return res;
}
function gap(live, ref) {
  let h = 0, v = 0, j = 0;
  for (const f of live) {
    while (j + 1 < ref.length && Math.abs(ref[j + 1].t - f.t) <= Math.abs(ref[j].t - f.t)) j++;
    h = Math.max(h, Math.hypot(f.pos[0] - ref[j].pos[0], f.pos[2] - ref[j].pos[2])); v = Math.max(v, Math.abs(f.pos[1] - ref[j].pos[1]));
  }
  const a = live[live.length - 1].pos, b = ref[Math.min(j, ref.length - 1)].pos;
  return `max H ${r2(h)} V ${r2(v)}, end H ${r2(Math.hypot(a[0] - b[0], a[2] - b[2]))} V ${r2(a[1] - b[1])}`;
}
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const h = lines.find((l) => l.type === 'header');
  const id = h.scenario.replace(/^free-/, '');
  const caseFile = path.join(free, 'cases', `${id}.case.json`), simFile = path.join(free, 'sim-out', `${id}.sim.json`);
  if (!fs.existsSync(caseFile)) { console.log(`${f}: ${h.scenario} is not a free-run scenario`); continue; }
  const c = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  const live = lines.filter((l) => l.type === 'frame').map((x) => ({ t: x.t - c.lead, pos: x.pos, grounded: x.grounded })).filter((x) => x.t >= -1e-6);
  const sim = JSON.parse(fs.readFileSync(simFile, 'utf8'));
  const trace = sim.frames.trace, conv = sim.frames.conv.filter((x) => !x.lead);
  const end = trace[trace.length - 1].t;
  const lw = live.filter((x) => x.t <= end + 1e-6);
  console.log(`== ${path.basename(f)} (${h.client}) ${c.run} ${sim.window.join('-')} s: ${c.what}`);
  console.log(`   vs recording: ${gap(lw, trace)} | vs sim (fixed camera): ${gap(lw, conv)}`);
  console.log(`   air live:      ${airs(lw).join(' | ') || '-'}`);
  console.log(`   air recording: ${airs(trace).join(' | ') || '-'}`);
  console.log(`   air sim:       ${airs(conv).join(' | ') || '-'}`);
}
