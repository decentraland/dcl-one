import type { Coords, TerrainField } from './field';
import { CELL_SIZE, CELLS_PER_PARCEL, MAX_PAINT_LAYERS, PARCEL_SIZE } from './field';
import { TEXTURE_TILE_METRES } from './layers';

/**
 * Geometry in a chunk's local space: scene axes (x east, y up, z north), origin at the
 * parcel's south-west corner, where the chunk entity's Transform sits.
 */
export type ChunkMesh = {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Per vertex, 0..1: how much to darken the ground there (see `shadeAt`). */
  shade?: Float32Array;
};

/** Direction toward the light the baked shade assumes: from the north-west, about 50° up. */
const SUN = (() => {
  const length = Math.hypot(-1, 1.7, 1);
  return { x: -1 / length, y: 1.7 / length, z: 1 / length };
})();
/** Shade of flat ground, leaving room to brighten slopes that face the light. */
const FLAT_SHADE = 0.9;
/** How much of the shade follows the light; the rest is constant, so no slope goes black. */
const LIGHT_SHARE = 0.6;
/** Darkening per unit of curvature (1/m) in hollows. */
const HOLLOW_DARKENING = 0.3;
const MIN_SHADE = 0.3;

/** One vertex in two along each axis: a 1 m collider grid under the 0.5 m visible one. */
export const COLLIDER_STRIDE = 2;

/**
 * How far the visible ground sits above its heights. Ground flat at 0 would lie on a
 * viewport's own floor and flicker between the two; the collider stays at the heights.
 */
export const VISIBLE_LIFT = 0.03;

/** Scene position of a parcel's south-west corner, where its chunk entity sits. */
export function chunkOrigin(field: TerrainField, parcel: Coords): { x: number; z: number } {
  return {
    x: (parcel.x - field.layout.base.x) * PARCEL_SIZE,
    z: (parcel.y - field.layout.base.y) * PARCEL_SIZE,
  };
}

/**
 * A parcel's mesh at one vertex in `stride`, raised by `lift` metres. Normals come from
 * the whole field, so a vertex on a parcel edge gets the same normal in both chunks and
 * no seam shows.
 */
export function buildChunkMesh(
  field: TerrainField,
  parcel: Coords,
  stride = 1,
  lift = 0,
): ChunkMesh {
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const cells = CELLS_PER_PARCEL / stride;
  const side = cells + 1;
  const positions = new Float32Array(side * side * 3);
  const normals = new Float32Array(side * side * 3);
  const shade = new Float32Array(side * side);

  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const col = col0 + i * stride;
      const row = row0 + j * stride;
      const v = (j * side + i) * 3;
      positions[v] = i * stride * CELL_SIZE;
      positions[v + 1] = field.heightAt(col, row) + lift;
      positions[v + 2] = j * stride * CELL_SIZE;
      const n = normalAt(field, col, row);
      normals[v] = n.x;
      normals[v + 1] = n.y;
      normals[v + 2] = n.z;
      shade[j * side + i] = shadeAt(field, col, row, n);
    }
  }

  const indices = new Uint32Array(cells * cells * 6);
  let k = 0;
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const a = j * side + i;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      indices[k++] = a;
      indices[k++] = c;
      indices[k++] = b;
      indices[k++] = b;
      indices[k++] = c;
      indices[k++] = d;
    }
  }
  return { positions, normals, indices, shade };
}

/**
 * Shade baked into the ground's vertex colours, so slopes and hollows read the same in
 * every viewport and client, whatever its lights: darker on slopes facing away from a
 * fixed sun, a little lighter on those facing it, and darker in hollows.
 */
function shadeAt(
  field: TerrainField,
  col: number,
  row: number,
  n: { x: number; y: number; z: number },
) {
  const lit = Math.max(0, n.x * SUN.x + n.y * SUN.y + n.z * SUN.z) / SUN.y; // 1 on flat ground
  const h = field.heightAt(col, row);
  const around =
    field.heightAt(Math.max(0, col - 1), row) +
    field.heightAt(Math.min(field.columns - 1, col + 1), row) +
    field.heightAt(col, Math.max(0, row - 1)) +
    field.heightAt(col, Math.min(field.rows - 1, row + 1));
  const curvature = (around - 4 * h) / (CELL_SIZE * CELL_SIZE);
  const hollow = Math.min(1, Math.max(0.7, 1 - HOLLOW_DARKENING * curvature));
  const shade = FLAT_SHADE * (1 - LIGHT_SHARE + LIGHT_SHARE * lit) * hollow;
  return Math.min(1, Math.max(MIN_SHADE, shade));
}

function normalAt(field: TerrainField, col: number, row: number) {
  const left = field.heightAt(Math.max(0, col - 1), row);
  const right = field.heightAt(Math.min(field.columns - 1, col + 1), row);
  const down = field.heightAt(col, Math.max(0, row - 1));
  const up = field.heightAt(col, Math.min(field.rows - 1, row + 1));
  const spanX = (Math.min(field.columns - 1, col + 1) - Math.max(0, col - 1)) * CELL_SIZE;
  const spanZ = (Math.min(field.rows - 1, row + 1) - Math.max(0, row - 1)) * CELL_SIZE;
  const x = -(right - left) / spanX;
  const z = -(up - down) / spanZ;
  const length = Math.hypot(x, 1, z);
  return { x: x / length, y: 1 / length, z: z / length };
}

export function triangleCount(mesh: ChunkMesh): number {
  return mesh.indices.length / 3;
}

/**
 * Texture coordinates for a parcel's visible mesh, in tiles. A parcel is a whole number of
 * tiles wide, so the chunk's own corner can be the origin and textures still run on
 * seamlessly into the next chunk.
 */
export function chunkUvs(): Float32Array {
  const side = CELLS_PER_PARCEL + 1;
  const uvs = new Float32Array(side * side * 2);
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      uvs[(j * side + i) * 2] = (i * CELL_SIZE) / TEXTURE_TILE_METRES;
      uvs[(j * side + i) * 2 + 1] = (j * CELL_SIZE) / TEXTURE_TILE_METRES;
    }
  }
  return uvs;
}

/**
 * A full-resolution chunk mesh's triangles grouped by the paint layer of their cell,
 * in layer order, leaving out layers the parcel doesn't use. Paint naming a layer past
 * `layerCount` counts as the first layer.
 */
export function splitByPaint(
  field: TerrainField,
  parcel: Coords,
  mesh: ChunkMesh,
  layerCount: number,
): Array<{ layer: number; indices: Uint32Array }> {
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const counts = new Array<number>(MAX_PAINT_LAYERS).fill(0);
  const layerOf = new Uint8Array(CELLS_PER_PARCEL * CELLS_PER_PARCEL);
  for (let j = 0; j < CELLS_PER_PARCEL; j++) {
    for (let i = 0; i < CELLS_PER_PARCEL; i++) {
      const painted = field.paint[field.cellIndex(col0 + i, row0 + j)];
      const layer = painted < layerCount ? painted : 0;
      layerOf[j * CELLS_PER_PARCEL + i] = layer;
      counts[layer]++;
    }
  }
  const parts = counts.map(count => new Uint32Array(count * 6));
  const filled = new Array<number>(MAX_PAINT_LAYERS).fill(0);
  layerOf.forEach((layer, cell) => {
    parts[layer].set(mesh.indices.subarray(cell * 6, cell * 6 + 6), filled[layer]);
    filled[layer] += 6;
  });
  return parts
    .map((indices, layer) => ({ layer, indices }))
    .filter(part => part.indices.length > 0);
}
