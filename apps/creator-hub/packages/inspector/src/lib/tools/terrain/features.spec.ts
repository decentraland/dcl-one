import { describe, expect, it } from 'vitest';

import { CELL_HAND, CELL_HOLE, CELL_LOCK, CELL_OPEN, TerrainField } from './field';
import { applyBrush, applyCellFlag, applyGrass, applyHoles, applyPaint, applyTint } from './brush';
import type { PaintLayer, ScatterWater, TerrainSettings } from './codec';
import {
  DEFAULT_GRASS,
  DEFAULT_SETTINGS as NEW_TERRAIN_SETTINGS,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
} from './codec';
import { effectiveField } from './effective';
import { bakeChunk, bakeField, chunkGeometry } from './bake';
import {
  HOLE_BACKING_DEPTH,
  HOLE_BACKING_LAYER,
  VISIBLE_LIFT,
  cliffUv,
  steepBoost,
  variationAt,
} from './mesh';
import { bakeGrass, bladeColor, TUFT_TRIANGLES } from './grass';
import { STARTER_LAYERS } from './layers';
import { strokeMask, lockOutline } from './masks';
import { applyStamp, presetStamp } from './stamps';
import { exportHeightmap, heightRangeOf } from './png-write';
import { decodePngGrey } from './heightmap';
import { generate } from './generate';
import { scatterDab, randomSource } from './scatter';
import type { ScatterCopies } from './scatter';
import {
  bakeWater,
  fitsWater,
  isUnderWater,
  standingHeight,
  waterLevels,
  waterProbe,
  wetParcels,
} from './water';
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
      grass: {
        layers: ['grass'],
        height: 0.6,
        budget: 2000,
        color: [0.3, 0.5, 0.2],
        matchGround: false,
        avoidWater: false,
      },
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
    // No triangle's middle lies in the part of a hole cell the outline always cuts (the
    // diamond between its sides' midpoints), in the ground or the collider; only the black
    // backing closes it from below.
    const litOf = (g: typeof cut) => ({
      positions: g.ground.positions,
      indices: Uint32Array.from(
        g.parts.filter(p => p.layer !== HOLE_BACKING_LAYER).flatMap(p => [...p.indices]),
      ),
    });
    const lit = litOf(cut);
    for (const mesh of [lit, cut.collider]) {
      for (let t = 0; t < mesh.indices.length; t += 3) {
        let x = 0;
        let z = 0;
        for (let k = 0; k < 3; k++) {
          x += mesh.positions[mesh.indices[t + k] * 3] / 3;
          z += mesh.positions[mesh.indices[t + k] * 3 + 2] / 3;
        }
        const cx = (Math.floor(x / 0.5) + 0.5) * 0.5;
        const cz = (Math.floor(z / 0.5) + 0.5) * 0.5;
        const core = Math.abs(x - cx) + Math.abs(z - cz) < 0.25 - 1e-6;
        expect(core && field.hasFlagAt(x, z, CELL_HOLE)).toBe(false);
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
    // Where both sides have ground the vertices match; a vertex only one side keeps is where
    // that side's ground meets the hole.
    const left = seam(cut.collider, 16);
    const rightSeam = seam(right.collider, 0);
    const nearHole = (v: string) => {
      const z = Number(v.split(':')[0]);
      return [15.9, 16.1].some(x =>
        [-0.3, 0, 0.3].some(dz => field.hasFlagAt(x, z + dz, CELL_HOLE)),
      );
    };
    for (const v of left.filter(v => !rightSeam.includes(v))) expect(nearHole(v)).toBe(true);
    for (const v of rightSeam.filter(v => !left.includes(v))) expect(nearHole(v)).toBe(true);
    const litLeft = seam(lit, 16);
    const litRight = seam(litOf(right), 0);
    for (const v of litLeft.filter(v => !litRight.includes(v))) expect(nearHole(v)).toBe(true);
  });

  it('follows a smooth outline with its walls, in the ground and the collider', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const cut = chunkGeometry(field, one.parcels[0], settings({ holeWall: 2 }));
    const slanted = (mesh: { normals: Float32Array }) => {
      let count = 0;
      for (let v = 0; v < mesh.normals.length / 3; v++) {
        const [x, y, z] = [mesh.normals[v * 3], mesh.normals[v * 3 + 1], mesh.normals[v * 3 + 2]];
        if (Math.abs(y) < 1e-6 && Math.abs(x) > 0.1 && Math.abs(z) > 0.1) count++;
      }
      return count;
    };
    // A round hole's staircase of cells gives walls facing diagonally, not only along x and z.
    expect(slanted(cut.ground)).toBeGreaterThan(0);
    expect(slanted(cut.collider)).toBeGreaterThan(0);
  });

  it('closes a hole from below with a black backing the collider lacks', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const holes = field.flags.filter(f => f & CELL_HOLE).length;
    for (const holeWall of [0, 3]) {
      const cut = chunkGeometry(field, one.parcels[0], settings({ holeWall }));
      const backing = cut.parts.find(p => p.layer === HOLE_BACKING_LAYER)!;
      expect(backing).toBeDefined();
      // A floor of two triangles per hole cell, plus black sides where the walls stop short.
      expect(backing.indices.length / 3).toBeGreaterThanOrEqual(holes * 2);
      let lowest = Infinity;
      for (const i of backing.indices) {
        lowest = Math.min(lowest, cut.ground.positions[i * 3 + 1]);
        expect(cut.ground.colors![i * 4]).toBe(0);
      }
      expect(lowest).toBeCloseTo(2 + VISIBLE_LIFT - Math.max(holeWall, HOLE_BACKING_DEPTH), 3);
      for (let v = 1; v < cut.collider.positions.length; v += 3) {
        expect(cut.collider.positions[v]).toBeGreaterThanOrEqual(2 - holeWall - 1e-4);
      }
    }
    const baked = bakeChunk(field, one.parcels[0], settings({ holeWall: 0 }));
    expect(baked.bytes.length).toBeGreaterThan(0);
  });

  it('leaves a hole cut open without a floor, so a cave below shows through', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyHoles(field, { x: 4, z: 8 }, 1.5, true, false);
    applyHoles(field, { x: 12, z: 8 }, 1.5, true, true);
    const cut = chunkGeometry(field, one.parcels[0], settings({ holeWall: 3 }));
    const backing = cut.parts.find(p => p.layer === HOLE_BACKING_LAYER)!;
    // Only the floored hole, east of x = 8, has a floor and black sides.
    for (const i of backing.indices) expect(cut.ground.positions[i * 3]).toBeGreaterThan(8);
    // Both holes keep their walls and their opening in the collider.
    const ground = cut.parts.filter(p => p.layer !== HOLE_BACKING_LAYER);
    const lowestUnder = (x0: number, x1: number) => {
      let low = Infinity;
      for (const part of ground) {
        for (const i of part.indices) {
          const x = cut.ground.positions[i * 3];
          if (x > x0 && x < x1) low = Math.min(low, cut.ground.positions[i * 3 + 1]);
        }
      }
      return low;
    };
    expect(lowestUnder(0, 8)).toBeCloseTo(2 + VISIBLE_LIFT - 3, 3);
    expect(lowestUnder(8, 16)).toBeCloseTo(2 + VISIBLE_LIFT - 3, 3);
  });

  it("changes a hole's floor when it is cut again, and fills both kinds", () => {
    const field = new TerrainField(one, noEdges, 0.5);
    applyHoles(field, { x: 8, z: 8 }, 1, true, true);
    const holes = () => field.flags.filter(f => f & CELL_HOLE).length;
    const open = () => field.flags.filter(f => f & CELL_OPEN).length;
    expect(holes()).toBeGreaterThan(0);
    expect(open()).toBe(0);
    applyHoles(field, { x: 8, z: 8 }, 1, true, false);
    expect(open()).toBe(holes());
    // Saved and read back, an open hole stays open.
    const copy = new TerrainField(one, noEdges, 0.5);
    decodeParcelInto(copy, one.parcels[0], encodeParcel(field, one.parcels[0]));
    expect(Array.from(copy.flags)).toEqual(Array.from(field.flags));
    applyHoles(field, { x: 8, z: 8 }, 1, false, false);
    expect(holes()).toBe(0);
    expect(open()).toBe(0);
  });

  it('floors exactly the hole: ground and floor together cover the parcel once', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const cut = chunkGeometry(field, one.parcels[0], settings({ holeWall: 3 }));
    const { positions, normals } = cut.ground;
    const flatArea = (indices: ArrayLike<number>) => {
      let sum = 0;
      for (let t = 0; t < indices.length; t += 3) {
        const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
        if (normals[a * 3 + 1] < 0.99) continue; // walls and sides
        const ux = positions[b * 3] - positions[a * 3];
        const uz = positions[b * 3 + 2] - positions[a * 3 + 2];
        const vx = positions[c * 3] - positions[a * 3];
        const vz = positions[c * 3 + 2] - positions[a * 3 + 2];
        sum += Math.abs(ux * vz - uz * vx) / 2;
      }
      return sum;
    };
    const floor = flatArea(cut.parts.find(p => p.layer === HOLE_BACKING_LAYER)!.indices);
    const ground = cut.parts
      .filter(p => p.layer !== HOLE_BACKING_LAYER)
      .reduce((sum, p) => sum + flatArea(p.indices), 0);
    expect(floor).toBeGreaterThan(0);
    expect(ground + floor).toBeCloseTo(16 * 16, 3);
  });

  it('keeps the floor of a hole on a slope under the foot of its walls', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] = field.xOf(col);
      }
    }
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const cut = chunkGeometry(field, one.parcels[0], settings({ holeWall: 3 }));
    const backing = cut.parts.find(p => p.layer === HOLE_BACKING_LAYER)!;
    const { positions, normals } = cut.ground;
    let floors = 0;
    for (const i of backing.indices) {
      if (normals[i * 3 + 1] < 0.99) continue;
      floors++;
      // The ground rises 1 m per metre, so the lowest corner around is half a metre down.
      const x = positions[i * 3];
      expect(positions[i * 3 + 1]).toBeLessThanOrEqual(x + VISIBLE_LIFT - 3 - 0.5 + 1e-3);
    }
    expect(floors).toBeGreaterThan(0);
    // Black sides close the gap between the walls' foot and the lowered floor.
    expect(backing.indices.some(i => Math.abs(normals[i * 3 + 1]) < 0.01)).toBe(true);
  });

  it('adds walls under a hole when asked', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    applyCellFlag(field, { x: 8, z: 8 }, 1.5, CELL_HOLE, true);
    const flat = chunkGeometry(field, one.parcels[0], settings({ holeWall: 0 }));
    const walled = chunkGeometry(field, one.parcels[0], settings({ holeWall: 1 }));
    const lit = (g: typeof flat) =>
      g.parts.filter(p => p.layer !== HOLE_BACKING_LAYER).reduce((n, p) => n + p.indices.length, 0);
    expect(lit(walled)).toBeGreaterThan(lit(flat));
    let lowest = Infinity;
    for (let v = 1; v < walled.collider.positions.length; v += 3) {
      lowest = Math.min(lowest, walled.collider.positions[v]);
    }
    expect(lowest).toBeCloseTo(1, 3);
  });
});

