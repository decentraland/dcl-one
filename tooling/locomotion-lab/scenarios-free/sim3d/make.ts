const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Free-run window -> format-1 scenario (fixed camera) + sim case (Kata qmt7 item 2).
//
//   harness/node_modules/.bin/tsx scenarios-free/sim3d/make.ts [--select scenarios-free/select.json] [--cam-lag 0|1]
//
// select.json: [{ id, run, t0, t1, kind, what }]. For each window:
//  - camera: the window's camera yaw if it stays within 1 deg; else the fixed yaw that best keeps the keys' world
//    directions (0.5 deg grid, mean error over frames with a direction key);
//  - keys: per frame, the key combination (8 directions) whose world direction under the fixed camera is nearest the
//    recorded one (recorded camera yaw + recorded keys); walk/sprint/jump as recorded. Error = that angle;
//  - start: format 1 starts at rest after the settle. A window that starts moving gets a lead-in: its first keys held
//    from rest until the replay's speed reaches the recorded one (<= 1.5 s), the spawn moved back by the distance
//    the lead-in covers (simulated on the floor), so the window starts at the recorded position and about its speed;
//  - writes scenarios-free/<id>/<id>.json (one sub-suite per spawn), scenarios-free/spawns.tsv,
//    scenarios-free/cases/<id>.case.json and scenarios-free/conversion.json.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadScene, runFrames, NO, type Frame } from './engine3.ts';
import { trackWorld, type World3, type V3 } from './geo3.ts';
import { groundY } from './window.ts';

const LOCO = LAB;
const FREE = `${LOCO}/scenarios-free`;
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const camLag = +(opt('cam-lag', '0')!);
const select = JSON.parse(fs.readFileSync(opt('select', `${FREE}/select.json`)!, 'utf8'));
await loadScene();
const floor: World3 = { prisms: trackWorld().prisms.slice(0, 1) };

const wrap = (d: number) => { let r = ((((d + 180) % 360) + 360) % 360) - 180; return r === -180 ? 180 : r; };
const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const keyYaw = (fwd: number, right: number) => (Math.atan2(right, fwd) * 180) / Math.PI;
const DIRS: [number, number][] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

const traces = new Map<string, any[]>();
const frames = (run: string) => {
  if (!traces.has(run)) traces.set(run, fs.readFileSync(`${LOCO}/night/feel/out/${run}/play.jsonl`, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l)));
  return traces.get(run)!;
};

