// 2D (x, y) lane worlds for the ledge, wall and hard-landing suites at 20,40 (sdk7-test-scenes course.ts/layout.ts at
// 04e0978), extruded along z; casts and collide-and-slide from stairs-slopes/geo.ts.
// ledges: x 130..140, top h, vertical west face at x 130, flat floor elsewhere (walk-offs go west).
// edge-d0.3 / d0.4: the 0.3 / 0.4 m stairs lanes (first step x 130..130.5).
// wall: x 150..150.5, height 3 (z 103..127: long enough for every along-wall run). control (ctl-*): flat.
import { slopeWorld, stairsWorld, type Poly, type World, SEG } from '../stairs-slopes/geo.ts';

const box = (x0: number, x1: number, y0: number, y1: number): Poly => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const FLOOR = box(-1000, 1000, -10, 0);

function hull(pts: [number, number][]): Poly {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: any, a: any, b: any) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: any[] = [], up: any[] = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 1e-12) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 1e-12) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
function makeWorld(polys: Poly[], surf: (x: number) => number, kind: string): World {
  const capsuleQ = polys.map((P) => hull([...P, ...P.map(([x, y]) => [x, y - SEG] as [number, number])]));
  return { polys, capsuleQ, surf, kind };
}

export function ledgeWorld(h: number): World {
  return makeWorld([FLOOR, box(130, 140, 0, h)], (x) => (x >= 130 && x <= 140 ? h : 0), `ledge ${h}`);
}
export function wallWorld(): World {
  return makeWorld([FLOOR, box(150, 150.5, 0, 3)], (x) => (x >= 150 && x <= 150.5 ? 3 : 0), 'wall');
}
export function flatWorld(): World {
  return makeWorld([FLOOR], () => 0, 'flat');
}

export function worldFor(id: string): World {
  let m = /^edge-d([\d.]+)-/.exec(id);
  if (m) return +m[1] < 0.5 ? stairsWorld(+m[1]) : ledgeWorld(+m[1]);
  m = /^(?:ledge|hl)-h([\d.]+)-/.exec(id);
  if (m) return ledgeWorld(+m[1]);
  if (/^dj-ledge-/.test(id)) return ledgeWorld(4.7);
  if (/^ctl-/.test(id)) return flatWorld();
  if (/^wall/.test(id)) return wallWorld();
  m = /^stairs-r([\d.]+)-/.exec(id);
  if (m) return stairsWorld(+m[1]);
  m = /^slope-a(\d+)-/.exec(id);
  if (m) return slopeWorld(+m[1]);
  throw new Error(`no world for ${id}`);
}