describe('chunk bounds', () => {
  const square = {
    base: { x: 0, y: 0 },
    parcels: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: 1, y: 1 },
    ],
  };
  const EPS = 1e-4;
  const expectInside = (positions: Float32Array, what: string) => {
    for (let v = 0; v < positions.length; v += 3) {
      const [x, z] = [positions[v], positions[v + 2]];
      if (x < -EPS || x > 16 + EPS || z < -EPS || z > 16 + EPS) {
        throw new Error(`${what} vertex (${x}, ${z}) is outside its parcel`);
      }
    }
  };

  it('keeps every chunk inside its own parcel, at its edges, cliffs and holes', () => {
    // Unlocked edges, so the ground runs right up to the scene's border.
    const field = new TerrainField(square, noEdges, 0.5);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        const [x, z] = [field.xOf(col), field.zOf(row)];
        // Rough ground with a cliff at the scene's east border and along a parcel seam.
        field.heights[field.index(col, row)] =
          2 + Math.sin(x * 0.7) * Math.cos(z * 0.5) + (x > 30 ? 6 : 0) + (z > 16 ? 4 : 0);
      }
    }
    for (const at of [
      { x: 0.5, z: 8 },
      { x: 16, z: 16 },
      { x: 31.5, z: 31.5 },
      { x: 8, z: 0.5 },
    ]) {
      applyCellFlag(field, at, 1.5, CELL_HOLE, true);
    }
    applyPaint(field, { x: 16, z: 8 }, 5, 1);
    applyPaint(field, { x: 31, z: 20 }, 4, 2);
    for (const meshDetail of ['exact', 'balanced', 'light'] as const) {
      const options = settings({
        meshDetail,
        holeWall: 3,
        cliffProjection: true,
        breakUpRepeats: true,
      });
      for (const parcel of square.parcels) {
        const geometry = chunkGeometry(field, parcel, options);
        const where = `${meshDetail} ${parcel.x},${parcel.y}`;
        expectInside(geometry.ground.positions, `ground ${where}`);
        expectInside(geometry.collider.positions, `collider ${where}`);
      }
    }
  });
});

