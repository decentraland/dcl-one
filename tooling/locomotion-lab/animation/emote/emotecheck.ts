const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Emote-hold check of the movement scene: per scenario, the idle flag of the published animation (the engine plays or
// keeps a triggered emote only while it is true) next to the input, for a base and a patched scene source, plus a
// per-frame comparison of everything else the two publish (velocity, orientation, clip, speed, loop, blend, seek).
// 60 fps, flat ground or a ledge, the reply applied on the frame it was sent; engine clip stand-in as animcheck.ts.
// (from tooling/locomotion-lab)
//   NODE_OPTIONS=--import=tooling/locomotion-lab/ledge-wall/quiet-loco.mjs \
//   harness/node_modules/.bin/tsx animation/emote/emotecheck.ts --base <src> --new <src> [--json out]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene, SceneInstance } from '../../harness/lib/scene.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const ANIMS = REPO + '/rendering/bevy-explorer/source/movement-scene/assets/animations';
const DT = 1 / 60;

function glbDuration(file: string): number {
  const b = fs.readFileSync(file);
  const len = b.readUInt32LE(12);
  const j = JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
  return Math.max(...j.animations[0].samplers.map((s: any) => j.accessors[s.input].max[0]));
}
const durations = new Map<string, number>();
const durationOf = (src: string) => {
  if (!durations.has(src)) durations.set(src, glbDuration(path.join(ANIMS, path.basename(src))));
  return durations.get(src)!;
};
class Engine {
  src = ''; loop = false; speed = 1; idle = false; elapsed = 0; duration = 1;
  apply(a: any, dt: number) {
    if (a.src !== this.src) { this.src = a.src; this.duration = durationOf(a.src); this.elapsed = a.playbackTime ?? 0; }
    else if (a.playbackTime !== undefined) this.elapsed = a.playbackTime;
    this.loop = a.loop; this.speed = a.speed; this.idle = a.idle;
    this.elapsed += dt * a.speed;
  }
  feedback() {
    if (!this.src) return undefined;
    const loops = this.elapsed / this.duration;
    return {
      src: this.src, loop: this.loop, speed: this.speed, idle: this.idle, duration: this.duration,
      playbackTime: this.loop ? this.elapsed - Math.floor(loops) * this.duration : Math.min(this.elapsed, this.duration),
      loopCount: Math.max(0, Math.floor(loops)),
    };
  }
}

type In = { fwd: number; right?: number; walk?: boolean; sprint?: boolean; jump?: boolean };
type Sc = { id: string; ledge?: number; dur: number; modifier?: any; at: (t: number, s: { y: number }) => In };
const R = 4.1;
const on = (t: number, a: number, b: number) => t >= a && t < b;
const NO_GAITS = { disableWalk: true, disableJog: true, disableRun: true };
const scenarios: Sc[] = [
  { id: 'stand', dur: 2, at: () => ({ fwd: 0 }) },
  { id: 'stand-fwd-tap', dur: 2, at: (t) => ({ fwd: on(t, 1, 1.5) ? 1 : 0 }) },
  { id: 'stand-walk-tap', dur: 2, at: (t) => ({ fwd: on(t, 1, 1.5) ? 1 : 0, walk: true }) },
  { id: 'stand-strafe-tap', dur: 2, at: (t) => ({ fwd: 0, right: on(t, 1, 1.5) ? 1 : 0 }) },
  { id: 'stand-jump-tap', dur: 2.5, at: (t) => ({ fwd: 0, jump: on(t, 1, 1.1) }) },
  { id: 'stand-jump-held', dur: 2.5, at: (t) => ({ fwd: 0, jump: t >= 1 }) },
  { id: 'nojump-jump-held', dur: 2, modifier: { disableJump: true }, at: (t) => ({ fwd: 0, jump: t >= 1 }) },
  { id: 'nogaits-fwd-held', dur: 2, modifier: NO_GAITS, at: (t) => ({ fwd: t >= 1 ? 1 : 0 }) },
  { id: 'nogaits-jump-held', dur: 2.5, modifier: NO_GAITS, at: (t) => ({ fwd: 0, jump: t >= 1 }) },
  { id: 'jog-release', dur: 3, at: (t) => ({ fwd: on(t, 0, 1.5) ? 1 : 0 }) },
  { id: 'jump-stand-fwd-at-landing', dur: 3, at: (t, s) => ({ fwd: t > 1.2 && s.y < 0.05 ? 1 : 0, jump: on(t, 1, 1.1) }) },
  { id: 'drop10-jog-hold', ledge: 10, dur: 5, at: () => ({ fwd: 1 }) },
  { id: 'drop10-jog-release', ledge: 10, dur: 5, at: (_t, s) => ({ fwd: s.y > 3 ? 1 : 0 }) },
];

async function load(src: string) {
  return (await bundleScene(path.resolve(src))) + '\n;globalThis.__sceneExp = module.exports;';
}

function run(code: string, sc: Sc) {
  (globalThis as any).__loco = [];
  const inst = new SceneInstance(code);
  const exp = (globalThis as any).__sceneExp;
  const eng = new Engine();
  const h = sc.ledge ?? 0;
  const groundAt = (x: number, z: number) => (sc.ledge !== undefined && Math.hypot(x, z) < R ? h : 0);
  inst.groundAt = groundAt;
  const pos = { x: 0, y: h, z: 0 };
  inst.cameraYaw = -90;
  let applied = { x: 0, y: 0, z: 0 }, act = { x: 0, y: 0, z: 0 };
  const nz = (v: any) => (v.x || v.y || v.z ? { ...v } : undefined);
  const frames: any[] = [];
  const modifier = sc.modifier ? { mode: { $case: 'standard', standard: sc.modifier } } : undefined;
  const step = (t: number, input: In, record: boolean) => {
    inst.playerPos = { ...pos }; inst.rayPos = { ...pos };
    inst.input = { fwd: input.fwd, right: input.right ?? 0, walk: !!input.walk, sprint: !!input.sprint, jump: !!input.jump };
    inst.info = { stepTime: DT, previousStepTime: DT, requestedVelocity: nz(applied), actualVelocity: nz(applied) && act, activeAnimationState: eng.feedback(), activeInputModifier: modifier } as any;
    const rep = inst.tick(DT);
    const a = exp.index.publishedAnimation;
    eng.apply(a, DT);
    applied = { ...rep.velocity };
    inst.playerYaw = -rep.orientation;
    const y0 = pos.y;
    pos.x += applied.x * DT; pos.y += applied.y * DT; pos.z += applied.z * DT;
    pos.y = Math.max(pos.y, groundAt(pos.x, pos.z));
    act = { x: applied.x, y: (pos.y - y0) / DT, z: applied.z };
    if (record) frames.push({ t, input, y: pos.y, rep, a: { ...a, sounds: undefined } });
  };
  for (let k = 0; k < 60; k++) step(-1, { fwd: 0 }, false);
  const n = Math.round(sc.dur / DT);
  for (let i = 0; i < n; i++) {
    const t = i * DT;
    step(t, sc.at(t, { y: pos.y }), true);
  }
  return frames;
}

const clip = (a: any) => path.basename(a.src, '.glb');
const inputStr = (i: In) => [i.fwd ? 'fwd' : '', i.right ? 'right' : '', i.jump ? 'jump' : ''].filter(Boolean).join('+') || '-';
// changes of the idle flag: time, flag, clip and input on that frame
function idleSpans(frames: any[]) {
  const out: string[] = [];
  let prev: boolean | undefined;
  for (const f of frames) {
    if (f.a.idle !== prev) out.push(`${f.t.toFixed(3)} ${f.a.idle ? 'IDLE' : 'busy'} ${clip(f.a)} in:${inputStr(f.input)}`);
    prev = f.a.idle;
  }
  return out;
}

const [baseCode, newCode] = [await load(opt('base')!), await load(opt('new')!)];
const res: any = {};
let otherDiffs = 0, badTotal = 0;
for (const sc of scenarios) {
  const fb = run(baseCode, sc), fn = run(newCode, sc);
  const diffs: string[] = [];
  for (let i = 0; i < fb.length; i++) {
    const { idle: _ib, ...ab } = fb[i].a, { idle: _in, ...an } = fn[i].a;
    const same = JSON.stringify(fb[i].rep) === JSON.stringify(fn[i].rep) && JSON.stringify(ab) === JSON.stringify(an);
    if (!same) { otherDiffs++; if (diffs.length < 3) diffs.push(`${fb[i].t.toFixed(3)} ${JSON.stringify(fb[i].rep)} ${JSON.stringify(fn[i].rep)}`); }
  }
  const flips = fb.filter((f, i) => f.a.idle !== fn[i].a.idle).length;
  // the rule: never idle under move input (unless every gait is off) or jump input (unless the ground jump is off)
  const violates = (frames: any[]) => frames.filter((f) => {
    const moveIn = !!(f.input.fwd || f.input.right) && sc.modifier !== NO_GAITS;
    const jumpIn = !!f.input.jump && !sc.modifier?.disableJump;
    return f.a.idle && (moveIn || jumpIn);
  }).length;
  const badBase = violates(fb), badNew = violates(fn);
  badTotal += badNew;
  res[sc.id] = { base: idleSpans(fb), new: idleSpans(fn), idleDiffFrames: flips, otherDiffs: diffs, idleUnderInput: { base: badBase, new: badNew } };
  console.log(`${sc.id}: idle differs on ${flips} frames; idle under input base ${badBase} new ${badNew}; other differences: ${diffs.length ? diffs.join(' | ') : 'none'}`);
  console.log(`  base: ${idleSpans(fb).join('  ;  ')}`);
  console.log(`  new:  ${idleSpans(fn).join('  ;  ')}`);
}
console.log(`frames with a difference other than idle: ${otherDiffs}; patched frames idle under input: ${badTotal}`);
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(res, null, 1));
