import type { Rise } from './shapes';
import { makeSolid, stairsRamp, stepCount } from './shapes';
import type { Vec3 } from './solid';
import { bounds, isSound, pushPull, raycastSolid, volume } from './solid';

const RISES: Rise[] = ['x+', 'x-', 'z+', 'z-'];
const size = { x: 3, y: 2, z: 3 };
const uphill = (rise: Rise): Vec3 => {
  const sign = rise[1] === '+' ? 1 : -1;
  return rise[0] === 'x' ? [sign, 0, 0] : [0, 0, sign];
};
/** The height of the shape's top `along` metres uphill of its middle. */
const heightAt = (solid: Parameters<typeof raycastSolid>[0], rise: Rise, along: number) => {
  const [x, , z] = uphill(rise).map(n => n * along);
  return 10 - raycastSolid(solid, [x + 0.01, 10, z + 0.01], [0, -1, 0])!.distance;
};

describe.each(RISES)('when making a shape that rises towards %s', rise => {
  it('should make a sound ramp, high at the back', () => {
    const ramp = makeSolid('ramp', size, rise, 'm');
    expect(isSound(ramp)).toBe(true);
    expect(volume(ramp)).toBeCloseTo(9);
    expect(heightAt(ramp, rise, 1.4)).toBeGreaterThan(heightAt(ramp, rise, -1.4) + 1.5);
  });

  it('should make sound stairs and a ramp that follows them, inside their bounds', () => {
    const stairs = makeSolid('stairs', size, rise, 'm');
    expect(isSound(stairs)).toBe(true);
    const ramp = stairsRamp(stairs, rise)!;
    expect(isSound(ramp)).toBe(true);
    expect(bounds(ramp.vertices)).toEqual(bounds(stairs.vertices));
    const step = size.y / stepCount(size, rise);
    for (let along = -1.4; along <= 1.4; along += 0.2) {
      const gap = heightAt(stairs, rise, along) - heightAt(ramp, rise, along);
      expect(gap).toBeGreaterThan(-0.05);
      expect(gap).toBeLessThan(step + 0.05);
    }
  });
});

describe('when stairs are reshaped', () => {
  it('should collide as they look once a ramp no longer follows them', () => {
    const stairs = makeSolid('stairs', size, 'x+', 'm');
    const treads = stairs.faces.filter(f => f.loop.every(v => stairs.vertices[v][1] === 0.25));
    const raised = pushPull(stairs, treads[0].id, 6, true);
    if (!('solid' in raised)) throw new Error(raised.problem);
    expect(stairsRamp(raised.solid, 'x+')).toBeNull();
  });

  it('should make steps deep enough to stand on, and at least two', () => {
    expect(stepCount({ x: 1, y: 4, z: 1 }, 'x+')).toBe(5);
    expect(stepCount({ x: 4, y: 0.25, z: 1 }, 'x+')).toBe(2);
  });
});
