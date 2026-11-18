// 3D collision world of the whole Locomotion Track at 20,40 (sdk7-test-scenes scenes/20,40-locomotion-track/src,
// layout.ts/course.ts at 04e0978) and the engine's avatar casts, collide-and-slide with the movement assists and ground
// heights on it. Every collider of the course is a convex prism: a convex polygon in (x, y) extruded over z0..z1 (the
// boxes, and the slope wedges, which are boxes turned about z). 3D generalisation of stairs-slopes/geo.ts (2D lanes)
// and ft2f/assist.ts, following rendering/bevy-explorer/source/crates/user_input/src/avatar_movement.rs
// (apply_movement, step_up, cast_down) and scene_runner mesh_collider.rs get_ground_contact at a68984fd4.
export type V3 = [number, number, number];
export type P2 = [number, number];
export interface Prism { poly: P2[]; z0: number; z1: number; cap: P2[]; name: string; bb: number[] }
export interface World3 { prisms: Prism[] }

export const R = 0.3;
export const OVERLAP = 1e-5;
export const SEG = 1.4; // capsule segment (height 2 - 2 r)
export const COS_GROUND = Math.cos((46.5 * Math.PI) / 180);
export const TAN_GROUND = Math.tan((46.5 * Math.PI) / 180);
export const STEP_HEIGHT = 0.45;
export const SNAP_DROP = 0.15;
export const GROUND_THRESHOLD = 0.05;
const SETTLE_HEIGHT = 1e-3;
const STEP_PUSH = 0.15;
const STEP_REACH = R * (1 - Math.sin((46.5 * Math.PI) / 180)) + 0.01;
const GROUND_CAST = 10;

function hull(pts: P2[]): P2[] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: P2, a: P2, b: P2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: P2[] = [], up: P2[] = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 1e-12) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 1e-12) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
function prism(poly: P2[], z0: number, z1: number, name: string): Prism {
  const P = hull(poly);
  const cap = hull([...P, ...P.map(([x, y]) => [x, y - SEG] as P2)]);
  const xs = cap.map((q) => q[0]), ys = cap.map((q) => q[1]);
  return { poly: P, z0, z1, cap, name, bb: [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys), z0, z1] };
}
const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, name: string) =>
  prism([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], z0, z1, name);

export function trackWorld(): World3 {
  const ps: Prism[] = [box(-1000, 1000, -10, 0, -1000, 1000, 'floor')];
  const FRONT = 130;
  for (const [h, z0] of [[0.5, 2], [1, 8], [2, 14], [3, 20], [4.7, 26], [10, 32]]) ps.push(box(FRONT, FRONT + 10, 0, h, z0, z0 + 4, `ledge${h}`));
  [0.1, 0.2, 0.3, 0.35, 0.4, 0.5, 0.6].forEach((r, i) => {
    const z0 = 40 + 4 * i;
    for (let s = 0; s < 6; s++) { const x0 = FRONT + 0.5 * s, x1 = s === 5 ? x0 + 2 : x0 + 0.5; ps.push(box(x0, x1, 0, (s + 1) * r, z0, z0 + 3, `stairs${r}#${s + 1}`)); }
  });
  const angles = [10, 20, 30, 40, 45, 46, 47, 50, 60, 70, 80];
  const zMax = 70 + (angles.length - 1) * 2.8 + 2.4;
  ps.push(box(148, 152, 0, 3, 70, zMax, 'plateau'));
  angles.forEach((angle, i) => {
    const a = (angle * Math.PI) / 180, sin = Math.sin(a), cos = Math.cos(a);
    const below = 0.2, T = 3 * cos + 0.3, bottomX = 148 - (3 + below) / Math.tan(a);
    const z0 = 70 + i * 2.8;
    ps.push(prism([[bottomX, -below], [148, 3], [148 + T * sin, 3 - T * cos], [bottomX + T * sin, -below - T * cos]], z0, z0 + 2.4, `slope${angle}`));
  });
  ps.push(box(150, 150.5, 0, 3, 103, 127, 'wall'));
  return { prisms: ps };
}

