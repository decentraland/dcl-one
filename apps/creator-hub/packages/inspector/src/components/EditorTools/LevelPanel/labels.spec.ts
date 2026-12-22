import { describe, expect, it } from 'vitest';

import type { LevelState } from '../../../lib/tools/level/session';
import { budgetOf, cursorText, nextStep } from './labels';

const level = (patch: Partial<LevelState> = {}) =>
  ({
    mode: 'box',
    drawing: null,
    selected: null,
    blocks: 1,
    readout: null,
    ...patch,
  }) as LevelState;

describe('when saying what to do next', () => {
  it('should send a creator without blocks to draw one', () => {
    expect(nextStep(level({ blocks: 0, mode: 'paint' }))).toMatch(/Draw one first/);
    expect(nextStep(level({ blocks: 0 }))).toMatch(/draw a box/);
    expect(nextStep(level({ blocks: 0, mode: 'trim' }))).toMatch(/Draw one first/);
    expect(nextStep(level({ blocks: 0, mode: 'railing' }))).toMatch(/end of the railing/);
  });

  it('should follow the picks to combine', () => {
    const selected = (others: number) => ({ others }) as LevelState['selected'];
    expect(nextStep(level({ mode: 'combine' }))).toMatch(/block to keep/);
    expect(nextStep(level({ mode: 'combine', selected: selected(0) }))).toMatch(/Now click/);
    expect(nextStep(level({ mode: 'combine', selected: selected(2) }))).toMatch(/^3 blocks/);
  });
});

describe('when labelling the pointer', () => {
  it('should add the click that finishes a shape or a cut', () => {
    expect(cursorText(level())).toBeNull();
    expect(cursorText(level({ drawing: 'footprint', readout: '2 × 3 m' }))).toBe('2 × 3 m');
    expect(cursorText(level({ drawing: 'height', readout: '2 m high' }))).toBe('2 m high · click');
    expect(cursorText(level({ mode: 'cut', readout: '1 + 2 m' }))).toMatch(/click to cut$/);
  });
});

describe('when summing up the scene budget', () => {
  it('should lead with the count nearest its limit', () => {
    const counts = { triangles: 10, materials: 9, textures: 0, bodies: 0, entities: 0, files: 11 };
    const limits = {
      triangles: 1000,
      materials: 10,
      textures: 5,
      bodies: 5,
      entities: 5,
      files: 10,
    };
    const { worst, counts: all } = budgetOf({ usage: counts, budget: limits });
    expect(worst).toMatchObject({ key: 'files', level: 'over' });
    expect(all.find(c => c.key === 'materials')?.level).toBe('near');
  });
});
