import type { Solid, SolidFace, Vec3 } from './solid';
import { bounds, boxSolid, dot, faceNormal, length, round, sub, volume } from './solid';
import { DEFAULT_UV, faceAxes } from './surface';

export type ShapeKind = 'box' | 'ramp' | 'stairs' | 'cylinder' | 'arch';

/** The way a ramp or a flight of stairs rises; an arch spans along it. */
export type Rise = 'x+' | 'x-' | 'z+' | 'z-';

/** The height of a step the tool aims for, in metres. */
const STEP_HEIGHT = 0.25;
/** The shallowest step it makes. */
const MIN_TREAD = 0.2;
const MIN_STEPS = 2;
const MAX_STEPS = 64;
/** How much narrower than the stairs a step's top may be, for its bevelled sides. */
const BEVELLED = 0.1;

/** A side profile (metres along the rise, metres up) as wide as the block, in the block's space. */
function prism(profile: Array<[number, number]>, width: number, rise: Rise, material: string) {
  const sign = rise[1] === '+' ? 1 : -1;
  const place = (along: number, up: number, across: number): Vec3 =>
    round(rise[0] === 'x' ? [along * sign, up, across] : [across, up, along * sign]);
  const n = profile.length;
  const near = profile.map((_, i) => i);
  const loops = [
    near,
    near.map(i => i + n).reverse(),
    ...near.map(i => [(i + 1) % n, i, i + n, ((i + 1) % n) + n]),
  ];
  const solid: Solid = {
    vertices: [-width / 2, width / 2].flatMap(across =>
      profile.map(([along, up]) => place(along, up, across)),
    ),
    faces: loops.map((loop, i) => ({ id: i + 1, loop, material })),
    nextFaceId: loops.length + 1,
  };
  if (volume(solid) > 0) return solid;
  return { ...solid, faces: solid.faces.map(f => ({ ...f, loop: f.loop.slice().reverse() })) };
}

type Size = { x: number; y: number; z: number };

const lengthOf = (size: Size, rise: Rise) => (rise[0] === 'x' ? size.x : size.z);
const widthOf = (size: Size, rise: Rise) => (rise[0] === 'x' ? size.z : size.x);

function rampSolid(size: Size, rise: Rise, material: string, below = 0): Solid {
  const half = lengthOf(size, rise) / 2;
  const profile: Array<[number, number]> = [
    [-half, -below],
    [half, -below],
    [half, size.y],
  ];
  if (below > 0) profile.push([-half, 0]);
  return prism(profile, widthOf(size, rise), rise, material);
}

export function stepCount(size: Size, rise: Rise): number {
  const most = Math.min(MAX_STEPS, Math.floor(lengthOf(size, rise) / MIN_TREAD));
  return Math.max(MIN_STEPS, Math.min(most, Math.round(size.y / STEP_HEIGHT)));
}

export function stairsSolid(size: Size, rise: Rise, material: string): Solid {
  const steps = stepCount(size, rise);
  const depth = lengthOf(size, rise);
  const profile: Array<[number, number]> = [[-depth / 2, 0]];
  for (let i = 0; i < steps; i++) {
    const along = -depth / 2 + (depth * i) / steps;
    profile.push([along, (size.y * (i + 1)) / steps]);
    profile.push([along + depth / steps, (size.y * (i + 1)) / steps]);
  }
  profile.push([depth / 2, 0]);
  return prism(profile, widthOf(size, rise), rise, material);
}

/** Shading bends round corners up to this many degrees; a cylinder's sides meet at 30 at most. */
export const SMOOTH_DEGREES = 40;

/**
 * The faces along a curve, shaded as one and with a texture that runs on from each to the next.
 * `points` are the corners between them, in order, and the texture runs along `axis`: 0 across
 * the faces, 1 up them.
 */
function curved(
  solid: Solid,
  faces: SolidFace[],
  points: Vec3[],
  axis: 0 | 1,
  scale = DEFAULT_UV.scale,
): Map<number, SolidFace> {
  let run = 0;
  return new Map(
    faces.map((face, i) => {
      const dir = faceAxes(faceNormal(solid, face))[axis];
      const offset: [number, number] = [0, 0];
      offset[axis] = run - dot(points[i], dir);
      run += dot(sub(points[(i + 1) % points.length], points[i]), dir);
      return [face.id, { ...face, smooth: SMOOTH_DEGREES, uv: { scale, offset, rotation: 0 } }];
    }),
  );
}

const withFaces = (solid: Solid, changed: Map<number, SolidFace>): Solid => ({
  ...solid,
  faces: solid.faces.map(f => changed.get(f.id) ?? f),
});

function cylinderSolid(size: Size, material: string): Solid {
  const widest = Math.max(size.x, size.z);
  const n = widest <= 0.75 ? 12 : widest <= 6 ? 24 : 32;
  const ring = Array.from({ length: n }, (_, i): [number, number] => {
    const angle = (i / n) * 2 * Math.PI;
    return [(Math.cos(angle) * size.x) / 2, (Math.sin(angle) * size.z) / 2];
  });
  const bottom = ring.map((_, i) => i);
  const solid: Solid = {
    vertices: [0, size.y].flatMap(y => ring.map(([x, z]) => round([x, y, z]))),
    faces: [
      bottom.map(i => i + n).reverse(),
      bottom,
      ...bottom.map(i => [i, i + n, ((i + 1) % n) + n, (i + 1) % n]),
    ].map((loop, i) => ({ id: i + 1, loop, material })),
    nextFaceId: n + 3,
  };
  const points = solid.vertices.slice(0, n);
  const around = points.reduce((sum, p, i) => sum + length(sub(points[(i + 1) % n], p)), 0);
  // A whole number of repeats, so the texture meets itself at the back.
  const wide = around / Math.max(1, Math.round(around / DEFAULT_UV.scale[0]));
  return withFaces(
    solid,
    curved(solid, solid.faces.slice(2), points, 0, [wide, DEFAULT_UV.scale[1]]),
  );
}

