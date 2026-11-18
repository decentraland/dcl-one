const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Free runs r3s1 / r3s2 cut into resync segments (Kata qmt7 follow-up): 5-15 s pieces, each started from the
// recording's own state at its cut (spawn there), so a divergence in one piece cannot carry into the next.
//
//   harness/node_modules/.bin/tsx scenarios-free/sim3d/segs.ts [--runs r3s1,r3s2] [--min 5] [--max 15] [--chaos 1.0]
//        [--ground-hold 0.1] [--keys-held 0.05] [--keys-ahead 0] [--dir-tol 35] [--f1-err 3] [--advance 0.5] [--tries 8]
//
// Cuts (frames where a piece may start or end): grounded for --ground-hold s on both sides, no jump key then, no
// glide/slide/stun, jump count 0, inside the scene with a 2 m margin; and one of
//  - "stand": still (< 0.3 m/s) with no direction key over the last 0.2 s (this frame may press one): a start from rest;
//  - "blocked": still with the same direction keys held for 0.2 s (riser, wall): the keys are held at the spawn as long;
//  - "run": moving > 0.5 m/s, keys unchanged for --keys-held s (and --keys-ahead s after), velocity within --dir-tol deg
//    of the keys' world direction, speed steady (< 1.5 m/s change over 0.2 s). Lead-in from rest to that speed along the
//    velocity direction (format 2: the camera turned by the velocity-key difference until the cut), spawn moved back on
//    the real track until the simulated lead-in ends at the cut (window.ts buildWindow, leadWorld).
// The owner's free play is mostly airborne and turns the camera all the time: grounded stretches with a cut are often
// > 15 s apart, so coverage is partial.
// Pieces: from each start, the ends tried are the best cuts 5-15 s on (stand, then blocked, then run, nearest 10 s; up
// to --tries) and the 3 shortest; the first that passes is kept and the next piece starts at its end. A start with no
// passing piece is logged (rejected.json) and the next start is tried --advance s later. Checks (sim3d, the recording's
// own reply schedule): the recording and the replay stay inside the scene (x, z in 0..160); not chaotic (the recorded
// input from spawns 5 cm off moves the path by <= --chaos m); the lead-in ends within 0.3 m of the cut; not idle (the
// recording moves >= 3 m). Flags (kept, playable): the sim misses the recording by > 1.5 m (the restart or the sim
// differs: compare clients with each other there, not with the recording); a turned lead-in.
// Camera: format 1 (camera_yaw fixed, keys unchanged) when holding the piece's first camera yaw changes no key's world
// direction by more than --f1-err deg and the lead-in is not turned; otherwise format 2 with the camera track (needs the
// camera-track recorders).
//
// Writes scenarios-free/segments/: play/<id>.json, cases/<id>.case.json, sim/<id>.sim.json, manifest.json (run, window,
// format, spawn x,y,z,yaw, lead, sim checks, flags), rejected.json, bevy-console.txt; prints a table (kept in segs.txt).
import * as fs from 'node:fs';
import { loadScene } from './engine3.ts';
import { buildWindow, simWindow, runFrames_, wrap, sgn, keyYaw } from './window.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const RUNS = opt('runs', 'r3s1,r3s2').split(',');
const MIN = +opt('min', '5'), MAX = +opt('max', '15'), CHAOS = +opt('chaos', '1.0'), NOM = (MIN + MAX) / 2;
const GROUND_HOLD = +opt('ground-hold', '0.1'), KEYS_HELD = +opt('keys-held', '0.05'), DIR_TOL = +opt('dir-tol', '35'), KEYS_AHEAD = +opt('keys-ahead', '0'), F1_ERR = +opt('f1-err', '3');
const BUILD: Record<string, string> = { r3s1: 'A', r3s2: 'B', r3s1b: 'A' };
const OUT = LAB + '/scenarios-free/segments';
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const NL = String.fromCharCode(10), TAB = String.fromCharCode(9);

await loadScene();
fs.rmSync(`${OUT}/rejected`, { recursive: true, force: true });
for (const d of ['play', 'cases', 'sim']) { fs.rmSync(`${OUT}/${d}`, { recursive: true, force: true }); fs.mkdirSync(`${OUT}/${d}`, { recursive: true }); }

