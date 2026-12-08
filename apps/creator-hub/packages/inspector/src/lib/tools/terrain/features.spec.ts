import { describe, expect, it } from 'vitest';

import { CELL_HAND, CELL_HOLE, CELL_LOCK, TerrainField } from './field';
import { applyBrush, applyCellFlag, applyGrass, applyPaint, applyTint } from './brush';
import type { PaintLayer, TerrainSettings } from './codec';
import {
  DEFAULT_SETTINGS as NEW_TERRAIN_SETTINGS,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
} from './codec';
import { effectiveField } from './effective';
import { bakeField, chunkGeometry } from './bake';
import { bakeGrass, TUFT_TRIANGLES } from './grass';
import { strokeMask, lockOutline } from './masks';
import { applyStamp, presetStamp } from './stamps';
import { exportHeightmap, heightRangeOf } from './png-write';
import { decodePngGrey } from './heightmap';
import { generate } from './generate';
import { scatterDab, randomSource } from './scatter';
import type { ScatterCopies } from './scatter';
import { bakeWater } from './water';
import { analysisMesh } from './analysis';

const one = { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] };
const pair = {
  base: { x: 0, y: 0 },
  parcels: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
  ],
};
const noEdges = { lock: false, falloff: 0 };
const settings = (patch: Partial<TerrainSettings> = {}): TerrainSettings => ({
  ...NEW_TERRAIN_SETTINGS,
  cellSize: 0.5,
  meshDetail: 'exact',
  ...patch,
});
/** A wall rising steeply east of x = 8. */
function cliff(field: TerrainField) {
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      field.heights[field.index(col, row)] =
        field.xOf(col) > 8 ? Math.min(8, (field.xOf(col) - 8) * 2) : 0;
    }
  }
}

describe('parcel file version 3', () => {
  it('keeps flags, tint and grass, and stays small without them', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    const plain = encodeParcel(field, one.parcels[0]).byteLength;
    applyCellFlag(field, { x: 4, z: 4 }, 1, CELL_HOLE, true);
    applyCellFlag(field, { x: 10, z: 10 }, 1, CELL_LOCK, true);
    applyTint(
      field,
      { x: 8, z: 8 },
      { radius: 2, strength: 1, falloff: 'flat' },
      [200, 100, 50],
      5,
    );
    applyGrass(field, { x: 12, z: 4 }, { radius: 2, strength: 1, falloff: 'flat' }, true, 5);
    const bytes = encodeParcel(field, one.parcels[0]);
    expect(bytes.byteLength).toBeGreaterThan(plain);
    const back = new TerrainField(one, noEdges, 0.5);
    decodeParcelInto(back, one.parcels[0], bytes);
    expect(Array.from(back.flags)).toEqual(Array.from(field.flags));
    expect(Array.from(back.tint)).toEqual(Array.from(field.tint));
    expect(Array.from(back.grass)).toEqual(Array.from(field.grass));
  });

  it('marks hand paint, and Auto hands a cell back', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    applyPaint(field, { x: 4, z: 4 }, 1, 2);
    expect(field.hasFlagAt(4.1, 4.1, CELL_HAND)).toBe(true);
    applyPaint(field, { x: 4, z: 4 }, 1, null);
    expect(field.hasFlagAt(4.1, 4.1, CELL_HAND)).toBe(false);
  });

  it('reads and writes the new settings', () => {
    const s = settings({
      variation: { strength: 0.5, size: 16 },
      holeWall: 2,
      grass: { layers: ['grass'], height: 0.6, budget: 2000, color: [0.3, 0.5, 0.2] },
      stamps: [{ id: 'rocky', name: 'Rocky', src: 'assets/terrain/src/stamps/rocky.png' }],
      layers: NEW_TERRAIN_SETTINGS.layers.map((l, i) =>
        i === 2
          ? {
              ...l,
              rule: { slopeMin: 30, slopeMax: 90, heightMin: 0, heightMax: 200 },
              roughness: 0.3,
            }
          : l,
      ),
    });
    expect(decodeSettings(encodeSettings(s))).toEqual(s);
  });
});

