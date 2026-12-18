import {
  GLB_CHUNK_HEADER_BYTES,
  getGlbJsonChunkEnd,
  isColliderName,
  parseGltfJson,
  readGltfJson,
} from '../../utils/gltf';
import type { ReadRange } from '../../utils/gltf';

/**
 * The space a model takes, read from its file: one box per mesh, as corner points in the
 * entity's local space. The engine reports only the centre of an entity's bounds, and the
 * glTF format requires every mesh to declare its extents, so the meshes themselves, nearly
 * all of the file, are not read.
 */

export type Point = { x: number; y: number; z: number };

/** The points whose convex hull encloses a shape. */
export type Hull = Point[];

type Matrix = number[]; // 4x4, column-major, as glTF stores it

interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  min?: number[];
  max?: number[];
}

interface GltfDocument {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: GltfNode[];
  meshes?: { name?: string; primitives?: { attributes?: { POSITION?: number } }[] }[];
  skins?: { joints?: number[]; inverseBindMatrices?: number }[];
  accessors?: GltfAccessor[];
  bufferViews?: { buffer: number; byteOffset?: number }[];
}

const FLOAT = 5126;
const MATRIX_BYTES = 64;
// Each skin costs a read. Real models have a few.
const MAX_SKINS = 16;

const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// What a normalized integer is divided by, per glTF component type.
const NORMALIZED_MAX: Record<number, number> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

function multiply(a: Matrix, b: Matrix): Matrix {
  const out: Matrix = [];
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let i = 0; i < 4; i++) sum += a[i * 4 + row] * b[column * 4 + i];
      out.push(sum);
    }
  }
  return out;
}

function localMatrix(node: GltfNode): Matrix {
  if (node.matrix) return node.matrix;
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ];
}

export function boxHull(min: number[], max: number[]): Hull {
  const hull: Hull = [];
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) hull.push({ x, y, z });
    }
  }
  return hull;
}

function meshHull(gltf: GltfDocument, meshIndex: number): Hull | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const primitive of gltf.meshes?.[meshIndex]?.primitives ?? []) {
    const accessor = gltf.accessors?.[primitive.attributes?.POSITION ?? -1];
    if (!accessor?.min || !accessor.max) continue;
    const unit = accessor.normalized ? (NORMALIZED_MAX[accessor.componentType] ?? 1) : 1;
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], accessor.min[i] / unit);
      max[i] = Math.max(max[i], accessor.max[i] / unit);
    }
  }
  return min.every(Number.isFinite) && max.every(Number.isFinite) ? boxHull(min, max) : null;
}

/**
 * The first inverse bind matrix of each skin, by skin index. Null for one that can't be read: it
 * is in a separate `.bin` file, or the file is malformed.
 */
async function readInverseBinds(
  gltf: GltfDocument,
  glbJsonEnd: number | null,
  read: ReadRange,
): Promise<(Matrix | null)[]> {
  const readMatrix = async (accessorIndex: number | undefined): Promise<Matrix | null> => {
    if (accessorIndex === undefined) return IDENTITY;
    const accessor = gltf.accessors?.[accessorIndex];
    const bufferView = gltf.bufferViews?.[accessor?.bufferView ?? -1];
    if (glbJsonEnd === null || accessor?.componentType !== FLOAT || bufferView?.buffer !== 0) {
      return null;
    }
    const offset = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const bytes = await read(glbJsonEnd + GLB_CHUNK_HEADER_BYTES + offset, MATRIX_BYTES);
    if (bytes.byteLength < MATRIX_BYTES) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, MATRIX_BYTES);
    return Array.from({ length: 16 }, (_, i) => view.getFloat32(i * 4, true));
  };
  const skins = Array.isArray(gltf.skins) ? gltf.skins.slice(0, MAX_SKINS) : [];
  return Promise.all(skins.map(skin => readMatrix(skin?.inverseBindMatrices)));
}

function worldMatrices(gltf: GltfDocument): Map<number, Matrix> {
  const nodes = gltf.nodes ?? [];
  const children = new Set(nodes.flatMap(node => node.children ?? []));
  const roots =
    gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? nodes.map((_, i) => i).filter(i => !children.has(i));
  const world = new Map<number, Matrix>();
  const pending = roots.map(index => ({ index, parent: IDENTITY }));
  while (pending.length > 0) {
    const { index, parent } = pending.pop()!;
    const node = nodes[index];
    if (!node || world.has(index)) continue;
    const matrix = multiply(parent, localMatrix(node));
    world.set(index, matrix);
    for (const child of node.children ?? []) pending.push({ index: child, parent: matrix });
  }
  return world;
}

// The engine turns a model half a turn about Y, and its Z axis is the opposite of the
// scene's: together, only X changes sign.
function toEntitySpace(m: Matrix, { x, y, z }: Point): Point {
  return {
    x: -(m[0] * x + m[4] * y + m[8] * z + m[12]),
    y: m[1] * x + m[5] * y + m[9] * z + m[13],
    z: m[2] * x + m[6] * y + m[10] * z + m[14],
  };
}

function placedHulls(gltf: GltfDocument, inverseBinds: (Matrix | null)[]): Hull[] {
  const world = worldMatrices(gltf);
  const meshHulls = new Map<number, Hull | null>();
  const visible: Hull[] = [];
  const colliders: Hull[] = [];
  for (const [index, matrix] of world) {
    const node = gltf.nodes![index];
    if (node.mesh === undefined) continue;
    let hull = meshHulls.get(node.mesh);
    if (hull === undefined) {
      hull = meshHull(gltf, node.mesh);
      meshHulls.set(node.mesh, hull);
    }
    if (!hull) continue;
    // A skinned mesh follows its joints and ignores its own node's transform. The node is still
    // the best guess when the skin can't be read: the two usually agree in the rest pose.
    const joint = world.get(gltf.skins?.[node.skin ?? -1]?.joints?.[0] ?? -1);
    const inverseBind = inverseBinds[node.skin ?? -1];
    const placement = joint && inverseBind ? multiply(joint, inverseBind) : matrix;
    const placed = hull.map(point => toEntitySpace(placement, point));
    if (!placed.every(({ x, y, z }) => Number.isFinite(x + y + z))) continue;
    const names = [node.name, gltf.meshes?.[node.mesh]?.name];
    const isCollider = names.some(name => typeof name === 'string' && isColliderName(name));
    (isCollider ? colliders : visible).push(placed);
  }
  return visible.length > 0 ? visible : colliders;
}

/**
 * One hull per visible mesh of a GLB or glTF file. A model with collider meshes only (an
 * invisible wall) returns those. Empty when the file is malformed, draws nothing or has too
 * much JSON to read (`MAX_GLB_READ_BYTES`). Rejects when a read does.
 */
export async function readGltfHulls(read: ReadRange): Promise<Hull[]> {
  const bytes = await readGltfJson(read);
  const gltf = bytes && (parseGltfJson(bytes) as GltfDocument | null);
  if (!gltf) return [];
  const inverseBinds = await readInverseBinds(gltf, getGlbJsonChunkEnd(bytes), read);
  try {
    return placedHulls(gltf, inverseBinds);
  } catch {
    // The document is not shaped as the format says, such as a null node.
    return [];
  }
}
