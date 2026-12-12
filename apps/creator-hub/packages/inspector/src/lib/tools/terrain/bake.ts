import type { Coords, TerrainField } from './field';
import type { PaintLayer, TerrainSettings } from './codec';
import { chunkPath, textureUri } from './codec';
import type { ToolPreviewMesh } from '../../renderer/types';
import type { ChunkGeometry, ChunkMesh, ChunkPart, GeometryCache } from './mesh';
import { HOLE_BACKING_LAYER, buildChunkGeometry, visibleTriangles } from './mesh';
import type { GlbMaterial, GlbNode } from './glb';
import { contentHash, writeGlb } from './glb';
import { effectiveField } from './effective';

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

/** The black that closes holes from below, seen from either side. */
export const HOLE_BACKING_MATERIAL: GlbMaterial = {
  name: 'terrain_hole',
  baseColor: [0, 0, 0, 1],
  roughness: 1,
  metallic: 0,
  doubleSided: true,
};

/** A layer's material: its texture, times its colour, as rough as it says (wet is glossier). */
export const layerMaterial = (layer: PaintLayer): GlbMaterial => ({
  name: `terrain_${layer.id}`,
  baseColor: [...(layer.color ?? [1, 1, 1]), 1] as [number, number, number, number],
  roughness: layer.roughness ?? 1,
  metallic: 0,
  texture: texture(layer.texture),
});

/** The material a part of a chunk is baked with. */
export const partMaterial = (settings: TerrainSettings, layer: number): GlbMaterial =>
  layer === HOLE_BACKING_LAYER ? HOLE_BACKING_MATERIAL : layerMaterial(settings.layers[layer]);

/**
 * A chunk's ground as a live preview, drawn as its bake will be: each part with the material
 * `partMaterial` bakes it with, so nothing changes when the baked model takes over. `origin`
 * moves it into scene space; `layerUrls` are the layers' textures as URLs the editor can load.
 */
export function chunkPreviewMesh(
  ground: ChunkMesh,
  parts: ChunkPart[],
  settings: TerrainSettings,
  origin: { x: number; z: number },
  layerUrls: readonly string[],
): ToolPreviewMesh {
  const positions = ground.positions.slice();
  for (let v = 0; v < positions.length; v += 3) {
    positions[v] += origin.x;
    positions[v + 2] += origin.z;
  }
  return {
    ...ground,
    positions,
    color: [1, 1, 1, 1],
    shading: 'lit',
    parts: parts.map(part => {
      const material = partMaterial(settings, part.layer);
      const textured = material.texture !== undefined;
      return {
        indices: part.indices,
        texture: (textured && layerUrls[part.layer]) || undefined,
        texturePath: textured ? settings.layers[part.layer]?.texture : undefined,
        roughness: material.roughness,
        color: material.baseColor,
        doubleSided: material.doubleSided,
      };
    }),
  };
}

/**
 * The terrain as a bake reads it: slope rules applied and covers raised (`effectiveField`).
 * Work it out once for many parcels and pass it to `chunkGeometry` and `bakeChunk`.
 */
export const bakeField = (field: TerrainField, settings: TerrainSettings) =>
  effectiveField(field, settings.layers);

/** The geometry a bake writes, for the settings' detail and layers. */
export function chunkGeometry(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
  baked: TerrainField = bakeField(field, settings),
  /** Shared by the parcels of one bake of an unchanged field (see `GeometryCache`). */
  cache?: GeometryCache,
): ChunkGeometry {
  return buildChunkGeometry(
    baked,
    parcel,
    {
      detail: settings.meshDetail,
      layerEdges: settings.layers.map(layer => layer.edge),
      holeWall: settings.holeWall,
      projection: settings.cliffProjection,
      breakUp: settings.breakUpRepeats,
      variation: settings.variation,
    },
    cache,
  );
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
  baked: TerrainField = bakeField(field, settings),
  /** Nodes a preview adds (the analysis view); a save adds none. */
  extra: GlbNode[] = [],
  cache?: GeometryCache,
): BakedChunk {
  const geometry = chunkGeometry(field, parcel, settings, baked, cache);
  const nodes = (): GlbNode[] => [
    {
      name: 'terrain',
      mesh: geometry.ground,
      parts: geometry.parts.map(part => ({
        indices: part.indices,
        material: partMaterial(settings, part.layer),
      })),
    },
    { name: 'terrain_collider', mesh: geometry.collider },
    ...extra,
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
