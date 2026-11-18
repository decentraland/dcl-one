#!/usr/bin/env node
// Real resync: cuts a free-play replay scenario (format 2, from convert.mjs) into segments, each
// started from the reference trace's state at its cut (spawn there, facing the avatar's yaw), so
// both clients restart from the same point and one divergence cannot carry over into the next.
//
//   node segments.mjs <scenario.json> <reference-trace.jsonl> --out <dir> [--seg 10] [--settle 0.5]
//
// Cuts: every --seg s, moved forward (up to half a segment) to the first frame where the reference
// stands on the ground for 0.3 s on both sides and the jump key is up, so the restart is not in the
// air or mid-jump. What a restart cannot copy: the speed (both recorders spawn at rest and settle),
// so the first ~0.5 s of each segment accelerates from zero in both clients; compare the two
// segment replays with each other (diverge.mjs), not with the original recording.
//
// Writes <dir>/<id>-sNN.json (format 2: keys held at the cut as the first event, later events and
// camera samples shifted by the cut, the camera interpolated at the cut),
// <dir>/segments.manifest (JSON: cut, spawn, file; not .json, so the directory still loads as one
// suite) and <dir>/bevy-lines.txt (one console line per segment). Unity: one
// run_locomotion_suite call per segment, since the spawn is per suite: ../unity/run-unity.sh
// <dir>/segments.manifest.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrace, normYaw } from '../convert.mjs';

const r6 = (v) => Math.round(v * 1e6) / 1e6;
const yawDiff = (a, b) => normYaw(a - b);

function keysAt(events, t) {
  let held = { t: 0 };
  for (const e of events) { if (e.t > t + 1e-4) break; held = e; }
  return held;
}

function cameraAt(track, t) {
  let i = track.findIndex((s) => s.t > t);
  if (i === -1) return { ...track[track.length - 1] };
  if (i === 0) return { ...track[0] };
  const a = track[i - 1], b = track[i], f = (t - a.t) / (b.t - a.t);
  const out = { yaw: normYaw(a.yaw + yawDiff(b.yaw, a.yaw) * f) };
  if (a.pitch != null && b.pitch != null) out.pitch = a.pitch + (b.pitch - a.pitch) * f;
  return out;
}

export function cuts(frames, seg) {
  const end = frames[frames.length - 1].t, out = [0];
  const steady = (k) => {
    const t = frames[k].t;
    if (frames[k].in.jump) return false;
    for (let j = k; j >= 0 && frames[j].t >= t - 0.3; j--) if (!frames[j].grounded) return false;
    for (let j = k; j < frames.length && frames[j].t <= t + 0.3; j++) if (!frames[j].grounded) return false;
    return true;
  };
  for (let nominal = seg; nominal < end - 1; nominal += seg) {
    let k = frames.findIndex((f) => f.t >= nominal);
    while (k < frames.length && frames[k].t < nominal + seg / 2 && !steady(k)) k++;
    if (k < frames.length && frames[k].t < nominal + seg / 2 && frames[k].t > out[out.length - 1] + 1) out.push(frames[k].t);
  }
  return out;
}

export function segment(scenario, frames, { seg = 10, settle = 0.5 } = {}) {
  const ts = cuts(frames, seg), end = scenario.duration, list = [];
  ts.forEach((t0, n) => {
    const t1 = n + 1 < ts.length ? ts[n + 1] : end;
    const k = keysAt(scenario.events, t0);
    const first = { ...k, t: 0 };
    const events = [first, ...scenario.events.filter((e) => e.t > t0 + 1e-4 && e.t < t1).map((e) => ({ ...e, t: r6(e.t - t0) }))];
    const c0 = cameraAt(scenario.camera, t0), c1 = cameraAt(scenario.camera, t1);
    const camera = [{ t: 0, ...c0 }, ...scenario.camera.filter((s) => s.t > t0 && s.t < t1).map((s) => ({ ...s, t: r6(s.t - t0) })), { t: r6(t1 - t0), ...c1 }]
      .map((s) => ({ t: s.t, yaw: r6(s.yaw), ...(s.pitch != null ? { pitch: r6(s.pitch) } : {}) }));
    const f = frames.find((x) => x.t >= t0) || frames[frames.length - 1];
    const id = `${scenario.id}-s${String(n).padStart(2, '0')}`;
    list.push({
      id, t0: r6(t0), t1: r6(t1),
      spawn: `${f.pos.map(r6).join(',')},${r6(f.yaw_avatar)}`,
      scenario: { ...scenario, id, settle, duration: r6(t1 - t0), camera_yaw: camera[0].yaw, events, camera },
    });
  });
  return list;
}

function main(argv) {
  const o = { seg: 10, settle: 0.5 }, rest = [];
  for (let k = 0; k < argv.length; k++) {
    if (argv[k] === '--out') o.out = argv[++k];
    else if (argv[k] === '--seg') o.seg = Number(argv[++k]);
    else if (argv[k] === '--settle') o.settle = Number(argv[++k]);
    else rest.push(argv[k]);
  }
  if (rest.length !== 2 || !o.out) { console.error('usage: node segments.mjs <scenario.json> <reference-trace.jsonl> --out <dir> [--seg 10] [--settle 0.5]'); process.exit(2); }
  const scenario = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
  if (scenario.format !== 2 || !Array.isArray(scenario.camera)) throw new Error('needs a format 2 scenario with a camera track (convert.mjs)');
  const { header, frames } = parseTrace(fs.readFileSync(rest[1], 'utf8'));
  const list = segment(scenario, frames, o);
  fs.mkdirSync(o.out, { recursive: true });
  const manifest = [], lines = [`# recorded at: ${header.position}`];
  for (const s of list) {
    const file = path.resolve(o.out, `${s.id}.json`);
    fs.writeFileSync(file, JSON.stringify(s.scenario, null, 1) + '\n');
    manifest.push({ id: s.id, t0: s.t0, t1: s.t1, spawn: s.spawn, file: file.replace(/\\/g, '/') });
    lines.push(`/movement_trace play --fps ${s.scenario.fps} --dt ${header.extra?.dt_mode || 'real'} --spawn ${s.spawn} --start still ${JSON.stringify(s.scenario)}`);
  }
  fs.writeFileSync(path.join(o.out, 'segments.manifest'), JSON.stringify(manifest, null, 1) + '\n');
  fs.writeFileSync(path.join(o.out, 'bevy-lines.txt'), lines.join('\n') + '\n');
  console.log(JSON.stringify({ out: o.out, segments: manifest.map(({ id, t0, t1, spawn }) => ({ id, t0, t1, spawn })) }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
