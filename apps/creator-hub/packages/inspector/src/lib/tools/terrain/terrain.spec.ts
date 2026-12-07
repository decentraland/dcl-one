import { describe, expect, it } from 'vitest';
import { WebIO } from '@gltf-transform/core';

import { TerrainField, CELLS_PER_PARCEL, sceneHeightLimit } from './field';
import { applyBrush, applyPaint, fillHeight } from './brush';
import { raycastTerrain } from './ray';
import { buildChunkMesh, triangleCount, COLLIDER_STRIDE, VISIBLE_LIFT } from './mesh';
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
  quantizeParcels,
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

/** A baked chunk as a glTF document, with stand-in bytes for the textures it names. */
async function readChunk(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  const binStart = 20 + jsonLength;
  const bin = bytes.slice(binStart + 8, binStart + 8 + dv.getUint32(binStart, true));
  const resources: Record<string, Uint8Array> = { '@glb.bin': bin };
  for (const image of json.images ?? []) resources[image.uri] = new Uint8Array([0]);
  json.buffers[0].uri = '@glb.bin';
  return { json, document: await new WebIO().readJSON({ json, resources }) };
}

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

describe('parcels a change affects', () => {
  const keys = (parcels: { x: number; y: number }[]) => parcels.map(p => `${p.x},${p.y}`).sort();

  it('includes the neighbour whose border normal reads a vertex one cell inside', () => {
    const field = new TerrainField(twoByTwo, { lock: false, falloff: 0 });
    // One cell west of the line between the two southern parcels.
    const col = CELLS_PER_PARCEL - 1;
    expect(keys(field.parcelsAffectedBy(col, col, 10, 10))).toEqual(['10,20', '11,20']);
    expect(keys(field.parcelsAffectedBy(5, 5, 5, 5))).toEqual(['10,20']);
  });

  it('is what a stroke reports, so a stroke never leaves a neighbour stale', () => {
    const field = new TerrainField(twoByTwo, { lock: false, falloff: 0 });
    // A brush that reaches the vertex half a metre short of the line between the southern parcels.
    const changed = applyBrush(field, { ...raise, radius: 2 }, { x: 13.75, z: 8 }, 1);
    expect(keys(changed)).toEqual(['10,20', '11,20']);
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

    const { document } = await readChunk(chunk.bytes);
    const nodes = document
      .getRoot()
      .listNodes()
      .map(n => n.getName());
    expect(nodes).toEqual(['terrain', 'terrain_collider']);
    const visible = document.getRoot().listMeshes()[0].listPrimitives()[0];
    expect(visible.getMaterial()?.getName()).toBe('terrain_grass');
    expect(visible.getIndices()!.getCount()).toBe(2048 * 3);
    const max = visible.getAttribute('POSITION')!.getMax([]);
    expect(max[1]).toBeCloseTo(field.sample(8, 8), 1);
    expect(document.getRoot().listMeshes()[1].listPrimitives()[0].getMaterial()).toBeNull();
  });

  it('raises the flat visible ground off the floor and keeps the collider at the heights', async () => {
    const field = new TerrainField(twoByTwo);
    const { document } = await readChunk(
      bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).bytes,
    );
    const [visible, collider] = document.getRoot().listMeshes();
    const heights = (mesh: typeof visible) => {
      const position = mesh.listPrimitives()[0].getAttribute('POSITION')!;
      return [position.getMin([])[1], position.getMax([])[1]];
    };
    expect(VISIBLE_LIFT).toBeGreaterThan(0);
    for (const y of heights(visible)) expect(y).toBeCloseTo(VISIBLE_LIFT, 5);
    for (const y of heights(collider)) expect(y).toBeCloseTo(0, 5);
  });

  it('shades slopes facing away from the sun darker than flat ground, in COLOR_0', async () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, radius: 6 }, { x: 8, z: 8 }, 1);
    const mesh = buildChunkMesh(field, twoByTwo.parcels[0]);
    const side = CELLS_PER_PARCEL + 1;
    const at = (i: number, j: number) => mesh.shade![j * side + i];
    // The sun is in the north-west: the hill's south-east face is the dark one.
    expect(at(18, 14)).toBeLessThan(at(31, 31));
    expect(at(14, 18)).toBeGreaterThan(at(18, 14));

    const { document } = await readChunk(
      bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).bytes,
    );
    const [visible, collider] = document.getRoot().listMeshes();
    expect(visible.listPrimitives()[0].getAttribute('COLOR_0')!.getCount()).toBe(side * side);
    expect(collider.listPrimitives()[0].getAttribute('COLOR_0')).toBeNull();
  });

  it('bakes the same model before and after its heights go through a file', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, strength: 0.37 }, { x: 9.3, z: 7.1 }, 0.73);
    quantizeParcels(field, twoByTwo.parcels);
    const parcel = twoByTwo.parcels[0];
    const saved = bakeChunk(field, parcel, DEFAULT_SETTINGS);

    const reloaded = new TerrainField(twoByTwo);
    for (const p of twoByTwo.parcels) decodeParcelInto(reloaded, p, encodeParcel(field, p));
    expect(bakeChunk(reloaded, parcel, DEFAULT_SETTINGS).path).toBe(saved.path);
  });

  it('shares no vertex data with another chunk file, so Bevy shares no mesh between them', async () => {
    const field = new TerrainField(twoByTwo);
    const [first, second] = twoByTwo.parcels;
    const unpainted = bakeChunk(field, first, DEFAULT_SETTINGS);
    const neighbour = bakeChunk(field, second, DEFAULT_SETTINGS);
    applyPaint(field, { x: 2, z: 2 }, 0.5, 1);
    const painted = bakeChunk(field, first, DEFAULT_SETTINGS);

    const vertexData = async (bytes: Uint8Array) => {
      const { document } = await readChunk(bytes);
      return document
        .getRoot()
        .listMeshes()
        .map(mesh => {
          const primitive = mesh.listPrimitives()[0];
          return {
            positions: Array.from(primitive.getAttribute('POSITION')!.getArray()!),
            normals: Array.from(primitive.getAttribute('NORMAL')!.getArray()!),
          };
        });
    };
    const [a, b, c] = await Promise.all(
      [unpainted, painted, neighbour].map(x => vertexData(x.bytes)),
    );
    for (const mesh of [0, 1]) {
      // Only paint changed: the same vertices, marked apart.
      expect(b[mesh].positions).toEqual(a[mesh].positions);
      expect(b[mesh].normals).not.toEqual(a[mesh].normals);
      // Identical flat parcels are marked apart too.
      expect(c[mesh].normals).not.toEqual(a[mesh].normals);
    }
    // The mark is too small to see.
    a[0].normals.forEach((n, i) => expect(n).toBeCloseTo(i % 3 === 1 ? 1 : 0, 1));
    expect(bakeChunk(field, first, DEFAULT_SETTINGS).path).toBe(painted.path);
  });

  it('changes its name when the terrain changes and keeps it otherwise', () => {
    const field = new TerrainField(twoByTwo);
    const first = bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path;
    expect(bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path).toBe(first);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    expect(bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).path).not.toBe(first);
  });
});

