import { describe, expect, it } from 'vitest';
import type { PaintLayer } from './codec';
import { CELL_HAND, TerrainField } from './field';
import { EffectiveField, effectiveField } from './effective';

const layout = {
  base: { x: 0, y: 0 },
  parcels: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 0, y: 1 },
  ],
};

const layer = (id: string, extra: Partial<PaintLayer> = {}): PaintLayer => ({
  id,
  name: id,
  texture: `assets/terrain/chunks/textures/${id}.png`,
  edge: 0,
  ...extra,
});

const LAYERS: PaintLayer[] = [
  layer('grass'),
  layer('rock', { rule: { slopeMin: 30, slopeMax: 90, heightMin: 0, heightMax: 200 } }),
  layer('snow', {
    edge: 1.5,
    cover: { depth: 0.3, maxSlope: 35 },
    rule: { slopeMin: 0, slopeMax: 25, heightMin: 4, heightMax: 200 },
  }),
  layer('sand', { edge: 0.75, cover: { depth: 0.2, maxSlope: 20 } }),
];

/** A small deterministic random sequence, so a failure repeats. */
function random(seed: number) {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const same = (a: TerrainField, b: TerrainField) => {
  expect(Array.from(a.heights)).toEqual(Array.from(b.heights));
  expect(Array.from(a.paint)).toEqual(Array.from(b.paint));
  expect(Array.from(a.flags)).toEqual(Array.from(b.flags));
  expect(Array.from(a.tint)).toEqual(Array.from(b.tint));
  expect(Array.from(a.grass)).toEqual(Array.from(b.grass));
};

describe('EffectiveField', () => {
  it('matches a full recompute after each local change', () => {
    const field = new TerrainField(layout, { lock: true, falloff: 2 }, 0.5);
    const next = random(7);
    for (let i = 0; i < field.heights.length; i++) field.heights[i] = next() * 3;
    const effective = new EffectiveField(field, LAYERS);
    same(effective.field, effectiveField(field, LAYERS));
    for (let step = 0; step < 40; step++) {
      const col0 = Math.floor(next() * field.columns);
      const row0 = Math.floor(next() * field.rows);
      const col1 = Math.min(field.columns - 1, col0 + Math.floor(next() * 8));
      const row1 = Math.min(field.rows - 1, row0 + Math.floor(next() * 8));
      for (let row = row0; row <= row1; row++) {
        for (let col = col0; col <= col1; col++) {
          field.heights[field.index(col, row)] += (next() - 0.4) * 4;
          field.tint[field.index(col, row) * 3] = Math.floor(next() * 255);
        }
      }
      for (let row = row0; row < row1; row++) {
        for (let col = col0; col < col1; col++) {
          const cell = field.cellIndex(col, row);
          if (next() < 0.3) {
            field.paint[cell] = Math.floor(next() * LAYERS.length);
            field.flags[cell] |= CELL_HAND;
          } else if (next() < 0.2) field.flags[cell] &= ~CELL_HAND;
          field.grass[cell] = Math.floor(next() * 255);
        }
      }
      effective.update(col0, row0, col1, row1);
      same(effective.field, effectiveField(field, LAYERS));
    }
  });

  it('is the source itself when no layer has a rule or a cover', () => {
    const field = new TerrainField(layout);
    const effective = new EffectiveField(field, [layer('grass')]);
    expect(effective.field).toBe(field);
    effective.update(0, 0, 4, 4);
    expect(effective.field).toBe(field);
  });
});
