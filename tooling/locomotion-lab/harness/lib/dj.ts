// Double-jump metrics (double-jump/PLAN.md section 4): an outcome class per jump press and the air jump's kinematics,
// for harness runs (classified from kinematics: the Bevy traces carry no jump count or glide state) and for the rules
// model double-jump/unity-dj-sim.mjs (from its events and rows), so both sides are measured the same way.
// Classes per press: ground (takeoff from the ground), coyote (ground jump launched in the air), air (air jump: held
// height, then launch), buffered (an airborne press that jumps on landing), glide (the glider opens), lost (no effect).
// A press with several effects joins them with '+'. The opening class ("open") is the first of air, coyote, glide,
// buffered, ground, lost that the press has: what the press decided, whatever the glider's flight did afterwards.
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeInput, ROOT, type InputRun, type Profile } from './profile.ts';
import type { RunOut } from './engines.ts';

export const DJ_EPS = 1e-4; // ground contact (m), as lib/jump.ts GROUND_CONTACT
const GLIDE = /Gliding_Avatar(Start|Forward|Idle)Rig/;
const ORDER = ['air', 'coyote', 'glide', 'buffered', 'ground', 'lost'];
const GLIDE_MIN_HOLD = 0.1; // s at about -1 m/s that make a glide when the run has no animation clips

export interface DjPress { t: number; airborne: boolean; cls: string; open: string }
export interface DjAir {
  pressT: number; hoverStartT: number | null; hover: number | null; launchT: number; launchY: number;
  apex2: number; apex2AboveLaunch: number; apex2T: number; landT: number | null; side01: number | null;
}
export interface DjSet {
  presses: DjPress[]; air: DjAir | null; landT: number | null; airSegments: number;
  // air jumps: frames whose vy rose by more than 0.05 m/s over the previous frame, other than where the held height
  // starts, the launch and a glide (gravity only lowers vy): count and the largest rise
  rises?: number; maxRise?: number;
}

export interface Scenario {
  id: string; fps: number; duration: number; camera_yaw?: number; settle?: number;
  events: { t: number; fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean }[];
  ledge?: { leave: number; h: number };
}

const classOf = (set: Set<string>) => {
  const xs = ORDER.filter((c) => set.has(c));
  return { cls: xs.length ? xs.join('+') : 'lost', open: xs[0] ?? 'lost' };
};

/** Event time -> frame index. 'round' (default, the harness so far) or 'ceil': the recorded Unity runs apply an event on
 *  the first frame whose time is >= the event time (517/524 edges in traces/unity-dj; e.g. 1.04 s at 60 fps = frame 63). */
let QUANT: 'round' | 'ceil' = 'round';
export function setQuantize(q: 'round' | 'ceil') { QUANT = q; }
const toFrame = (t: number, fps: number) => (QUANT === 'ceil' ? Math.ceil(t * fps - 1e-6) : Math.round(t * fps));

/** Jump presses of a scenario: [time, hold seconds]. */
export function scenarioPresses(sc: Scenario, quantize = true): [number, number][] {
  const out: [number, number][] = [];
  let down: number | null = null;
  // on the frame the harness and a client consume them: t rounded to the scenario's frames
  const q = (t: number) => (quantize ? toFrame(t, sc.fps) / sc.fps : t);
  for (const e0 of sc.events) {
    const e = { ...e0, t: q(e0.t) };
    if (e.jump && down === null) down = e.t;
    else if (!e.jump && down !== null) { out.push([down, e.t - down]); down = null; }
  }
  if (down !== null) out.push([down, sc.duration - down]);
  return out;
}

/** Harness profile of a scenario: steady frames at its fps, the scene answering every frame. */
export function scenarioProfile(sc: Scenario, extraFrames = 0, shift = 0): Profile {
  const fps = sc.fps, dt = 1 / fps, n = Math.round(sc.duration * fps) + extraFrames;
  const input: InputRun[] = sc.events.map((e) => [toFrame(e.t, fps) + shift, e.fwd, e.right, e.walk ? 1 : 0, e.sprint ? 1 : 0, e.jump ? 1 : 0]);
  if (shift > 0) input.unshift([0, 0, 0, 0, 0, 0]);
  const d: number[] = [], r: number[] = [], sdt: number[] = [];
  for (let i = 0; i < n; i++) { d.push(i); r.push(i); sdt.push(dt); }
  return {
    version: 1, client: 'bevy', scenario: sc.id, fps, repeat: 1, source: '', camera_yaw: sc.camera_yaw ?? 0, n,
    dt: Array(n).fill(dt), input, ticks: { d, r, sdt }, first_sdt: { value: dt, source: 'synthetic' },
    meas: { metrics: {} as any, vel: [] },
  } as Profile;
}

