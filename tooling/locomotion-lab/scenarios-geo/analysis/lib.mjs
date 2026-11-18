const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Shared trace loader for the geo-unity analysis scripts.
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = LAB;
// GEO_CLIENT=bevy reads traces/geo-bevy and writes out/bevy-<name> (default unity).
export const CLIENT = process.env.GEO_CLIENT ?? 'unity';
// Feet-to-pos offset on flat ground: Unity pos.y = floor + 0.08, Bevy pos.y = floor.
export const YOFF = CLIENT === 'bevy' ? 0 : 0.08;
export const TR = `${ROOT}/traces/geo-${CLIENT}`;
export const OUT = `${ROOT}/scenarios-geo/analysis/out`;

export function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.jsonl')) out.push(p.replace(/\\/g, '/'));
  }
  return out.sort();
}

export function load(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const header = lines.find((l) => l.type === 'header');
  const footer = lines.find((l) => l.type === 'footer');
  const frames = lines.filter((l) => l.type === 'frame');
  if (header?.client === 'bevy') {
    // Bevy frames: vel is the published velocity (vertical included); no vel_gravity_y / physics_tick / jump_count.
    // Stand-ins so the Unity scripts run: vel_gravity_y = vel.y, physics_tick = t / 0.02 (50 Hz grid).
    for (const f of frames) { f.extra = f.extra ?? {}; f.extra.vel_gravity_y ??= f.vel?.[1] ?? 0; f.extra.physics_tick ??= Math.round(f.t / 0.02); }
  }
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const p = frames[i - 1];
    f.hs = p && f.dt > 0 ? Math.hypot(f.pos[0] - p.pos[0], f.pos[2] - p.pos[2]) / f.dt : 0; // horizontal speed from pos
    f.vy = p && f.dt > 0 ? (f.pos[1] - p.pos[1]) / f.dt : 0;
    f.vsx = p && f.dt > 0 ? (f.pos[0] - p.pos[0]) / f.dt : 0;
    f.vsz = p && f.dt > 0 ? (f.pos[2] - p.pos[2]) / f.dt : 0;
    f.mv = Math.hypot(f.vel?.[0] ?? 0, f.vel?.[2] ?? 0); // MoveVelocity horizontal
  }
  const m = file.match(/([^/]+)__fps(\d+)__r(\d+)\.jsonl$/);
  return { file, id: m?.[1] ?? header?.scenario, rep: m ? +m[3] : header?.extra?.repeat, header, footer, frames };
}

export function fpsInfo(tr) {
  const dts = tr.frames.slice(1).map((f) => f.dt);
  const n = dts.length;
  const mean = dts.reduce((a, b) => a + b, 0) / n;
  const max = Math.max(...dts);
  const fpsT = tr.header?.fps_target ?? 60;
  const dropped = dts.filter((d) => d > 1.5 / fpsT).length;
  const big = dts.filter((d) => d > 0.05).length; // > 50 ms hitches
  return { n: tr.frames.length, fps: 1 / mean, maxDt: max, dropped, footerDropped: tr.footer?.dropped, big, mism: tr.footer?.extra?.input_mismatch_frames };
}

// Low-fps flag: mean fps < 55, or any frame dt > 50 ms, or >2% dropped.
export function lowFps(i) {
  return i.fps < 55 || i.maxDt > 0.05 || i.dropped > 0.02 * i.n;
}

export const r2 = (x, d = 2) => (x == null || Number.isNaN(x) ? '-' : Number(x).toFixed(d));
export function spread(arr) {
  const a = arr.filter((x) => x != null && !Number.isNaN(x));
  if (!a.length) return { mean: null, sp: null };
  return { mean: a.reduce((s, x) => s + x, 0) / a.length, sp: Math.max(...a) - Math.min(...a) };
}
export const ms = (arr, d = 2) => {
  const s = spread(arr);
  return s.mean == null ? '-' : `${r2(s.mean, d)}±${r2(s.sp / 2, d)}`;
};

export function groupById(trs) {
  const g = new Map();
  for (const t of trs) {
    if (!g.has(t.id)) g.set(t.id, []);
    g.get(t.id).push(t);
  }
  return g;
}

export function writeOut(name, text) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(`${OUT}/${CLIENT === 'unity' ? '' : CLIENT + '-'}${name}`, text);
}

// Segments of !grounded frames: [{i0, i1}] first airborne index .. first grounded after (or end)
export function airSegments(fr) {
  const segs = [];
  let s = null;
  for (let i = 0; i < fr.length; i++) {
    if (!fr[i].grounded && s == null) s = i;
    if (fr[i].grounded && s != null) {
      segs.push({ i0: s, i1: i });
      s = null;
    }
  }
  if (s != null) segs.push({ i0: s, i1: null });
  return segs;
}
