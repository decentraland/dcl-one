import { describe, expect, it } from 'vitest';

import type { TerrainState } from '../../../lib/tools/terrain/session';
import { DEFAULT_GRASS, NEW_TERRAIN_VARIATION } from '../../../lib/tools/terrain/codec';
import { NO_MASK } from '../../../lib/tools/terrain/masks';
import { budgetLevel, cursorText, hiddenSettingsChanged, moreSettingsName } from './labels';

const terrain = (patch: Partial<TerrainState> = {}, brush: Partial<TerrainState['brush']> = {}) =>
  ({
    triangles: 1000,
    scatterTriangles: 0,
    grassTriangles: 0,
    triangleBudget: 10000,
    textures: 1,
    textureBudget: 10,
    materials: 1,
    materialBudget: 10,
    maxHeight: 20,
    highest: 2,
    mode: 'sculpt',
    adjusting: null,
    waterHover: null,
    rampStart: null,
    flattenHeight: null,
    masks: { sculpt: NO_MASK, paint: NO_MASK, scatter: NO_MASK },
    variation: NEW_TERRAIN_VARIATION,
    holeWall: 1,
    grass: DEFAULT_GRASS,
    layers: [{ id: 'grass', name: 'Grass', url: '', texture: 'g.jpg', edge: 0.75 }],
    scatter: [],
    ...patch,
    brush: {
      kind: 'raise',
      radius: 4,
      strength: 0.5,
      axis: 'free',
      lockPaint: false,
      falloff: 'smooth',
      paintMode: 'texture',
      holeFloor: true,
      stampMode: 'raise',
      stampHeight: 2,
      stampRotation: 0,
      rotationJitter: 0,
      sizeJitter: 0,
      ...brush,
    },
  }) as TerrainState;

describe('when telling how close the terrain is to the budget', () => {
  it('should stay quiet well under it', () => {
    expect(budgetLevel(terrain()).level).toBe('ok');
  });

  it('should warn at 80% of the triangles, or near the height limit', () => {
    expect(budgetLevel(terrain({ triangles: 8000 })).level).toBe('near');
    expect(budgetLevel(terrain({ highest: 18 })).level).toBe('near');
    expect(budgetLevel(terrain({ textures: 11 })).level).toBe('near');
  });

  it('should count scatter and grass and say when over', () => {
    expect(budgetLevel(terrain({ scatterTriangles: 6000, grassTriangles: 4000 })).level).toBe(
      'over',
    );
  });
});

describe('when labelling the pointer', () => {
  it('should show the value being changed', () => {
    expect(cursorText(terrain({ adjusting: 'size' }))).toBe('Size 4.0 m');
    expect(cursorText(terrain({ adjusting: 'strength' }))).toBe('Strength 50%');
  });

  it('should say what a ramp, flatten or water click does, and nothing for a plain brush', () => {
    expect(cursorText(terrain({}, { kind: 'ramp' }))).toMatch(/start/);
    expect(cursorText(terrain({ flattenHeight: 2.5 }, { kind: 'flatten' }))).toBe(
      'Flatten to 2.50 m',
    );
    const hover = (open: boolean) => terrain({ mode: 'water', waterHover: { level: 0.5, open } });
    expect(cursorText(hover(false))).toBe('Fills to 0.50 m · click');
    expect(cursorText(hover(true))).toBe('Fills to the scene’s edge at 0.50 m · click');
    expect(cursorText(terrain())).toBeNull();
  });
});

describe("when marking a tool's hidden settings", () => {
  it('should mark nothing on a new terrain', () => {
    for (const mode of ['sculpt', 'paint', 'scatter', 'water', 'biome', 'generate'] as const) {
      expect(hiddenSettingsChanged(terrain(), mode)).toBe(false);
    }
  });

  it('should mark a slope limit, a stroke line, a cover or raised colour variation', () => {
    const slope = { ...NO_MASK, slopeMax: 30 };
    expect(
      hiddenSettingsChanged(terrain({ masks: { ...terrain().masks, sculpt: slope } }), 'sculpt'),
    ).toBe(true);
    expect(hiddenSettingsChanged(terrain({}, { axis: 'x' }), 'paint')).toBe(true);
    const snowy = [{ ...terrain().layers[0], cover: { depth: 0.15, maxSlope: 35 } }];
    expect(hiddenSettingsChanged(terrain({ layers: snowy }), 'paint')).toBe(true);
    expect(
      hiddenSettingsChanged(terrain({ variation: { strength: 0.8, size: 24 } }), 'paint'),
    ).toBe(true);
    // A setting of another tool doesn't mark this one.
    expect(hiddenSettingsChanged(terrain({ layers: snowy }), 'sculpt')).toBe(false);
  });
});

describe('when naming the "More settings" row', () => {
  it('should say when a closed section hides a changed setting', () => {
    expect(moreSettingsName(true)).toBe('More settings, some changed');
    expect(moreSettingsName(false)).toBe('More settings');
  });
});
