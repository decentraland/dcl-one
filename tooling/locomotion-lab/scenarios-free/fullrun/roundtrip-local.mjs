#!/usr/bin/env node
// Copy of freeplay/roundtrip.mjs (Kata qmt7): output into ./roundtrip-out so the free-run checks stay in scenarios-free.
// record -> convert -> play check for free-play traces.
//
//   [BEVY_SOURCE=<engine workspace>] node roundtrip.mjs [--cargo] [--trace <real free-play trace.jsonl> ...]
//
// Without --trace it synthesizes two `--camera free` traces the way the engine writes them (60 fps,
// fixed and jittery real frame times; key changes, jump taps, diagonals, camera turns through 180 and
// pitch), converts each with convert.mjs and checks, in JS, that the scenario's step keys and
// short-way camera interpolation give back every recorded frame's keys and camera (0.1 degree).
// --cargo then plays each scenario in the engine's own playback code (the ignored test
// `a_scenario_made_from_a_free_play_trace_replays_its_keys_and_camera`, fixed 1/fps clock) against
// its trace. Writes fixtures and scenarios under ./roundtrip/.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { convert, keysOf, normYaw } from '../../freeplay/convert.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'roundtrip-out');
// the engine workspace with the free-camera change applied (BEVY_SOURCE, else this checkout's)
const source = process.env.BEVY_SOURCE || path.resolve(here, '../../../rendering/bevy-explorer/source');

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const num = (v) => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? 0 : r; };

/** A free-play trace as the engine writes it: header, frames with `in` (jump included) and extra.cam, footer. */
function synthesize({ seed, seconds, jitter }) {
  const r = rng(seed);
  const fps = 60;
  let t = 0, keys = { fwd: 1, right: 0, walk: false, sprint: false, jump: false }, nextKeys = 0.3, jumpOff = -1;
  let yaw = 170, vel = 120, nextVel = 0.8, flickUntil = -1;
  const lines = [JSON.stringify({ type: 'header', format: 1, client: 'bevy', client_version: 'synthetic', scenario: 'free-play', seed: 1,
    fps_target: fps, animations: true, position: 'synthetic scene "test" base 20,40 spawn 8,0,8 yaw 0', started_utc: '2026-11-18T00:00:00.000Z',
    extra: { repeat: 1, camera_yaw: 0, settle: 0.2, duration: 3600, input_seam: 'external', dt_mode: jitter ? 'real' : 'fixed',
      camera_mode: 'third_person', scene_base_parcel: [20, 40], spawn: [8, 0, 8], spawn_yaw: 12.5, start_pos: [8, 0, 8], camera_control: 'free' } })];
  let i = 0, dt = 0;
  while (t <= seconds) {
    if (t >= nextKeys) {
      keys = { fwd: Math.floor(r() * 3) - 1, right: Math.floor(r() * 3) - 1, walk: r() < 0.2, sprint: r() < 0.3, jump: keys.jump };
      nextKeys = t + 0.1 + r() * 1.1;
    }
    if (!keys.jump && r() < 0.01) { keys = { ...keys, jump: true }; jumpOff = t + 0.05 + r() * 0.25; }
    if (keys.jump && t >= jumpOff) keys = { ...keys, jump: false };
    if (t >= nextVel) { vel = (r() - 0.5) * 400; nextVel = t + 0.3 + r() * 1.7; if (r() < 0.2) flickUntil = t + 0.1; }
    yaw += (t < flickUntil ? 1500 : vel) * dt;
    const pitch = Math.max(-85, Math.min(85, 20 * Math.sin(t * 0.7) + 10 * Math.sin(t * 2.3)));
    const moving = keys.fwd !== 0 || keys.right !== 0;
    const scale = keys.fwd && keys.right ? Math.SQRT1_2 : 1;
    const gait = !moving ? 'idle' : keys.sprint ? 'run' : keys.walk ? 'walk' : 'jog';
    lines.push(JSON.stringify({ type: 'frame', i, t: num(t), dt: num(dt),
      in: { fwd: num(keys.fwd * scale), right: num(keys.right * scale), walk: gait === 'walk', sprint: gait === 'run', jump: keys.jump },
      pos: [0, 0, 0], vel: [0, 0, 0], grounded: true, yaw_avatar: 0, yaw_camera: num(normYaw(yaw)),
      extra: { kind: gait, cam: { yaw: num(normYaw(yaw)), pitch: num(pitch) } } }));
    i++;
    dt = jitter ? (r() < 0.02 ? 0.04 : (0.8 + 0.5 * r()) / fps) : 1 / fps;
    t = jitter ? t + dt : i / fps;
  }
  lines.push(JSON.stringify({ type: 'footer', frames: i, dropped: 0, extra: { input_mismatch_frames: 0, scene_tick_frames: 0 } }));
  return lines.join('\n') + '\n';
}

