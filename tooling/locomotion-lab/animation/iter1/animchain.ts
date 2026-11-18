// Jump/fall/landing animation chain of the movement scene per scenario, checked against the reference animator values
// (animation/scene-only.md §3.3; CharacterAnimator.controller lines in REF). Engine stand-in as anim-t7-t8/animcheck.ts:
// clip time = elapsed * speed from the request that switched src or seeked; 60 fps; reply applied on its frame;
// flat ground or a round ledge (radius R) of height h.
// (from tooling/locomotion-lab)
//   NODE_OPTIONS=--import=tooling/locomotion-lab/ledge-wall/quiet-loco.mjs \
//   harness/node_modules/.bin/tsx animation/iter1/animchain.ts --scene <src> [--anims <dir>] [--only re] [--json out]
//   [--base <src>]   also run <src> on the same inputs and compare the velocity replies bit for bit
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene, SceneInstance } from '../../harness/lib/scene.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const sceneDir = path.resolve(opt('scene')!);
const ANIMS = opt('anims', path.join(sceneDir, '../assets/animations'))!;
const only = opt('only') ? new RegExp(opt('only')!) : null;
const DT = 1 / 60;
const FR = (s: number) => s / DT; // seconds -> frames

async function load(dir: string) { return (await bundleScene(dir, {})) + '\n;globalThis.__sceneExp = module.exports;'; }
const code = await load(sceneDir);
const baseCode = opt('base') ? await load(path.resolve(opt('base')!)) : null;

function glbDuration(file: string): number {
  const b = fs.readFileSync(file);
  const len = b.readUInt32LE(12);
  const j = JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
  return Math.max(...j.animations[0].samplers.map((s: any) => j.accessors[s.input].max[0]));
}
const durations = new Map<string, number>();
const dur = (src: string) => {
  const k = path.basename(src);
  if (!durations.has(k)) durations.set(k, glbDuration(path.join(ANIMS, k)));
  return durations.get(k)!;
};

