import type { ToolPreviewMesh } from '../../renderer/types';
import type { GlbMaterial } from '../terrain/glb';
import { readGlbJson, writeGlb } from '../terrain/glb';
import type { Solid, Vec3 } from './solid';
import { cross, isSound, normalize, sub, triangulate } from './solid';

/**
 * A block's model file: the drawn mesh, one part per material, a hidden `_collider` mesh of
 * the same shape, and the editable source in the glTF's root `extras`. The source travels with
 * the model, so a copy, a custom item or an undo step can be edited without another file.
 */

export type BlockMaterial = { color: [number, number, number, number]; roughness: number };

export type Block = { solid: Solid; materials: Record<string, BlockMaterial> };

export const LEVEL_DIR = 'assets/level';
const EXTRAS_KEY = 'dclLevel';
const SOURCE_VERSION = 1;

/** Linear colours the panel offers. */
export const PALETTE: Record<string, BlockMaterial> = {
  grey: { color: [0.55, 0.55, 0.55, 1], roughness: 0.9 },
  white: { color: [0.88, 0.87, 0.84, 1], roughness: 0.9 },
  brick: { color: [0.42, 0.1, 0.06, 1], roughness: 0.95 },
  blue: { color: [0.05, 0.18, 0.42, 1], roughness: 0.8 },
};
export const DEFAULT_MATERIAL = 'grey';

type BlockMesh = {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  parts: Array<{ material: string; indices: Uint32Array }>;
};

/** Flat-shaded triangles: each face has its own corners. `place` moves them to scene space. */
export function blockMesh({ solid }: Block, place: (v: Vec3) => Vec3 = v => v): BlockMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const parts = new Map<string, number[]>();
  const placed = solid.vertices.map(place);
  for (const face of solid.faces) {
    const base = positions.length / 3;
    const slot = new Map(face.loop.map((v, i) => [v, base + i]));
    const triangles = triangulate(solid.vertices, face.loop);
    const [a, b, c] = triangles.slice(0, 3).map(v => placed[v]);
    const normal = normalize(cross(sub(b, a), sub(c, a)));
    for (const v of face.loop) {
      positions.push(...placed[v]);
      normals.push(...normal);
    }
    const part = parts.get(face.material) ?? [];
    parts.set(face.material, part);
    part.push(...triangles.map(v => slot.get(v)!));
  }
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    indices: Uint32Array.from([...parts.values()].flat()),
    parts: [...parts].map(([material, indices]) => ({
      material,
      indices: Uint32Array.from(indices),
    })),
  };
}

export function blockPreview(block: Block, place: (v: Vec3) => Vec3): ToolPreviewMesh {
  const mesh = blockMesh(block, place);
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    indices: mesh.indices,
    color: [1, 1, 1, 1],
    parts: mesh.parts.map(part => ({ indices: part.indices, ...block.materials[part.material] })),
    shading: 'lit',
  };
}

export function bakeBlock(block: Block): Uint8Array {
  const { parts, ...mesh } = blockMesh(block);
  const used = Object.fromEntries(parts.map(p => [p.material, block.materials[p.material]]));
  return writeGlb(
    [
      {
        name: 'block',
        mesh,
        parts: parts.map(({ material, indices }) => ({
          indices,
          material: {
            name: material,
            baseColor: used[material].color,
            roughness: used[material].roughness,
            metallic: 0,
          } satisfies GlbMaterial,
        })),
      },
      { name: 'block_collider', mesh },
    ],
    'Decentraland Creator Hub level editor',
    undefined,
    { [EXTRAS_KEY]: { version: SOURCE_VERSION, ...block.solid, materials: used } },
  );
}

const isNumbers = (value: unknown, size?: number): value is number[] =>
  Array.isArray(value) &&
  (size === undefined || value.length === size) &&
  value.every(n => Number.isFinite(n));

/** The editable block a model file carries, or null when it has none this version can edit. */
export function readBlock(bytes: Uint8Array): Block | null {
  const extras = readGlbJson(bytes)?.extras as Record<string, any> | undefined;
  const source = extras?.[EXTRAS_KEY];
  if (!source || source.version !== SOURCE_VERSION) return null;
  const { vertices, faces, nextFaceId, materials } = source;
  if (!Array.isArray(vertices) || !vertices.every(v => isNumbers(v, 3))) return null;
  if (!Array.isArray(faces) || !materials || typeof materials !== 'object') return null;
  for (const face of faces) {
    const material = materials[face?.material];
    if (!isNumbers(material?.color, 4) || !Number.isFinite(material.roughness)) return null;
    if (!Number.isInteger(face.id) || face.id >= nextFaceId || !isNumbers(face.loop)) return null;
    if (!face.loop.every((v: number) => Number.isInteger(v) && vertices[v])) return null;
  }
  const solid: Solid = { vertices: vertices as Vec3[], faces, nextFaceId };
  return isSound(solid) ? { solid, materials } : null;
}

/** A name for a model file that only the same bytes get, so a saved file never changes. */
export async function blockPath(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()));
  const hash = Array.from(digest.subarray(0, 8), b => b.toString(16).padStart(2, '0')).join('');
  return `${LEVEL_DIR}/block-${hash}.glb`;
}

/** Whether a model may be a block, here or copied into a custom item's folder. */
export const isBlockPath = (src: string) => /(^|\/)block-[0-9a-f]{16}\.glb$/.test(src);

/** Edges as thin square bars, for a viewport whose own lines are costly or thick. */
export function outlineMesh(
  edges: Array<[Vec3, Vec3]>,
  color: [number, number, number],
  width: number,
): ToolPreviewMesh {
  const positions: number[] = [];
  const indices: number[] = [];
  const h = width / 2;
  const corners = [
    [-h, -h],
    [h, -h],
    [h, h],
    [-h, h],
  ];
  for (const [a, b] of edges) {
    const dir = normalize(sub(b, a));
    const side = normalize(cross(dir, Math.abs(dir[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
    const up = cross(dir, side);
    const base = positions.length / 3;
    for (const [end, reach] of [
      [a, -h],
      [b, h],
    ] as const) {
      for (const [s, u] of corners) {
        for (let k = 0; k < 3; k++) {
          positions.push(end[k] + dir[k] * reach + side[k] * s + up[k] * u);
        }
      }
    }
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      indices.push(base + i, base + j, base + 4 + j, base + i, base + 4 + j, base + 4 + i);
    }
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    indices.push(base + 4, base + 5, base + 6, base + 4, base + 6, base + 7);
  }
  const all = Uint32Array.from(indices);
  return {
    positions: Float32Array.from(positions),
    indices: all,
    color: [...color, 1],
    parts: [{ indices: all, doubleSided: true }],
  };
}
