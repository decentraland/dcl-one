// Prop timeline per scenario: Unity (every recorded repeat) vs the scene's model prop (LOCO `glide`, ideal: answers
// every frame). Per run: the prop transitions (o = opening, G = gliding, c = closing, x = closed) in seconds from
// scenario start, the durations opening->gliding, closing->closed, closed->next opening, the release before each
// closing, and the horizontal speed (m/s) at the opening frame, mean while opening and mean/max while gliding.
// (from tooling/locomotion-lab) NODE_OPTIONS=--import=tooling/locomotion-lab/ledge-wall/quiet-loco.mjs
//   harness/node_modules/.bin/tsx glider/tools/prop-compare.mts --scene glider/scene --suite glider/scenarios-glide
//   --unity traces/unity-glide/glide/unity [--const A=1,...]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { ROOT } from '../../harness/lib/profile.ts';
import { scenarioProfile, setQuantize, type Scenario } from '../../harness/lib/dj.ts';
// @ts-ignore
import { load } from '../../double-jump/real/lib.mjs';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
setQuantize('ceil');
const suite = path.resolve(ROOT, opt('suite')!);
const unityDirs = opt('unity')!.split(',').filter(Boolean).map((d) => path.resolve(ROOT, d));
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const L: Record<string, string> = { opening: 'o', gliding: 'G', closing: 'c', closed: 'x' };

// frames: t (frame start), glide, jump, speed (horizontal)
type Fr = { t: number; glide: string; jump: boolean; hs: number };
function summary(F: Fr[]): string {
  const tr: { t: number; s: string }[] = [];
  for (let i = 1; i < F.length; i++) if (F[i].glide !== F[i - 1].glide) tr.push({ t: F[i].t, s: F[i].glide });
  const parts = tr.map((x) => `${L[x.s] ?? x.s}${x.t.toFixed(2)}`);
  const d: string[] = [];
  for (let k = 0; k + 1 < tr.length; k++) {
    const a = tr[k], b = tr[k + 1];
    if (a.s === 'opening' && b.s === 'gliding') d.push(`open ${(b.t - a.t).toFixed(3)}`);
    if (a.s === 'closing' && b.s === 'closed') d.push(`close ${(b.t - a.t).toFixed(3)}`);
    if (a.s === 'closed' && b.s === 'opening') d.push(`cool ${(b.t - a.t).toFixed(3)}`);
    if (b.s === 'closing') {
      // latest release at or before the closing frame
      let r: number | null = null;
      for (let i = 1; i < F.length && F[i].t <= b.t + 1e-9; i++) if (!F[i].jump && F[i - 1].jump) r = F[i].t;
      if (r != null && r > a.t - 1e-9) d.push(`rel->c ${(b.t - r).toFixed(3)}`);
    }
  }
  const sp = (s: string) => F.filter((f) => f.glide === s).map((f) => f.hs);
  const mean = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : '-');
  const oi = F.findIndex((f) => f.glide === 'opening');
  const g = sp('gliding');
  const hs = oi >= 0 ? ` | v@o ${F[oi].hs.toFixed(2)} o~${mean(sp('opening'))} G~${mean(g)} Gmax ${g.length ? Math.max(...g).toFixed(2) : '-'} Gend ${g.length ? g[g.length - 1].toFixed(2) : '-'}` : '';
  return `${parts.join(' ')} | ${d.join(', ')}${hs}`;
}

function unityFrames(file: string): Fr[] {
  return load(file).frames.map((f: any) => ({ t: f.t, glide: f.glide ?? 'closed', jump: f.jump, hs: Math.hypot(f.vel[0], f.vel[2]) }));
}

function sceneFrames(sc: Scenario): Fr[] {
  const p = scenarioProfile(sc);
  (globalThis as any).__loco = [];
  const o = runBevy(code, {}, p, true);
  const loco = ((globalThis as any).__loco as string[]).map((l) => JSON.parse(l.slice(5)));
  const t = o.series.t, dt = o.series.dt, n = t.length;
  const jumpAt: boolean[] = Array(n).fill(false);
  const ev = [...sc.events].sort((a, b) => a.t - b.t);
  for (let i = 0; i < n; i++) { let j = false; for (const e of ev) if (Math.ceil(e.t * sc.fps - 1e-6) <= i) j = !!e.jump; jumpAt[i] = j; }
  // calibrate LOCO tick -> frame: the first jump_count 0 -> 1 is the first press frame (ideal: answered in its frame)
  const firstPress = jumpAt.findIndex(Boolean);
  const j1 = loco.find((x: any) => x.jump_count >= 1);
  const off = j1 ? j1.t - firstPress : 0;
  const glideAt: string[] = Array(n).fill('closed');
  for (const x of loco) { const fi = x.t - off; for (let i = Math.max(0, fi); i < n; i++) glideAt[i] = x.glide; }
  // frame start time = t[i] - dt[i] (the harness's t is the frame's end)
  return t.map((_, i) => ({ t: t[i] - dt[i], glide: glideAt[i], jump: jumpAt[i], hs: Math.hypot(o.series.vx[i], o.series.vz[i]) }));
}

const files = fs.readdirSync(suite).filter((f) => f.endsWith('.json')).sort();
for (const f of files) {
  const sc: Scenario = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'));
  const key = f.replace(/\.json$/, '');
  console.log(key);
  for (const d of unityDirs) for (const x of fs.readdirSync(d).filter((x) => x.startsWith(key + '__')).sort())
    console.log(`  unity ${x.replace(/.*__/, '').replace('.jsonl', '')}  ${summary(unityFrames(path.join(d, x)))}`);
  console.log(`  scene     ${summary(sceneFrames(sc))}`);
}
