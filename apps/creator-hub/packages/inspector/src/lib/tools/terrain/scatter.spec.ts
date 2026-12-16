import { describe, expect, it } from 'vitest';
import { WebIO } from '@gltf-transform/core';

import { TerrainField, LEGACY_CELL_SIZE } from './field';
import type { ScatterModel } from './codec';
import { decodeScatter, encodeScatter } from './codec';
import { writeGlb } from './glb';
import {
  bakeScatter,
  copyReach,
  dropModel,
  dropOutside,
  eraseCopies,
  fitsInScene,
  placeScatter,
  placementInScene,
  randomSource,
  readScatterSource,
  scatterDab,
} from './scatter';
import type { ScatterCopies } from './scatter';

const one = { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] };
const parcel = { x: 0, y: 0 };

const bush: ScatterModel = {
  id: 'bush',
  name: 'Bush',
  src: 'assets/models/bush.glb',
  triangles: 0,
  density: 4,
  scaleMin: 0.8,
  scaleMax: 1.2,
  turnMax: 360,
  tiltMax: 0,
  weight: 1,
  lean: false,
  water: 'dry',
};

/** A one-quad model as a GLB. */
function quadGlb() {
  return writeGlb([
    {
      name: 'quad',
      mesh: {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      },
      material: { name: 'leaf', baseColor: [0.2, 0.6, 0.2, 1], roughness: 1, metallic: 0 },
    },
  ]);
}

const source = () =>
  readScatterSource(bush.src, async path => (path === bush.src ? quadGlb() : null));

async function readBaked(bytes: Uint8Array) {
  return new WebIO().readBinary(bytes);
}