/** Classify a harness run (flat ground at 0, or profile.ledge). */
export function runDj(o: RunOut, p: Profile): DjSet {
  const input = decodeInput(p);
  const n = p.n, t = o.series.t, dt = o.series.dt;
  const ledge = (p as any).ledge as { h: number; r: number } | undefined;
  const gAt = (i: number) => (ledge && Math.hypot(o.series.x[i], o.series.z[i]) < ledge.r ? ledge.h : 0);
  const y = o.y!.map((v, i) => v - gAt(i));
  const vy = o.vy ?? y.map((v, i) => (i === 0 ? 0 : (o.y![i] - o.y![i - 1]) / dt[i]));
  const air = (i: number) => i >= 0 && y[i] > DJ_EPS;
  // presses: jump input turning on; airborne = off the ground at the start of the press frame
  const presses: { i: number; airborne: boolean; set: Set<string> }[] = [];
  for (let i = 0; i < n; i++) if (input[i].jump && (i === 0 || !input[i - 1].jump)) presses.push({ i, airborne: air(i - 1), set: new Set() });
  const owner = (e: number) => { let k = -1; for (let q = 0; q < presses.length; q++) if (presses[q].i <= e) k = q; return k; };
  const events: { kind: string; i: number; hoverStart?: number }[] = [];
  let lastLand = -1, segments = 0;
  for (let i = 1; i < n; i++) {
    if (!air(i - 1) && air(i)) {
      segments++;
      events.push({ kind: 'takeoff', i });
    }
    if (air(i - 1) && !air(i)) lastLand = i;
    if (air(i - 1) && air(i) && vy[i] - vy[i - 1] > 5 && vy[i] > 2) {
      // launch in the air: an air jump when a held height (|vy| small and steady) precedes it, else a coyote jump
      let k = i - 1;
      while (k > 0 && air(k) && Math.abs(vy[k]) < 1 && (k === i - 1 || Math.abs(vy[k + 1] - vy[k]) < 0.15)) k--;
      const hs = k + 1;
      // a ground jump fired by the model's landing while the avatar is still within the grounded height (0.05 m) is a
      // takeoff, not a jump in the air
      // (a held height is at least 0.1 s long and its press at least 0.21 s before the launch)
      const held = t[i - 1] - t[hs - 1] >= 0.1 - 1e-6 && presses.some((pr) => t[pr.i] <= t[i] - 0.21 && pr.i < hs);
      events.push(held ? { kind: 'air', i, hoverStart: hs } : y[i - 1] <= 0.06 ? { kind: 'takeoff', i } : { kind: 'coyote', i });
    }
    // glide: the scene's glide clips when the run has them (the glider can open while rising, with no trace in vy),
    // else (Bevy traces: no clips) a fall held at about -1 m/s for at least GLIDE_MIN_HOLD. A reply the engine keeps
    // applying for a few frames holds any vy flat for up to ~0.07 s, so a shorter plateau is a normal fall; a glide that
    // is tapped or opens just before touchdown is therefore not seen without the clips.
    if (o.anim) {
      if (GLIDE.test(o.anim[i]) && !GLIDE.test(o.anim[i - 1])) events.push({ kind: 'glide', i });
    } else if (air(i) && Math.abs(vy[i] + 1) < 0.03 && !(air(i - 1) && Math.abs(vy[i - 1] + 1) < 0.03)) {
      // the plateau can start a frame or two before the glide (a fall passing -1 m/s), so the glide belongs to the
      // latest press before the frame where the plateau reaches GLIDE_MIN_HOLD
      let k = i;
      while (k < n && air(k) && Math.abs(vy[k] + 1) < 0.03 && t[k] - t[i - 1] < GLIDE_MIN_HOLD - 1e-6) k++;
      if (k < n && air(k) && Math.abs(vy[k] + 1) < 0.03) events.push({ kind: 'glide', i: k });
    }
  }
  const lands: number[] = [];
  for (let i = 1; i < n; i++) if (air(i - 1) && !air(i)) lands.push(i);
  let firstAir: DjAir | null = null;
  for (const e of events) {
    // an air launch belongs to the latest press at least 0.21 s before it (the held height lasts 0.2 s, the launch comes a step later); a reply held
    // over several frames near the first jump's apex can look like the start of the held height
    let q = e.kind === 'air' ? -1 : owner(e.i);
    if (e.kind === 'air') for (let k = 0; k < presses.length; k++) if (t[presses[k].i] <= t[e.i] - 0.21) q = k;
    if (q < 0) continue;
    const pr = presses[q];
    if (e.kind === 'air') e.hoverStart = Math.max(e.hoverStart!, pr.i + 1);
    if (e.kind === 'takeoff') pr.set.add(pr.airborne ? 'buffered' : 'ground');
    else pr.set.add(e.kind);
    if (e.kind === 'air' && !firstAir) {
      const land = lands.find((l) => l > e.i) ?? null;
      let apex = -1, apexI = e.i;
      for (let k = e.i; k < (land ?? n); k++) if (y[k] > apex) { apex = y[k]; apexI = k; }
      const s01 = t.findIndex((x) => x >= t[e.i] + 0.1);
      firstAir = {
        pressT: t[pr.i], hoverStartT: t[e.hoverStart!], hover: t[e.i - 1] - t[e.hoverStart! - 1], launchT: t[e.i],
        launchY: y[e.i - 1], apex2: apex, apex2AboveLaunch: apex - y[e.i - 1], apex2T: t[apexI] - t[e.i],
        landT: land != null ? t[land] : null,
        side01: s01 >= 0 ? Math.hypot(o.series.vx[s01], o.series.vz[s01]) : null,
      };
    }
  }
  void lastLand;
  function risesOf() {
    // only over air jumps: from the press until the landing, the held height's start and the launch frames excepted
    let rises = 0, maxRise = 0;
    for (const e of events) {
      if (e.kind !== 'air') continue;
      const q = presses.reduce((k, pr, j) => (pr.set.has('air') && pr.i < e.i ? j : k), -1);
      const from = q >= 0 ? presses[q].i : e.hoverStart! - 3;
      const to = lands.find((l) => l > e.i) ?? n;
      for (let i = from + 1; i < to; i++) {
        if (!air(i - 1) || !air(i) || y[i] < 0.06 || y[i - 1] < 0.06 || Math.abs(i - e.hoverStart!) <= 1 || (i >= e.i - 1 && i <= e.i + 2)) continue;
        if (o.anim && (GLIDE.test(o.anim[i]) || /Gliding_AvatarEndRig/.test(o.anim[i]))) continue;
        const dv = vy[i] - vy[i - 1];
        if (dv > 0.05) {
          rises++; maxRise = Math.max(maxRise, dv);
          if (process.env.DJ_RISE && dv > +process.env.DJ_RISE) console.log(`  rise ${p.scenario} ${(globalThis as any).__djctx ?? ''} frame ${i} t ${t[i].toFixed(3)} vy ${vy[i - 1].toFixed(2)} -> ${vy[i].toFixed(2)} y ${y[i].toFixed(3)} hoverStart ${e.hoverStart} launch ${e.i}`);
        }
      }
    }
    return { rises, maxRise };
  }
  return {
    presses: presses.map((p) => ({ t: t[p.i], airborne: p.airborne, ...classOf(p.set) })),
    air: firstAir, landT: lands.length ? t[lands[lands.length - 1]] : null, airSegments: segments, ...risesOf(),
  };
}

