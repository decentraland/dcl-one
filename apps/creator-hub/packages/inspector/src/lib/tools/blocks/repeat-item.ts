import type { TransformType } from '@dcl/ecs';

import type { ToolTransform } from '../../renderer/types';
import { isColliderName, parseGltfJson } from '../../utils/gltf';
import type { Placement } from './place';
import { point, toScene, vec } from './place';
import type { Vec3 } from './solid';
import { bounds, sub } from './solid';

type Quat = TransformType['rotation'];
export type Box = { min: Vec3; max: Vec3 };

/** An item of the scene to put copies of along a line. */
export type RowItem = {
  /** Its model's box, in the item's own space. */
  box: Box;
  placement: Placement;
};

const NO_TURN: Quat = { x: 0, y: 0, z: 0, w: 1 };
/** For a model whose size can't be read. */
export const UNKNOWN_BOX: Box = { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] };

/** What a whole number of a normalized accessor is divided by, by its component type. */
const NORMALIZED: Record<number, number> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

const cornersOf = ({ min, max }: Box): Vec3[] =>
  [0, 1, 2, 3, 4, 5, 6, 7].map(i => [0, 1, 2].map(k => (i & (1 << k) ? max : min)[k]) as Vec3);

/** A point moved by a glTF node's `matrix`, which lists its columns. */
const byMatrix = (m: number[], [x, y, z]: Vec3) =>
  [0, 1, 2].map(i => m[i] * x + m[4 + i] * y + m[8 + i] * z + m[12 + i]) as Vec3;

const xyz = ([x, y, z]: number[]) => ({ x, y, z });

/** The box around what a model file draws, as the scene shows it, or null when it doesn't say. */
export function modelBox(bytes: Uint8Array): Box | null {
  const gltf = parseGltfJson(bytes) as Record<string, any> | null;
  if (!gltf?.nodes) return null;
  const drawn: Vec3[] = [];
  const colliders: Vec3[] = [];
  const visit = (index: number, above: (v: Vec3) => Vec3, collides: boolean, depth: number) => {
    const node = gltf.nodes[index];
    if (!node || depth > 64) return;
    const mesh = gltf.meshes?.[node.mesh];
    const hidden =
      collides || isColliderName(`${node.name ?? ''}`) || isColliderName(`${mesh?.name ?? ''}`);
    const own = [
      {
        position: xyz(node.translation ?? [0, 0, 0]),
        rotation: { ...xyz(node.rotation ?? [0, 0, 0]), w: node.rotation?.[3] ?? 1 },
        scale: xyz(node.scale ?? [1, 1, 1]),
      },
    ] as Placement;
    const place = (v: Vec3) => above(node.matrix ? byMatrix(node.matrix, v) : toScene(own, v));
    for (const { attributes } of mesh?.primitives ?? []) {
      const { min, max, normalized, componentType } = gltf.accessors?.[attributes?.POSITION] ?? {};
      if (min?.length !== 3 || max?.length !== 3) continue;
      const by = (normalized && NORMALIZED[componentType]) || 1;
      const box = { min: min.map((n: number) => n / by), max: max.map((n: number) => n / by) };
      (hidden ? colliders : drawn).push(...cornersOf(box as Box).map(place));
    }
    for (const child of node.children ?? []) visit(child, place, hidden, depth + 1);
  };
  const children = new Set(gltf.nodes.flatMap((n: any) => n.children ?? []));
  const roots: number[] =
    gltf.scenes?.[gltf.scene ?? 0]?.nodes ??
    gltf.nodes.map((_: unknown, i: number) => i).filter((i: number) => !children.has(i));
  // A model's x runs the other way in the scene.
  for (const root of roots) visit(root, ([x, y, z]) => [-x, y, z], false, 0);
  const points = drawn.length > 0 ? drawn : colliders;
  const box = points.length > 0 ? bounds(points) : null;
  return box && [...box.min, ...box.max].every(Number.isFinite) ? box : null;
}