const ARCH_SIDES = 16;

/** A wall with an opening that is round at the top and starts at the ground. */
export function archSolid(size: Size, rise: Rise, material: string, below = 0): Solid {
  const half = lengthOf(size, rise) / 2;
  const inner = half - Math.min(half * 0.3, 0.5);
  const top = size.y - Math.min(size.y * 0.2, 0.5);
  const spring = Math.max(0, top - inner);
  const curve = Array.from({ length: ARCH_SIDES + 1 }, (_, i): [number, number] => {
    const angle = Math.PI * (1 - i / ARCH_SIDES);
    return [Math.cos(angle) * inner, spring + Math.sin(angle) * (top - spring)];
  });
  const opening: Array<[number, number]> =
    spring + below > 0 ? [[-inner, -below], ...curve, [inner, -below]] : curve;
  const profile: Array<[number, number]> = [
    ...opening,
    [half, -below],
    [half, size.y],
    [-half, size.y],
    [-half, -below],
  ];
  const solid = prism(profile, widthOf(size, rise), rise, material);
  // The two ends come first, then one face for each line of the profile.
  const faces = solid.faces.slice(2, 1 + opening.length);
  return withFaces(solid, curved(solid, faces, solid.vertices.slice(0, opening.length), 1));
}

const plainSolid = (kind: ShapeKind, size: Size, rise: Rise, material: string) => {
  if (kind === 'cylinder') return cylinderSolid(size, material);
  if (kind === 'stairs') return stairsSolid(size, rise, material);
  return boxSolid(size, material);
};

/**
 * A shape `size.y` tall over its level, height 0 of its space. `below` carries its sides that
 * much further down, into ground that falls away under it.
 */
export function makeSolid(
  kind: ShapeKind,
  size: Size,
  rise: Rise,
  material: string,
  below = 0,
): Solid {
  if (kind === 'arch') return archSolid(size, rise, material, below);
  if (kind === 'ramp') return rampSolid(size, rise, material, below);
  const solid = plainSolid(kind, size, rise, material);
  if (below === 0) return solid;
  return { ...solid, vertices: solid.vertices.map(([x, y, z]) => [x, y === 0 ? -below : y, z]) };
}

/** How steep a ramp or a flight of stairs is, in degrees. */
export const steepness = (size: Size, rise: Rise) =>
  (Math.atan2(size.y, lengthOf(size, rise)) * 180) / Math.PI;

/**
 * The smooth ramp a player walks up instead of the steps: as steep as the line over the steps'
 * edges, from the foot of the first step, then level to the back. The first step can reach
 * further down than the others are high, into sloping ground. Null once the block has been
 * reshaped so that such a ramp no longer follows it, or some step is not as wide as the rest; it
 * then collides as it looks.
 */
export function stairsRamp(solid: Solid, rise: Rise): Solid | null {
  const k = rise[0] === 'x' ? 0 : 2;
  const sign = rise[1] === '+' ? 1 : -1;
  const { min, max } = bounds(solid.vertices);
  const front = sign > 0 ? min[k] : -max[k];
  const back = sign > 0 ? max[k] : -min[k];
  const height = max[1] - min[1];
  // The heights of the steps, by what is level on them: their edges can be bevelled.
  const at = (v: Vec3) => v[k] * sign - front;
  const level = solid.faces.filter(f => faceNormal(solid, f)[1] > 0.999);
  const treads = level.map(f => solid.vertices[f.loop[0]][1] - min[1]).sort((a, b) => a - b);
  const [first] = treads;
  const top = Math.min(...solid.vertices.filter(v => max[1] - v[1] < 1e-3).map(at));
  if (!first || first >= height || top <= 0) return null;
  const second = treads.find(y => y > first + 1e-3) ?? height;
  const foot = Math.max(0, first - (second - first));
  const run = ((height - foot) * top) / (height - first);
  const depth = back - front;
  const profile: Array<[number, number]> =
    run < depth - 1e-3
      ? [
          [0, 0],
          [depth, 0],
          [depth, height],
          [run, height],
        ]
      : [
          [0, 0],
          [depth, 0],
          [depth, height],
        ];
  if (foot > 1e-3) profile.push([0, foot]);
  const w = 2 - k;
  const isWide = treads.every(y => {
    const step = level.filter(f => Math.abs(solid.vertices[f.loop[0]][1] - min[1] - y) < 1e-3);
    const across = bounds(step.flatMap(f => f.loop.map(v => solid.vertices[v])));
    return across.min[w] - min[w] < BEVELLED && max[w] - across.max[w] < BEVELLED;
  });
  if (!isWide) return null;
  const ramp = prism(profile, max[w] - min[w], rise, '');
  const share = volume(ramp) / volume(solid);
  if (share < 0.6 || share > 1.02) return null;
  const middle = (min[w] + max[w]) / 2;
  return {
    ...ramp,
    vertices: ramp.vertices.map(v => {
      const moved: Vec3 = [v[0], v[1] + min[1], v[2]];
      moved[k] += front * sign;
      moved[w] += middle;
      return round(moved);
    }),
  };
}
