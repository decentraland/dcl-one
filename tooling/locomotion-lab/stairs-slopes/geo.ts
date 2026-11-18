// 2D (x, y) collision world of the stairs and slopes lanes at 20,40 (sdk7-test-scenes course.ts at 04e0978), extruded
// along z, and the engine's avatar casts and collide-and-slide on it.
// Engine refs (rendering/bevy-explorer/source/crates):
//  - avatar cast: scene_runner/src/update_world/mesh_collider.rs cast_avatar_nearest_flushed: capsule (half 0.7,
//    radius 0.3 + size_adjust) centred at origin + 1 m, target 0, stop at penetration, normal1 = collider normal.
//  - get_ground: ball r 0.3 from feet + 0.3 down, toi of a walkable first contact, else past steep ones (groundHeight).
//  - apply_movement: user_input/src/avatar_movement.rs: up to 60 sweeps, pos += v toi + n 1e-5, v -= min(0, v.n) n.
export type P2 = [number, number];
export type Poly = P2[]; // convex, counter-clockwise

export const R = 0.3;
export const OVERLAP = 1e-5;
export const SEG = 1.4; // capsule segment length (2 - 2 r)

const box = (x0: number, x1: number, y0: number, y1: number): Poly => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

export interface World { polys: Poly[]; capsuleQ: Poly[]; surf: (x: number) => number; kind: string }

function hull(pts: P2[]): Poly {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: P2, a: P2, b: P2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: P2[] = [], up: P2[] = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 1e-12) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 1e-12) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

function makeWorld(polys: Poly[], surf: (x: number) => number, kind: string): World {
  // capsule sweep = point (bottom sphere centre) against P (+) segment [0, -SEG] rounded by r
  const capsuleQ = polys.map((P) => hull([...P, ...P.map(([x, y]) => [x, y - SEG] as P2)]));
  return { polys, capsuleQ, surf, kind };
}

const FLOOR = box(-1000, 1000, -10, 0);

export function stairsWorld(riser: number): World {
  const polys: Poly[] = [FLOOR];
  for (let s = 0; s < 6; s++) {
    const x0 = 130 + 0.5 * s, x1 = s === 5 ? x0 + 2 : x0 + 0.5;
    polys.push(box(x0, x1, 0, (s + 1) * riser));
  }
  const surf = (x: number) => (x >= 134.5 ? 0 : x >= 132.5 ? 6 * riser : x >= 130 ? (Math.floor((x - 130) / 0.5) + 1) * riser : 0);
  return makeWorld(polys, surf, `stairs ${riser}`);
}

export function slopeWorld(angle: number): World {
  const a = (angle * Math.PI) / 180, sin = Math.sin(a), cos = Math.cos(a);
  const below = 0.2, T = 3 * cos + 0.3;
  const bottomX = 148 - (3 + below) / Math.tan(a);
  const ramp: Poly = [[bottomX + T * sin, -below - T * cos], [148 + T * sin, 3 - T * cos], [148, 3], [bottomX, -below]];
  const polys: Poly[] = [FLOOR, box(148, 152, 0, 3), hull(ramp)];
  const foot = 148 - 3 / Math.tan(a);
  const surf = (x: number) => (x < foot ? 0 : x <= 148 ? 3 - (148 - x) * Math.tan(a) : x <= 152 ? 3 : 0);
  return makeWorld(polys, surf, `slope ${angle}`);
}

// ------------------------------------------------------------------ casts
export interface Hit { t: number; n: P2; p: P2 }

