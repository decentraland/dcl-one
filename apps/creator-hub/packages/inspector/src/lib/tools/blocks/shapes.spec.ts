import type { Rise } from './shapes';
import { makeSolid, stairsRamp, stepCount } from './shapes';
import { cutAround } from './reshape';
import type { Solid, Vec3 } from './solid';
import {
  bounds,
  dot,
  faceNormal,
  isSound,
  pushPull,
  raycastSolid,
  solidProblem,
  volume,
} from './solid';
import { faceUvs } from './surface';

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

  it('should collide as they look once one step is wider than the others', () => {
    const stairs = makeSolid('stairs', { x: 2, y: 2, z: 4 }, 'x+', 'm');
    const cut = cutAround(stairs, [-0.8, 0.1, 2], [1, 0, 0]);
    if (!('solid' in cut)) throw new Error(cut.problem);
    expect(stairsRamp(cut.solid, 'x+')).not.toBeNull();
    const side = cut.solid.faces.find(
      f =>
        faceNormal(cut.solid, f)[2] > 0.999 && f.loop.every(v => cut.solid.vertices[v][0] <= -0.8),
    )!;
    const wide = pushPull(cut.solid, side.id, 0.5);
    if (!('solid' in wide)) throw new Error(wide.problem);
    expect(stairsRamp(wide.solid, 'x+')).toBeNull();
  });

  it('should make steps deep enough to stand on, and at least two', () => {
    expect(stepCount({ x: 1, y: 4, z: 1 }, 'x+')).toBe(5);
    expect(stepCount({ x: 4, y: 0.25, z: 1 }, 'x+')).toBe(2);
  });
});

describe('when making a cylinder or an arch', () => {
  const uvsMeet = (solid: Solid) => {
    const curved = solid.faces.filter(f => f.smooth);
    const at = new Map<number, number[][]>();
    for (const face of curved) {
      faceUvs(solid, face).forEach((uv, i) => {
        at.set(face.loop[i], [...(at.get(face.loop[i]) ?? []), uv]);
      });
    }
    // Whole repeats apart is the same place on the texture.
    const apart = [...at.values()].flatMap(all => all.map(uv => Math.abs(uv[0] - all[0][0]) % 1));
    return Math.max(...apart.map(n => Math.min(n, 1 - n)));
  };

  it('should make a sound cylinder whose texture runs around it without a seam', () => {
    for (const x of [0.5, 2, 9]) {
      const solid = makeSolid('cylinder', { x, y: 3, z: 2 }, 'x+', 'm');
      expect(solidProblem(solid)).toBeNull();
      expect(uvsMeet(solid)).toBeLessThan(1e-3);
    }
  });

  it('should make a sound arch, high or low, each way', () => {
    for (const size of [
      { x: 4, y: 4, z: 0.5 },
      { x: 4, y: 1, z: 0.5 },
      { x: 0.5, y: 0.25, z: 0.25 },
    ]) {
      for (const rise of RISES) {
        const solid = makeSolid('arch', size, rise, 'm');
        expect(solidProblem(solid)).toBeNull();
        expect(bounds(solid.vertices).max[1]).toBeCloseTo(size.y);
      }
    }
  });

  it('should leave an opening wide and high enough to walk through', () => {
    const solid = makeSolid('arch', { x: 3, y: 3, z: 0.5 }, 'x+', 'm');
    expect(raycastSolid(solid, [-0.5, 1.9, -5], [0, 0, 1])).toBeNull();
    expect(raycastSolid(solid, [0.5, 0.1, -5], [0, 0, 1])).toBeNull();
    expect(raycastSolid(solid, [1.4, 1, -5], [0, 0, 1])).not.toBeNull();
  });
});

describe('on ground that falls away', () => {
  const KINDS = ['box', 'ramp', 'stairs', 'cylinder', 'arch'] as const;

  it('should reach down as a closed shape and look the same over its level', () => {
    for (const kind of KINDS) {
      const plain = makeSolid(kind, size, 'x+', 'a');
      const deep = makeSolid(kind, size, 'x+', 'a', 0.75);
      const { min, max } = bounds(deep.vertices);
      expect([min[1], max[1]]).toEqual([-0.75, 2]);
      expect(volume(deep)).toBeGreaterThan(volume(plain));
      expect(isSound(deep)).toBe(true);
      for (const v of plain.vertices.filter(p => p[1] > 0)) {
        expect(deep.vertices).toContainEqual(v);
      }
    }
  });

  it('should let a player climb the stairs from the ground, not from the bottom', () => {
    for (const rise of RISES) {
      const plain = stairsRamp(makeSolid('stairs', size, rise, 'a'), rise)!;
      const deep = stairsRamp(makeSolid('stairs', size, rise, 'a', 0.75), rise)!;
      // All but its back edge, which now ends lower.
      for (const v of plain.vertices.filter(p => p[1] > 0 || dot(p, uphill(rise)) < 0)) {
        expect(deep.vertices.some(w => Math.hypot(...w.map((n, i) => n - v[i])) < 1e-3)).toBe(true);
      }
    }
  });
});