describe('mesh detail on painted ground', () => {
  /** Rolling ground on the fine grid, painted with blobs of three layers. */
  const painted = (edge: number) => {
    const field = new TerrainField(one, noEdges, 0.25);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] =
          2 + Math.sin(field.xOf(col) * 0.4) * Math.cos(field.zOf(row) * 0.3);
      }
    }
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 14; k++) {
      applyPaint(field, { x: random() * 16, z: random() * 16 }, 1 + random() * 2.5, 1 + (k % 3));
    }
    const base = settings({ cellSize: 0.25 });
    const look = { ...base, layers: base.layers.map(layer => ({ ...layer, edge })) };
    return {
      field,
      // The paint as the bake reads it, after any layer rules.
      baked: bakeField(field, look),
      at: (meshDetail: TerrainSettings['meshDetail']) =>
        chunkGeometry(field, one.parcels[0], { ...look, meshDetail }),
    };
  };

  it('draws far fewer triangles at lower detail, borders included', () => {
    const { at } = painted(0.75);
    const triangles = (detail: TerrainSettings['meshDetail']) =>
      at(detail).ground.indices.length / 3;
    const exact = triangles('exact');
    expect(triangles('balanced')).toBeLessThan(exact * 0.4);
    expect(triangles('light')).toBeLessThan(exact * 0.15);
  });

  it('blends a tint over fewer vertices at lower detail', () => {
    const { at, field } = painted(0.75);
    applyTint(
      field,
      { x: 8, z: 8 },
      { radius: 6, strength: 1, falloff: 'smooth' },
      [200, 120, 60],
      1,
    );
    const triangles = (detail: TerrainSettings['meshDetail']) =>
      at(detail).ground.indices.length / 3;
    expect(triangles('light')).toBeLessThan(triangles('exact') * 0.15);
  });

  it('keeps every vertex of a hard border, so its paint never spills', () => {
    const { baked, at } = painted(0);
    const geometry = at('light');
    const { positions } = geometry.ground;
    for (const part of geometry.parts) {
      for (let t = 0; t < part.indices.length; t += 3) {
        const corners = [part.indices[t], part.indices[t + 1], part.indices[t + 2]];
        // A point just inside each corner: a triangle reaching into another layer's cell shows.
        for (const near of corners) {
          let [x, z] = [0, 0];
          for (const v of corners) {
            const weight = v === near ? 0.9 : 0.05;
            x += positions[v * 3] * weight;
            z += positions[v * 3 + 2] * weight;
          }
          expect(baked.paintAt(x, z)).toBe(part.layer);
        }
      }
    }
  });
});