const conversion: any[] = [];
const spawns: string[] = ['# sub\tspawn (scene x,y,z; yaw = scenario camera_yaw)\tstart'];
fs.mkdirSync(`${FREE}/cases`, { recursive: true });
for (const s of select) {
  const T = frames(s.run);
  const i0 = T.findIndex((f) => f.t >= s.t0 - 1e-6);
  let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t <= s.t1 + 1e-6) i1++;
  const W = T.slice(i0, i1 + 1);
  const camOf = (j: number) => T[Math.max(0, i0 + j - camLag)].extra.cam.yaw;
  // recorded world direction of the keys per frame
  const want = W.map((f, j) => { const fw = sgn(f.in.fwd), rt = sgn(f.in.right); return fw || rt ? wrap(camOf(j) + keyYaw(fw, rt)) : null; });
  const cams = W.map((_, j) => camOf(j));
  const camSpread = Math.max(...cams.map((c) => Math.abs(wrap(c - cams[0]))));
  const quant = (C: number) => want.map((w) => {
    if (w == null) return { k: [0, 0] as [number, number], e: 0 };
    let best: [number, number] = [1, 0], be = 999;
    for (const d of DIRS) { const e = Math.abs(wrap(C + keyYaw(d[0], d[1]) - w)); if (e < be - 1e-9) { be = e; best = d; } }
    return { k: best, e: be };
  });
  const score = (C: number) => { const q = quant(C).filter((_, j) => want[j] != null); return q.reduce((a, x) => a + x.e, 0) / Math.max(1, q.length); };
  let C = cams[0];
  if (s.camera_yaw != null) C = s.camera_yaw;
  else if (camSpread > 1) {
    let bs = score(C);
    for (let c = -180; c < 180; c += 0.5) { const sc = score(c); if (sc < bs - 1e-6 || (Math.abs(sc - bs) < 1e-6 && Math.abs(wrap(c - cams[0])) < Math.abs(wrap(C - cams[0])))) { bs = sc; C = c; } }
  }
  C = Math.round(C * 10) / 10;
  const q = quant(C);
  const errs = q.filter((_, j) => want[j] != null).map((x) => x.e).sort((a, b) => a - b);
  const keysChanged = q.filter((x, j) => want[j] != null && (x.k[0] !== sgn(W[j].in.fwd) || x.k[1] !== sgn(W[j].in.right))).length;
  const key = (j: number) => ({ fwd: q[j].k[0], right: q[j].k[1], walk: !!W[j].in.walk, sprint: !!W[j].in.sprint, jump: !!W[j].in.jump });
  // lead-in
  const v0 = Math.hypot(W[0].vel[0], W[0].vel[2]);
  const meanDt = W.reduce((a, f) => a + f.dt, 0) / W.length;
  let lead = 0, spawn: V3 = [W[0].pos[0], W[0].pos[1], W[0].pos[2]];
  const k0 = { ...key(0), jump: false };
  if (v0 > 0.5 && (k0.fwd || k0.right)) {
    const n = Math.round(1.5 / meanDt);
    const fr: Frame[] = Array.from({ length: n }, (_, j) => ({ t: j * meanDt, dt: meanDt, inp: k0, cam: C, lead: true }));
    const sched = { d: fr.map((_, j) => j), r: fr.map((_, j) => j) };
    const o = runFrames(floor, fr, sched, [0, 0, 0], C, 1.0);
    let m = o.findIndex((x: any, j: number) => j > 0 && Math.hypot(x.vel[0], x.vel[2]) >= v0 - 0.25);
    if (m < 0) m = n - 1;
    lead = r3((m + 1) * meanDt);
    const p = o[m].pos;
    spawn = [r3(W[0].pos[0] - p[0]), W[0].pos[1], r3(W[0].pos[2] - p[2])];
  } else if (k0.fwd || k0.right) {
    // standing still with a key held (against a riser, a wall, a steep slope): hold the same keys at the spawn for as
    // long as the trace held them before the window (<= 1 s), so the scene's own speed state builds up the same way
    let a = i0; while (a > 0 && sgn(T[a - 1].in.fwd) === sgn(T[i0].in.fwd) && sgn(T[a - 1].in.right) === sgn(T[i0].in.right) && T[i0].t - T[a - 1].t <= 1) a--;
    lead = r3(T[i0].t - T[a].t);
  }
  // select entry options: shift [dx, dz] moves the spawn (a margin off a threshold the recording sat on); ground: the
  // spawn y is the ground under it (a spawn moved back on a slope)
  if (s.shift) spawn = [r3(spawn[0] + s.shift[0]), spawn[1], r3(spawn[2] + s.shift[1])];
  if (s.ground) spawn[1] = r3(groundY(spawn[0], W[0].pos[1], spawn[2]));
  // events: the lead-in keys, then one event per change of the converted keys
  const events: any[] = [];
  const push = (t: number, k: any) => {
    const last = events[events.length - 1];
    if (last && last.fwd === k.fwd && last.right === k.right && last.walk === k.walk && last.sprint === k.sprint && last.jump === k.jump) return;
    if (last && Math.abs(last.t - t) < 1e-6) events.pop();
    // floor to 0.1 ms: never after the frame it was recorded on (the recorders count a frame within 0.1 ms before t)
    events.push({ t: Math.floor(t * 1e4 + 1e-6) / 1e4, ...k });
  };
  if (lead > 0) push(0, k0);
  W.forEach((f, j) => push(lead + (f.t - W[0].t), key(j)));
  const winDur = W[W.length - 1].t - W[0].t;
  push(lead + winDur + meanDt, { ...NO });
  const id = `free-${s.id}`;
  const scenario = { format: 1, id, seed: 9000 + conversion.length, fps: 60, camera_yaw: C, settle: 1.0, duration: r3(lead + winDur + 1.0), events };
  fs.mkdirSync(`${FREE}/${s.id}`, { recursive: true });
  fs.writeFileSync(`${FREE}/${s.id}/${id}.json`, JSON.stringify({ ...scenario, events: undefined }, null, 2).replace(/\n}$/, ',\n  "events": [\n' + events.map((e) => '    ' + JSON.stringify(e).replace(/,"/g, ', "').replace(/":/g, '": ')).join(',\n') + '\n  ]\n}') + '\n');
  spawns.push(`${s.id}\t${spawn.map((x) => +x.toFixed(3)).join(',')}\tstill`);
  fs.writeFileSync(`${FREE}/cases/${s.id}.case.json`, JSON.stringify({ id: s.id, run: s.run, i0, i1, lead, scenario, scenario_spawn: spawn, kind: s.kind, what: s.what }, null, 1));
  const pct = (p: number) => (errs.length ? r3(errs[Math.min(errs.length - 1, Math.floor(p * errs.length))]) : 0);
  conversion.push({ id: s.id, run: s.run, kind: s.kind, window: [r3(W[0].t), r3(W[W.length - 1].t)], frames: W.length, camera_yaw: C, camSpread: r3(camSpread),
    dirErrMean: r3(errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length)), dirErrP95: pct(0.95), dirErrMax: errs.length ? r3(errs[errs.length - 1]) : 0,
    keyFramesChanged: keysChanged, keyFrames: errs.length, lead, v0: r3(v0), spawn, events: events.length });
}
fs.writeFileSync(`${FREE}/spawns.tsv`, spawns.join('\n') + '\n');
fs.writeFileSync(`${FREE}/conversion.json`, JSON.stringify(conversion, null, 1));
for (const c of conversion) console.log(`${c.id.padEnd(22)} ${c.run.padEnd(5)} ${c.window.join('-').padEnd(16)} cam ${String(c.camera_yaw).padStart(6)} spread ${String(c.camSpread).padStart(6)} err mean/p95/max ${c.dirErrMean}/${c.dirErrP95}/${c.dirErrMax} keys changed ${c.keyFramesChanged}/${c.keyFrames} lead ${c.lead} v0 ${c.v0} spawn ${c.spawn.join(',')} ev ${c.events}`);
