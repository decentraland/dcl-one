const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Animation requests of the movement scene per scenario, with a stand-in for the engine's scene-driven animation
// (clip time = elapsed * speed from the request that switched src or seeked; feedback as animate.rs
// SceneDrivenAnimationFeedbackState). 60 fps, the reply applied on the frame it was sent, flat ground or a ledge.
// (from tooling/locomotion-lab)
//   NODE_OPTIONS=--import tooling/locomotion-lab/ledge-wall/quiet-loco.mjs \
//   harness/node_modules/.bin/tsx anim-t7-t8/animcheck.ts --scene <src> [--const K=v] [--only re] [--json out]
//   [--seeds N]  (double-jump variant ratio over N double jumps per gait)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene, SceneInstance } from '../harness/lib/scene.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const sceneDir = path.resolve(opt('scene')!);
const code = (await bundleScene(sceneDir, { constants: consts })) + '\n;globalThis.__sceneExp = module.exports;';
const ANIMS = opt('anims', REPO + '/rendering/bevy-explorer/source/movement-scene/assets/animations')!;
const sets = Object.fromEntries((opt('set', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const only = opt('only') ? new RegExp(opt('only')!) : null;
const DT = 1 / 60;

function glbDuration(file: string): number {
  const b = fs.readFileSync(file);
  const len = b.readUInt32LE(12);
  const j = JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
  const a = j.animations[0];
  return Math.max(...a.samplers.map((s: any) => j.accessors[s.input].max[0]));
}
const durations = new Map<string, number>();
const durationOf = (src: string) => {
  if (!durations.has(src)) {
    const f = path.join(ANIMS, path.basename(src));
    if (!fs.existsSync(f)) throw new Error(`clip ${src} not in the scene's assets`);
    durations.set(src, glbDuration(f));
  }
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

type In = { fwd: number; walk?: boolean; sprint?: boolean; jump?: boolean };
type Sc = { id: string; ledge?: number; dur: number; at: (t: number, s: Snap) => In };
type Snap = { t: number; y: number; vy: number; ground: number };

const R = 4.1; // ledge radius
const gait = (g: string): In => g === 'stand' ? { fwd: 0 } : { fwd: 1, walk: g === 'walk', sprint: g === 'run' };
const press = (t: number, a: number, b = a + 0.1) => t >= a && t < b;

const scenarios: Sc[] = [];
for (const g of ['stand', 'walk', 'jog', 'run']) {
  scenarios.push({ id: `dj-${g}`, dur: 3.5, at: (t) => ({ ...gait(g), jump: press(t, 1.0) || press(t, 1.4) }) });
  scenarios.push({ id: `jump-${g}`, dur: 3, at: (t) => ({ ...gait(g), jump: press(t, 1.0) }) });
}
for (const h of [5, 10, 20]) for (const g of ['walk', 'jog', 'run']) {
  scenarios.push({ id: `drop${h}-${g}-hold`, ledge: h, dur: 5, at: () => gait(g) });
}
scenarios.push({ id: 'drop10-jog-release', ledge: 10, dur: 5, at: (t, s) => (s.y > 3 ? gait('jog') : { fwd: 0 }) });
// a double jump pressed low on a 10 m fall: the landing stuns while the double-jump clip may still show
let djLowAt = -1;
for (const lo of [1.0, 2.0, 3.0]) scenarios.push({
  id: `drop10-jog-dj-at${lo}m`, ledge: 10, dur: 5,
  at: (t, s) => {
    if (t < 0.05) djLowAt = -1;
    if (djLowAt < 0 && s.vy < 0 && s.y < lo && s.y > 0.05) djLowAt = t;
    return { ...gait('jog'), jump: djLowAt >= 0 && t < djLowAt + 0.1 };
  },
});

// a jump 0.3 s into the stun of a 10 m drop
let landAt = -1;
scenarios.push({
  id: 'drop10-jog-jump-in-stun', ledge: 10, dur: 4,
  at: (t, s) => {
    if (t < 0.05) landAt = -1;
    if (landAt < 0 && t > 1 && s.y <= 0.02) landAt = t;
    return { ...gait('jog'), jump: landAt >= 0 && t >= landAt + 0.3 && t < landAt + 0.4 };
  },
});

function run(sc: Sc) {
  (globalThis as any).__loco = [];
  const inst = new SceneInstance(code, { settings: sets } as any);
  const exp = (globalThis as any).__sceneExp;
  const eng = new Engine();
  const h = sc.ledge ?? 0;
  const groundAt = (x: number, z: number) => (sc.ledge !== undefined && Math.hypot(x, z) < R ? h : 0);
  inst.groundAt = groundAt;
  const pos = { x: 0, y: h, z: 0 };
  inst.playerPos = { ...pos };
  inst.cameraYaw = -90;
  let applied = { x: 0, y: 0, z: 0 }, act = { x: 0, y: 0, z: 0 };
  const nz = (v: any) => (v.x || v.y || v.z ? { ...v } : undefined);
  const frames: any[] = [];
  const step = (t: number, input: In, record: boolean) => {
    inst.playerPos = { ...pos }; inst.rayPos = { ...pos };
    inst.input = { fwd: input.fwd, right: 0, walk: !!input.walk, sprint: !!input.sprint, jump: !!input.jump };
    inst.info = { stepTime: DT, previousStepTime: DT, requestedVelocity: nz(applied), actualVelocity: nz(applied) && act, activeAnimationState: eng.feedback() } as any;
    const rep = inst.tick(DT);
    const a = exp.index.publishedAnimation;
    eng.apply(a, DT);
    applied = { ...rep.velocity };
    inst.playerYaw = -rep.orientation;
    const y0 = pos.y;
    pos.x += applied.x * DT; pos.y += applied.y * DT; pos.z += applied.z * DT;
    pos.y = Math.max(pos.y, groundAt(pos.x, pos.z));
    act = { x: applied.x, y: (pos.y - y0) / DT, z: applied.z };
    if (record) frames.push({ t, y: pos.y, vy: applied.y, hs: Math.hypot(applied.x, applied.z), a: { ...a }, fb: eng.feedback() });
  };
  for (let k = 0; k < 60; k++) step(-1, { fwd: 0 }, false);
  (globalThis as any).__loco = [];
  const n = Math.round(sc.dur / DT);
  const ticks0 = exp.index.tick;
  for (let i = 0; i < n; i++) {
    const t = i * DT;
    step(t, sc.at(t, { t, y: pos.y, vy: applied.y, ground: groundAt(pos.x, pos.z) }), true);
  }
  // stunned spans from the LOCO lines (t = scene tick)
  const loco = ((globalThis as any).__loco as string[]).map((l) => JSON.parse(l.slice(5)));
  const stun: [number, number][] = [];
  for (const l of loco) {
    const t = (l.t - ticks0 - 1) * DT;
    if (l.stunned && (!stun.length || stun[stun.length - 1][1] >= 0)) stun.push([t, -1]);
    if (!l.stunned && stun.length && stun[stun.length - 1][1] < 0) stun[stun.length - 1][1] = t;
  }
  return { frames, stun };
}

// request changes: a new src, or a seek / speed / loop change on the same src
function segments(frames: any[]) {
  const out: any[] = [];
  let prev: any = null;
  for (const f of frames) {
    const a = f.a;
    const loco = /\/(Walk|Jog|Run)\.glb$/.test(a.src);
    const changed = !prev || a.src !== prev.src || a.loop !== prev.loop || a.playbackTime !== undefined
      || (!loco && Math.abs(a.speed - prev.speed) > 1e-9);
    if (changed) out.push({ t: f.t, clip: path.basename(a.src, '.glb'), speed: +a.speed.toFixed(3), loop: a.loop, blend: a.transitionSeconds, seek: a.playbackTime, y: +f.y.toFixed(2) });
    prev = a;
  }
  return out;
}

const res: any = {};
for (const sc of scenarios) {
  if (only && !only.test(sc.id)) continue;
  const { frames, stun } = run(sc);
  const segs = segments(frames);
  res[sc.id] = { segs, stun };
  console.log(`${sc.id}  stun ${stun.map(([a, b]) => `${a.toFixed(3)}-${b < 0 ? 'end' : b.toFixed(3)}`).join(',') || '-'}`);
  for (const s of segs) console.log(`  ${s.t.toFixed(3)}  ${s.clip.padEnd(24)} x${s.speed}${s.loop ? ' loop' : ''} blend ${s.blend}${s.seek !== undefined ? ` seek ${s.seek}` : ''}  y ${s.y}`);
}

// double-jump variant ratio: N double jumps per gait
const seeds = +(opt('seeds', '0')!);
if (seeds > 0) {
  for (const g of ['stand', 'jog', 'run']) {
    const sc = scenarios.find((s) => s.id === `dj-${g}`)!;
    const count: Record<string, number> = {};
    for (let k = 0; k < seeds; k++) {
      const { frames } = run(sc);
      const dj = frames.find((f) => /Double_?Jump/i.test(f.a.src));
      const c = dj ? path.basename(dj.a.src, '.glb') : 'none';
      count[c] = (count[c] ?? 0) + 1;
    }
    console.log(`variants dj-${g} x${seeds}: ${JSON.stringify(count)}`);
    res[`variants-dj-${g}`] = count;
  }
}
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(res, null, 1));