describe('scatter', () => {
  it('reads a still model and counts its triangles', async () => {
    expect((await source()).triangles).toBe(2);
  });

  it('measures how far the model reaches sideways', async () => {
    // The quad spans x 0..1 at z 0 (the GLB mirrors x, which keeps the distance).
    expect((await source()).reach).toBeCloseTo(1);
  });

  it('lets a leaning copy reach as far as any of the model, since leaning swings it out', async () => {
    const read = await source();
    expect(read.extent).toBeGreaterThanOrEqual(read.reach);
    expect(copyReach({ ...bush, lean: false }, { reach: 1, extent: 2 })).toBe(1);
    expect(copyReach({ ...bush, lean: true }, { reach: 1, extent: 2 })).toBe(2);
  });

  it('keeps each copy, scaled, inside the scene by its reach', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies: ScatterCopies = new Map();
    const random = randomSource(3);
    const reach = 1.5;
    for (let i = 0; i < 60; i++) {
      scatterDab(field, copies, { x: 1, z: 1 }, 4, 1, [{ index: 0, model: bush, reach }], random);
    }
    const list = copies.get('0,0')!;
    expect(list.length).toBeGreaterThan(0);
    for (const copy of list) {
      const margin = reach * copy.scale - 1e-6;
      expect(copy.x).toBeGreaterThanOrEqual(margin);
      expect(copy.z).toBeGreaterThanOrEqual(margin);
    }
  });

  it('drops copies whose scaled reach crosses the scene edge, and keeps unknown models', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies: ScatterCopies = new Map([
      [
        '0,0',
        [
          { model: 0, x: 0.5, z: 8, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
          { model: 0, x: 8, z: 8, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
          { model: 0, x: 15, z: 8, turn: 0, tilt: 0, tiltDir: 0, scale: 0.5 },
          { model: 1, x: 0.1, z: 0.1, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
        ],
      ],
    ]);
    const result = dropOutside(field, copies, model => (model === 0 ? 1.5 : undefined));
    expect(result.dropped).toBe(1);
    expect(result.parcels).toEqual([parcel]);
    expect(copies.get('0,0')!.map(c => c.x)).toEqual([8, 15, 0.1]);
    expect(dropOutside(field, copies, model => (model === 0 ? 0.25 : undefined)).dropped).toBe(0);
  });

  it('places no more copies a dab than its budget, and says how many', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies: ScatterCopies = new Map();
    const mix = [{ index: 0, model: bush, reach: 0 }];
    const dab = scatterDab(field, copies, { x: 8, z: 8 }, 4, 1, mix, randomSource(7), undefined, 2);
    expect(dab.placed).toBe(2);
    expect(copies.get('0,0')!.length).toBe(2);
    expect(
      scatterDab(field, copies, { x: 8, z: 8 }, 4, 1, mix, randomSource(8), undefined, 0),
    ).toHaveLength(0);
  });

  it('shrinks a copy to its smallest size where its own size would reach out of the scene', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    // A tree 10 m wide each way at full size: on one parcel only its smallest size fits.
    const tree = { ...bush, id: 'tree', scaleMin: 0.3, scaleMax: 1 };
    const copies: ScatterCopies = new Map();
    const mix = [{ index: 0, model: tree, reach: 10 }];
    for (let i = 0; i < 10; i++)
      scatterDab(field, copies, { x: 8, z: 8 }, 3, 1, mix, randomSource(i));
    const placed = copies.get('0,0') ?? [];
    expect(placed.length).toBeGreaterThan(0);
    for (const copy of placed)
      expect(fitsInScene(field, copy.x, copy.z, 10 * copy.scale)).toBe(true);
    expect(placed.some(copy => copy.scale === tree.scaleMin)).toBe(true);
  });

  it('places a sparse model on the first dab, even where half the circle is refused', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const tree = { ...bush, id: 'tree', density: 0.05 };
    const mix = [{ index: 0, model: tree, reach: 0 }];
    const everyOtherMetre = (x: number, z: number) => (Math.floor(x) + Math.floor(z)) % 2 === 0;
    for (let seed = 1; seed <= 20; seed++) {
      const copies: ScatterCopies = new Map();
      const dab = scatterDab(
        field,
        copies,
        { x: 8, z: 8 },
        4,
        1,
        mix,
        randomSource(seed),
        everyOtherMetre,
        1,
      );
      expect(dab.placed).toBe(1);
    }
  });

  it('fills under copies of another model, keeping clear of their trunks', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const tree = { model: 1, x: 8, z: 8, turn: 0, tilt: 0, tiltDir: 0, scale: 1 };
    const trees = Array.from({ length: 12 }, (_, i) => ({
      ...tree,
      x: 6 + (i % 4) * 1.3,
      z: 6 + Math.floor(i / 4) * 1.3,
    }));
    const copies: ScatterCopies = new Map([['0,0', [...trees]]]);
    const random = randomSource(5);
    for (let i = 0; i < 40; i++) {
      scatterDab(
        field,
        copies,
        { x: 8, z: 8 },
        4,
        1,
        [{ index: 0, model: bush, reach: 0.2 }],
        random,
        undefined,
        Infinity,
        model => (model === 1 ? 0.5 : 0.2),
      );
    }
    const bushes = copies.get('0,0')!.filter(c => c.model === 0);
    // Only bushes count toward the bushes' density, so the trees don't stop them.
    expect(bushes.length).toBeGreaterThan(5);
    for (const b of bushes) {
      for (const t of trees) {
        expect(Math.hypot(b.x - t.x, b.z - t.z)).toBeGreaterThanOrEqual(
          0.3 * (0.2 * b.scale + 0.5),
        );
      }
    }
  });

  it('places a live copy where its bake puts it, seen through the client mirror', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const turn = 0.7;
    const copy = { model: 0, x: 4, z: 6, turn, tilt: 0, tiltDir: 0, scale: 1.1 };
    const [placed] = placeScatter(field, parcel, 0, bush, [copy]);
    expect(placed.translation[0]).toBe(-4);
    const t = placementInScene(field, parcel, placed);
    expect(t.position.x).toBeCloseTo(4, 5);
    expect(t.position.z).toBeCloseTo(6, 5);
    expect(t.position.y).toBeCloseTo(placed.translation[1], 5);
    expect(t.scale).toEqual({ x: 1.1, y: 1.1, z: 1.1 });
    // The bake turns by -turn in glTF space; the client mirror makes it +turn in the scene.
    expect(t.rotation.y).toBeCloseTo(Math.sin(turn / 2), 5);
    expect(t.rotation.w).toBeCloseTo(Math.cos(turn / 2), 5);
  });

  it('fills a dab to the model density, never closer than its spacing', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies: ScatterCopies = new Map();
    const random = randomSource(7);
    for (let i = 0; i < 40; i++)
      scatterDab(
        field,
        copies,
        { x: 8, z: 8 },
        4,
        1,
        [{ index: 0, model: bush, reach: 0 }],
        random,
      );
    const list = copies.get('0,0')!;
    // 4 per 10 m² over ~50 m², at most; the spacing keeps it under that.
    expect(list.length).toBeGreaterThan(5);
    expect(list.length).toBeLessThanOrEqual(21);
    for (const a of list) {
      expect(Math.hypot(a.x - 8, a.z - 8)).toBeLessThanOrEqual(4 + 1e-6);
      expect(a.scale).toBeGreaterThanOrEqual(0.8);
      expect(a.scale).toBeLessThanOrEqual(1.2);
      for (const b of list) {
        if (a !== b) expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThan(0.9);
      }
    }
  });

  it('erases inside the circle only, and renumbers when a model is removed', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies: ScatterCopies = new Map([
      [
        '0,0',
        [
          { model: 0, x: 2, z: 2, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
          { model: 1, x: 2.5, z: 2, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
          { model: 0, x: 12, z: 12, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
        ],
      ],
    ]);
    eraseCopies(field, copies, { x: 2, z: 2 }, 1, new Set([0]));
    expect(copies.get('0,0')!.map(c => c.x)).toEqual([2.5, 12]);
    dropModel(copies, 0);
    expect(copies.get('0,0')).toEqual([
      { model: 0, x: 2.5, z: 2, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
    ]);
  });

  it('bakes one file per model with the mesh stored once and a node per copy', async () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies = [
      { model: 0, x: 4, z: 4, turn: 1, tilt: 0, tiltDir: 0, scale: 1 },
      { model: 0, x: 10, z: 6, turn: 2, tilt: 0, tiltDir: 0, scale: 1.1 },
      { model: 1, x: 3, z: 3, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
    ];
    const baked = (await bakeScatter(field, parcel, 0, bush, await source(), copies))!;
    expect(baked.path).toMatch(/^assets\/terrain\/chunks\/scatter\/0_0-bush\.[0-9a-f]{8}\.glb$/);
    expect(baked.triangles).toBe(4);
    const document = await readBaked(baked.bytes);
    expect(document.getRoot().listMeshes()).toHaveLength(1);
    const holders = document.getRoot().getDefaultScene()!.listChildren();
    expect(holders.map(h => h.getName())).toEqual(['copy_0', 'copy_1']);
    // x goes out mirrored, as for every model a client loads.
    expect(holders[0].getTranslation()[0]).toBeCloseTo(-4);
    expect(holders[1].getScale()[1]).toBeCloseTo(1.1);
    expect(await bakeScatter(field, parcel, 2, bush, await source(), copies)).toBeNull();
  });

  it('stands copies on the ground as it is when baked', async () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    const copies = [{ model: 0, x: 8, z: 8, turn: 0, tilt: 0, tiltDir: 0, scale: 1 }];
    const low = (await bakeScatter(field, parcel, 0, bush, await source(), copies))!;
    field.heights.fill(3);
    const high = (await bakeScatter(field, parcel, 0, bush, await source(), copies))!;
    const y = async (bytes: Uint8Array) =>
      (await readBaked(bytes)).getRoot().getDefaultScene()!.listChildren()[0].getTranslation()[1];
    expect((await y(high.bytes)) - (await y(low.bytes))).toBeCloseTo(3);
    expect(high.path).not.toBe(low.path);
  });

  describe('when copies stand under water', () => {
    const copies = [
      { model: 0, x: 4, z: 4, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
      { model: 0, x: 12, z: 12, turn: 0, tilt: 0, tiltDir: 0, scale: 1 },
    ];
    const wet = (x: number, z: number) => x < 8 && z < 8;
    const probe = (x: number, z: number) =>
      wet(x, z) ? { depth: 0.5, level: 0.5 } : { depth: -Infinity, level: -Infinity };

    it('should leave them out of the bake for a model that avoids water', async () => {
      const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
      const baked = (await bakeScatter(field, parcel, 0, bush, await source(), copies, probe))!;
      const holders = (await readBaked(baked.bytes)).getRoot().getDefaultScene()!.listChildren();
      expect(holders).toHaveLength(1);
      expect(holders[0].getTranslation()[0]).toBeCloseTo(-12);
    });

    it('should keep them for a model that may stand in water', async () => {
      const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
      const reed = { ...bush, water: 'anywhere' as const };
      const baked = (await bakeScatter(field, parcel, 0, reed, await source(), copies, probe))!;
      const holders = (await readBaked(baked.bytes)).getRoot().getDefaultScene()!.listChildren();
      expect(holders).toHaveLength(2);
    });

    it('should keep only the wet ones, on the surface, for a model that floats', async () => {
      const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
      const lily = { ...bush, water: 'floating' as const };
      const baked = (await bakeScatter(field, parcel, 0, lily, await source(), copies, probe))!;
      const holders = (await readBaked(baked.bytes)).getRoot().getDefaultScene()!.listChildren();
      expect(holders).toHaveLength(1);
      expect(holders[0].getTranslation()[0]).toBeCloseTo(-4);
      expect(holders[0].getTranslation()[1]).toBeGreaterThan(0.5);
    });

    it('should place no new copies there when the brush says so', () => {
      const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
      const placed: ScatterCopies = new Map();
      scatterDab(
        field,
        placed,
        { x: 8, z: 8 },
        8,
        1,
        [{ index: 0, model: bush, reach: 0 }],
        randomSource(3),
        (x, z) => !wet(x, z),
      );
      const list = placed.get('0,0') ?? [];
      expect(list.length).toBeGreaterThan(0);
      expect(list.some(c => wet(c.x, c.z))).toBe(false);
    });
  });

  it('refuses an animated model', async () => {
    const glb = quadGlb();
    const dv = new DataView(glb.buffer, glb.byteOffset);
    const length = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length)));
    json.animations = [{ channels: [], samplers: [] }];
    const gltf = new TextEncoder().encode(
      JSON.stringify({ ...json, buffers: [{ ...json.buffers[0], uri: 'a.bin' }] }),
    );
    const binStart = 20 + length;
    const bin = glb.slice(binStart + 8, binStart + 8 + dv.getUint32(binStart, true));
    await expect(
      readScatterSource('assets/a.gltf', async path =>
        path === 'assets/a.gltf' ? gltf : path === 'assets/a.bin' ? bin : null,
      ),
    ).rejects.toThrow('still');
  });

  it('tells a model too wide for a one-parcel scene from one that fits', () => {
    const field = new TerrainField(one, undefined, LEGACY_CELL_SIZE);
    expect(fitsInScene(field, 8, 8, 6)).toBe(true);
    expect(fitsInScene(field, 8, 8, 15.6)).toBe(false);
    expect(fitsInScene(field, 2, 8, 6)).toBe(false);
  });
});

describe('the scatter file', () => {
  it('drops a damaged copy and reads a missing tilt as upright', () => {
    const bytes = encodeScatter([
      { model: 0, x: 1, z: 2, turn: 0, scale: 1, tilt: NaN, tiltDir: 0 },
      { model: 0, x: NaN, z: 2, turn: 0, scale: 1, tilt: 0, tiltDir: 0 },
    ]);
    expect(decodeScatter(bytes)).toEqual([
      { model: 0, x: 1, z: 2, turn: 0, scale: 1, tilt: 0, tiltDir: 0 },
    ]);
  });
});