describe('paint layers', () => {
  it('paints the cells under the brush, only on the scene, and reports their parcels', () => {
    const field = new TerrainField(twoByTwo);
    const changed = applyPaint(field, { x: 16, z: 16 }, 1, 2);
    expect(changed).toHaveLength(4);
    expect(field.paint[field.cellIndex(CELLS_PER_PARCEL, CELLS_PER_PARCEL)]).toBe(2);
    expect(field.paint[field.cellIndex(0, 0)]).toBe(0);
    expect(applyPaint(field, { x: 16, z: 16 }, 1, 2)).toEqual([]);
  });

  it('bakes one textured primitive per layer a parcel uses', async () => {
    const field = new TerrainField(twoByTwo);
    applyPaint(field, { x: 8, z: 8 }, 3, 1);
    const { json, document } = await readChunk(
      bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).bytes,
    );
    const [visible] = document.getRoot().listMeshes();
    const primitives = visible.listPrimitives();
    expect(primitives.map(p => p.getMaterial()?.getName())).toEqual([
      'terrain_grass',
      'terrain_dirt',
    ]);
    const triangles = primitives.reduce((n, p) => n + p.getIndices()!.getCount() / 3, 0);
    expect(triangles).toBe(2048);
    expect(primitives[1].getAttribute('TEXCOORD_0')).not.toBeNull();
    expect(json.images.map((i: { uri: string }) => i.uri)).toEqual([
      'textures/grass.jpg',
      'textures/dirt.jpg',
    ]);
    expect(json.samplers[0]).toMatchObject({ wrapS: 10497, wrapT: 10497 });
  });

  it('keeps paint through a parcel file, and reads an unknown layer as the first', () => {
    const field = new TerrainField(twoByTwo);
    applyPaint(field, { x: 4, z: 4 }, 2, 3);
    const bytes = encodeParcel(field, twoByTwo.parcels[0]);
    const back = new TerrainField(twoByTwo);
    decodeParcelInto(back, twoByTwo.parcels[0], bytes);
    expect(Array.from(back.paint)).toEqual(Array.from(field.paint));

    bytes[bytes.length - 1] = 9;
    decodeParcelInto(back, twoByTwo.parcels[0], bytes);
    expect(back.paint[back.cellIndex(CELLS_PER_PARCEL - 1, CELLS_PER_PARCEL - 1)]).toBe(0);
  });

  it('only accepts layer textures inside the terrain texture folder', () => {
    const layers = (texture: string) =>
      decodeSettings(
        encodeSettings({ ...DEFAULT_SETTINGS, layers: [{ id: 'x', name: 'X', texture }] }),
      ).layers;
    expect(layers('assets/terrain/chunks/textures/x.png')).toHaveLength(1);
    expect(layers('assets/terrain/chunks/textures/../../../main.ts')).toEqual(
      DEFAULT_SETTINGS.layers,
    );
    expect(layers('assets/other/x.png')).toEqual(DEFAULT_SETTINGS.layers);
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