const simMod: any = await import(pathToFileURL(path.join(ROOT, 'double-jump/unity-dj-sim.mjs')).href);

/** The rules model on a scenario's presses; h0 = first-jump height (run 1.5 at full speed, else 1). */
export function simDj(sc: Scenario, leave?: number, h0?: number, jitter = 0, jitterPress = -1): DjSet & { ev: any[] } {
  // jitter: press number jitterPress moved by this much (s), the rules model's +-1 tick robustness check
  const presses = scenarioPresses(sc).map(([p, h], k) => [k === jitterPress ? p + jitter : p, h] as [number, number]);
  const first = sc.events.filter((e) => e.t <= presses[0]?.[0] + 1e-9).pop();
  const height = h0 ?? (first?.sprint && (first.fwd || first.right) ? 1.5 : 1);
  const ledge = sc.ledge ? { ...sc.ledge, leave: leave ?? sc.ledge.leave } : null;
  const T = sc.duration;
  const { ev, rows } = simMod.sim(presses, height, { T, ledge });
  const gAt = (tt: number) => (ledge && tt < ledge.leave ? ledge.h : 0);
  const sets = presses.map(() => new Set<string>());
  const owner = (tt: number) => { let k = -1; presses.forEach(([p], q) => { if (p <= tt + 1e-9) k = q; }); return k; };
  const lands = ev.filter((e: any) => e.e === 'land').map((e: any) => e.t);
  const segs = ev.filter((e: any) => e.e === 'jump' || e.e === 'coyote-jump').length + (ledge ? 1 : 0)
    - ev.filter((e: any) => e.e === 'coyote-jump').length;
  let air: DjAir | null = null;
  for (let k = 0; k < ev.length; k++) {
    const e = ev[k];
    const q = owner(e.t);
    if (q < 0) continue;
    const pt = presses[q][0];
    if (e.e === 'jump') sets[q].add(lands.some((l: number) => l > pt - 1e-9 && l <= e.t + 1e-9) ? 'buffered' : 'ground');
    if (e.e === 'coyote-jump') sets[q].add('coyote');
    if (e.e === 'glide-open') sets[q].add('glide');
    if (e.e === 'air-jump-press') {
      const launch = ev.slice(k + 1).find((x: any) => x.e === 'air-launch' || x.e === 'air-jump-cancelled');
      if (launch?.e !== 'air-launch') continue; // cancelled by the landing: lost
      sets[q].add('air');
      if (!air) {
        const land = ev.slice(k + 1).find((x: any) => x.e === 'land') ?? null;
        const hoverRows = rows.filter((r: any) => r.hover && r.t > e.t && r.t < launch.t + 1e-9);
        const after = rows.filter((r: any) => r.t >= launch.t - 1e-9 && (!land || r.t <= land.t + 1e-9));
        let apex = after[0];
        for (const r of after) if (r.y > apex.y) apex = r;
        const launchY = launch.y - gAt(launch.t);
        air = {
          pressT: pt, hoverStartT: hoverRows[0]?.t ?? null, hover: hoverRows.length * 0.02, launchT: launch.t, launchY,
          apex2: apex.y - gAt(apex.t), apex2AboveLaunch: apex.y - gAt(apex.t) - launchY, apex2T: apex.t - launch.t,
          landT: land?.t ?? null, side01: null,
        };
      }
    }
  }
  void segs;
  return {
    ev, presses: presses.map(([p], q) => ({ t: p, airborne: false, ...classOf(sets[q]) })), air,
    landT: lands.length ? lands[lands.length - 1] : null, airSegments: ev.filter((e: any) => e.e === 'jump' || e.e === 'coyote-jump').length,
  };
}