const multiply = (a: Quat, b: Quat): Quat => ({
  x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
  y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
  z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
});
const yaw = (angle: number): Quat => ({
  x: 0,
  y: Math.sin(angle / 2),
  z: 0,
  w: Math.cos(angle / 2),
});
const headingOf = (v: Vec3) => Math.atan2(v[0], v[2]);

/** The item's turn and scale in the scene, with its parents' in them. */
function worldOf(placement: Placement) {
  return {
    rotation: placement.reduce((q, t) => multiply(t.rotation, q), NO_TURN),
    scale: placement.reduce<Vec3>(
      (s, t) => s.map((n, i) => n * vec(t.scale)[i]) as Vec3,
      [1, 1, 1],
    ),
  };
}

/** The item as it stands along a line that runs to +z, turned by `turn` degrees from there. */
function alongZ({ box, placement }: RowItem, turn: number) {
  const { rotation, scale } = worldOf(placement);
  const size = sub(box.max, box.min);
  const sides = [0, 1, 2].map(k => {
    const side: Vec3 = [0, 0, 0];
    side[k] = size[k];
    return toScene(
      [{ position: point([0, 0, 0]), rotation, scale: point(scale) } as TransformType],
      side,
    );
  });
  // Its longest side seen from above goes along the line.
  const longest = sides.reduce((a, b) =>
    Math.hypot(b[0], b[2]) > Math.hypot(a[0], a[2]) + 1e-6 ? b : a,
  );
  const flat = Math.hypot(longest[0], longest[2]) > 1e-6;
  const heading = (flat ? -headingOf(longest) : 0) + (turn * Math.PI) / 180;
  const turned = multiply(yaw(heading), rotation);
  const own = [{ position: point([0, 0, 0]), rotation: turned, scale: point(scale) }] as Placement;
  return { rotation: turned, scale, placed: bounds(cornersOf(box).map(v => toScene(own, v))) };
}

/** Metres of the line one copy takes. */
export const lengthAlong = (item: RowItem, turn: number) => {
  const { min, max } = alongZ(item, turn).placed;
  return max[2] - min[2];
};

/**
 * Copies of an item from one point to another, one every so many metres. Ones that fill most
 * of that stand end to end from the start of the line, like fence panels; narrower ones stand
 * on both its ends, like posts.
 */
export function rowOf(
  item: RowItem,
  [from, to]: [Vec3, Vec3],
  { every, turn, most }: { every: number; turn: number; most: number },
  standsOn: (at: Vec3) => number,
): ToolTransform[] {
  const { rotation, scale, placed } = alongZ(item, turn);
  const line = sub(to, from);
  const run = Math.hypot(line[0], line[2]);
  const isPanel = placed.max[2] - placed.min[2] > every / 2;
  const wanted = isPanel
    ? Math.max(1, Math.round(run / every))
    : Math.floor(run / every + 1e-3) + 1;
  const turnTo = yaw(headingOf(line));
  const height = placed.max[1] - placed.min[1];
  // A model a little under or over its own floor is made to be; one around its middle isn't.
  const lift = Math.abs(placed.min[1]) > height / 4 ? -placed.min[1] : 0;
  const middle: Vec3 = [
    (placed.min[0] + placed.max[0]) / 2,
    0,
    (placed.min[2] + placed.max[2]) / 2,
  ];
  const off = toScene(
    [{ position: point([0, 0, 0]), rotation: turnTo, scale: point([1, 1, 1]) } as TransformType],
    middle,
  );
  return Array.from({ length: Math.min(most, wanted) }, (_, i) => {
    const t = ((isPanel ? i + 0.5 : i) * every) / run;
    const at = from.map((n, k) => n + line[k] * t) as Vec3;
    return {
      position: point([at[0] - off[0], standsOn(at) + lift, at[2] - off[2]]),
      rotation: multiply(turnTo, rotation),
      scale: point(scale),
    } as ToolTransform;
  });
}