describe('cliff texturing', () => {
  it('keeps the texture from above on small steep bumps', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    // Sharp half-metre bumps every other vertex: each face is steep, the ground is not.
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] = 2 + ((col + row) % 2) * 0.5;
      }
    }
    const flat = { breakUpRepeats: false };
    const top = chunkGeometry(field, one.parcels[0], settings({ ...flat, cliffProjection: false }));
    const side = chunkGeometry(field, one.parcels[0], settings({ ...flat, cliffProjection: true }));
    expect(side.ground.positions.length).toBe(top.ground.positions.length);
  });

  it('textures steep faces from the side', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    cliff(field);
    const flat = { breakUpRepeats: false };
    const top = chunkGeometry(field, one.parcels[0], settings({ ...flat, cliffProjection: false }));
    const side = chunkGeometry(field, one.parcels[0], settings({ ...flat, cliffProjection: true }));
    // Vertices split where a face's projection changes; v follows height on the cliff.
    expect(side.ground.positions.length).toBeGreaterThan(top.ground.positions.length);
    // On the cliff the texture is twice as large and turned, so its repeats don't line up.
    const uvs = side.ground.uvs!;
    const p = side.ground.positions;
    let found = false;
    for (let v = 0; v < p.length / 3; v++) {
      const y = p[v * 3 + 1];
      const [u, w] = cliffUv(p[v * 3 + 2], y, 1);
      if (y > 2 && Math.abs(uvs[v * 2] - u) < 1e-4 && Math.abs(uvs[v * 2 + 1] - w) < 1e-4) {
        found = true;
      }
    }
    expect(found).toBe(true);
    expect(cliffUv(8, 0, 1)[0]).not.toBeCloseTo(8 / 4);
    // The cliff is mottled: its vertex colours vary more than the flat ground's.
    const colours = side.ground.colors!;
    const shades = new Set<number>();
    for (let v = 0; v < p.length / 3; v++) {
      if (p[v * 3 + 1] > 2) shades.add(Math.round(colours[v * 4] * 100));
    }
    expect(shades.size).toBeGreaterThan(3);
  });
});

