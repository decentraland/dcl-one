import type { ToolPreviewMesh } from '../../renderer/types';
import type { GlbMaterial } from '../terrain/glb';
import { readGlbJson, writeGlb } from '../terrain/glb';
import type { Rise } from './shapes';
import { stairsRamp } from './shapes';
import type { FaceUv, Solid, Vec3 } from './solid';
import {
  along,
  canonical,
  cornersOf,
  cross,
  dot,
  isSound,
  length,
  loopsOf,
  normalize,
  sub,
  triangulate,
} from './solid';
import type { BlockMaterial } from './surface';
import { faceUvs, isColor, linear } from './surface';

/**
 * A block's model file: the drawn mesh, one part per material, a hidden `_collider` mesh, and
 * the editable source in the glTF's root `extras`. The source travels with the model, so a
 * copy, a custom item or an undo step can be edited without another file. Textures are files
 * beside the model that blocks share.
 */

/** One closed shape. `stairs` says which way its steps rise, to collide as a ramp. */
export type Shape = { solid: Solid; stairs?: Rise };

/** Usually one shape; merging blocks gives one entity several, which may touch or overlap. */
export type Block = { shapes: Shape[]; materials: Record<string, BlockMaterial> };

export const LEVEL_DIR = 'assets/level';

export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const EXTRAS_KEY = 'dclLevel';
const SOURCE_VERSION = 3;
/** 2 had no openings in faces and no smooth faces; it reads the same otherwise. */
const READABLE_VERSIONS = [2, SOURCE_VERSION];
const RISES: Rise[] = ['x+', 'x-', 'z+', 'z-'];

type BlockMesh = {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  parts: Array<{ material: string; indices: Uint32Array }>;
};

/**
 * The normal of each corner of each face: the face's own, or on a smooth face the blend with the
 * smooth faces it meets there within its angle, by how much of the corner each takes up.
 */
function cornerNormals(solid: Solid, placed: Vec3[], flat: Vec3[]): Vec3[][] {
  if (!solid.faces.some(f => f.smooth)) {
    return solid.faces.map((face, i) => cornersOf(face).map(() => flat[i]));
  }
  const around = new Map<number, Array<{ face: number; angle: number }>>();
  solid.faces.forEach((face, i) => {
    if (!face.smooth) return;
    for (const loop of loopsOf(face)) {
      loop.forEach((v, k) => {
        const [a, b] = [loop[(k + loop.length - 1) % loop.length], loop[(k + 1) % loop.length]];
        const [to, from] = [sub(placed[a], placed[v]), sub(placed[b], placed[v])];
        const angle = Math.atan2(length(cross(to, from)), dot(to, from));
        around.set(v, [...(around.get(v) ?? []), { face: i, angle }]);
      });
    }
  });
  return solid.faces.map((face, i) =>
    cornersOf(face).map(v => {
      if (!face.smooth) return flat[i];
      const sum = (around.get(v) ?? []).reduce<Vec3>(
        (total, { face: other, angle }) => {
          const most = Math.min(face.smooth!, solid.faces[other].smooth!);
          const meets = dot(flat[i], flat[other]) >= Math.cos((most * Math.PI) / 180) - 1e-6;
          return meets ? along(total, flat[other], angle) : total;
        },
        [0, 0, 0],
      );
      return length(sum) > 1e-6 ? normalize(sum) : flat[i];
    }),
  );
}

/** Triangles where each face has its own corners. `place` moves them to scene space. */
function solidsMesh(solids: Solid[], place: (v: Vec3) => Vec3 = v => v): BlockMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const parts = new Map<string, number[]>();
  for (const solid of solids) {
    const placed = solid.vertices.map(place);
    const triangles = solid.faces.map(face => triangulate(solid.vertices, face));
    const flat = triangles.map(([a, b, c]) =>
      normalize(cross(sub(placed[b], placed[a]), sub(placed[c], placed[a]))),
    );
    const shaded = cornerNormals(solid, placed, flat);
    solid.faces.forEach((face, i) => {
      const base = positions.length / 3;
      const corners = cornersOf(face);
      const slot = new Map(corners.map((v, k) => [v, base + k]));
      for (const v of corners) positions.push(...placed[v]);
      for (const normal of shaded[i]) normals.push(...normal);
      for (const uv of faceUvs(solid, face)) uvs.push(...uv);
      const part = parts.get(face.material) ?? [];
      parts.set(face.material, part);
      for (const v of triangles[i]) part.push(slot.get(v)!);
    });
  }
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from([...parts.values()].flat()),
    parts: [...parts].map(([material, indices]) => ({
      material,
      indices: Uint32Array.from(indices),
    })),
  };
}

export const blockMesh = (block: Block, place?: (v: Vec3) => Vec3) =>
  solidsMesh(
    block.shapes.map(s => s.solid),
    place,
  );

/** What a player bumps into: the shape itself, with a ramp in place of stairs. */
export const colliderMesh = (block: Block) =>
  solidsMesh(
    block.shapes.map(({ solid, stairs }) => (stairs && stairsRamp(solid, stairs)) || solid),
  );

/** `textureOf` gives a texture's URL and scene path, or null while it isn't loaded. */
export function blockPreview(
  block: Block,
  place: (v: Vec3) => Vec3,
  textureOf: (name: string) => { url: string; path: string } | null = () => null,
): ToolPreviewMesh {
  const mesh = blockMesh(block, place);
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    uvs: mesh.uvs,
    indices: mesh.indices,
    color: [1, 1, 1, 1],
    parts: mesh.parts.map(part => {
      const { color, roughness, texture } = block.materials[part.material];
      const image = texture ? textureOf(texture) : null;
      return {
        indices: part.indices,
        color: linear(color),
        roughness,
        ...(image ? { texture: image.url, texturePath: image.path } : {}),
      };
    }),
    shading: 'lit',
  };
}