type Kind = 'stand' | 'blocked' | 'run';
const RANK: Record<Kind, number> = { stand: 0, blocked: 1, run: 2 };
function cutsOf(T: any[]) {
  const n = T.length, hs = T.map((f) => Math.hypot(f.vel[0], f.vel[2]));
  const keyDir = (f: any) => { const fw = sgn(f.in.fwd), rt = sgn(f.in.right); return fw || rt ? wrap(f.extra.cam.yaw + keyYaw(fw, rt)) : null; };
  const same = (a: any, b: any) => sgn(a.in.fwd) === sgn(b.in.fwd) && sgn(a.in.right) === sgn(b.in.right) && !!a.in.walk === !!b.in.walk && !!a.in.sprint === !!b.in.sprint;
  const out: { k: number; t: number; kind: Kind }[] = [];
  for (let k = 0; k < n - 1; k++) {
    const f = T[k], t = f.t, L = f.extra.locomotion ?? {};
    if (f.pos[0] < 2 || f.pos[0] > 158 || f.pos[2] < 2 || f.pos[2] > 158) continue;
    if (L.glide && L.glide !== 'closed') continue;
    if (L.sliding || L.stunned || (L.jump_count ?? 0) !== 0) continue;
    let ok = true;
    for (let j = k; j >= 0 && T[j].t >= t - GROUND_HOLD && ok; j--) if (!T[j].grounded || T[j].in.jump || T[j].extra.locomotion?.sliding) ok = false;
    for (let j = k; j < n && T[j].t <= t + GROUND_HOLD && ok; j++) if (!T[j].grounded || T[j].in.jump || T[j].extra.locomotion?.sliding) ok = false;
    if (!ok) continue;
    const kd = keyDir(f);
    // stand: still with no direction key over the last 0.2 s (this frame may press one: a start from rest)
    let still = hs[k] <= 0.3;
    for (let j = k - 1; j >= 0 && T[j].t >= t - 0.2 && still; j--) if (hs[j] > 0.3 || keyDir(T[j]) != null) still = false;
    if (still) { out.push({ k, t, kind: 'stand' }); continue; }
    if (kd == null) continue;
    // blocked: still with the same direction keys held for 0.2 s (a riser, a wall): the keys are held at the spawn as long
    let blocked = hs[k] <= 0.3;
    for (let j = k - 1; j >= 0 && T[j].t >= t - 0.2 && blocked; j--) if (hs[j] > 0.3 || !same(T[j], f)) blocked = false;
    if (blocked) { out.push({ k, t, kind: 'blocked' }); continue; }
    if (hs[k] < 0.5) continue;
    let steady = true;
    for (let j = k; j >= 0 && T[j].t >= t - KEYS_HELD && steady; j--) if (!same(T[j], f)) steady = false;
    // and kept for KEYS_AHEAD s after the cut: a start right before a reversal depends on state a lead-in cannot copy
    for (let j = k; j < n && T[j].t <= t + KEYS_AHEAD && steady; j++) if (!same(T[j], f)) steady = false;
    for (let j = k; j >= 0 && T[j].t >= t - 0.2 && steady; j--) if (Math.abs(hs[j] - hs[k]) > 1.5) steady = false;
    const vd = (Math.atan2(f.vel[0], f.vel[2]) * 180) / Math.PI;
    if (steady && Math.abs(wrap(vd - kd)) <= DIR_TOL) out.push({ k, t, kind: 'run' });
  }
  return out;
}

