import { describe, expect, it } from 'vitest';

import type { TerrainState } from '../../../lib/tools/terrain/session';
import { budgetLevel, cursorText } from './labels';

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
    ...patch,
    brush: { kind: 'raise', radius: 4, strength: 0.5, axis: 'free', lockPaint: false, ...brush },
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
    expect(cursorText(terrain({ mode: 'water', waterHover: 'runs-off' }))).toBe('Runs off here');
    expect(cursorText(terrain())).toBeNull();
  });
});
