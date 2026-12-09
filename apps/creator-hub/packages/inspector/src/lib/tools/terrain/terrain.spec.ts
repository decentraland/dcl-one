import { describe, expect, it } from 'vitest';
import { WebIO } from '@gltf-transform/core';

import {
  CELL_HAND,
  TerrainField,
  cellsPerParcel,
  LEGACY_CELL_SIZE,
  sceneHeightLimit,
} from './field';
import { applyBrush, applyPaint, fillHeight } from './brush';
import { raycastTerrain } from './ray';
import { VISIBLE_LIFT, buildChunkGeometry, chunkOrigin } from './mesh';
import type { ChunkMesh } from './mesh';
import { contentHash, toGltfSpace } from './glb';
import { bakeChunk, chunkGeometry, chunkPreviewMesh } from './bake';
import type { TerrainSettings } from './codec';
import {
  DEFAULT_SETTINGS as NEW_TERRAIN_SETTINGS,
  parcelFileBytes,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
  parcelOfChunkPath,
  chunkPath,
  quantizeParcels,
} from './codec';

/** These tests use the 0.5 m grid a terrain made before 0.25 m had. */
const CELLS_PER_PARCEL = cellsPerParcel(LEGACY_CELL_SIZE);
const PARCEL_FILE_BYTES = parcelFileBytes(CELLS_PER_PARCEL + 1);

/** A version 3 parcel file without tint or grass, as version 1 or 2 wrote it. */
function legacyParcel(bytes: Uint8Array, version: 1 | 2): Uint8Array {
  const legacy = new Uint8Array(bytes.length - 4);
  legacy.set(bytes.subarray(0, 16));
  legacy.set(bytes.subarray(20), 16);
  new DataView(legacy.buffer).setUint16(4, version, true);
  const side = new DataView(legacy.buffer).getUint16(6, true);
  // Before version 3 a cell byte held only its layer.
  for (let at = 16 + side * side * 2; at < legacy.length; at++) legacy[at] &= 0b111;
  return legacy;
}
const DEFAULT_SETTINGS: TerrainSettings = { ...NEW_TERRAIN_SETTINGS, cellSize: LEGACY_CELL_SIZE };
const EXACT: TerrainSettings = { ...DEFAULT_SETTINGS, meshDetail: 'exact' };
const HARD_EDGES: TerrainSettings = {
  ...EXACT,
  layers: DEFAULT_SETTINGS.layers.map(layer => ({ ...layer, edge: 0 })),
};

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

const geometry = (field: TerrainField, parcel = twoByTwo.parcels[0], settings = DEFAULT_SETTINGS) =>
  buildChunkGeometry(field, parcel, {
    detail: settings.meshDetail,
    layerEdges: settings.layers.map(layer => layer.edge),
  });

/** Each vertex of a mesh as "x,z" in scene space, with its height and normal. */
function vertexMap(mesh: ChunkMesh, origin: { x: number; z: number }) {
  const map = new Map<string, number[]>();
  for (let v = 0; v < mesh.positions.length / 3; v++) {
    const x = Math.round((mesh.positions[v * 3] + origin.x) * 1000);
    const z = Math.round((mesh.positions[v * 3 + 2] + origin.z) * 1000);
    map.set(`${x},${z}`, [mesh.positions[v * 3 + 1], ...mesh.normals.slice(v * 3, v * 3 + 3)]);
  }
  return map;
}

/** Ground area under a mesh's triangles, seen from above. */
function planArea(mesh: ChunkMesh): number {
  const p = mesh.positions;
  let area = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t] * 3, mesh.indices[t + 1] * 3, mesh.indices[t + 2] * 3];
    area +=
      Math.abs((p[b] - p[a]) * (p[c + 2] - p[a + 2]) - (p[b + 2] - p[a + 2]) * (p[c] - p[a])) / 2;
  }
  return area;
}