/** Recorded Unity runs of a scenario (traces/unity-dj): per-press class from the trace's jump_count / glide /
 *  jump_triggered fields (double-jump/real/lib.mjs), air-jump metrics measured on frames as runDj does. */
const realMod: any = await import(pathToFileURL(path.join(ROOT, 'double-jump/real/lib.mjs')).href);
export function unityDj(file: string): DjSet & { rep: number } {
  const run = realMod.load(file);
  const presses = realMod.pressesOf(run), ev = realMod.realEvents(run);
  const cls = realMod.classify(presses, ev);
  const F = run.frames;
  let air: DjAir | null = null;
  const ap = ev.findIndex((e: any) => e.e === 'air-jump-press');
  const launch = ap >= 0 ? ev.slice(ap + 1).find((e: any) => e.e === 'air-launch') : null;
  if (launch) {
    const li = F.findIndex((f: any) => f.T >= launch.T);
    const pi = F.findIndex((f: any) => f.T >= ev[ap].T);
    let hs = pi + 1;
    while (hs < li && Math.abs(F[hs].vgy) > 0.005) hs++;
    let land = F.findIndex((f: any, i: number) => i > li && f.g);
    if (land < 0) land = F.length;
    let apexI = li;
    for (let i = li; i < land; i++) if (F[i].y > F[apexI].y) apexI = i;
    const s01 = F.findIndex((f: any) => f.t >= F[li].t + 0.1 - 1e-6);
    const owner = presses.filter((p: any) => p.K <= ev[ap].T).pop();
    air = {
      pressT: owner.t, hoverStartT: F[hs].t, hover: F[li - 1].t - F[hs - 1].t, launchT: F[li].t, launchY: F[li - 1].y,
      apex2: F[apexI].y, apex2AboveLaunch: F[apexI].y - F[li - 1].y, apex2T: F[apexI].t - F[li].t,
      landT: land < F.length ? F[land].t : null,
      side01: s01 > 0 ? Math.hypot(F[s01].x - F[s01 - 1].x, F[s01].z - F[s01 - 1].z) / F[s01].dt : null,
    };
  }
  const lands = F.filter((f: any, i: number) => i > 0 && f.g && !F[i - 1].g);
  return {
    rep: run.rep, presses: cls.map((c: any, q: number) => ({ t: c.t, airborne: presses[q].airborne, cls: c.cls, open: c.open })),
    air, landT: lands.length ? lands[lands.length - 1].t : null, airSegments: ev.filter((e: any) => e.e === 'jump').length,
  };
}

// Metrics compared with the rules model (lib/jump.ts tolerances: s / m).
export const DJ_METRICS: [keyof DjAir, number][] = [
  ['hover', 0.02], ['launchY', 0.05], ['apex2', 0.05], ['apex2AboveLaunch', 0.05], ['apex2T', 0.02],
];
export const nerrDj = (c: number, u: number, tol: number) => Math.abs(Math.log((Math.abs(c) + tol) / (Math.abs(u) + tol)));
