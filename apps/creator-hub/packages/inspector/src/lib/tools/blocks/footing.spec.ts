import type { Area, Ground } from './footing';
import { footingOn } from './footing';

const area = (x0: number, z0: number, x1: number, z1: number): Area => ({
  min: [x0, z0],
  max: [x1, z1],
});
const ground = (
  heightAt: (x: number, z: number) => number | null,
  hasHole: (x: number, z: number) => boolean = () => false,
): Ground => ({
  heightAt,
  hasHole,
  holeFloorAt: () => null,
  raycast: () => null,
  raycastHole: () => null,
});
const LIFT = 0.03;

describe('how a drawn shape stands on the ground', () => {
  it('should stand at the scene floor where no tool has ground', () => {
    expect(footingOn(null, area(0, 0, 2, 2), 0.25, null)).toEqual({
      level: 0,
      below: 0,
      from: 0,
      low: 0,
      top: 0.25,
    });
  });

  it('should need no foundation on level ground, at any grid size', () => {
    for (const step of [0.01, 0.1, 0.25, 0.5, 1, 2]) {
      const footing = footingOn(
        ground(() => 2 + LIFT),
        area(0, 0, 2, 2),
        step,
        null,
      );
      expect(footing.below).toBe(0);
      expect(2 + LIFT - footing.level).toBeLessThan(0.05);
      expect(footing.top).toBeGreaterThan(2 + LIFT);
    }
  });

  it('should keep its top over the highest ground and its bottom under the lowest', () => {
    const slope = ground(x => x * 0.4 + LIFT);
    for (const step of [0.01, 0.1, 0.25, 0.5, 1, 2]) {
      const { level, below, top } = footingOn(slope, area(2, 0, 7, 3), step, null);
      expect(top).toBeGreaterThan(7 * 0.4 + LIFT);
      expect(level).toBeLessThanOrEqual(7 * 0.4 + LIFT);
      expect(level - below).toBeLessThan(2 * 0.4 + LIFT);
    }
  });

  it('should start a climb at the ground of its foot', () => {
    const slope = ground(x => x * 0.4 + LIFT);
    const up = footingOn(slope, area(2, 0, 7, 3), 0.25, 'x+');
    expect(up.level).toBeCloseTo(0.75);
    expect(up.from).toBeCloseTo(2.75);
    expect(up.top).toBeGreaterThan(2.8);
    expect(footingOn(slope, area(2, 0, 7, 3), 0.25, 'x-').level).toBeCloseTo(2.75);
  });

  it('should span a hole, and reach the floor of a parcel without ground', () => {
    const flat = (x: number) => (x < 4 ? 3 + LIFT : null);
    const over = footingOn(
      ground(flat, x => x >= 4),
      area(2, 0, 6, 2),
      0.25,
      null,
    );
    expect(over).toMatchObject({ level: 3, below: 0 });
    const beside = footingOn(ground(flat), area(2, 0, 6, 2), 0.25, null);
    expect(beside.level - beside.below).toBeLessThan(0);
  });
});
