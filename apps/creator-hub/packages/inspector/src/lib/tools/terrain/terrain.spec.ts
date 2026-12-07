import { describe, expect, it } from 'vitest';
import { WebIO } from '@gltf-transform/core';

import { TerrainField, CELLS_PER_PARCEL, sceneHeightLimit } from './field';
import { applyBrush, fillHeight } from './brush';
import { raycastTerrain } from './ray';
import { buildChunkMesh, triangleCount, COLLIDER_STRIDE } from './mesh';
import { contentHash, toGltfSpace } from './glb';
import { bakeChunk } from './bake';
import {
  DEFAULT_SETTINGS,
  PARCEL_FILE_BYTES,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
  parcelOfChunkPath,
  chunkPath,
} from './codec';

const twoByTwo = {
  base: { x: 10, y: 20 },
  parcels: [
    { x: 10, y: 20 },
    { x: 11, y: 20 },
    { x: 10, y: 21 },
    { x: 11, y: 21 },
  ],
};

const raise = { kind: 'raise' as const, radius: 4, strength: 1 };

describe('TerrainField', () => {
  it('spans the bounding box of the parcels with one shared vertex row between them', () => {
    const field = new TerrainField(twoByTwo);
    expect(field.columns).toBe(2 * CELLS_PER_PARCEL + 1);
    expect(field.rows).toBe(2 * CELLS_PER_PARCEL + 1);
    expect(field.maxHeight).toBeCloseTo(sceneHeightLimit(4));
  });

  it('locks only the outer border, not the borders between its own parcels', () => {
    const field = new TerrainField(twoByTwo, { lock: true, falloff: 2 });
    expect(field.edgeWeights[field.index(0, 10)]).toBe(0);
    expect(field.edgeWeights[field.index(CELLS_PER_PARCEL, CELLS_PER_PARCEL)]).toBe(1);
    // 1 m in with a 2 m falloff
    expect(field.edgeWeights[field.index(2, 32)]).toBeCloseTo(0.5);
  });

  it('treats the parcels of an L-shaped scene missing a corner as outside', () => {
    const field = new TerrainField({ base: twoByTwo.base, parcels: twoByTwo.parcels.slice(0, 3) });
    // Centre of the missing north-east parcel
    expect(field.edgeWeights[field.index(48, 48)]).toBe(0);
    expect(field.containsPoint(24, 24)).toBe(false);
    expect(field.containsPoint(8, 24)).toBe(true);
  });

  it('frees every vertex of the scene when the edge lock is off', () => {
    const field = new TerrainField(twoByTwo, { lock: false, falloff: 2 });
    expect(field.edgeWeights[field.index(0, 0)]).toBe(1);
  });
});

describe('applyBrush', () => {
  it('raises the centre most, leaves the locked border at 0 and reports touched parcels', () => {
    const field = new TerrainField(twoByTwo);
    const changed = applyBrush(field, raise, { x: 16, z: 16 }, 0.5);
    expect(field.sample(16, 16)).toBeCloseTo(2);
    expect(field.sample(14, 16)).toBeLessThan(field.sample(16, 16));
    expect(changed).toHaveLength(4);

    const edge = new TerrainField(twoByTwo);
    applyBrush(edge, raise, { x: 0, z: 16 }, 1);
    expect(edge.heightAt(0, 32)).toBe(0);
  });

  it('never goes below 0 or above the height limit', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, kind: 'lower' }, { x: 16, z: 16 }, 1);
    expect(field.sample(16, 16)).toBe(0);
    for (let i = 0; i < 100; i++) applyBrush(field, raise, { x: 16, z: 16 }, 1);
    expect(field.sample(16, 16)).toBeCloseTo(field.maxHeight);
  });

  it('smooths a spike toward its neighbours and flattens toward the target', () => {
    const field = new TerrainField(twoByTwo);
    field.heights[field.index(32, 32)] = 10;
    applyBrush(field, { kind: 'smooth', radius: 2, strength: 1 }, { x: 16, z: 16 }, 1);
    expect(field.heightAt(32, 32)).toBeLessThan(10);
    expect(field.heightAt(33, 32)).toBeGreaterThan(0);

    fillHeight(field, 5);
    applyBrush(field, { kind: 'flatten', radius: 3, strength: 1, target: 1 }, { x: 16, z: 16 }, 1);
    expect(field.sample(16, 16)).toBeCloseTo(1);
  });

  it('fills to a height eased to 0 at the locked edge', () => {
    const field = new TerrainField(twoByTwo);
    fillHeight(field, 3);
    expect(field.sample(16, 16)).toBeCloseTo(3);
    expect(field.heightAt(0, 0)).toBe(0);
  });
});

describe('raycastTerrain', () => {
  it('hits the flat ground straight below and a raised hill before the ground', () => {
    const field = new TerrainField(twoByTwo);
    const down = { origin: { x: 8, y: 50, z: 8 }, direction: { x: 0, y: -1, z: 0 } };
    expect(raycastTerrain(field, down)).toMatchObject({ x: 8, z: 8, y: 0 });

    fillHeight(field, 4);
    const slanted = { origin: { x: -10, y: 20, z: 16 }, direction: { x: 1, y: -0.5, z: 0 } };
    const hit = raycastTerrain(field, slanted)!;
    expect(hit.y).toBeCloseTo(field.sample(hit.x, hit.z), 2);
    expect(hit.x).toBeLessThan(40);
  });

  it('misses outside the scene and when pointing at the sky', () => {
    const field = new TerrainField(twoByTwo);
    expect(
      raycastTerrain(field, { origin: { x: 8, y: 5, z: 8 }, direction: { x: 0, y: 1, z: 0 } }),
    ).toBeNull();
    expect(
      raycastTerrain(field, { origin: { x: 100, y: 5, z: 8 }, direction: { x: 0, y: -1, z: 0 } }),
    ).toBeNull();
  });
});