const usedMaterials = ({ shapes, materials }: Block) => {
  const names = new Set(shapes.flatMap(s => s.solid.faces.map(f => f.material)));
  return Object.fromEntries([...names].map(name => [name, materials[name]]));
};

/** The block as it is saved: without unused materials, and the same for the same shape. */
export const canonicalBlock = (block: Block): Block => ({
  shapes: block.shapes.map(shape => ({ ...shape, solid: canonical(shape.solid) })),
  materials: usedMaterials(block),
});

export const blockTextures = (block: Block) => [
  ...new Set(Object.values(usedMaterials(block)).flatMap(m => m.texture ?? [])),
];

export const imageType = (name: string) =>
  name.endsWith('.png') ? ('image/png' as const) : ('image/jpeg' as const);

export function bakeBlock(block: Block): Uint8Array {
  const { parts, ...mesh } = blockMesh(block);
  const { positions, normals, indices } = colliderMesh(block);
  const materials = usedMaterials(block);
  return writeGlb(
    [
      {
        name: 'block',
        mesh,
        parts: parts.map(({ material: name, indices }) => {
          const { color, roughness, texture } = materials[name];
          const material: GlbMaterial = {
            name,
            baseColor: linear(color),
            roughness,
            metallic: 0,
            ...(texture ? { texture: { uri: texture, mimeType: imageType(texture) } } : {}),
          };
          return { indices, material };
        }),
      },
      { name: 'block_collider', mesh: { positions, normals, indices } },
    ],
    'Decentraland Creator Hub level editor',
    undefined,
    { [EXTRAS_KEY]: { version: SOURCE_VERSION, shapes: block.shapes, materials } },
  );
}

const isNumbers = (value: unknown, size?: number): value is number[] =>
  Array.isArray(value) &&
  (size === undefined || value.length === size) &&
  value.every(n => Number.isFinite(n));

const isUv = (uv: any): uv is FaceUv =>
  isNumbers(uv?.scale, 2) &&
  uv.scale.every((n: number) => n > 0) &&
  isNumbers(uv.offset, 2) &&
  Number.isFinite(uv.rotation) &&
  (uv.axes === undefined ||
    (Array.isArray(uv.axes) &&
      uv.axes.length === 2 &&
      uv.axes.every((a: unknown) => isNumbers(a, 3))));

const isMaterial = (m: any): m is BlockMaterial =>
  isColor(m?.color) &&
  Number.isFinite(m.roughness) &&
  (m.texture === undefined || (typeof m.texture === 'string' && !/[\\/]/.test(m.texture)));

function readShape(shape: any, materials: Record<string, unknown>): Shape | null {
  const { vertices, faces, nextFaceId } = shape?.solid ?? {};
  if (!Array.isArray(vertices) || !vertices.every(v => isNumbers(v, 3))) return null;
  if (!Array.isArray(faces)) return null;
  for (const face of faces) {
    if (!isMaterial(materials[face?.material])) return null;
    if (face.uv !== undefined && !isUv(face.uv)) return null;
    if (!Number.isInteger(face.id) || face.id >= nextFaceId) return null;
    if (face.smooth !== undefined && !(face.smooth > 0 && face.smooth <= 180)) return null;
    if (face.holes !== undefined && !Array.isArray(face.holes)) return null;
    const isLoop = (loop: unknown) =>
      isNumbers(loop) && loop.length > 2 && loop.every(v => Number.isInteger(v) && vertices[v]);
    if (![face.loop, ...(face.holes ?? [])].every(isLoop)) return null;
  }
  const solid: Solid = { vertices: vertices as Vec3[], faces, nextFaceId };
  if (!isSound(solid)) return null;
  return RISES.includes(shape.stairs) ? { solid, stairs: shape.stairs } : { solid };
}

/** The editable block a model file carries, or null when it has none this version can edit. */
export function readBlock(bytes: Uint8Array): Block | null {
  const extras = readGlbJson(bytes)?.extras as Record<string, any> | undefined;
  const source = extras?.[EXTRAS_KEY];
  if (!source || !READABLE_VERSIONS.includes(source.version)) return null;
  const { shapes, materials } = source;
  if (!Array.isArray(shapes) || !shapes.length || !materials || typeof materials !== 'object') {
    return null;
  }
  const read = shapes.map(shape => readShape(shape, materials));
  return read.every(shape => shape !== null) ? { shapes: read, materials } : null;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()));
  return Array.from(hash.subarray(0, 8), b => b.toString(16).padStart(2, '0')).join('');
}

/** A name for a model file that only the same bytes get, so a saved file never changes. */
export const blockPath = async (bytes: Uint8Array) =>
  `${LEVEL_DIR}/block-${await digest(bytes)}.glb`;

/** A texture's file name: the image's own, and a mark only the same bytes get. */
export async function textureName(name: string, bytes: Uint8Array, format: 'png' | 'jpg') {
  const stem = name
    .replace(/\.[^.]+$/, '')
    .replace(/-[0-9a-f]{16}$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${stem || 'texture'}-${await digest(bytes)}.${format}`;
}

/** Whether a model may be a block, here or copied into a custom item's folder. */
export const isBlockPath = (src: string) => /(^|\/)block-[0-9a-f]{16}\.glb$/.test(src);

/** Whether the level editor wrote the file: a block's model or a texture. */
export const isLevelFile = (path: string) =>
  path.startsWith(`${LEVEL_DIR}/`) && /-[0-9a-f]{16}\.(glb|png|jpg)$/.test(path);

/** Edges as thin square bars: thinner than the viewports draw lines. */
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
    shading: 'unlit',
    parts: [{ indices: all, doubleSided: true }],
  };
}