describe('breaking up texture repeats', () => {
  /** Rolling ground big enough to hold several patches. */
  const rolling = () => {
    const field = new TerrainField(one, noEdges, 0.5);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] = Math.sin(field.xOf(col) / 3) + field.zOf(row) / 8;
      }
    }
    return field;
  };

  it('turns and shifts the texture in patches without moving the ground', () => {
    const field = rolling();
    const plain = chunkGeometry(field, one.parcels[0], settings({ breakUpRepeats: false }));
    const broken = chunkGeometry(field, one.parcels[0], settings({ breakUpRepeats: true }));
    const p = broken.ground.positions;
    const q = plain.ground.positions;
    // Same triangles, some with copied vertices whose texture coordinates differ.
    expect(broken.ground.indices.length).toBe(plain.ground.indices.length);
    expect(p.length).toBeGreaterThan(q.length);
    let moved = 0;
    for (let t = 0; t < broken.ground.indices.length; t++) {
      const a = broken.ground.indices[t];
      const b = plain.ground.indices[t];
      for (let k = 0; k < 3; k++) expect(p[a * 3 + k]).toBeCloseTo(q[b * 3 + k], 5);
      const du = broken.ground.uvs![a * 2] - plain.ground.uvs![b * 2];
      const dv = broken.ground.uvs![a * 2 + 1] - plain.ground.uvs![b * 2 + 1];
      if (Math.hypot(du, dv) > 1e-3) moved++;
    }
    expect(moved).toBeGreaterThan(0);
    // The collider is untouched.
    expect(broken.collider.positions.length).toBe(plain.collider.positions.length);
  });

  it('is off for terrain saved before it existed, and on for new terrain', () => {
    const { breakUpRepeats: _, ...old } = settings();
    const bytes = new TextEncoder().encode(JSON.stringify(old));
    expect(decodeSettings(bytes).breakUpRepeats).toBe(false);
    expect(NEW_TERRAIN_SETTINGS.breakUpRepeats).toBe(true);
    expect(NEW_TERRAIN_SETTINGS.variation.strength).toBeGreaterThan(0);
    const s = settings({ breakUpRepeats: false });
    expect(decodeSettings(encodeSettings(s))).toEqual(s);
  });

  it('varies the colour more on steep ground than on the flat', () => {
    expect(steepBoost(1)).toBe(1);
    expect(steepBoost(0.3)).toBeGreaterThan(2);
    const flat: number[] = [];
    const steep: number[] = [];
    const variation = { strength: 0.4, size: 24 };
    for (let i = 0; i < 200; i++) {
      flat.push(variationAt(i * 1.7, i * 0.9, variation)[0]);
      steep.push(variationAt(i * 1.7, i * 0.9, variation, steepBoost(0.3))[0]);
    }
    const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
    expect(spread(steep)).toBeGreaterThan(spread(flat));
  });
});