describe('chunk meshes', () => {
  it('has 2,048 visible and 512 collider triangles per parcel', () => {
    const field = new TerrainField(twoByTwo);
    expect(triangleCount(buildChunkMesh(field, twoByTwo.parcels[0]))).toBe(2048);
    expect(triangleCount(buildChunkMesh(field, twoByTwo.parcels[0], COLLIDER_STRIDE))).toBe(512);
  });

  it('gives the edge two neighbouring chunks share the same heights and normals', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 16, z: 8 }, 0.7);
    const west = buildChunkMesh(field, { x: 10, y: 20 });
    const east = buildChunkMesh(field, { x: 11, y: 20 });
    const side = CELLS_PER_PARCEL + 1;
    for (let j = 0; j < side; j++) {
      const w = (j * side + CELLS_PER_PARCEL) * 3;
      const e = j * side * 3;
      expect(west.positions[w + 1]).toBe(east.positions[e + 1]);
      expect([...west.normals.slice(w, w + 3)]).toEqual([...east.normals.slice(e, e + 3)]);
    }
  });

  it('mirrors x into glTF space with every triangle facing up', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    const mesh = toGltfSpace(buildChunkMesh(field, twoByTwo.parcels[0]));
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const [a, b, c] = [mesh.indices[t] * 3, mesh.indices[t + 1] * 3, mesh.indices[t + 2] * 3];
      const ab = [
        mesh.positions[b] - mesh.positions[a],
        mesh.positions[b + 2] - mesh.positions[a + 2],
      ];
      const ac = [
        mesh.positions[c] - mesh.positions[a],
        mesh.positions[c + 2] - mesh.positions[a + 2],
      ];
      expect(ab[1] * ac[0] - ab[0] * ac[1]).toBeGreaterThan(0);
    }
    expect(Math.max(...mesh.positions.filter((_, i) => i % 3 === 0))).toBeLessThanOrEqual(0);
  });
});

describe('baked chunk', () => {
  it('is a valid GLB with a visible node and a collider node, named after its content', async () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    const chunk = bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS);
    expect(chunk.path).toBe(chunkPath(twoByTwo.parcels[0], contentHash(chunk.bytes)));

    const document = await new WebIO().readBinary(chunk.bytes);
    const nodes = document
      .getRoot()
      .listNodes()
      .map(n => n.getName());
    expect(nodes).toEqual(['terrain', 'terrain_collider']);
    const visible = document.getRoot().listMeshes()[0].listPrimitives()[0];
    expect(visible.getMaterial()?.getName()).toBe('terrain_ground');
    expect(visible.getIndices()!.getCount()).toBe(2048 * 3);
    const max = visible.getAttribute('POSITION')!.getMax([]);
    expect(max[1]).toBeCloseTo(field.sample(8, 8), 1);
    expect(document.getRoot().listMeshes()[1].listPrimitives()[0].getMaterial()).toBeNull();
  });

  it('changes its name when the terrain changes and keeps it otherwise', () => {
    const field = new TerrainField(twoByTwo);
    const first = bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path;
    expect(bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path).toBe(first);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    expect(bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path).not.toBe(first);
  });
});

describe('codec', () => {
  it('round-trips a parcel to 1 cm', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 20, z: 20 }, 0.8);
    const parcel = { x: 11, y: 21 };
    const bytes = encodeParcel(field, parcel);
    expect(bytes.byteLength).toBe(PARCEL_FILE_BYTES);

    const loaded = new TerrainField(twoByTwo);
    decodeParcelInto(loaded, parcel, bytes);
    const { col, row } = field.parcelOrigin(parcel);
    for (let j = 0; j <= CELLS_PER_PARCEL; j++) {
      for (let i = 0; i <= CELLS_PER_PARCEL; i++) {
        expect(
          Math.abs(loaded.heightAt(col + i, row + j) - field.heightAt(col + i, row + j)),
        ).toBeLessThanOrEqual(0.005);
      }
    }
  });

  it('refuses files that are not terrain parcels', () => {
    const field = new TerrainField(twoByTwo);
    expect(() =>
      decodeParcelInto(field, twoByTwo.parcels[0], new Uint8Array(PARCEL_FILE_BYTES)),
    ).toThrow('Not a terrain parcel file');
    expect(() => decodeParcelInto(field, twoByTwo.parcels[0], new Uint8Array(4))).toThrow(
      'truncated',
    );
  });

  it('reads settings back and falls back to defaults on bad input', () => {
    const settings = { ...DEFAULT_SETTINGS, edges: { lock: false, falloff: 5 } };
    expect(decodeSettings(encodeSettings(settings))).toEqual(settings);
    expect(decodeSettings(new TextEncoder().encode('not json'))).toEqual(DEFAULT_SETTINGS);
    expect(decodeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('recognises baked chunk paths, negative coordinates included', () => {
    expect(parcelOfChunkPath('assets/terrain/chunks/-3_12.0a1b2c3d.glb')).toEqual({ x: -3, y: 12 });
    expect(parcelOfChunkPath('assets/terrain/chunks/notes.glb')).toBeNull();
    expect(parcelOfChunkPath('assets/models/-3_12.0a1b2c3d.glb')).toBeNull();
  });
});