describe('chunk meshes', () => {
  it('keeps every cell at full detail and simplifies flat ground to two triangles', () => {
    const field = new TerrainField(twoByTwo);
    expect(geometry(field, twoByTwo.parcels[0], EXACT).ground.indices.length / 3).toBe(2048);
    const flat = geometry(field);
    expect(flat.ground.indices.length / 3).toBe(2);
    expect(flat.collider.indices.length / 3).toBe(2);
  });

  it('stays within the detail tolerance of the heights', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, radius: 6 }, { x: 8, z: 8 }, 1);
    const mesh = geometry(field).ground;
    expect(mesh.indices.length / 3).toBeLessThan(2048);
    // Sample the mesh at cell centres by barycentric lookup and compare with the field.
    const p = mesh.positions;
    let worst = 0;
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const [a, b, c] = [mesh.indices[t] * 3, mesh.indices[t + 1] * 3, mesh.indices[t + 2] * 3];
      const x = (p[a] + p[b] + p[c]) / 3;
      const z = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
      const y = (p[a + 1] + p[b + 1] + p[c + 1]) / 3 - VISIBLE_LIFT;
      worst = Math.max(worst, Math.abs(y - field.sample(x, z)));
    }
    expect(worst).toBeLessThan(0.1);
  });

  it('meets its neighbour with the same vertices, heights and normals on the shared side', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 16, z: 8 }, 0.7);
    applyBrush(field, { ...raise, radius: 2 }, { x: 13, z: 3 }, 0.4);
    const west = { x: 10, y: 20 };
    const east = { x: 11, y: 20 };
    const side = (parcel: typeof west) => {
      const map = vertexMap(geometry(field, parcel).ground, chunkOrigin(field, parcel));
      return new Map([...map].filter(([key]) => key.startsWith('16000,')));
    };
    const a = side(west);
    const b = side(east);
    expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
    for (const [key, value] of a) expect(b.get(key)).toEqual(value);
  });

  it('mirrors x into glTF space with every triangle facing up', () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    applyPaint(field, { x: 8, z: 8 }, 3, 1);
    const mesh = toGltfSpace(geometry(field).ground);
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

  it('darkens hollows a little and leaves flat ground as it is', () => {
    const field = new TerrainField(twoByTwo);
    const flat = geometry(field, twoByTwo.parcels[0], EXACT).ground.colors!;
    expect(Math.min(...flat.filter((_, i) => i % 4 !== 3))).toBe(1);
    field.heights.fill(2);
    field.heights[field.index(16, 16)] = 0;
    const hollow = geometry(field, twoByTwo.parcels[0], EXACT).ground.colors!;
    const shades = hollow.filter((_, i) => i % 4 === 0);
    expect(Math.min(...shades)).toBeGreaterThanOrEqual(0.85);
    expect(Math.min(...shades)).toBeLessThan(1);
  });
});

describe('paint borders', () => {
  const painted = () => {
    const field = new TerrainField(twoByTwo);
    applyPaint(field, { x: 8, z: 8 }, 3, 1);
    return field;
  };

  it('follows the cells exactly when no layer has an edge width', () => {
    const { parts } = geometry(painted(), twoByTwo.parcels[0], HARD_EDGES);
    const cells = painted().paint.filter(layer => layer === 1).length;
    const dirt = parts.find(part => part.layer === 1)!;
    // Two triangles per cell of the 0.5 m grid in the one parcel the patch is in.
    expect(dirt.indices.length / 3).toBe(cells * 2);
  });

  it('wanders off the cell lines and still covers the whole parcel once', () => {
    const field = painted();
    const hard = geometry(field, twoByTwo.parcels[0], HARD_EDGES);
    const soft = geometry(field, twoByTwo.parcels[0], EXACT);
    expect(planArea(soft.ground)).toBeCloseTo(256, 3);
    const dirtArea = (g: typeof soft) =>
      planArea({ ...g.ground, indices: g.parts.find(part => part.layer === 1)!.indices });
    expect(dirtArea(soft)).not.toBeCloseTo(dirtArea(hard), 1);
    // Off the cell grid: some vertices sit between grid points.
    const offGrid = [...soft.ground.positions].filter(
      (value, i) => i % 3 !== 1 && Math.abs(value * 2 - Math.round(value * 2)) > 1e-4,
    );
    expect(offGrid.length).toBeGreaterThan(0);
  });

  it('cuts the same border on both sides of a parcel line', () => {
    const field = new TerrainField(twoByTwo);
    applyPaint(field, { x: 16, z: 8 }, 3, 1);
    const at = (parcel: { x: number; y: number }) =>
      new Set(
        [...vertexMap(geometry(field, parcel).ground, chunkOrigin(field, parcel)).keys()].filter(
          key => key.startsWith('16000,'),
        ),
      );
    expect([...at({ x: 10, y: 20 })].sort()).toEqual([...at({ x: 11, y: 20 })].sort());
  });
});