describe('grass', () => {
  it('keeps to its budget, its layers and outside holes', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.grass.fill(255);
    const s = settings({
      grass: { layers: ['grass'], height: 0.4, budget: 400, color: [1, 1, 1], avoidWater: true },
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

  it('keeps a colour of its own on a layer that has one', () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.grass.fill(255);
    // Half the parcel grass, half dirt, grass growing on both.
    for (let i = 0; i < field.paint.length / 2; i++) field.paint[i] = 1;
    const grass = {
      layers: ['grass', 'dirt'],
      height: 0.4,
      budget: 2000,
      color: [0.2, 0.5, 0.1] as [number, number, number],
      matchGround: false,
      avoidWater: false,
    };
    const shared = bakeGrass(field, one.parcels[0], settings({ grass }))!;
    const own = bakeGrass(
      field,
      one.parcels[0],
      settings({ grass: { ...grass, layerColors: { dirt: [0.6, 0.5, 0.2] } } }),
    )!;
    expect(own.path).not.toBe(shared.path);
    // Changing the shared colour leaves the dirt's grass alone, so only one file changes.
    const json = (bytes: Uint8Array) => {
      const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
      return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
    };
    expect(json(own.bytes).materials[0].pbrMetallicRoughness.baseColorFactor).toEqual([1, 1, 1, 1]);
  });

  it('colours blades like the ground they grow from, unless a layer has its own', () => {
    const grass = {
      ...DEFAULT_GRASS,
      layerColors: { rock: [0.5, 0.5, 0.5] as [number, number, number] },
    };
    const layer = (id: string) => STARTER_LAYERS.find(l => l.id === id)!;
    const onGrass = bladeColor(grass, layer('grass'))!;
    const onSand = bladeColor(grass, layer('sand'))!;
    // Green on grass; on sand red outweighs green, as dry grass.
    expect(onGrass[1]).toBeGreaterThan(onGrass[0]);
    expect(onSand[0]).toBeGreaterThan(onSand[1]);
    expect(bladeColor(grass, layer('rock'))).toEqual([0.5, 0.5, 0.5]);
    // A creator's texture has no measured colour: its grass keeps the grass colour.
    expect(bladeColor(grass, { id: 'own', texture: 'assets/terrain/own.png' })).toEqual(
      grass.color,
    );
    expect(
      bladeColor({ ...grass, matchGround: false, layerColors: undefined }, layer('sand')),
    ).toBeNull();
  });
});

describe('placing scatter around water', () => {
  /** A round bowl whose sides rise 0.25 m per metre, filled to 1 m: water out to 4 m. */
  const bowl = () => {
    const field = new TerrainField(one, noEdges, 0.25);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        field.heights[field.index(col, row)] =
          0.25 * Math.hypot(field.xOf(col) - 8, field.zOf(row) - 8);
      }
    }
    return field;
  };
  const pond = { id: 'pond', x: 8, z: 8, level: 1, style: 'lake' as const };

  it('tells deep, shallow, shore and dry ground apart', () => {
    const field = bowl();
    const probe = waterProbe(field, [pond]);
    const fits = (place: ScatterWater, x: number) => fitsWater(probe, place, x, 8);
    // 1 m deep in the middle, 0.5 m at 2 m out, the waterline at 4 m.
    expect([fits('dry', 8), fits('dry', 15)]).toEqual([false, true]);
    expect([fits('shallow', 8), fits('shallow', 10), fits('shallow', 15)]).toEqual([
      false,
      true,
      false,
    ]);
    expect([fits('shore', 8), fits('shore', 11.8), fits('shore', 13), fits('shore', 15.5)]).toEqual(
      [false, true, true, false],
    );
    expect([fits('floating', 8), fits('floating', 15)]).toEqual([true, false]);
    expect(fits('anywhere', 8)).toBe(true);
    expect(waterProbe(field, [])(8, 8).depth).toBe(-Infinity);
  });

  it('floats a copy on the surface and stands the rest on the ground', () => {
    const field = bowl();
    const probe = waterProbe(field, [pond]);
    expect(standingHeight(field, probe, 'floating', 8, 8)).toBeCloseTo(1.02, 2);
    expect(standingHeight(field, probe, 'shallow', 8, 8)).toBeCloseTo(0, 2);
  });

  it('reads old models: avoiding water or not', () => {
    const model = {
      id: 'reed',
      name: 'Reed',
      src: 'assets/models/reed.glb',
      triangles: 0,
      density: 2,
      scaleMin: 1,
      scaleMax: 1,
      turnMax: 360,
      tiltMax: 0,
      lean: false,
      weight: 1,
    };
    const read = (extra: object) =>
      decodeSettings(
        new TextEncoder().encode(
          JSON.stringify({ ...settings(), scatter: [{ ...model, ...extra }] }),
        ),
      ).scatter[0].water;
    expect(read({ avoidWater: false })).toBe('anywhere');
    expect(read({ avoidWater: true })).toBe('dry');
    expect(read({})).toBe('dry');
    expect(read({ water: 'shore' })).toBe('shore');
  });

  it('keeps a custom grass colour on a terrain saved before ground matching', () => {
    const read = (grass: object) =>
      decodeSettings(new TextEncoder().encode(JSON.stringify({ ...settings(), grass }))).grass
        .matchGround;
    const old = { layers: ['grass'], height: 0.45, budget: 1000 };
    expect(read({ ...old, color: [0.32, 0.5, 0.16] })).toBe(true);
    expect(read(old)).toBe(true);
    expect(read({ ...old, color: [0.6, 0.2, 0.1] })).toBe(false);
    expect(read({ ...old, color: [0.6, 0.2, 0.1], matchGround: true })).toBe(true);
    expect(read({ ...old, matchGround: false })).toBe(false);
  });
});

