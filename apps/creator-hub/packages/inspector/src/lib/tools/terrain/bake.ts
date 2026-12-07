import type { Coords, TerrainField } from './field';
import type { TerrainSettings } from './codec';
import { chunkPath, textureUri } from './codec';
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
  const bytes = writeGlb([
    { name: 'terrain', mesh: visible, parts, uvs: chunkUvs(), vertexShade: true },
    { name: 'terrain_collider', mesh: buildChunkMesh(field, parcel, COLLIDER_STRIDE) },
  ]);
  return { parcel, path: chunkPath(parcel, contentHash(bytes)), bytes };
}
