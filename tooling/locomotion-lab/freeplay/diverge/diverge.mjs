#!/usr/bin/env node
// Where and when two traces of one scenario part: reference (Unity) vs other (Bevy), or any two.
//
//   node diverge.mjs <reference.jsonl> <other.jsonl> [options]
//
// Both traces start at the scenario's t = 0, so they are compared by time. Each is resampled onto
// one grid (--step, default 1/60 s): position linearly, state (grounded, keys, glide...) as the
// last frame at or before the time; speeds come from position over +-(--vel-window) (velocity
// columns differ between clients, so they are not used).
//
// Reports:
//  - first divergence: the first time a gap holds for --hold s: position (3D, m) > --pos, horizontal
//    speed (m/s) > --speed, grounded differs (> --ground-hold s). For the position also the onset:
//    the last time before it the gap was under a quarter of --pos (where it started to grow);
//  - the events of both traces from onset - --window to divergence + --window: keys, takeoff,
//    landing, jump (#n), glide, step (vertical move steeper than a slope while grounded), blocked
//    (horizontal speed halves with the keys held: a wall, or a landing stun when it sits on a
//    land event), slide/stun (Bevy only), fast camera turn (keys are camera-relative);
//  - segments (--seg s): free play is chaotic, after the first divergence the gap only grows, so
//    each segment also compares the displacement since the segment's start ("relative drift": both
//    traces moved from their own start point), marked comparable when the two started close, at a
//    similar speed and the same grounded state. A segment that drifts while comparable is a second,
//    independent divergence. Real resync (both clients restarted at the reference's state at each
//    segment start): segments.mjs.
//
// Options: --pos 0.25 --speed 1.0 --hold 0.1 --ground-hold 0.1 --step 0.016667 --vel-window 0.05
//          --window 0.5 --seg 5 --y-offset auto|<m> --top 5 --out <report.json> --csv <series.csv>
// --y-offset auto: other's y is shifted by the first-frame y difference when both start grounded
// within 0.2 m (clients rest the capsule at slightly different heights; Unity reports +0.08).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrace, normYaw } from '../convert.mjs';

const sign = (v) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const r3 = (v) => (v == null || !Number.isFinite(v) ? v : Math.round(v * 1000) / 1000);
const hyp = (x, z) => Math.sqrt(x * x + z * z);

