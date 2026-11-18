#!/usr/bin/env node
const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Resync segments (segments/manifest.json, Kata qmt7): live traces of Bevy build A, Bevy build B and Unity against the
// recording each segment was cut from, and against each other.
//
//   node cmp-seg.mjs [--a <dir>] [--b <dir>] [--u <dir>] [--only <id-regex>] [--json <out.json>] [--grid 0.0166667]
//   defaults: traces/seg/bevy-A, traces/seg/bevy-B, traces/seg/unity (searched recursively; a trace belongs to the
//   segment its header names). A missing client is skipped.
//
// Time: live t - lead = window t (the lead-in is not compared). Per trace against the recording (rec) and per client pair
// (each client's first repeat; the repeats of one client against each other give its own noise):
//  - position: max / mean horizontal gap, max vertical gap (Unity's capsule rests 0.08 m higher: when both start grounded
//    within 0.2 m, the first-frame y difference is removed);
//  - speed: horizontal speed from positions over +-0.05 s, RMS and max difference (m/s);
//  - time: first divergence (horizontal gap > 0.5 m for 0.1 s), airborne stretches matched in order: mean |takeoff| and
//    |landing| time difference, and the count of stretches;
//  - outcome: end gap (horizontal / vertical), apex difference, left the scene (x or z outside 0..160); "same" when the
//    end gap is <= 1 m horizontally and <= 0.5 m vertically, the stretch count matches and neither left the scene.
// Prints one block per segment and a summary per comparison.
import fs from 'node:fs';
import path from 'node:path';

const LOCO = LAB;
const FREE = `${LOCO}/scenarios-free`;
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const DIRS = { A: opt('a', `${LOCO}/traces/seg/bevy-A`), B: opt('b', `${LOCO}/traces/seg/bevy-B`), U: opt('u', `${LOCO}/traces/seg/unity`) };
const only = new RegExp(opt('only', '.'));
const STEP = +opt('grid', String(1 / 60));
const manifest = JSON.parse(fs.readFileSync(opt('manifest', `${FREE}/segments/manifest.json`), 'utf8'));
const r2 = (x) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 100) / 100);

function walk(d) {
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : []));
}
function parse(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return { header: lines.find((l) => l.type === 'header'), frames: lines.filter((l) => l.type === 'frame') };
}
// live traces by client and segment id
const live = {};
for (const [c, d] of Object.entries(DIRS)) {
  live[c] = {};
  for (const f of walk(d)) {
    const { header, frames } = parse(f);
    if (!header || !frames.length) continue;
    (live[c][header.scenario] ??= []).push({ file: f, header, frames });
  }
  for (const id of Object.keys(live[c])) live[c][id].sort((a, b) => a.file.localeCompare(b.file));
}
const recCache = {};
const recording = (run) => (recCache[run] ??= parse(`${LOCO}/night/feel/out/${run}/play.jsonl`).frames);

/** a trace as { t, pos, grounded } from window t = 0 */
function series(frames, shift, t1) {
  return frames.map((f) => ({ t: f.t - shift, pos: f.pos, grounded: !!f.grounded })).filter((x) => x.t >= -1e-6 && x.t <= t1 + 1e-6);
}
function sampler(s) {
  let k = 0;
  return (t) => {
    while (k > 0 && s[k].t > t) k--;
    while (k + 1 < s.length && s[k + 1].t <= t) k++;
    const a = s[k], b = s[Math.min(k + 1, s.length - 1)];
    const u = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
    return { pos: [0, 1, 2].map((i) => a.pos[i] + (b.pos[i] - a.pos[i]) * u), grounded: a.grounded };
  };
}
function airs(s) {
  const out = [];
  for (let i = 1; i < s.length; i++) {
    if (s[i].grounded || !s[i - 1].grounded) continue;
    let e = i; while (e + 1 < s.length && !s[e + 1].grounded) e++;
    const L = Math.min(e + 1, s.length - 1);
    if (s[L].t - s[i].t >= 0.1) out.push({ up: s[i].t, land: s[L].grounded ? s[L].t : null, apex: Math.max(...s.slice(i, L + 1).map((x) => x.pos[1])) });
    i = e;
  }
  return out;
}
const offscene = (s) => s.some((x) => x.pos[0] < 0 || x.pos[0] > 160 || x.pos[2] < 0 || x.pos[2] > 160);

