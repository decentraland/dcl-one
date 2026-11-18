#!/usr/bin/env node
// Free-play trace -> playable movement_trace scenario (format 2: keys by time + camera track).
//
//   node convert.mjs <trace.jsonl> [--out <scenario.json>] [--id <id>] [--tol <deg>] [--max-gap <s>]
//
// <trace.jsonl>: a `/movement_trace play --camera free` trace (header, frames, footer), or the
// `drain` chunks and the final `fetch` concatenated in order. Writes the scenario JSON and, beside
// it, <out>.play.txt: the console line that replays it where it was recorded.
//
// Keys: one event per frame whose key state differs from the previous frame's (fwd/right signs of
// the consumed input, walk, sprint, jump), at that frame's t. Camera: the per-frame `extra.cam`
// yaw/pitch, thinned to the fewest samples whose linear interpolation stays within --tol degrees
// (default 0.05) of every recorded frame, with a sample at least every --max-gap seconds (default
// 2) and between samples less than 90 degrees of yaw apart, so "the short way round" is unambiguous.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseTrace(text) {
  let header = null, footer = null;
  const frames = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (o.type === 'header') { if (header) throw new Error('two headers: one trace at a time'); header = o; }
    else if (o.type === 'footer') footer = o;
    else if (o.type === 'frame') frames.push(o);
  }
  if (!header) throw new Error('no header line');
  if (!frames.length) throw new Error('no frames');
  frames.sort((a, b) => a.i - b.i);
  for (let k = 1; k < frames.length; k++)
    if (frames[k].i !== frames[k - 1].i + 1) throw new Error(`frames ${frames[k - 1].i} and ${frames[k].i} are not consecutive: a chunk is missing`);
  if (footer && footer.frames !== frames.length) throw new Error(`footer counts ${footer.frames} frames, the trace has ${frames.length}`);
  return { header, frames, footer };
}

const sign = (v) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const round6 = (v) => Math.round(v * 1e6) / 1e6;
export const normYaw = (y) => { let r = ((y % 360) + 360) % 360; if (r > 180) r -= 360; return r === 0 ? 0 : r; };
const yawDiff = (a, b) => normYaw(a - b);

export function keysOf(frame) {
  const i = frame.in;
  return { fwd: sign(i.fwd), right: sign(i.right), walk: !!i.walk, sprint: !!i.sprint, jump: !!i.jump };
}
const sameKeys = (a, b) => a.fwd === b.fwd && a.right === b.right && a.walk === b.walk && a.sprint === b.sprint && a.jump === b.jump;

export function eventsOf(frames) {
  const events = [];
  let prev = null;
  for (const f of frames) {
    const k = keysOf(f);
    if (prev && sameKeys(prev, k)) continue;
    const e = { t: round6(f.t) };
    if (k.fwd) e.fwd = k.fwd;
    if (k.right) e.right = k.right;
    if (k.walk) e.walk = true;
    if (k.sprint) e.sprint = true;
    if (k.jump) e.jump = true;
    events.push(e);
    prev = k;
  }
  if (events[0].t !== 0) events.unshift({ t: 0 });
  return events;
}

/** Thins per-frame camera samples to a piecewise-linear track within `tol` degrees. */
export function cameraTrack(frames, { tol = 0.05, maxGap = 2 } = {}) {
  const raw = frames.filter((f) => f.extra && f.extra.cam).map((f) => ({ t: f.t, yaw: f.extra.cam.yaw, pitch: f.extra.cam.pitch }));
  if (!raw.length) throw new Error('no frame carries extra.cam: record with --camera free');
  if (raw.length !== frames.length) throw new Error(`${frames.length - raw.length} frames lack extra.cam`);
  // unwrap the yaw so a turn through 180 is continuous
  const s = [{ ...raw[0] }];
  for (let k = 1; k < raw.length; k++) s.push({ ...raw[k], yaw: s[k - 1].yaw + yawDiff(raw[k].yaw, raw[k - 1].yaw) });
  const fits = (a, b) => {
    if (s[b].t - s[a].t > maxGap || Math.abs(s[b].yaw - s[a].yaw) >= 90) return false;
    const span = s[b].t - s[a].t;
    for (let k = a + 1; k < b; k++) {
      const f = span > 0 ? (s[k].t - s[a].t) / span : 0;
      if (Math.abs(s[a].yaw + (s[b].yaw - s[a].yaw) * f - s[k].yaw) > tol) return false;
      if (Math.abs(s[a].pitch + (s[b].pitch - s[a].pitch) * f - s[k].pitch) > tol) return false;
    }
    return true;
  };
  const keep = [0];
  let a = 0;
  while (a < s.length - 1) {
    let b = a + 1;
    while (b + 1 < s.length && fits(a, b + 1)) b++;
    keep.push(b);
    a = b;
  }
  return keep.map((k) => ({ t: round6(s[k].t), yaw: round6(normYaw(s[k].yaw)), pitch: round6(s[k].pitch) }));
}

export function convert(text, { id, tol, maxGap } = {}) {
  const { header, frames } = parseTrace(text);
  const x = header.extra || {};
  if (x.camera_control !== 'free') throw new Error(`header extra.camera_control is ${JSON.stringify(x.camera_control)}, not "free"`);
  const last = frames[frames.length - 1].t;
  const fps = header.fps_target;
  const duration = round6(Math.max(last, 1 / fps));
  if (duration > 3600) throw new Error(`${duration} s is over the 3600 s a scenario may run`);
  const camera = cameraTrack(frames, { tol, maxGap });
  const scenario = {
    format: 2,
    id: id || `${header.scenario}-replay`,
    seed: header.seed ?? 0,
    fps,
    camera_yaw: camera[0].yaw,
    settle: x.settle ?? 1.0,
    duration,
    events: eventsOf(frames),
    camera,
  };
  if (!/^[A-Za-z0-9._-]+$/.test(scenario.id)) throw new Error(`id ${scenario.id} must be letters, digits, '.', '_' or '-'`);
  const spawn = x.spawn ? `${x.spawn.map(round6).join(',')},${round6(x.spawn_yaw ?? 0)}` : null;
  const play = ['/movement_trace play', `--fps ${fps}`, `--dt ${x.dt_mode || 'real'}`,
    spawn && `--spawn ${spawn}`, `--start ${x.start || 'still'}`, JSON.stringify(scenario)].filter(Boolean).join(' ');
  return { scenario, play, where: header.position, frames: frames.length };
}

function main(argv) {
  const args = { tol: 0.05, maxGap: 2 };
  const rest = [];
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--out') args.out = argv[++k];
    else if (a === '--id') args.id = argv[++k];
    else if (a === '--tol') args.tol = Number(argv[++k]);
    else if (a === '--max-gap') args.maxGap = Number(argv[++k]);
    else rest.push(a);
  }
  if (rest.length !== 1) { console.error('usage: node convert.mjs <trace.jsonl> [--out <scenario.json>] [--id <id>] [--tol <deg>] [--max-gap <s>]'); process.exit(2); }
  const input = rest[0];
  const out = args.out || input.replace(/\.jsonl?$/, '') + '.scenario.json';
  const r = convert(fs.readFileSync(input, 'utf8'), args);
  fs.writeFileSync(out, JSON.stringify(r.scenario, null, 1) + '\n');
  fs.writeFileSync(out.replace(/\.json$/, '') + '.play.txt', `# recorded at: ${r.where}\n${r.play}\n`);
  console.log(JSON.stringify({ out, id: r.scenario.id, frames: r.frames, duration: r.scenario.duration,
    events: r.scenario.events.length, cameraSamples: r.scenario.camera.length, where: r.where }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
