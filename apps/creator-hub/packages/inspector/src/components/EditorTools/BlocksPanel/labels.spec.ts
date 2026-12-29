import { describe, expect, it } from 'vitest';

import type { BlocksState } from '../../../lib/tools/blocks/session';
import { budgetOf, cursorText, nextStep } from './labels';

const stateOf = (patch: Partial<BlocksState> = {}) =>
  ({
    mode: 'box',
    drawing: null,
    selected: null,
    blocks: 1,
    readout: null,
    options: { railingOf: 'posts' },
    ...patch,
  }) as BlocksState;

describe('when saying what to do next', () => {
  it('should send a creator without blocks to draw one', () => {
    expect(nextStep(stateOf({ blocks: 0, mode: 'paint' }))).toMatch(/Draw one first/);
    expect(nextStep(stateOf({ blocks: 0 }))).toMatch(/draw a box/);
    expect(nextStep(stateOf({ blocks: 0, mode: 'trim' }))).toMatch(/Draw one first/);
    expect(nextStep(stateOf({ blocks: 0, mode: 'railing' }))).toMatch(/end of the railing/);
  });

  it('should follow the picks to combine', () => {
    const selected = (others: number) => ({ others }) as BlocksState['selected'];
    expect(nextStep(stateOf({ mode: 'combine' }))).toMatch(/block to keep/);
    expect(nextStep(stateOf({ mode: 'combine', selected: selected(0) }))).toMatch(/Now click/);
    expect(nextStep(stateOf({ mode: 'combine', selected: selected(2) }))).toMatch(/what it makes/);
  });

  it('should ask for the item a railing repeats', () => {
    const options = { railingOf: 'item' } as BlocksState['options'];
    const railing = { mode: 'railing', options } as const;
    expect(nextStep(stateOf({ ...railing, item: null }))).toMatch(/^Pick an item/);
    expect(nextStep(stateOf({ ...railing, item: 'fence' }))).toMatch(/^Drag/);
    expect(nextStep(stateOf({ ...railing, aside: 'item' }))).toMatch(/entity list/);
    expect(nextStep(stateOf({ aside: 'arrange' }))).toMatch(/handles/);
  });
});

describe('when labelling the pointer', () => {
  it('should add the click that finishes a shape or a cut', () => {
    expect(cursorText(stateOf())).toBeNull();
    expect(cursorText(stateOf({ drawing: 'footprint', readout: '2 × 3 m' }))).toBe('2 × 3 m');
    expect(cursorText(stateOf({ drawing: 'height', readout: '2 m high' }))).toBe(
      '2 m high · click',
    );
    expect(cursorText(stateOf({ mode: 'cut', readout: '1 + 2 m' }))).toMatch(/click to cut$/);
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