// distance from point to convex polygon (0 inside) and the closest point / outward direction
function closest(Q: Poly, p: P2): { d: number; c: P2; n: P2; inside: boolean } {
  let inside = true, best = Infinity, bc: P2 = [0, 0];
  let minPen = Infinity, penN: P2 = [0, 1];
  for (let i = 0; i < Q.length; i++) {
    const a = Q[i], b = Q[(i + 1) % Q.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
    const nx = ey / L, ny = -ex / L; // outward for CCW
    const s = (p[0] - a[0]) * nx + (p[1] - a[1]) * ny;
    if (s > 0) inside = false;
    if (-s < minPen) { minPen = -s; penN = [nx, ny]; }
    let u = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / (L * L);
    u = Math.max(0, Math.min(1, u));
    const c: P2 = [a[0] + u * ex, a[1] + u * ey];
    const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
    if (d < best) { best = d; bc = c; }
  }
  if (inside) return { d: 0, c: p, n: penN, inside: true };
  return { d: best, c: bc, n: [(p[0] - bc[0]) / best, (p[1] - bc[1]) / best], inside: false };
}

/** First time t in [0, tmax] the point p0 + t d comes within rad of convex Q (null: none). Penetration at start: t 0. */
export function sweep(Q: Poly, rad: number, p0: P2, d: P2, tmax: number): Hit | null {
  const cl = closest(Q, p0);
  if (cl.inside || cl.d < rad - 1e-9) {
    return { t: 0, n: cl.n, p: [p0[0] - cl.n[0] * rad, p0[1] - cl.n[1] * rad] };
  }
  let bt = Infinity, bn: P2 = [0, 0];
  for (let i = 0; i < Q.length; i++) {
    const a = Q[i], b = Q[(i + 1) % Q.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
    const nx = ey / L, ny = -ex / L;
    const dn = d[0] * nx + d[1] * ny;
    if (dn < -1e-15) {
      const s0 = (p0[0] - a[0]) * nx + (p0[1] - a[1]) * ny - rad;
      const t = -s0 / dn;
      if (t >= -1e-12 && t <= tmax && t < bt) {
        const px = p0[0] + d[0] * t - a[0], py = p0[1] + d[1] * t - a[1];
        const u = (px * ex + py * ey) / (L * L);
        if (u >= 0 && u <= 1) { bt = Math.max(0, t); bn = [nx, ny]; }
      }
    }
    if (rad > 0) {
      // vertex disc
      const fx = p0[0] - a[0], fy = p0[1] - a[1];
      const A = d[0] * d[0] + d[1] * d[1], B = 2 * (fx * d[0] + fy * d[1]), C = fx * fx + fy * fy - rad * rad;
      const disc = B * B - 4 * A * C;
      if (A > 1e-18 && disc >= 0 && B < 0) {
        const t = (-B - Math.sqrt(disc)) / (2 * A);
        if (t >= -1e-12 && t <= tmax && t < bt) {
          const hx = p0[0] + d[0] * t - a[0], hy = p0[1] + d[1] * t - a[1], hl = Math.hypot(hx, hy);
          bt = Math.max(0, t); bn = [hx / hl, hy / hl];
        }
      }
    }
  }
  if (bt === Infinity) return null;
  const hp: P2 = [p0[0] + d[0] * bt - bn[0] * rad, p0[1] + d[1] * bt - bn[1] * rad];
  return { t: bt, n: bn, p: hp };
}

export type Shape = 'capsule' | 'ball' | 'ray';
/** Nearest (or all, one per polygon) hits of a cast from feet/origin o along d (2D part of a unit 3D direction). */
export function cast(w: World, shape: Shape, o: P2, d: P2, tmax: number, all = false, sizeAdjust = -OVERLAP): Hit[] {
  const out: Hit[] = [];
  const rad = shape === 'ray' ? 0 : R + sizeAdjust;
  const p0: P2 = shape === 'ray' ? o : [o[0], o[1] + R];
  const Qs = shape === 'capsule' ? w.capsuleQ : w.polys;
  for (const Q of Qs) {
    const h = sweep(Q, rad, p0, d, tmax);
    if (h) out.push(h);
  }
  out.sort((a, b) => a.t - b.t);
  return all ? out : out.slice(0, 1);
}

/** apply_movement on (x, y) with velocity (vx, vy) over dt; returns the new (x, y). */
export function move(w: World, pos: P2, v: P2, dt: number): P2 {
  let p: P2 = [pos[0], pos[1]], vel: P2 = [v[0], v[1]], time = dt;
  for (let steps = 0; steps < 60 && time > 1e-10; steps++) {
    let st = time, n: P2 = [0, 0];
    const sp = Math.hypot(vel[0], vel[1]);
    if (sp > 0) {
      // the engine casts along the velocity for `time`: toi in seconds
      const h = cast(w, 'capsule', p, vel, time)[0];
      if (h) { st = h.t; n = h.n; }
    }
    p = [p[0] + vel[0] * st + n[0] * OVERLAP, p[1] + vel[1] * st + n[1] * OVERLAP];
    const vn = Math.min(0, vel[0] * n[0] + vel[1] * n[1]);
    vel = [vel[0] - vn * n[0], vel[1] - vn * n[1]];
    time -= st;
  }
  return p;
}

/** cos of the steepest ground the avatar stands on (common::dynamics MAX_GROUND_INCLINE, 46.5 degrees). */
export const GROUND_MIN_NY = Math.cos((46.5 * Math.PI) / 180);

/** ground height for the trace's grounded flag, as the engine's get_ground (ft2f item 2): the ball's drop from the
 * feet (+ r) to its first contact if that contact is walkable (normal y >= GROUND_MIN_NY); a steeper first contact (a
 * wall grazed in the air, an edge, a steep slope) is not ground: then the nearer of the ball's drop past up to 3
 * polygons it touched steeply and the ray drop under the centre (any normal); min with y (the world floor). */
export function groundHeight(w: World, pos: P2): number {
  const hits = cast(w, 'ball', pos, [0, -1], 10, true, 0);
  if (!hits.length) return pos[1];
  if (hits[0].n[1] >= GROUND_MIN_NY) return Math.min(pos[1], hits[0].t);
  let h = Infinity;
  for (let k = 1; k < Math.min(hits.length, 4); k++) if (hits[k].n[1] >= GROUND_MIN_NY) { h = hits[k].t; break; }
  const ray = cast(w, 'ray', [pos[0], pos[1] + R], [0, -1], 10 + R)[0];
  if (ray) h = Math.min(h, Math.max(hits[0].t, ray.t - R));
  return Math.min(pos[1], h);
}

/** the ball's drop to its first contact of any steepness, min with y (the engine's contact_height, which the
 * recorder's placed start waits on: ground or a slope too steep to stand on). The groundHeight before ft2f item 2. */
export function contactHeight(w: World, pos: P2): number {
  const h = cast(w, 'ball', pos, [0, -1], 10, false, 0)[0];
  return Math.min(pos[1], h ? h.t : Infinity);
}