// ------------------------------------------------------------------ distance / sweep
const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len3 = (a: V3) => Math.hypot(a[0], a[1], a[2]);

/** closest point of a convex polygon (CCW) to p (2D), inside flag, and the shallowest exit edge normal when inside */
function closest2(Q: P2[], p: P2) {
  let inside = true, best = Infinity, bc: P2 = [0, 0], minPen = Infinity, penN: P2 = [0, 1];
  for (let i = 0; i < Q.length; i++) {
    const a = Q[i], b = Q[(i + 1) % Q.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
    const nx = ey / L, ny = -ex / L;
    const s = (p[0] - a[0]) * nx + (p[1] - a[1]) * ny;
    if (s > 0) inside = false;
    if (-s < minPen) { minPen = -s; penN = [nx, ny]; }
    let u = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / (L * L);
    u = Math.max(0, Math.min(1, u));
    const c: P2 = [a[0] + u * ex, a[1] + u * ey];
    const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
    if (d < best) { best = d; bc = c; }
  }
  return { inside, c: inside ? p : bc, minPen, penN };
}
/** distance from p to the prism (poly x [z0, z1]); 0 inside, with an exit normal */
function dist(Q: P2[], z0: number, z1: number, p: V3): { d: number; n: V3 } {
  const c = closest2(Q, [p[0], p[1]]);
  const inZ = p[2] >= z0 && p[2] <= z1;
  if (c.inside && inZ) {
    const dz0 = p[2] - z0, dz1 = z1 - p[2];
    if (Math.min(dz0, dz1) < c.minPen) return { d: 0, n: dz0 < dz1 ? [0, 0, -1] : [0, 0, 1] };
    return { d: 0, n: [c.penN[0], c.penN[1], 0] };
  }
  const cz = Math.max(z0, Math.min(z1, p[2]));
  const v: V3 = [p[0] - c.c[0], p[1] - c.c[1], p[2] - cz];
  const d = len3(v);
  return { d, n: [v[0] / d, v[1] / d, v[2] / d] };
}

export interface Hit3 { t: number; n: V3; prism: Prism }

/** first t in [0, tmax] at which p0 + t d (d: any vector, t in its units) comes within rad of the prism; null: none */
export function sweep3(Q: P2[], z0: number, z1: number, rad: number, p0: V3, d: V3, tmax: number): { t: number; n: V3 } | null {
  const s0 = dist(Q, z0, z1, p0);
  if (s0.d < rad - 1e-9) return { t: 0, n: s0.n };
  let bt = Infinity, bn: V3 = [0, 0, 0];
  const take = (t: number, n: V3) => { if (t >= -1e-12 && t <= tmax && t < bt) { bt = Math.max(0, t); bn = n; } };
  const inPoly = (x: number, y: number) => { for (let i = 0; i < Q.length; i++) { const a = Q[i], b = Q[(i + 1) % Q.length]; if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < -1e-9) return false; } return true; };
  for (let i = 0; i < Q.length; i++) {
    const a = Q[i], b = Q[(i + 1) % Q.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
    const nx = ey / L, ny = -ex / L;
    // side face (normal in the xy plane)
    const dn = d[0] * nx + d[1] * ny;
    if (dn < -1e-15) {
      const t = -((p0[0] - a[0]) * nx + (p0[1] - a[1]) * ny - rad) / dn;
      const px = p0[0] + d[0] * t - a[0], py = p0[1] + d[1] * t - a[1], pz = p0[2] + d[2] * t;
      const u = (px * ex + py * ey) / (L * L);
      if (u >= 0 && u <= 1 && pz >= z0 && pz <= z1) take(t, [nx, ny, 0]);
    }
    if (rad > 0) {
      // vertical edge at vertex a: cylinder along z
      {
        const fx = p0[0] - a[0], fy = p0[1] - a[1];
        const A = d[0] * d[0] + d[1] * d[1], B = 2 * (fx * d[0] + fy * d[1]), C = fx * fx + fy * fy - rad * rad, disc = B * B - 4 * A * C;
        if (A > 1e-18 && disc >= 0 && B < 0) {
          const t = (-B - Math.sqrt(disc)) / (2 * A), pz = p0[2] + d[2] * t;
          if (pz >= z0 && pz <= z1) { const hx = fx + d[0] * t, hy = fy + d[1] * t, hl = Math.hypot(hx, hy); take(t, [hx / hl, hy / hl, 0]); }
        }
      }
      // cap edges a-b at z0 and z1: cylinders along the edge; corner spheres at a
      for (const zc of [z0, z1]) {
        const ux = ex / L, uy = ey / L;
        const q: V3 = [p0[0] - a[0], p0[1] - a[1], p0[2] - zc];
        const s0e = q[0] * ux + q[1] * uy, sd = d[0] * ux + d[1] * uy;
        const r: V3 = [q[0] - s0e * ux, q[1] - s0e * uy, q[2]], rd: V3 = [d[0] - sd * ux, d[1] - sd * uy, d[2]];
        const A = dot3(rd, rd), B = 2 * dot3(r, rd), C = dot3(r, r) - rad * rad, disc = B * B - 4 * A * C;
        if (A > 1e-18 && disc >= 0 && B < 0) {
          const t = (-B - Math.sqrt(disc)) / (2 * A), s = s0e + sd * t;
          if (s >= 0 && s <= L) { const h: V3 = [r[0] + rd[0] * t, r[1] + rd[1] * t, r[2] + rd[2] * t], hl = len3(h); take(t, [h[0] / hl, h[1] / hl, h[2] / hl]); }
        }
        const A2 = dot3(d, d), B2 = 2 * dot3(q, d), C2 = dot3(q, q) - rad * rad, disc2 = B2 * B2 - 4 * A2 * C2;
        if (A2 > 1e-18 && disc2 >= 0 && B2 < 0) {
          const t = (-B2 - Math.sqrt(disc2)) / (2 * A2);
          const h: V3 = [q[0] + d[0] * t, q[1] + d[1] * t, q[2] + d[2] * t], hl = len3(h); take(t, [h[0] / hl, h[1] / hl, h[2] / hl]);
        }
      }
    }
  }
  // caps (normal -z at z0, +z at z1)
  if (d[2] > 1e-15) { const t = (z0 - rad - p0[2]) / d[2]; if (inPoly(p0[0] + d[0] * t, p0[1] + d[1] * t)) take(t, [0, 0, -1]); }
  if (d[2] < -1e-15) { const t = (z1 + rad - p0[2]) / d[2]; if (inPoly(p0[0] + d[0] * t, p0[1] + d[1] * t)) take(t, [0, 0, 1]); }
  return bt === Infinity ? null : { t: bt, n: bn };
}

export type Shape = 'capsule' | 'ball' | 'ray';
/** hits of a cast from the feet / origin o along d for tmax (t in d's units), nearest first; all: one per prism */
export function cast3(w: World3, shape: Shape, o: V3, d: V3, tmax: number, all = false, sizeAdjust = -OVERLAP, skip?: Set<Prism>): Hit3[] {
  const rad = shape === 'ray' ? 0 : R + sizeAdjust;
  const p0: V3 = shape === 'ray' ? o : [o[0], o[1] + R, o[2]];
  const e: V3 = [p0[0] + d[0] * tmax, p0[1] + d[1] * tmax, p0[2] + d[2] * tmax];
  const out: Hit3[] = [];
  for (const P of w.prisms) {
    if (skip?.has(P)) continue;
    // reject: the swept segment's bounding box against the prism's (capsule-grown) box grown by rad
    const b = P.bb, m = rad + 1e-6;
    if (Math.max(p0[0], e[0]) < b[0] - m || Math.min(p0[0], e[0]) > b[1] + m || Math.max(p0[1], e[1]) < b[2] - m || Math.min(p0[1], e[1]) > b[3] + m
      || Math.max(p0[2], e[2]) < b[4] - m || Math.min(p0[2], e[2]) > b[5] + m) continue;
    const h = sweep3(shape === 'capsule' ? P.cap : P.poly, P.z0, P.z1, rad, p0, d, tmax);
    if (h) out.push({ ...h, prism: P });
  }
  out.sort((a, b) => a.t - b.t);
  return all ? out : out.slice(0, 1);
}
const walkable = (n: V3) => n[1] >= COS_GROUND;

/** get_ground_contact: (ground height, contact height) of the feet, min with y (the world floor) */
export function groundHeights(w: World3, feet: V3): { ground: number; contact: number } {
  const steep = new Set<Prism>();
  let ground = Infinity, first: number | null = null;
  for (let k = 0; k <= 3; k++) {
    const h = cast3(w, 'ball', feet, [0, -1, 0], GROUND_CAST, false, 0, steep)[0];
    if (!h) break;
    if (walkable(h.n)) { ground = h.t; break; }
    if (first == null) first = h.t;
    steep.add(h.prism);
  }
  if (first != null) {
    const ray = cast3(w, 'ray', [feet[0], feet[1] + R, feet[2]], [0, -1, 0], GROUND_CAST + R)[0];
    if (ray) ground = Math.min(ground, Math.max(ray.t - R, first));
  }
  const contact = first ?? ground;
  return { ground: Math.min(feet[1], ground), contact: Math.min(feet[1], contact) };
}

function castAvatar(w: World3, p: V3, motion: V3, span: number): { t: number; n: V3 } | null {
  const h = cast3(w, 'capsule', p, motion, span)[0];
  return h ? { t: h.t, n: h.n } : null;
}
function castDown(w: World3, p: V3, reach: number) {
  const off = Math.max(Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2])) * 1.1920929e-7 + OVERLAP;
  let from: V3 = [...p];
  let hit: { t: number; n: V3 } | null = null;
  for (let k = 0; k < 3; k++) {
    hit = castAvatar(w, from, [0, -1, 0], reach);
    if (hit && hit.t <= OVERLAP && !walkable(hit.n)) {
      const hl = Math.hypot(hit.n[0], hit.n[2]) || 1;
      from = [from[0] + (hit.n[0] / hl) * off, from[1], from[2] + (hit.n[2] / hl) * off];
    } else break;
  }
  return hit;
}
function stepUp(w: World3, p: V3, hor: V3, time: number): { p: V3; t: number } | null {
  const MIN_RISE = 1e-3;
  const up = castAvatar(w, p, [0, 1, 0], STEP_HEIGHT);
  const lift = up ? Math.max(0, up.t - OVERLAP) : STEP_HEIGHT;
  if (lift <= MIN_RISE) return null;
  const raised: V3 = [p[0], p[1] + lift, p[2]];
  const hl = len3(hor);
  const reach = Math.max(time, STEP_REACH / hl);
  const fw = castAvatar(w, raised, hor, reach);
  const ahead = fw ? fw.t : reach, wall: V3 = fw ? fw.n : [0, 0, 0];
  if (hl * ahead < 1e-4) return null;
  const moved: V3 = [raised[0] + hor[0] * ahead + wall[0] * OVERLAP, raised[1] + wall[1] * OVERLAP, raised[2] + hor[2] * ahead + wall[2] * OVERLAP];
  const dn = castAvatar(w, moved, [0, -1, 0], lift);
  if (!dn) return null;
  const landed: V3 = [moved[0], moved[1] - (dn.t - OVERLAP), moved[2]];
  const top = landed[1] + R * (1 - dn.n[1]);
  return walkable(dn.n) && landed[1] - p[1] > MIN_RISE && top - p[1] <= STEP_HEIGHT + MIN_RISE ? { p: landed, t: Math.min(ahead, time) } : null;
}

