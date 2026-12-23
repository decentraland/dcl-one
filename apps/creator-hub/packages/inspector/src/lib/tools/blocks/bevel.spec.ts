import { bevelEdges, edgesOfFace } from './bevel';
import { insetFace } from './reshape';
import { makeSolid, stairsRamp } from './shapes';
import type { PushPull, Solid, Vec3 } from './solid';
import { boxSolid, findFace, pushPull, solidEdges, solidProblem, volume } from './solid';

const box = () => boxSolid({ x: 2, y: 2, z: 2 }, 'm');
const TOP = 1;
const NORTH = 4;

const done = (result: PushPull): Solid => {
  if ('problem' in result) throw new Error(result.problem);
  expect(solidProblem(result.solid)).toBeNull();
  return result.solid;
};
const edge = (...points: Vec3[]) => [points];
const EAST_TOP = edge([1, 2, -1], [1, 2, 1]);
const all = (solid: Solid) => solidEdges(solid).map(e => e.map(v => solid.vertices[v]));

describe('when bevelling edges', () => {
  it('should cut one edge off flat', () => {
    const solid = done(bevelEdges(box(), EAST_TOP, 0.5));
    expect(solid.faces).toHaveLength(7);
    expect(volume(solid)).toBeCloseTo(8 - 0.25);
  });

  it('should round one edge as a quarter circle', () => {
    const solid = done(bevelEdges(box(), EAST_TOP, 0.5, true));
    expect(solid.faces).toHaveLength(10);
    // Eight-sided quarter: a little less than the circle it stands for.
    const cut = 2 * 0.25 * (1 - Math.PI / 4);
    expect(8 - volume(solid)).toBeGreaterThan(cut);
    expect(8 - volume(solid)).toBeCloseTo(cut, 1);
    expect(solid.faces.filter(f => f.smooth)).toHaveLength(4);
  });

  it('should meet in the corners all round a face', () => {
    const solid = done(bevelEdges(box(), edgesOfFace(box(), findFace(box(), TOP)!), 0.5));
    expect(solid.faces).toHaveLength(10);
    const top = findFace(solid, TOP)!.loop.map(v => solid.vertices[v]);
    expect(top.every(([x, y, z]) => y === 2 && Math.abs(x) === 0.5 && Math.abs(z) === 0.5)).toBe(
      true,
    );
  });

  it.each([false, true])('should close the corners where three edges meet, round: %s', rounded => {
    const solid = done(bevelEdges(box(), all(box()), 0.25, rounded));
    expect(solid.faces.length).toBe(rounded ? 6 + 12 * 4 + 8 * 12 : 6 + 12 + 8);
    expect(volume(solid)).toBeLessThan(8);
  });

  it.each([false, true])('should go round a cylinder, round: %s', rounded => {
    const cylinder = makeSolid('cylinder', { x: 2, y: 2, z: 2 }, 'x+', 'm');
    const rim = edgesOfFace(cylinder, cylinder.faces[0]);
    const solid = done(bevelEdges(cylinder, rim, 0.2, rounded));
    expect(solid.faces).toHaveLength(26 + 24 * (rounded ? 4 : 1));
  });

  it('should fill an edge that goes inwards', () => {
    const inset = done(insetFace(box(), TOP, 0.5));
    const pit = done(pushPull(inset, TOP, -1));
    const floor = edgesOfFace(pit, findFace(pit, TOP)!);
    const solid = done(bevelEdges(pit, floor, 0.25));
    expect(volume(solid)).toBeGreaterThan(volume(pit));
  });

  it('should bevel slanted and stepped shapes', () => {
    const ramp = makeSolid('ramp', { x: 4, y: 2, z: 2 }, 'x+', 'm');
    const stairs = makeSolid('stairs', { x: 4, y: 2, z: 2 }, 'x+', 'm');
    const arch = makeSolid('arch', { x: 4, y: 3, z: 1 }, 'x+', 'm');
    for (const solid of [ramp, stairs, arch]) {
      for (const one of all(solid)) done(bevelEdges(solid, [one], 0.05, true));
      done(bevelEdges(solid, edgesOfFace(solid, solid.faces[0]), 0.05));
      done(bevelEdges(solid, edgesOfFace(solid, solid.faces[0]), 0.05, true));
    }
  });

  it('should stop where bevels would run past each other', () => {
    expect(bevelEdges(box(), all(box()), 1.2)).toEqual({ problem: 'collides' });
    expect('problem' in bevelEdges(box(), EAST_TOP, 2.5)).toBe(true);
  });

  it('should keep the other faces and measure in the scene', () => {
    const stretch = ([x, y, z]: Vec3): Vec3 => [x * 4, y, z];
    const back = ([x, y, z]: Vec3): Vec3 => [x / 4, y, z];
    const solid = done(bevelEdges(box(), EAST_TOP, 0.5, false, stretch, back));
    expect(findFace(solid, NORTH)).toBeDefined();
    expect(solid.vertices).toContainEqual([0.875, 2, 1]);
    expect(solid.vertices).toContainEqual([1, 1.5, 1]);
  });

  it('should leave stairs a smooth way up from the ground', () => {
    const stairs = makeSolid('stairs', { x: 4, y: 2, z: 2 }, 'x+', 'm');
    const noses = all(stairs).filter(([p, q]) => p[0] === q[0] && p[1] === q[1] && p[1] > 0);
    const front = noses.filter(([p]) => p[0] < 2);
    const solid = done(bevelEdges(stairs, front.slice(0, 1), 0.05));
    const ramp = stairsRamp(solid, 'x+')!;
    expect(ramp.vertices.filter(v => v[0] === -2 && v[1] > 0)).toHaveLength(0);
    expect(volume(ramp)).toBeCloseTo(volume(stairsRamp(stairs, 'x+')!), 0);
  });
});