describe('avoiding water', () => {
  /** A basin 2 m deep in the middle of the parcel, with a pond in it. */
  const basin = () => {
    const field = new TerrainField(one, noEdges, 0.5);
    field.heights.fill(2);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        const x = field.xOf(col);
        const z = field.zOf(row);
        if (Math.hypot(x - 8, z - 8) < 4) field.heights[field.index(col, row)] = 0;
      }
    }
    return field;
  };
  const pond = { id: 'pond', x: 8, z: 8, level: 1, style: 'lake' as const };

  it('tells points under a body from dry ones', () => {
    const field = basin();
    const levels = waterLevels(field, [pond]);
    expect(isUnderWater(field, levels, 8, 8)).toBe(true);
    expect(isUnderWater(field, levels, 1, 1)).toBe(false);
    expect(isUnderWater(field, waterLevels(field, []), 8, 8)).toBe(false);
    expect(wetParcels(field, [pond])).toEqual([{ x: 0, y: 0 }]);
  });

  it('grows no grass under water unless told to', () => {
    const field = basin();
    field.grass.fill(255);
    const grass = {
      layers: ['grass'],
      height: 0.4,
      budget: 5000,
      color: [1, 1, 1] as [number, number, number],
      avoidWater: true,
    };
    const dry = bakeGrass(field, one.parcels[0], settings({ grass, water: [pond] }))!;
    const wet = bakeGrass(
      field,
      one.parcels[0],
      settings({ grass: { ...grass, avoidWater: false }, water: [pond] }),
    )!;
    expect(dry.triangles).toBeLessThan(wet.triangles);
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