/** x against ref (both series from window t = 0), up to dur */
function compare(ref, x, dur) {
  const n = Math.floor(Math.min(dur, ref[ref.length - 1].t, x[x.length - 1].t) / STEP);
  if (n < 2) return null;
  const sr = sampler(ref), sx = sampler(x);
  const a0 = sr(0), b0 = sx(0);
  const dy = a0.grounded && b0.grounded && Math.abs(b0.pos[1] - a0.pos[1]) < 0.2 ? b0.pos[1] - a0.pos[1] : 0;
  const P = [], Q = [];
  for (let i = 0; i <= n; i++) { const t = i * STEP; const a = sr(t), b = sx(t); P.push(a.pos); Q.push([b.pos[0], b.pos[1] - dy, b.pos[2]]); }
  let maxH = 0, sumH = 0, maxV = 0, first = null, run = 0;
  for (let i = 0; i <= n; i++) {
    const h = Math.hypot(P[i][0] - Q[i][0], P[i][2] - Q[i][2]);
    maxH = Math.max(maxH, h); sumH += h; maxV = Math.max(maxV, Math.abs(P[i][1] - Q[i][1]));
    if (first == null) { run = h > 0.5 ? run + 1 : 0; if (run * STEP >= 0.1) first = (i - run + 1) * STEP; }
  }
  const w = Math.max(1, Math.round(0.05 / STEP));
  let s2 = 0, sMax = 0, m = 0;
  for (let i = w; i <= n - w; i++) {
    const v = (S) => Math.hypot(S[i + w][0] - S[i - w][0], S[i + w][2] - S[i - w][2]) / (2 * w * STEP);
    const d = Math.abs(v(P) - v(Q)); s2 += d * d; sMax = Math.max(sMax, d); m++;
  }
  const ar = airs(ref.filter((p) => p.t <= n * STEP)), ax = airs(x.filter((p) => p.t <= n * STEP));
  const k = Math.min(ar.length, ax.length);
  let dUp = 0, dLand = 0, nl = 0;
  for (let i = 0; i < k; i++) { dUp += Math.abs(ar[i].up - ax[i].up); if (ar[i].land != null && ax[i].land != null) { dLand += Math.abs(ar[i].land - ax[i].land); nl++; } }
  const apexR = Math.max(...P.map((p) => p[1])), apexX = Math.max(...Q.map((p) => p[1]));
  const endH = Math.hypot(P[n][0] - Q[n][0], P[n][2] - Q[n][2]), endV = Q[n][1] - P[n][1];
  const off = offscene(x);
  return {
    maxH: r2(maxH), meanH: r2(sumH / (n + 1)), maxV: r2(maxV), vRms: r2(Math.sqrt(s2 / Math.max(1, m))), vMax: r2(sMax), firstDiv: r2(first),
    airs: `${ar.length}/${ax.length}`, dUp: k ? r2(dUp / k) : null, dLand: nl ? r2(dLand / nl) : null, apex: r2(apexX - apexR),
    endH: r2(endH), endV: r2(endV), off, same: endH <= 1 && Math.abs(endV) <= 0.5 && ar.length === ax.length && !off && !offscene(ref), yOffset: r2(dy),
  };
}

const rows = [], fmtRow = (label, c) => (c ? `${label.padEnd(10)} maxH ${String(c.maxH).padStart(5)} meanH ${String(c.meanH).padStart(5)} maxV ${String(c.maxV).padStart(5)} | v rms ${String(c.vRms).padStart(4)} max ${String(c.vMax).padStart(5)} | div@${String(c.firstDiv ?? '-').padStart(5)} airs ${c.airs} dUp ${c.dUp ?? '-'} dLand ${c.dLand ?? '-'} apex ${c.apex} | end H ${c.endH} V ${c.endV}${c.off ? ' OFFSCENE' : ''} ${c.same ? 'same' : 'DIFFERS'}` : `${label.padEnd(10)} -`);
for (const m of manifest) {
  if (!only.test(m.id)) continue;
  const dur = m.t1 - m.t0;
  const R = recording(m.run).filter((f) => f.t >= m.t0 - 1e-6 && f.t <= m.t1 + 1e-6);
  const ref = series(R, m.t0, dur);
  const got = Object.fromEntries(Object.keys(DIRS).map((c) => [c, (live[c][m.id] ?? []).map((t) => series(t.frames, m.lead, dur))]));
  if (!Object.values(got).some((l) => l.length)) continue;
  console.log(`== ${m.id} (${m.run}, recorded in ${m.recorded_in}) ${m.t0}-${m.t1} s, format ${m.format}, lead ${m.lead}${m.flags.length ? `; ${m.flags.join('; ')}` : ''}`);
  const row = { id: m.id, run: m.run, recorded_in: m.recorded_in, vsRec: {}, pairs: {}, repeats: {} };
  for (const c of Object.keys(DIRS)) got[c].forEach((s, i) => { const x = compare(ref, s, dur); (row.vsRec[c] ??= []).push(x); console.log(fmtRow(`${c}${i + 1}-rec`, x)); });
  for (const [p, q] of [['A', 'B'], ['A', 'U'], ['B', 'U']]) if (got[p][0] && got[q][0]) { const x = compare(got[p][0], got[q][0], dur); row.pairs[`${p}-${q}`] = x; console.log(fmtRow(`${p}1-${q}1`, x)); }
  for (const c of Object.keys(DIRS)) if (got[c].length > 1) { const x = compare(got[c][0], got[c][1], dur); row.repeats[c] = x; console.log(fmtRow(`${c}1-${c}2`, x)); }
  rows.push(row);
}
// summary
const med = (a) => { const v = a.filter((x) => x != null).sort((p, q) => p - q); return v.length ? v[Math.floor(v.length / 2)] : null; };
const summ = (label, list) => {
  const l = list.filter(Boolean);
  if (!l.length) return;
  console.log(`${label.padEnd(12)} n ${String(l.length).padStart(2)}  same outcome ${l.filter((x) => x.same).length}/${l.length}  median maxH ${med(l.map((x) => x.maxH))} endH ${med(l.map((x) => x.endH))} v rms ${med(l.map((x) => x.vRms))} dLand ${med(l.map((x) => x.dLand))} div@ ${med(l.map((x) => x.firstDiv))}`);
};
console.log('\n== summary (per trace; pairs and repeats on each client\'s first repeat)');
for (const c of Object.keys(DIRS)) summ(`${c} vs rec`, rows.flatMap((r) => r.vsRec[c] ?? []));
for (const p of ['A-B', 'A-U', 'B-U']) summ(p, rows.map((r) => r.pairs[p]));
for (const c of Object.keys(DIRS)) summ(`${c} repeats`, rows.map((r) => r.repeats[c]));
const jo = opt('json');
if (jo) fs.writeFileSync(jo, JSON.stringify(rows, null, 1) + '\n');