describe('baked chunk', () => {
  it('is a valid GLB with a visible node and a collider node, named after its content', async () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, raise, { x: 8, z: 8 }, 1);
    const chunk = bakeChunk(field, twoByTwo.parcels[0], EXACT);
    expect(chunk.path).toBe(chunkPath(twoByTwo.parcels[0], contentHash(chunk.bytes)));
    expect(chunk.triangles).toBe(2048);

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

  it('writes lit vertex colours and texture coordinates on the ground only', async () => {
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, radius: 6 }, { x: 8, z: 8 }, 1);
    const { document } = await readChunk(
      bakeChunk(field, twoByTwo.parcels[0], DEFAULT_SETTINGS).bytes,
    );
    const [visible, collider] = document.getRoot().listMeshes();
    const primitive = visible.listPrimitives()[0];
    expect(primitive.getAttribute('COLOR_0')!.getCount()).toBe(
      primitive.getAttribute('POSITION')!.getCount(),
    );
    expect(primitive.getAttribute('TEXCOORD_0')).not.toBeNull();
    expect(primitive.getMaterial()!.getRoughnessFactor()).toBe(1);
    expect(collider.listPrimitives()[0].getAttribute('COLOR_0')).toBeNull();
  });

  it('draws the live preview with the UVs, colours and materials of the baked chunk', async () => {
    const settings: TerrainSettings = {
      ...DEFAULT_SETTINGS,
      layers: DEFAULT_SETTINGS.layers.map((layer, i) =>
        i === 1 ? { ...layer, color: [0.55, 0.5, 0.45], roughness: 0.3 } : layer,
      ),
    };
    const field = new TerrainField(twoByTwo);
    applyBrush(field, { ...raise, radius: 6 }, { x: 8, z: 8 }, 1);
    applyPaint(field, { x: 8, z: 8 }, 3, 1);
    const parcel = twoByTwo.parcels[0];
    const geometry = chunkGeometry(field, parcel, settings);
    const urls = settings.layers.map((_, i) => `blob:layer-${i}`);
    const preview = chunkPreviewMesh(
      geometry.ground,
      geometry.parts,
      settings,
      chunkOrigin(field, parcel),
      urls,
    );

    const { document } = await readChunk(bakeChunk(field, parcel, settings).bytes);
    const primitives = document.getRoot().listMeshes()[0].listPrimitives();
    expect(primitives.length).toBe(preview.parts!.length);
    expect(preview.parts!.some(part => part.color?.[0] === 0.55)).toBe(true);
    const uvs = primitives[0].getAttribute('TEXCOORD_0')!.getArray()!;
    expect(Array.from(preview.uvs!)).toEqual(Array.from(uvs));
    const colors = primitives[0].getAttribute('COLOR_0')!.getArray()!;
    expect(preview.colors!.length).toBe(colors.length);
    preview.colors!.forEach((c, i) =>
      expect(Math.abs(c - colors[i] / 255)).toBeLessThan(0.5 / 255),
    );
    expect(preview.color).toEqual([1, 1, 1, 1]);
    expect(preview.shading).toBe('lit');
    primitives.forEach((primitive, i) => {
      const part = preview.parts![i];
      const material = primitive.getMaterial()!;
      expect(part.color).toEqual(material.getBaseColorFactor());
      expect(part.roughness).toBe(material.getRoughnessFactor());
      expect(!!part.doubleSided).toBe(material.getDoubleSided());
      expect(!!part.texturePath).toBe(material.getBaseColorTexture() !== null);
      expect(part.indices.length).toBe(primitive.getIndices()!.getCount());
    });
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
    const unpainted = bakeChunk(field, first, EXACT);
    const neighbour = bakeChunk(field, second, EXACT);
    applyPaint(field, { x: 2, z: 2 }, 0.5, 1);
    const painted = bakeChunk(field, first, HARD_EDGES);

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
      // Only paint changed: as many vertices (regrouped by layer), marked apart.
      expect(b[mesh].positions.length).toBe(a[mesh].positions.length);
      expect(b[mesh].normals).not.toEqual(a[mesh].normals);
      // Identical flat parcels are marked apart too.
      expect(c[mesh].normals).not.toEqual(a[mesh].normals);
    }
    // The mark is too small to see.
    a[0].normals.forEach((n, i) => expect(n).toBeCloseTo(i % 3 === 1 ? 1 : 0, 1));
    expect(bakeChunk(field, first, HARD_EDGES).path).toBe(painted.path);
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
      bakeChunk(field, twoByTwo.parcels[0], HARD_EDGES).bytes,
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

    // An older file's unknown layer shows as the first.
    const legacy = legacyParcel(bytes, 2);
    legacy[legacy.length - 1] = 9;
    decodeParcelInto(back, twoByTwo.parcels[0], legacy);
    expect(back.paint[back.cellIndex(CELLS_PER_PARCEL - 1, CELLS_PER_PARCEL - 1)]).toBe(0);
  });

  it('only accepts layer textures inside the terrain texture folder', () => {
    const layers = (texture: string) =>
      decodeSettings(
        encodeSettings({
          ...DEFAULT_SETTINGS,
          layers: [{ id: 'x', name: 'X', texture, edge: 0.5 }],
        }),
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
    expect(decodeSettings(new TextEncoder().encode('not json'))).toEqual(NEW_TERRAIN_SETTINGS);
    expect(decodeSettings(null)).toEqual(NEW_TERRAIN_SETTINGS);
  });

  it('reads a version 1 terrain as the 0.5 m grid with hard paint borders', () => {
    const v1 = { version: 1, edges: { lock: true, falloff: 2 }, color: [0.3, 0.4, 0.2, 1] };
    const settings = decodeSettings(new TextEncoder().encode(JSON.stringify(v1)));
    expect(settings.cellSize).toBe(0.5);
    expect(settings.layers.every(layer => layer.edge === 0)).toBe(true);
    expect(settings.meshDetail).toBe('balanced');
  });

  it('reads a version 1 parcel file, and resamples a file onto a finer grid', () => {
    const coarse = new TerrainField(twoByTwo);
    applyBrush(coarse, raise, { x: 8, z: 8 }, 0.8);
    applyPaint(coarse, { x: 4, z: 4 }, 1, 2);
    const parcel = twoByTwo.parcels[0];
    const bytes = legacyParcel(encodeParcel(coarse, parcel), 1);
    const same = new TerrainField(twoByTwo);
    decodeParcelInto(same, parcel, bytes);
    expect(same.sample(8, 8)).toBeCloseTo(coarse.sample(8, 8), 2);

    const fine = new TerrainField(twoByTwo, undefined, 0.25);
    decodeParcelInto(fine, parcel, bytes);
    expect(fine.sample(8, 8)).toBeCloseTo(coarse.sample(8, 8), 1);
    expect(fine.sample(7.3, 9.1)).toBeCloseTo(coarse.sample(7.3, 9.1), 1);
    expect(fine.paintAt(4.1, 4.1)).toBe(2);
    expect(encodeParcel(fine, parcel).byteLength).toBe(parcelFileBytes(65));
    // Painted cells of an older file count as painted by hand; unpainted ones don't.
    expect(fine.hasFlagAt(4.1, 4.1, CELL_HAND)).toBe(true);
    expect(fine.hasFlagAt(12.1, 12.1, CELL_HAND)).toBe(false);
  });

  it('recognises baked chunk paths, negative coordinates included', () => {
    expect(parcelOfChunkPath('assets/terrain/chunks/-3_12.0a1b2c3d.glb')).toEqual({ x: -3, y: 12 });
    expect(parcelOfChunkPath('assets/terrain/chunks/notes.glb')).toBeNull();
    expect(parcelOfChunkPath('assets/models/-3_12.0a1b2c3d.glb')).toBeNull();
  });
});