describe('automatic texture and cover', () => {
  const rock = 2;
  const layers = (): PaintLayer[] =>
    NEW_TERRAIN_SETTINGS.layers.map((l, i) =>
      i === rock ? { ...l, rule: { slopeMin: 30, slopeMax: 90, heightMin: 0, heightMax: 200 } } : l,
    );

  it('puts the rule layer on steep ground, and hand paint wins', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    cliff(field);
    applyPaint(field, { x: 10, z: 12 }, 0.6, 1);
    const baked = effectiveField(field, layers());
    expect(baked.paint[baked.cellAt(9.2, 4.2)]).toBe(rock);
    expect(baked.paint[baked.cellAt(4.2, 4.2)]).toBe(0);
    expect(baked.paint[baked.cellAt(10.1, 12.1)]).toBe(1);
    // The source is left as it was.
    expect(field.paint[field.cellAt(9.2, 4.2)]).toBe(0);
  });

  it('raises the ground under a cover, thinning it on slopes', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    cliff(field);
    const snow: PaintLayer[] = NEW_TERRAIN_SETTINGS.layers.map((l, i) =>
      i === 0 ? { ...l, edge: 0, cover: { depth: 0.2, maxSlope: 30 } } : l,
    );
    const baked = effectiveField(field, snow);
    expect(baked.sample(4, 8) - field.sample(4, 8)).toBeCloseTo(0.2, 2);
    expect(baked.sample(10, 8) - field.sample(10, 8)).toBeLessThan(0.01);
  });
});

describe('holes', () => {
  it('cuts the ground and the collider, and keeps seams closed', () => {
    const field = new TerrainField(pair, noEdges, 0.5);
    for (let i = 0; i < field.heights.length; i++) field.heights[i] = 1 + (i % 7) * 0.01;
    const s = settings({ holeWall: 0, cliffProjection: false });
    const whole = chunkGeometry(field, pair.parcels[0], s);
    applyCellFlag(field, { x: 15, z: 8 }, 1.2, CELL_HOLE, true);
    const cut = chunkGeometry(field, pair.parcels[0], s);
    const holeCount = field.flags.filter(f => f & CELL_HOLE).length;
    expect(holeCount).toBeGreaterThan(0);
    // No triangle's middle lies over a hole, in the ground or the collider.
    for (const mesh of [cut.ground, cut.collider]) {
      for (let t = 0; t < mesh.indices.length; t += 3) {
        let x = 0;
        let z = 0;
        for (let k = 0; k < 3; k++) {
          x += mesh.positions[mesh.indices[t + k] * 3] / 3;
          z += mesh.positions[mesh.indices[t + k] * 3 + 2] / 3;
        }
        expect(field.hasFlagAt(x, z, CELL_HOLE)).toBe(false);
      }
    }
    expect(cut.collider.indices.length).not.toBe(whole.collider.indices.length);
    // Both sides of the seam at x = 16 keep the same vertices.
    const right = chunkGeometry(field, pair.parcels[1], s);

    // The vertices of each side's triangles that lie on the seam.
    const seam = (mesh: { positions: Float32Array; indices: Uint32Array }, x: number) => {
      const out: string[] = [];
      for (const index of mesh.indices) {
        const v = index * 3;
        if (Math.abs(mesh.positions[v] - x) < 1e-4) {
          out.push(`${mesh.positions[v + 2].toFixed(3)}:${mesh.positions[v + 1].toFixed(3)}`);
        }
      }
      return [...new Set(out)].sort();
    };
    // Where both sides have ground the vertices match; the right side alone keeps the ones
    // along the hole's edge, which the left side cut away.
    const left = seam(cut.collider, 16);
    const rightSeam = seam(right.collider, 0);
    expect(left.every(v => rightSeam.includes(v))).toBe(true);
    for (const v of rightSeam.filter(v => !left.includes(v))) {
      const z = Number(v.split(':')[0]);
      expect(
        field.hasFlagAt(15.9, z - 0.1, CELL_HOLE) || field.hasFlagAt(15.9, z + 0.1, CELL_HOLE),
      ).toBe(true);
    }
    expect(seam(cut.ground, 16).every(v => seam(right.ground, 0).includes(v))).toBe(true);
  });

  it('adds walls under a hole when asked', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const flat = chunkGeometry(field, one.parcels[0], settings({ holeWall: 0 }));
    const walled = chunkGeometry(field, one.parcels[0], settings({ holeWall: 1 }));
    expect(walled.ground.indices.length).toBeGreaterThan(flat.ground.indices.length);
    let lowest = Infinity;
    for (let v = 1; v < walled.collider.positions.length; v += 3) {
      lowest = Math.min(lowest, walled.collider.positions[v]);
    }
    expect(lowest).toBeCloseTo(1, 3);
  });
});

