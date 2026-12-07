import type { Coords, TerrainField } from './field';
import { CELL_SIZE, CELLS_PER_PARCEL, PARCEL_SIZE } from './field';

/**
 * Geometry in a chunk's local space: scene axes (x east, y up, z north), origin at the
 * parcel's south-west corner, where the chunk entity's Transform sits.
 */
export type ChunkMesh = {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
};

/** One vertex in two along each axis: a 1 m collider grid under the 0.5 m visible one. */
export const COLLIDER_STRIDE = 2;

/** Scene position of a parcel's south-west corner, where its chunk entity sits. */
export function chunkOrigin(field: TerrainField, parcel: Coords): { x: number; z: number } {
  return {
    x: (parcel.x - field.layout.base.x) * PARCEL_SIZE,
    z: (parcel.y - field.layout.base.y) * PARCEL_SIZE,
  };
}

/**
 * A parcel's mesh at one vertex in `stride`. Normals come from the whole field, so a
 * vertex on a parcel edge gets the same normal in both chunks and no seam shows.
 */
export function buildChunkMesh(field: TerrainField, parcel: Coords, stride = 1): ChunkMesh {
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const cells = CELLS_PER_PARCEL / stride;
  const side = cells + 1;
  const positions = new Float32Array(side * side * 3);
  const normals = new Float32Array(side * side * 3);

  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const col = col0 + i * stride;
      const row = row0 + j * stride;
      const v = (j * side + i) * 3;
      positions[v] = i * stride * CELL_SIZE;
      positions[v + 1] = field.heightAt(col, row);
      positions[v + 2] = j * stride * CELL_SIZE;
      const n = normalAt(field, col, row);
      normals[v] = n.x;
      normals[v + 1] = n.y;
      normals[v + 2] = n.z;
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
  return { positions, normals, indices };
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
