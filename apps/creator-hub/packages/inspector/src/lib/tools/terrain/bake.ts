import type { Coords, TerrainField } from './field';
import type { TerrainSettings } from './codec';
import { chunkPath } from './codec';
import { COLLIDER_STRIDE, buildChunkMesh } from './mesh';
import { contentHash, writeGlb } from './glb';

/** Settings hold an sRGB colour, as the preview draws it; glTF's `baseColorFactor` is linear. */
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export type BakedChunk = { parcel: Coords; path: string; bytes: Uint8Array };

/**
 * A parcel's baked model: the visible ground at 0.5 m and an invisible `_collider` mesh at
 * 1 m, which every client treats as the collision surface (`GltfContainer`'s
 * `invisibleMeshesCollisionMask`). Named after its content so a changed chunk is a new file.
 */
export function bakeChunk(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
): BakedChunk {
  const bytes = writeGlb([
    {
      name: 'terrain',
      mesh: buildChunkMesh(field, parcel),
      material: {
        name: 'terrain_ground',
        baseColor: [
          toLinear(settings.color[0]),
          toLinear(settings.color[1]),
          toLinear(settings.color[2]),
          settings.color[3],
        ],
        roughness: 1,
        metallic: 0,
      },
    },
    { name: 'terrain_collider', mesh: buildChunkMesh(field, parcel, COLLIDER_STRIDE) },
  ]);
  return { parcel, path: chunkPath(parcel, contentHash(bytes)), bytes };
}