describe('cliff texturing', () => {
  it('textures steep faces from the side', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    cliff(field);
    const top = chunkGeometry(field, one.parcels[0], settings({ cliffProjection: false }));
    const side = chunkGeometry(field, one.parcels[0], settings({ cliffProjection: true }));
    // Vertices split where a face's projection changes; v follows height on the cliff.
    expect(side.ground.positions.length).toBeGreaterThan(top.ground.positions.length);
    const uvs = side.ground.uvs!;
    let found = false;
    for (let v = 0; v < side.ground.positions.length / 3; v++) {
      const y = side.ground.positions[v * 3 + 1];
      if (y > 2 && Math.abs(uvs[v * 2 + 1] - y / 4) < 0.02) found = true;
    }
    expect(found).toBe(true);
  });
});

describe('grass', () => {
  it('keeps to its budget, its layers and outside holes', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.grass.fill(255);
    const s = settings({
      grass: { layers: ['grass'], height: 0.4, budget: 400, color: [1, 1, 1] },
    });
    const grown = bakeGrass(field, one.parcels[0], s)!;
    expect(grown.triangles).toBeLessThanOrEqual(400);
    expect(grown.triangles).toBeGreaterThan(300);
    expect(grown.path).toMatch(/^assets\/terrain\/chunks\/grass\/0_0\.[0-9a-f]{8}\.glb$/);

    field.paint.fill(1); // dirt
    expect(bakeGrass(field, one.parcels[0], s)).toBeNull();
    field.paint.fill(0);
    field.flags.fill(CELL_HOLE);
    expect(bakeGrass(field, one.parcels[0], s)).toBeNull();
    expect(TUFT_TRIANGLES).toBe(4);
  });
});

describe('scatter mix', () => {
  it('places models in proportion to their weights', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    const model = (weight: number) => ({
      id: `m${weight}`,
      name: 'm',
      src: 'assets/m.glb',
      triangles: 1,
      density: 20,
      scaleMin: 1,
      scaleMax: 1,
      turnMax: 360,
      tiltMax: 10,
      weight,
      lean: false,
    });
    const copies: ScatterCopies = new Map();
    const random = randomSource(7);
    const mix = [
      { index: 0, model: model(1), reach: 0 },
      { index: 1, model: model(3), reach: 0 },
    ];
    for (let i = 0; i < 30; i++) scatterDab(field, copies, { x: 8, z: 8 }, 7, 1, mix, random);
    const all = [...copies.values()].flat();
    const heavy = all.filter(c => c.model === 1).length / all.length;
    expect(all.length).toBeGreaterThan(40);
    expect(heavy).toBeGreaterThan(0.6);
    expect(heavy).toBeLessThan(0.9);
    expect(all.every(c => c.tilt <= (10 * Math.PI) / 180 + 1e-6)).toBe(true);
  });
});

describe('masks', () => {
  it('keeps brushes off locked ground and outside the slope range', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    applyCellFlag(field, { x: 4, z: 4 }, 1, CELL_LOCK, true);
    const mask = strokeMask(field, { slopeMin: 0, slopeMax: 90, layers: null });
    const before = field.sample(4, 4);
    applyBrush(field, { kind: 'raise', radius: 3, strength: 1 }, { x: 4, z: 4 }, 0.5, mask.vertex);
    expect(field.sample(4, 4)).toBe(before);
    expect(field.sample(6, 4)).toBeGreaterThan(before);
    expect(lockOutline(field).length).toBeGreaterThan(0);

    const steep = new TerrainField(one, noEdges, 0.5);
    cliff(steep);
    const flatOnly = strokeMask(steep, { slopeMin: 0, slopeMax: 20, layers: null });
    expect(flatOnly.cell(steep.cellAt(4.2, 4.2))).toBe(true);
    expect(flatOnly.cell(steep.cellAt(10.2, 4.2))).toBe(false);
  });
});