// The engine's playback semantics: keys of the last event within 0.1 ms, camera interpolated the short way.
function inputAt(s, t) { let held = {}; for (const e of s.events) { if (t >= e.t - 1e-4) held = e; else break; } return held; }
function cameraAt(s, t) {
  const c = s.camera; const n = c.findIndex((x) => x.t > t);
  if (n === -1) return c[c.length - 1]; if (n === 0) return c[0];
  const a = c[n - 1], b = c[n], f = (t - a.t) / (b.t - a.t);
  return { yaw: normYaw(a.yaw + normYaw(b.yaw - a.yaw) * f), pitch: a.pitch + (b.pitch - a.pitch) * f };
}

function check(text, scenario) {
  const frames = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === 'frame');
  let keyErr = 0, camErr = 0, worst = 0;
  for (const f of frames) {
    const k = keysOf(f), e = inputAt(scenario, f.t);
    if (k.fwd !== (e.fwd || 0) || k.right !== (e.right || 0) || k.walk !== !!e.walk || k.sprint !== !!e.sprint || k.jump !== !!e.jump) keyErr++;
    const c = cameraAt(scenario, f.t);
    const d = Math.max(Math.abs(normYaw(c.yaw - f.extra.cam.yaw)), Math.abs(c.pitch - f.extra.cam.pitch));
    worst = Math.max(worst, d); if (d > 0.1) camErr++;
  }
  return { frames: frames.length, keyMismatch: keyErr, cameraOver01deg: camErr, worstCameraDeg: Number(worst.toFixed(4)) };
}

const args = process.argv.slice(2);
const cargo = args.includes('--cargo');
const traces = [];
for (let k = 0; k < args.length; k++) if (args[k] === '--trace') traces.push(args[++k]);
fs.mkdirSync(outDir, { recursive: true });
const cases = traces.length
  ? traces.map((p) => ({ name: path.basename(p).replace(/\.jsonl?$/, '').replace(/[^A-Za-z0-9._-]/g, '-'), file: path.resolve(p), text: fs.readFileSync(p, 'utf8') }))
  : [{ name: 'synthetic-fixed', text: synthesize({ seed: 7, seconds: 150, jitter: false }) },
     { name: 'synthetic-real', text: synthesize({ seed: 11, seconds: 40, jitter: true }) }];
let failed = false;
for (const c of cases) {
  const tracePath = c.file || path.join(outDir, `${c.name}.jsonl`);
  if (!c.file) fs.writeFileSync(tracePath, c.text);
  const { scenario, play } = convert(c.text, { id: c.name });
  const scenarioPath = path.join(outDir, `${c.name}.scenario.json`);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario, null, 1) + '\n');
  fs.writeFileSync(path.join(outDir, `${c.name}.play.txt`), play + '\n');
  const res = { case: c.name, duration: scenario.duration, events: scenario.events.length, cameraSamples: scenario.camera.length, ...check(c.text, scenario) };
  if (res.keyMismatch || res.cameraOver01deg) failed = true;
  if (cargo) {
    const run = spawnSync('cargo', ['test', '-p', 'user_input', '--lib',
      'movement_trace::tests::a_scenario_made_from_a_free_play_trace_replays_its_keys_and_camera', '--', '--ignored', '--exact'],
      { cwd: source, encoding: 'utf8', env: { ...process.env, MOVEMENT_TRACE_REPLAY_TRACE: tracePath, MOVEMENT_TRACE_REPLAY_SCENARIO: scenarioPath } });
    const summary = (run.stdout + run.stderr).split('\n').filter((l) => /test result|panicked|frames differ|^t /.test(l)).slice(0, 25).join('\n');
    res.engine = run.status === 0 ? 'pass' : 'FAIL';
    res.engineOutput = summary;
    if (run.status !== 0) failed = true;
  }
  console.log(JSON.stringify(res, null, 1));
}
process.exit(failed ? 1 : 0);