class Engine {
  src = ''; loop = false; speed = 1; idle = false; elapsed = 0; duration = 1;
  apply(a: any, dt: number) {
    if (a.src !== this.src) { this.src = a.src; this.duration = dur(a.src); this.elapsed = a.playbackTime ?? 0; }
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
type Snap = { t: number; y: number; vy: number };
type Sc = { id: string; ledge?: number; dur: number; at: (t: number, s: Snap) => In };
const R = 4.1;
const gait = (g: string): In => g === 'stand' ? { fwd: 0 } : { fwd: 1, walk: g === 'walk', sprint: g === 'run' };
const press = (t: number, a: number, b = a + 0.1) => t >= a && t < b;
const sc: Sc[] = [];
for (const g of ['stand', 'walk', 'jog', 'run']) sc.push({ id: `tap-${g}`, dur: 2.5, at: (t) => ({ ...gait(g), jump: press(t, 1.0) }) });
for (const g of ['stand', 'jog', 'run']) sc.push({ id: `held-${g}`, dur: 2.5, at: (t) => ({ ...gait(g), jump: press(t, 1.0, 1.6) }) });
for (const g of ['stand', 'jog', 'run']) sc.push({ id: `dj-${g}`, dur: 3, at: (t) => ({ ...gait(g), jump: press(t, 1.0) || press(t, 1.4) }) });
for (const h of [0.5, 1, 3]) for (const g of ['walk', 'jog']) sc.push({ id: `walkoff${h}-${g}`, ledge: h, dur: 3.5, at: () => gait(g) });
for (const h of [10, 20]) sc.push({ id: `longfall${h}-jog`, ledge: h, dur: 5, at: () => gait('jog') });
sc.push({ id: 'longfall10-jog-release', ledge: 10, dur: 5, at: (_t, s) => (s.y > 5 ? gait('jog') : { fwd: 0 }) });
sc.push({ id: 'glide-jog-land', dur: 5, ledge: 10, at: (t) => ({ ...gait('jog'), jump: press(t, 1.0) || press(t, 1.4) || (t >= 1.95 && t < 4.5) }) });
sc.push({ id: 'glide-stand-release', dur: 5, ledge: 10, at: (t) => ({ fwd: 0, jump: press(t, 1.0) || press(t, 1.4) || (t >= 1.95 && t < 2.6) }) });
sc.push({ id: 'glide-jog-flat-land', dur: 6, at: (t) => ({ ...gait('jog'), jump: press(t, 1.0) || press(t, 1.4) || t >= 1.95 }) });
sc.push({ id: 'glide-stand-flat-land', dur: 6, at: (t) => ({ fwd: 0, jump: press(t, 1.0) || press(t, 1.4) || t >= 1.95 }) });
sc.push({ id: 'land-stop-jog', dur: 2.5, at: (t) => ({ ...(t < 1.2 ? gait('jog') : { fwd: 0 }), jump: press(t, 1.0) }) });

function run(code: string, s: Sc) {
  (globalThis as any).__loco = [];
  const inst = new SceneInstance(code, {} as any);
  const exp = (globalThis as any).__sceneExp;
  const eng = new Engine();
  const h = s.ledge ?? 0;
  const groundAt = (x: number, z: number) => (s.ledge !== undefined && Math.hypot(x, z) < R ? h : 0);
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
    if (record) frames.push({ t, y: pos.y, v: { ...rep.velocity }, a: { ...a }, state: exp.index.animState, mb: exp.index.moveBlend });
  };
  for (let k = 0; k < 60; k++) step(-1, { fwd: 0 }, false);
  (globalThis as any).__loco = [];
  for (let i = 0; i < Math.round(s.dur / DT); i++) {
    const t = i * DT;
    step(t, s.at(t, { t, y: pos.y, vy: applied.y }), true);
  }
  return { frames, loco: ((globalThis as any).__loco as string[]).length };
}

// ---- reference values (CharacterAnimator.controller line of each transition; n = fraction of the source length)
const START = { idle: 'Jump_Start', jog: 'Jog_Jump_Start', run: 'Run_Jump_Start' } as any;
const tierOf = (clip: string) => /^Run_/.test(clip) ? 'run' : /^Jog_/.test(clip) ? 'jog' : 'idle';
const D = (name: string) => dur(name + '.glb');
const startOf = (c: string) => D(START[tierOf(c)]);
const cycle = (mb: number) => { const L = [2, 1, 2 / 3, 1.6 / 3].map((x, i) => [D('Idle'), D('Walk'), D('Jog'), D('Run')][i]); const i = Math.min(Math.floor(mb), 2); const f = Math.min(1, mb - i); return (1 - f) * L[i] + f * L[i + 1]; };
type Seg = { f: number; t: number; state: string; clip: string; blend: number; seek?: number; speed: number; mb: number; vy: number };
type Check = { what: string; got: number; want: number; tol: number; unit: string };

function checks(segs: Seg[], frames: any[]): Check[] {
  const out: Check[] = [];
  const near = (what: string, got: number, want: number, tol = 1e-3, unit = 's') => out.push({ what, got, want, tol, unit });
  for (let k = 1; k < segs.length; k++) {
    const p = segs[k - 1], s = segs[k];
    if (p.state === s.state) continue;
    const e = `${p.state}->${s.state}@${s.t.toFixed(3)}`;
    const dwell = s.f - p.f; // frames in p
    const dS = s.clip ? D(s.clip) : 0;
    switch (`${p.state}>${s.state}`) {
      case 'Movement>Jump': case 'Down>Jump': case 'Grounded>Jump':
        near(`${e} blend (L2959 0.1311)`, s.blend, 0.1311); near(`${e} seek (off 0.3291)`, s.seek ?? -1, 0.3291 * dS); break;
      case 'Jump>Up':
        near(`${e} after Start (L3287 exit 0.8145)`, dwell, FR((0.8145 - 0.3291) * D(p.clip)), 1, 'fr'); break;
      case 'Up>UpToDown':
        near(`${e} Up lasts (L2934)`, dwell, 1, 0, 'fr'); near(`${e} blend (0.0645)`, s.blend, 0.0645); break;
      case 'UpToDown>Down':
        near(`${e} after Mid (L81 exit 0.5)`, dwell, FR(0.5 * D(p.clip)), 1, 'fr'); near(`${e} blend (0.2165n)`, s.blend, 0.2165 * D(p.clip)); break;
      case 'Movement>Down': {
        const pre = frames[s.f - 1];
        near(`${e} blend (L2303 0.2904n of cycle mb ${pre.mb.toFixed(2)})`, s.blend, 0.2904 * cycle(pre.mb), 0.01);
        near(`${e} seek (off 0.0071)`, s.seek ?? -1, 0.0071 * dS);
        near(`${e} vy < -3 on this frame, not before`, s.vy < -3 && frames[s.f - 1].v.y >= -3 ? 1 : 0, 1, 0, 'bool'); break;
      }
      case 'Down>LongFall':
        near(`${e} blend (L1183 0.3367n)`, s.blend, 0.3367 * D(p.clip)); near(`${e} vy < -8 on this frame, not before`, s.vy < -8 && frames[s.f - 1].v.y >= -8 ? 1 : 0, 1, 0, 'bool'); break;
      case 'LongFall>Down': near(`${e} blend (L1429 0.25)`, s.blend, 0.25); break;
      case 'Jump>Grounded': case 'UpToDown>Grounded':
        near(`${e} blend (0.0218n)`, s.blend, 0.0218 * D(p.clip)); near(`${e} seek (off 0.0172)`, s.seek ?? -1, 0.0172 * dS); break;
      case 'Down>Grounded': case 'LongFall>Grounded': near(`${e} blend (0.0624n)`, s.blend, 0.0624 * D(p.clip)); break;
      case 'DoubleJump>Grounded': case 'Gliding>Grounded': near(`${e} blend (0.1)`, s.blend, 0.1); break;
      case 'LongFall>HardLanding': near(`${e} blend (L698 0.0585)`, s.blend, 0.0585); break;
      case 'Grounded>Movement': {
        const off = Math.abs((p.seek ?? 0) / D(p.clip));
        const mbExit = frames[s.f - 1].mb > 0.5 && FR(p.blend) <= dwell;
        if (Math.abs(s.blend - 0.358 * D(p.clip)) < 1e-3) {
          near(`${e} by MB>0.5 (L1379) seek 0.0259`, s.seek ?? -1, 0.0259 * dS);
          near(`${e} MB>0.5 after entry blend`, mbExit ? 1 : 0, 1, 0, 'bool');
        } else {
          near(`${e} at exit (L751 0.4778)`, dwell, FR((0.4778 - off) * D(p.clip)), 1, 'fr');
          near(`${e} blend (0.3982n)`, s.blend, 0.3982 * D(p.clip));
        }
        break;
      }
      case 'Jump>DoubleJump': case 'Up>DoubleJump': case 'UpToDown>DoubleJump': case 'Down>DoubleJump':
        near(`${e} blend (L2906 0.05)`, s.blend, 0.05); near(`${e} speed 0.7`, s.speed, 0.7); break;
      case 'DoubleJump>Down':
        near(`${e} after (exit 0.778 at 0.7x, +1 fr feedback)`, dwell, FR(0.778 * D(p.clip) / 0.7) + 1, 1, 'fr'); near(`${e} blend 0.1`, s.blend, 0.1); break;
    }
  }
  return out;
}

const res: any = {};
let fails = 0, total = 0, maxDv = 0;
for (const s of sc) {
  if (only && !only.test(s.id)) continue;
  const { frames, loco } = run(code, s);
  if (baseCode) {
    const b = run(baseCode, s).frames;
    for (let i = 0; i < frames.length; i++) {
      const d = Math.max(Math.abs(frames[i].v.x - b[i].v.x), Math.abs(frames[i].v.y - b[i].v.y), Math.abs(frames[i].v.z - b[i].v.z));
      maxDv = Math.max(maxDv, d);
    }
  }
  const segs: Seg[] = [];
  frames.forEach((f: any, i: number) => {
    const clip = path.basename(f.a.src, '.glb');
    const prev = segs[segs.length - 1];
    if (!prev || prev.state !== f.state || prev.clip !== clip) {
      segs.push({ f: i, t: f.t, state: f.state, clip, blend: f.a.transitionSeconds, seek: f.a.playbackTime, speed: f.a.speed, mb: f.mb, vy: f.v.y });
    }
  });
  const trig = segs.find((x) => x.state === 'Jump' || x.state === 'DoubleJump');
  const land = segs.find((x, k) => k > 0 && ['Grounded', 'HardLanding', 'GlideLanding'].includes(x.state));
  const cs = checks(segs, frames);
  const bad = cs.filter((c) => Math.abs(c.got - c.want) > c.tol + 1e-9);
  fails += bad.length; total += cs.length;
  res[s.id] = { segs, checks: cs, loco };
  console.log(`${s.id}  (t rel. to first jump state${trig ? ` @${trig.t.toFixed(3)}` : ': none'}; checks ${cs.length - bad.length}/${cs.length}; LOCO lines ${loco})`);
  for (const g of segs) {
    const rel = trig ? g.t - trig.t : g.t;
    const lrel = land && g.f >= land.f ? `  land+${(g.t - land.t).toFixed(3)}` : '';
    console.log(`  ${g.t.toFixed(3)}  ${(rel >= 0 ? '+' : '') + rel.toFixed(3)}  ${g.state.padEnd(12)} ${g.clip.padEnd(24)} blend ${(+g.blend.toFixed(4)).toString().padEnd(6)}${g.seek !== undefined ? ` seek ${+g.seek.toFixed(4)}` : ''}${g.speed !== 1 ? ` x${g.speed.toFixed(2)}` : ''}  mb ${g.mb.toFixed(2)} vy ${g.vy.toFixed(2)}${lrel}`);
  }
  for (const c of bad) console.log(`  MISMATCH ${c.what}: got ${+c.got.toFixed(4)} want ${+c.want.toFixed(4)} ${c.unit}`);
}
console.log(`\nSUMMARY checks ${total - fails}/${total} within tolerance (timing ±1 frame, blends/seeks ±1 ms)`);
if (baseCode) console.log(`velocity replies vs base: max |dv| = ${maxDv}`);
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(res, null, 1));