describe('stamps', () => {
  it('presses a shape inside its circle only', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    const press = {
      image: presetStamp('hill'),
      center: { x: 8, z: 8 },
      radius: 4,
      rotation: 0,
      height: 3,
      mode: 'raise' as const,
      base: 0,
    };
    applyStamp(field, press);
    expect(field.sample(8, 8)).toBeCloseTo(3, 1);
    expect(field.sample(8, 13)).toBe(0);
    // Raise-to never lifts ground above the stamp's top.
    applyStamp(field, { ...press, mode: 'raise-to' });
    expect(field.sample(8, 8)).toBeLessThanOrEqual(3.01);
  });
});

describe('heightmap export', () => {
  it('reads back to the centimetre', async () => {
    const field = new TerrainField(pair, noEdges, 0.5);
    applyBrush(field, { kind: 'raise', radius: 6, strength: 1 }, { x: 12, z: 8 }, 3);
    const { bytes, high } = await exportHeightmap(field);
    const image = await decodePngGrey(bytes);
    expect(heightRangeOf(image.text)).toEqual({ low: 0, high });
    const back = new TerrainField(pair, noEdges, 0.5);
    const made = generate(back, {
      kind: 'heightmap',
      image,
      low: 0,
      high,
      fit: 'stretch',
      smooth: 0,
    });
    let worst = 0;
    for (let i = 0; i < field.heights.length; i++) {
      worst = Math.max(worst, Math.abs(made.heights[i] - field.heights[i]));
    }
    expect(worst).toBeLessThan(0.01);
  });
});

describe('water depth colour and overlays', () => {
  it('colours by depth and keeps out of holes', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(3);
    for (let row = 4; row < 29; row++) {
      for (let col = 4; col < 29; col++)
        field.heights[field.index(col, row)] = Math.abs(col - 16) * 0.2;
    }
    const body = { id: 'pond', x: 8, z: 8, level: 2, style: 'lake' as const };
    const plain = bakeWater(field, body)!;
    const coloured = bakeWater(field, {
      ...body,
      shallow: [1, 1, 1, 0.2] as [number, number, number, number],
      deep: [0, 0, 0, 1] as [number, number, number, number],
      depthRange: 1,
    })!;
    expect(coloured.triangles).toBeGreaterThan(plain.triangles);
    applyCellFlag(field, { x: 8, z: 8 }, 1, CELL_HOLE, true);
    expect(bakeWater(field, body)!.triangles).toBeGreaterThanOrEqual(plain.triangles);
  });

  it('draws slope colours and contour lines', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    cliff(field);
    const baked = bakeField(field, settings());
    expect(analysisMesh(baked, one.parcels[0], { slope: false, contours: null })).toBeNull();
    const slope = analysisMesh(baked, one.parcels[0], { slope: true, contours: null })!;
    const lines = analysisMesh(baked, one.parcels[0], { slope: false, contours: 1 })!;
    expect(slope.colors!.length).toBe((slope.positions.length / 3) * 4);
    // Eight 1 m levels across the cliff, each a ribbon along it.
    expect(lines.indices.length).toBeGreaterThan(0);
  });

  it('keeps the slope colours over either diagonal the ground may cut a cell along', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    // A saddle in every cell: the two diagonals of a cell differ by a metre.
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] = (col + row) % 2 === 0 ? 2 : 1;
      }
    }
    const slope = analysisMesh(field, one.parcels[0], { slope: true, contours: null })!;
    const span = 32;
    const grid = (span + 1) * (span + 1);
    for (let cell = 0; cell < span * span; cell++) {
      // Each cell's middle vertex follows the grid's; the higher diagonal meets at 2 m.
      expect(slope.positions[(grid + cell) * 3 + 1]).toBeGreaterThan(2);
    }
  });
});
