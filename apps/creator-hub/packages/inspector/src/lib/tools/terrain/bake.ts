import type { Coords, TerrainField } from './field';
import type { TerrainSettings } from './codec';
import { chunkPath, textureUri } from './codec';
import type { ChunkMesh } from './mesh';
import { COLLIDER_STRIDE, VISIBLE_LIFT, buildChunkMesh, chunkUvs, splitByPaint } from './mesh';
import type { GlbMaterial } from './glb';
import { contentHash, writeGlb } from './glb';

export type BakedChunk = { parcel: Coords; path: string; bytes: Uint8Array };

const layerMaterial = (layer: TerrainSettings['layers'][number]): GlbMaterial => ({
  name: `terrain_${layer.id}`,
  baseColor: [1, 1, 1, 1],
  roughness: 1,
  metallic: 0,
  texture: {
    uri: textureUri(layer.texture),
    mimeType: layer.texture.endsWith('.png') ? 'image/png' : 'image/jpeg',
  },
});

/**
 * A parcel's baked model: the visible ground at 0.5 m, raised by `VISIBLE_LIFT`, one
 * primitive per paint layer it uses, and an invisible `_collider` mesh at 1 m at the
 * heights themselves, which every client treats as the collision surface (`GltfContainer`'s `invisibleMeshesCollisionMask`). Named after its
 * content so a changed chunk is a new file.
 */
export function bakeChunk(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
): BakedChunk {
  const visible = buildChunkMesh(field, parcel, 1, VISIBLE_LIFT);
  const parts = splitByPaint(field, parcel, visible, settings.layers.length).map(part => ({
    indices: part.indices,
    material: layerMaterial(settings.layers[part.layer]),
  }));
  const collider = buildChunkMesh(field, parcel, COLLIDER_STRIDE);
  const write = () =>
    writeGlb([
      { name: 'terrain', mesh: visible, parts, uvs: chunkUvs(), vertexShade: true },
      { name: 'terrain_collider', mesh: collider },
    ]);
  const mark = chunkMark(parcel, write());
  markMesh(visible, mark);
  markMesh(collider, mark);
  const bytes = write();
  return { parcel, path: chunkPath(parcel, contentHash(bytes)), bytes };
}

/**
 * A number that differs between two chunk files, from the parcel and the unmarked bytes.
 *
 * Bevy shares a model's meshes with any other model holding the same mesh data. A chunk
 * keeps a part's triangles and all of its vertices unchanged when only another part's paint
 * changes, so two files of one parcel would share those meshes. When an undo swaps one file
 * for the other, the outgoing model frees the shared meshes and the incoming one draws
 * nothing in their place until the scene is opened again. A mark in the vertex data keeps
 * every chunk file's meshes its own.
 */
function chunkMark(parcel: Coords, unmarked: Uint8Array): number {
  return parseInt(
    contentHash(new TextEncoder().encode(`${parcel.x},${parcel.y}:${contentHash(unmarked)}`)),
    16,
  );
}

/**
 * Write `mark` into the normals of the first two vertices, 16 bits each, in steps of 2⁻²³:
 * at most 0.008 off, too little to show in the lighting.
 */
function markMesh(mesh: ChunkMesh, mark: number): void {
  const step = 2 ** -23;
  mesh.normals[1] -= ((mark >>> 16) + 1) * step;
  mesh.normals[4] -= ((mark & 0xffff) + 1) * step;
}