/** One trace, normalised across clients. */
export function loadTrace(file) {
  const { header, frames, footer } = parseTrace(fs.readFileSync(file, 'utf8'));
  const x = (f) => f.extra || {};
  const loc = (f) => x(f).locomotion || {};
  const fr = frames.map((f) => ({
    t: f.t,
    pos: f.pos,
    grounded: !!f.grounded,
    keys: { fwd: sign(f.in.fwd), right: sign(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump },
    jumpCount: x(f).jump_count ?? loc(f).jump_count ?? null,
    glide: x(f).glide ?? loc(f).glide ?? null,
    sliding: loc(f).sliding ?? null,
    stunned: loc(f).stunned ?? null,
    camYaw: x(f).cam?.yaw ?? f.yaw_camera,
  }));
  return { file, client: header.client, header, footer, frames: fr, end: fr[fr.length - 1].t };
}

/** Samples a trace by time; a cursor walks to the frame at or before t (cheap for nearby queries). */
function sampler(trace) {
  const f = trace.frames;
  let k = 0;
  const seek = (t) => {
    while (k > 0 && f[k].t > t) k--;
    while (k + 1 < f.length && f[k + 1].t <= t) k++;
    return k;
  };
  return {
    state: (t) => f[seek(t)],
    pos: (t) => {
      if (t <= f[0].t) return f[0].pos;
      if (t >= f[f.length - 1].t) return f[f.length - 1].pos;
      const i = seek(t), a = f[i], b = f[i + 1];
      const u = (t - a.t) / (b.t - a.t);
      return [0, 1, 2].map((c) => a.pos[c] + (b.pos[c] - a.pos[c]) * u);
    },
  };
}

function velocity(s, t, w, end) {
  const t0 = Math.max(0, t - w), t1 = Math.min(end, t + w);
  if (t1 <= t0) return { h: 0, vy: 0, v: [0, 0, 0] };
  const a = s.pos(t0), b = s.pos(t1);
  const v = [0, 1, 2].map((c) => (b[c] - a[c]) / (t1 - t0));
  return { h: hyp(v[0], v[2]), vy: v[1], v };
}

/** Discrete events of one trace (t, kind, detail). */
export function eventsOf(trace, { velWindow = 0.05 } = {}) {
  const f = trace.frames, s = sampler(trace), ev = [];
  const add = (t, kind, detail = '') => ev.push({ t: r3(t), kind, detail });
  const keyStr = (k) => [k.fwd > 0 ? 'W' : k.fwd < 0 ? 'S' : '', k.right > 0 ? 'D' : k.right < 0 ? 'A' : '',
    k.walk ? '+walk' : '', k.sprint ? '+sprint' : '', k.jump ? '+jump' : ''].join('') || 'none';
  let lastBlocked = -1, lastStep = -1, lastCam = -1, airMinVy = 0;
  for (let i = 1; i < f.length; i++) {
    const a = f[i - 1], b = f[i], dt = b.t - a.t;
    if (keyStr(a.keys) !== keyStr(b.keys)) add(b.t, 'keys', `${keyStr(a.keys)} -> ${keyStr(b.keys)}`);
    const vy = dt > 0 ? (b.pos[1] - a.pos[1]) / dt : 0;
    if (!b.grounded) airMinVy = Math.min(airMinVy, vy);
    if (a.grounded && !b.grounded) add(b.t, 'takeoff', vy > 0.5 ? `up ${r3(vy)} m/s` : 'off an edge');
    if (!a.grounded && b.grounded) { add(b.t, 'land', `fall ${r3(-airMinVy)} m/s`); airMinVy = 0; }
    if (a.jumpCount != null && b.jumpCount > a.jumpCount) add(b.t, 'jump', `#${b.jumpCount}${b.jumpCount > 1 ? ' (air)' : ''}`);
    if (a.glide !== b.glide) add(b.t, 'glide', `${a.glide} -> ${b.glide}`);
    if (a.sliding !== b.sliding && b.sliding) add(b.t, 'slide', 'starts');
    if (a.stunned !== b.stunned && b.stunned) add(b.t, 'stun', 'starts');
    // step: grounded on both frames and a vertical move steeper than any walkable slope (> 50 deg)
    const dh = hyp(b.pos[0] - a.pos[0], b.pos[2] - a.pos[2]), dy = b.pos[1] - a.pos[1];
    if (a.grounded && b.grounded && Math.abs(dy) > 0.03 && Math.abs(dy) > 1.2 * dh && b.t - lastStep > 0.2) {
      add(b.t, 'step', `${dy > 0 ? 'up' : 'down'} ${r3(dy)} m`);
      lastStep = b.t;
    }
    // blocked: moving keys held unchanged for 0.2 s, horizontal speed falls under half within 0.15 s
    const moving = b.keys.fwd || b.keys.right;
    if (moving && b.t - lastBlocked > 0.3 && b.t > 0.3) {
      const before = s.state(b.t - 0.2);
      if (keyStr(before.keys) === keyStr(b.keys)) {
        const v0 = velocity(s, b.t - 0.15, velWindow, trace.end).h, v1 = velocity(s, b.t, velWindow, trace.end).h;
        if (v0 > 1.5 && v1 < 0.5 * v0) { add(b.t, 'blocked', `${r3(v0)} -> ${r3(v1)} m/s, keys held`); lastBlocked = b.t; }
      }
    }
    // a fast camera turn (keys are camera-relative)
    const rate = dt > 0 ? Math.abs(normYaw(b.camYaw - a.camYaw)) / dt : 0;
    if (rate > 360 && b.t - lastCam > 0.3) { add(b.t, 'camera', `${Math.round(rate)} deg/s`); lastCam = b.t; }
  }
  return ev;
}

export function diverge(ref, oth, o = {}) {
  const opt = { pos: 0.25, speed: 1.0, hold: 0.1, groundHold: 0.1, step: 1 / 60, velWindow: 0.05, window: 0.5, seg: 5, yOffset: 'auto', top: 5, ...o };
  const A = sampler(ref), B = sampler(oth);
  let yOff = 0;
  if (opt.yOffset === 'auto') {
    const a = ref.frames[0], b = oth.frames[0];
    if (a.grounded && b.grounded && Math.abs(a.pos[1] - b.pos[1]) < 0.2) yOff = a.pos[1] - b.pos[1];
  } else yOff = Number(opt.yOffset);
  const end = Math.min(ref.end, oth.end);
  const series = [];
  for (let i = 0; i * opt.step <= end + 1e-9; i++) {
    const t = i * opt.step;
    const pa = A.pos(t), pb0 = B.pos(t), pb = [pb0[0], pb0[1] + yOff, pb0[2]];
    const va = velocity(A, t, opt.velWindow, ref.end), vb = velocity(B, t, opt.velWindow, oth.end);
    const sa = A.state(t), sb = B.state(t);
    const dH = hyp(pa[0] - pb[0], pa[2] - pb[2]), dY = pb[1] - pa[1];
    series.push({ t, pa, pb, dH, dY, d: Math.sqrt(dH * dH + dY * dY), hA: va.h, hB: vb.h, dSpeed: vb.h - va.h, vyA: va.vy, vyB: vb.vy,
      gA: sa.grounded, gB: sb.grounded });
  }
  const firstHeld = (pred, hold) => {
    let start = null;
    for (const p of series) {
      if (pred(p)) { if (start == null) start = p.t; if (p.t - start >= hold - 1e-9) return start; } else start = null;
    }
    return null;
  };
  const tPos = firstHeld((p) => p.d > opt.pos, opt.hold);
  const tSpeed = firstHeld((p) => Math.abs(p.dSpeed) > opt.speed, opt.hold);
  const tGround = firstHeld((p) => p.gA !== p.gB, opt.groundHold);
  let onset = null;
  if (tPos != null) for (const p of series) { if (p.t > tPos) break; if (p.d < opt.pos / 4) onset = p.t; }
  const first = [tPos, tSpeed, tGround].filter((v) => v != null).sort((a, b) => a - b)[0] ?? null;
  const at = (t) => series[Math.min(series.length - 1, Math.max(0, Math.round(t / opt.step)))];

  const evA = eventsOf(ref, opt), evB = eventsOf(oth, opt);
  const inWin = (lo, hi) => [...evA.map((e) => ({ ...e, who: 'ref' })), ...evB.map((e) => ({ ...e, who: 'other' }))]
    .filter((e) => e.t >= lo && e.t <= hi).sort((a, b) => a.t - b.t || (a.who < b.who ? -1 : 1));
  const lo = Math.min(onset ?? first ?? 0, first ?? 0) - opt.window, hi = (first ?? 0) + opt.window;

  // segments: gap at the start, and the drift of the displacement since the start
  const segments = [];
  for (let s0 = 0; s0 < end - 1e-9; s0 += opt.seg) {
    const s1 = Math.min(end, s0 + opt.seg), p0 = at(s0);
    let drift = 0, driftT = s0;
    for (const p of series) {
      if (p.t < s0 || p.t > s1) continue;
      const da = [0, 1, 2].map((c) => p.pa[c] - p0.pa[c]), db = [0, 1, 2].map((c) => p.pb[c] - p0.pb[c]);
      const dd = Math.sqrt(da.reduce((acc, v, c) => acc + (v - db[c]) ** 2, 0));
      if (dd > drift) { drift = dd; driftT = p.t; }
    }
    const comparable = p0.d < 4 * opt.pos && Math.abs(p0.dSpeed) < opt.speed && p0.gA === p0.gB;
    segments.push({ t0: r3(s0), t1: r3(s1), startGap: r3(p0.d), startSpeedGap: r3(p0.dSpeed), comparable, drift: r3(drift), driftAt: r3(driftT) });
  }
  const worst = segments.filter((s) => s.comparable && s.drift > opt.pos).sort((a, b) => b.drift - a.drift).slice(0, opt.top)
    .map((s) => ({ ...s, events: inWin(s.driftAt - 2 * opt.window, s.driftAt + opt.window) }));

  const snap = (t) => t == null ? null : (({ t: tt, d, dH, dY, hA, hB, gA, gB, pa, pb }) =>
    ({ t: r3(tt), gap: r3(d), gapH: r3(dH), gapY: r3(dY), speedRef: r3(hA), speedOther: r3(hB), groundedRef: gA, groundedOther: gB,
      posRef: pa.map(r3), posOther: pb.map(r3) }))(at(t));
  const max = series.reduce((m, p) => (p.d > m.d ? p : m), series[0]);
  return {
    ref: { file: ref.file, client: ref.client, frames: ref.frames.length, end: r3(ref.end) },
    other: { file: oth.file, client: oth.client, frames: oth.frames.length, end: r3(oth.end) },
    options: { ...opt, yOffsetApplied: r3(yOff) },
    first: { at: r3(first), position: r3(tPos), positionOnset: r3(onset), speed: r3(tSpeed), grounded: r3(tGround) },
    atFirst: snap(first),
    eventsAroundFirst: first == null ? [] : inWin(lo, hi),
    maxGap: { t: r3(max.t), gap: r3(max.d) },
    finalGap: r3(series[series.length - 1].d),
    segments,
    worstComparableSegments: worst,
    series,
  };
}

function printReport(r) {
  const L = [];
  L.push(`ref   ${r.ref.client} ${r.ref.file} (${r.ref.frames} frames, ${r.ref.end} s)`);
  L.push(`other ${r.other.client} ${r.other.file} (${r.other.frames} frames, ${r.other.end} s); y offset ${r.options.yOffsetApplied} m`);
  const f = r.first;
  if (f.at == null) L.push(`no divergence over the thresholds (pos ${r.options.pos} m, speed ${r.options.speed} m/s, grounded ${r.options.groundHold} s)`);
  else {
    L.push(`first divergence t=${f.at} s  [position ${f.position ?? '-'} (onset ${f.positionOnset ?? '-'}), speed ${f.speed ?? '-'}, grounded ${f.grounded ?? '-'}]`);
    const a = r.atFirst;
    L.push(`  gap ${a.gap} m (h ${a.gapH}, y ${a.gapY}); speed ref ${a.speedRef} other ${a.speedOther} m/s; grounded ref ${a.groundedRef} other ${a.groundedOther}`);
    L.push(`  events ${r.options.window} s around (from onset):`);
    for (const e of r.eventsAroundFirst) L.push(`    ${String(e.t).padStart(9)} ${e.who.padEnd(5)} ${e.kind.padEnd(8)} ${e.detail}`);
  }
  L.push(`max gap ${r.maxGap.gap} m at ${r.maxGap.t} s; final ${r.finalGap} m`);
  L.push(`segments (${r.options.seg} s): start gap / relative drift; * = comparable start`);
  for (const s of r.segments) L.push(`  ${String(s.t0).padStart(7)}-${String(s.t1).padEnd(8)} start ${String(s.startGap).padStart(7)} m  drift ${String(s.drift).padStart(7)} m @${s.driftAt}${s.comparable ? ' *' : ''}`);
  if (r.worstComparableSegments.length) {
    L.push('worst comparable segments (independent divergences):');
    for (const s of r.worstComparableSegments) {
      L.push(`  ${s.t0}-${s.t1}: drift ${s.drift} m at ${s.driftAt}`);
      for (const e of s.events) L.push(`    ${String(e.t).padStart(9)} ${e.who.padEnd(5)} ${e.kind.padEnd(8)} ${e.detail}`);
    }
  }
  return L.join('\n');
}

function main(argv) {
  const o = {}, files = [];
  const num = { '--pos': 'pos', '--speed': 'speed', '--hold': 'hold', '--ground-hold': 'groundHold', '--step': 'step', '--vel-window': 'velWindow', '--window': 'window', '--seg': 'seg', '--top': 'top' };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (num[a]) o[num[a]] = Number(argv[++k]);
    else if (a === '--y-offset') o.yOffset = argv[++k];
    else if (a === '--out') o.out = argv[++k];
    else if (a === '--csv') o.csv = argv[++k];
    else files.push(a);
  }
  if (files.length !== 2) { console.error('usage: node diverge.mjs <reference.jsonl> <other.jsonl> [--pos m] [--speed m/s] [--hold s] [--seg s] [--out report.json] [--csv series.csv]'); process.exit(2); }
  const { out, csv, ...opt } = o;
  const r = diverge(loadTrace(files[0]), loadTrace(files[1]), opt);
  console.log(printReport(r));
  if (out) { const { series, ...rest } = r; fs.writeFileSync(out, JSON.stringify(rest, null, 1) + '\n'); }
  if (csv) {
    const rows = ['t,gap,gap_h,gap_y,speed_ref,speed_other,grounded_ref,grounded_other,x_ref,y_ref,z_ref,x_other,y_other,z_other'];
    for (const p of r.series) rows.push([p.t, p.d, p.dH, p.dY, p.hA, p.hB, +p.gA, +p.gB, ...p.pa, ...p.pb].map((v) => r3(v)).join(','));
    fs.writeFileSync(csv, rows.join('\n') + '\n');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
