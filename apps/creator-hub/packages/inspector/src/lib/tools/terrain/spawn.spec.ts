import { describe, expect, it } from 'vitest';

import { liftBuriedSpawnPoints, SPAWN_CLEARANCE } from './spawn';

const single = (value: number) => ({ $case: 'single' as const, value });
const range = (...value: number[]) => ({ $case: 'range' as const, value });

const flat = (height: number) => () => height;

describe('liftBuriedSpawnPoints', () => {
  it('lifts a buried spawn point onto the ground', () => {
    const points = [{ name: 'a', position: { x: single(8), y: single(1), z: single(8) } }];
    const lifted = liftBuriedSpawnPoints(points, flat(5));
    expect(lifted?.[0].position.y).toEqual(single(5 + SPAWN_CLEARANCE));
    expect(lifted?.[0].name).toBe('a');
  });

  it('keeps a range span and lifts it over the highest ground under the area', () => {
    const points = [{ position: { x: range(0, 4), y: range(0, 2), z: range(0, 4) } }];
    // The ground rises towards x = 4.
    const lifted = liftBuriedSpawnPoints(points, x => x);
    expect(lifted?.[0].position.y).toEqual(range(4.1, 6.1));
  });

  it('leaves a spawn point over a hole alone', () => {
    const points = [{ position: { x: single(8), y: single(-5), z: single(8) } }];
    expect(liftBuriedSpawnPoints(points, (x, z) => (x === 8 && z === 8 ? null : 3))).toBeNull();
  });

  it('never lowers a spawn point above the ground', () => {
    const points = [{ position: { x: single(8), y: single(20), z: single(8) } }];
    expect(liftBuriedSpawnPoints(points, flat(5))).toBeNull();
  });

  it('lifts only the buried points of a list', () => {
    const high = { position: { x: single(1), y: single(9), z: single(1) } };
    const low = { position: { x: single(2), y: single(0), z: single(2) } };
    const lifted = liftBuriedSpawnPoints([high, low], flat(2));
    expect(lifted?.[0]).toBe(high);
    expect(lifted?.[1].position.y).toEqual(single(2.1));
  });
});