/** The engine's per-frame movement state (dynamic_state ground heights, step_push). */
export class Body {
  pos: V3; ground = 0; contact = 0; stepPush = 0;
  constructor(public w: World3, pos: V3) { this.pos = [...pos]; this.refresh(); }
  refresh() { const g = groundHeights(this.w, this.pos); this.ground = g.ground; this.contact = g.contact; }
  /** apply_movement for one frame of dt with the scene's velocity v; returns the actual velocity */
  move(v: V3, dt: number): V3 {
    const w = this.w, start: V3 = [...this.pos];
    const settle = this.ground > SETTLE_HEIGHT && this.ground <= GROUND_THRESHOLD;
    if (v[0] === 0 && v[1] === 0 && v[2] === 0 && !settle) { this.refresh(); return [0, 0, 0]; }
    let p: V3 = [...start], vel: V3 = [...v], time = dt, steps = 0, followed = 0, held = false;
    const grounded = this.ground <= GROUND_THRESHOLD;
    while ((vel[0] !== 0 || vel[1] !== 0 || vel[2] !== 0) && steps < 60 && time > 1e-10) {
      steps++;
      let st = time, n: V3 = [0, 0, 0];
      const h = castAvatar(w, p, vel, st);
      if (h) { st = h.t; n = h.n; }
      p = [p[0] + vel[0] * st + n[0] * OVERLAP, p[1] + vel[1] * st + n[1] * OVERLAP, p[2] + vel[2] * st + n[2] * OVERLAP];
      time -= st;
      const hor: V3 = [vel[0], 0, vel[2]], hs = Math.hypot(vel[0], vel[2]);
      const contact = n[0] !== 0 || n[1] !== 0 || n[2] !== 0;
      if (grounded && contact && !walkable(n) && hs > 0 && vel[1] <= hs * TAN_GROUND) {
        if (hs * dt < STEP_REACH && hs * time + this.stepPush < STEP_PUSH) { this.stepPush += hs * time; held = true; }
        else { const s = stepUp(w, p, hor, time); if (s) { p = s.p; time -= s.t; this.stepPush = 0; continue; } }
      }
      if (grounded && contact && !walkable(n)) {
        const al = Math.hypot(n[0], n[2]);
        if (al > 0) { const ax = n[0] / al, az = n[2] / al, vd = Math.min(0, vel[0] * ax + vel[2] * az); vel = [vel[0] - vd * ax, vel[1], vel[2] - vd * az]; }
      } else if (grounded && contact && dot3(vel, n) < 0) {
        vel = [vel[0], vel[1] - dot3(vel, n) / n[1], vel[2]];
        followed = Math.max(followed, Math.hypot(n[0], n[2]) / n[1]);
        continue;
      }
      const vn = Math.min(0, dot3(vel, n));
      vel = [vel[0] - vn * n[0], vel[1] - vn * n[1], vel[2] - vn * n[2]];
    }
    if (!held) this.stepPush = 0;
    if (grounded && v[1] <= 0) {
      const moved = Math.hypot(p[0] - start[0], p[2] - start[2]);
      const hit = castDown(w, p, SNAP_DROP + moved * TAN_GROUND);
      if (hit) {
        const slope = Math.hypot(hit.n[0], hit.n[2]) / hit.n[1];
        if (walkable(hit.n) && hit.t > OVERLAP && hit.t <= SNAP_DROP + moved * Math.max(slope, followed)) p = [p[0], p[1] - (hit.t - OVERLAP), p[2]];
      }
    }
    this.pos = [p[0], Math.max(0, p[1]), p[2]];
    this.refresh();
    return [(this.pos[0] - start[0]) / dt, (this.pos[1] - start[1]) / dt, (this.pos[2] - start[2]) / dt];
  }
}