const manifest: any[] = [], rejected: any[] = [];
const ADVANCE = +opt('advance', '0.5'), TRIES = +opt('tries', '8'), SIM_FLAG = +opt('sim-flag', '1.5');
for (const run of RUNS) {
  const T = runFrames_(run);
  const cuts = cutsOf(T);
  const end = T[T.length - 1].t;
  let start = cuts[0], n = 0;
  console.error(`${run}: ${cuts.length} cut frames (${cuts.filter((c) => c.kind === 'stand').length} stand, ${cuts.filter((c) => c.kind === 'blocked').length} blocked), ${end.toFixed(1)} s`);
  while (start && start.t < end - MIN) {
    // candidate ends: stand, then blocked, then run cuts, each nearest the nominal length; one per 0.25 s
    const cands = cuts.filter((c) => c.t >= start.t + MIN && c.t <= start.t + MAX);
    if (end - start.t >= MIN && end - start.t <= MAX) cands.push({ k: T.length - 1, t: end, kind: 'stand' });
    const thin: typeof cands = [];
    for (const c of cands) if (!thin.length || c.t - thin[thin.length - 1].t >= 0.25 || c.kind !== thin[thin.length - 1].kind) thin.push(c);
    thin.sort((a, b) => RANK[a.kind] - RANK[b.kind] || Math.abs(a.t - start.t - NOM) - Math.abs(b.t - start.t - NOM));
    let chosen: any = null, first: any = null;
    // the preferred ends, then the shortest ones (a chaotic stretch late in the piece is cut off)
    const byLen = [...thin].sort((a, b) => a.t - b.t).slice(0, 3);
    const tries = [...new Set([...thin.slice(0, TRIES), ...byLen])];
    for (const e of tries) {
      const id = `seg-${run}-${String(n + 1).padStart(2, '0')}`;
      const b = buildWindow({ id, run, i0: start.k, i1: e.k, seed: 9100 + manifest.length, format: 'auto', leadWorld: true, leadAlongVel: true, f1MaxErr: F1_ERR });
      const s = simWindow(b.kase);
      const r = s.res;
      const reasons: string[] = [];
      if (!r.inBounds.trace) reasons.push('recording leaves the scene');
      if (!r.inBounds.orig || !r.inBounds.conv) reasons.push('replay leaves the scene');
      if (r.sensitivity.maxH > CHAOS) reasons.push(`chaotic (5 cm -> ${r.sensitivity.maxH} m)`);
      let path = 0; for (let j = start.k + 1; j <= e.k; j++) path += Math.hypot(T[j].pos[0] - T[j - 1].pos[0], T[j].pos[1] - T[j - 1].pos[1], T[j].pos[2] - T[j - 1].pos[2]);
      if (path < 3) reasons.push(`idle (path ${path.toFixed(1)} m)`);
      if (b.conversion.leadMiss > 0.3) reasons.push(`lead-in misses the cut by ${b.conversion.leadMiss} m`);
      const item = { b, s, e, reasons };
      if (!first) first = item;
      if (!reasons.length) { chosen = item; break; }
    }
    if (!chosen) {
      // no acceptable piece from this cut: note it, try a later start
      if (first) rejected.push({ run, t0: first.b.conversion.window[0], t1: first.b.conversion.window[1], start: start.kind, reasons: first.reasons });
      const from = start.t;
      start = cuts.find((x) => x.t >= from + ADVANCE);
      continue;
    }
    n++;
    const { b, s, e } = chosen;
    const r = s.res, c = b.conversion, id = b.scenario.id;
    const flags: string[] = [];
    if (r.origVsTrace.maxH > SIM_FLAG || r.origVsTrace.maxV > SIM_FLAG) flags.push(`sim misses the recording by ${Math.max(r.origVsTrace.maxH, r.origVsTrace.maxV)} m`);
    if (c.format === 2 && Math.abs(c.velOff) > 1) flags.push(`lead-in turned ${c.velOff} deg off the keys (velocity direction)`);
    fs.writeFileSync(`${OUT}/play/${id}.json`, JSON.stringify(b.scenario, null, 1) + NL);
    fs.writeFileSync(`${OUT}/cases/${id}.case.json`, JSON.stringify(b.kase, null, 1) + NL);
    fs.writeFileSync(`${OUT}/sim/${id}.sim.json`, JSON.stringify({ ...s.res, frames: s.frames }));
    manifest.push({
      id, run, recorded_in: BUILD[run], flags, start: start.kind, end: e.kind, t0: c.window[0], t1: c.window[1], dur: r3(c.window[1] - c.window[0]),
      format: c.format, camera_yaw: c.camera_yaw, camSpread: c.camSpread, dirErrMax: c.dirErrMax, cameraSamples: c.cameraSamples,
      lead: c.lead, v0: c.v0, velOff: c.velOff, leadMiss: c.leadMiss, spawn: `${b.spawn.map(r3).join(',')},${b.spawnYaw}`,
      sim: { recVsSim: r.origVsTrace.maxH, recVsSimV: r.origVsTrace.maxV, convVsOrig: r.convVsOrig.maxH, sens: r.sensitivity.maxH, sensV: r.sensitivity.maxV, airs: r.airs.trace.length },
      endRec: r.end.trace, file: `${OUT}/play/${id}.json`,
    });
    start = cuts.find((x) => x.k === e.k) ?? (e.k === T.length - 1 ? undefined : cuts.find((x) => x.t > e.t));
  }
}
fs.writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 1) + NL);
fs.writeFileSync(`${OUT}/rejected.json`, JSON.stringify(rejected, null, 1) + NL);
// one Bevy console line per segment (manual play; the runners use the files)
fs.writeFileSync(`${OUT}/bevy-console.txt`, manifest.map((m) => `# ${m.id} ${m.run} ${m.t0}-${m.t1} format ${m.format}${NL}/movement_trace play --fps 60 --dt real --spawn ${m.spawn} --start still ${JSON.stringify(JSON.parse(fs.readFileSync(m.file, 'utf8')))}`).join(NL) + NL);
const pad = (s: any, n: number) => String(s).padEnd(n);
console.log(['id', 'window', 'dur', 'fmt', 'start', 'lead', 'camSpr', 'sim-rec', 'conv', 'sens', 'airs', 'flags'].join(TAB));
for (const m of manifest) console.log([pad(m.id, 14), `${m.t0}-${m.t1}`, m.dur, m.format, m.start, m.lead, m.camSpread, m.sim.recVsSim, m.sim.convVsOrig, m.sim.sens, m.sim.airs, m.flags.join('; ')].join(TAB));
const why: Record<string, number> = {};
for (const x of rejected) for (const r of x.reasons) { const k = r.replace(/ [(].*| by .*/, ''); why[k] = (why[k] ?? 0) + 1; }
console.log(`pieces ${manifest.length}: format 1 ${manifest.filter((m) => m.format === 1).length}, format 2 ${manifest.filter((m) => m.format === 2).length}; ${manifest.reduce((a, m) => a + m.dur, 0).toFixed(0)} s; flagged ${manifest.filter((m) => m.flags.length).length}; starts with no acceptable piece ${rejected.length} ${JSON.stringify(why)}`);
