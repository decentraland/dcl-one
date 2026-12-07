import { addGround, groundHeightAt, raycastGround } from './ground';
import type { GroundProvider } from './ground';

/** A flat ground at `height` over x in [from, to). */
const flat = (height: number, from = 0, to = 16): GroundProvider => ({
  heightAt: x => (x >= from && x < to ? height : null),
  raycast: ray => {
    if (ray.direction.y === 0) return null;
    const t = (height - ray.origin.y) / ray.direction.y;
    if (t < 0) return null;
    const x = ray.origin.x + ray.direction.x * t;
    if (x < from || x >= to) return null;
    return { x, y: height, z: ray.origin.z + ray.direction.z * t };
  },
});

const down = (x: number) => ({ origin: { x, y: 10, z: 0 }, direction: { x: 0, y: -1, z: 0 } });

describe('ground', () => {
  let removers: (() => void)[];

  beforeEach(() => {
    removers = [];
  });

  afterEach(() => removers.forEach(remove => remove()));

  const add = (provider: GroundProvider) => removers.push(addGround(provider));

  describe('when no tool provides ground', () => {
    it('should have no height and no hit', () => {
      expect(groundHeightAt(4, 4)).toBeNull();
      expect(raycastGround(down(4))).toBeNull();
    });
  });

  describe('when grounds overlap', () => {
    it('should give the highest height and the nearest hit', () => {
      add(flat(1));
      add(flat(3, 8, 16));
      expect(groundHeightAt(4, 0)).toBe(1);
      expect(groundHeightAt(10, 0)).toBe(3);
      expect(raycastGround(down(10))).toEqual({ x: 10, y: 3, z: 0 });
      expect(raycastGround(down(4))).toEqual({ x: 4, y: 1, z: 0 });
    });
  });

  describe('when a ground is removed', () => {
    it('should no longer count', () => {
      const remove = addGround(flat(2));
      expect(groundHeightAt(4, 0)).toBe(2);
      remove();
      expect(groundHeightAt(4, 0)).toBeNull();
    });
  });
});
