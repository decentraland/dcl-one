import type { Coords, TerrainField } from './field';
import type { PaintLayer, TerrainSettings } from './codec';
import { chunkPath, textureUri } from './codec';
import type { ChunkGeometry, ChunkMesh } from './mesh';
import { buildChunkGeometry, visibleTriangles } from './mesh';
import type { GlbMaterial, GlbNode } from './glb';
import { contentHash, writeGlb } from './glb';

export type BakedChunk = {
  parcel: Coords;
  path: string;
  bytes: Uint8Array;
  /** Triangles the chunk draws; the collider isn't drawn. */
  triangles: number;
};

const texture = (path: string) => ({
  uri: textureUri(path),
  mimeType: path.endsWith('.png') ? ('image/png' as const) : ('image/jpeg' as const),
});

const layerMaterial = (layer: PaintLayer): GlbMaterial => ({
  name: `terrain_${layer.id}`,
  baseColor: [1, 1, 1, 1],
  roughness: 1,
  metallic: 0,
  texture: texture(layer.texture),
});

/** The geometry a bake writes, for the settings' detail and layers. */
export function chunkGeometry(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
): ChunkGeometry {
  return buildChunkGeometry(field, parcel, {
    detail: settings.meshDetail,
    layerEdges: settings.layers.map(layer => layer.edge),
  });
}

/**
 * A parcel's baked model: the visible ground, raised by `VISIBLE_LIFT`, one primitive per
 * paint layer it uses; and an invisible
 * `_collider` mesh at the heights themselves, which every client treats as the collision
 * surface (`GltfContainer`'s `invisibleMeshesCollisionMask`). Named after its content so a
 * changed chunk is a new file.
 */
export function bakeChunk(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
): BakedChunk {
  const geometry = chunkGeometry(field, parcel, settings);
  const nodes = (): GlbNode[] => [
    {
      name: 'terrain',
      mesh: geometry.ground,
      parts: geometry.parts.map(part => ({
        indices: part.indices,
        material: layerMaterial(settings.layers[part.layer]),
      })),
    },
    { name: 'terrain_collider', mesh: geometry.collider },
  ];
  const mark = chunkMark(parcel, writeGlb(nodes()));
  markMesh(geometry.ground, mark);
  markMesh(geometry.collider, mark);
  const bytes = writeGlb(nodes());
  return {
    parcel,
    path: chunkPath(parcel, contentHash(bytes)),
    bytes,
    triangles: visibleTriangles(geometry),
  };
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
  if (mesh.normals.length < 6) return;
  mesh.normals[1] -= ((mark >>> 16) + 1) * step;
  mesh.normals[4] -= ((mark & 0xffff) + 1) * step;
}
