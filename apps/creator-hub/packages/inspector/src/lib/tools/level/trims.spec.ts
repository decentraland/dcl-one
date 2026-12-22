import { insetFace } from './reshape';
import { archSolid, makeSolid } from './shapes';
import type { Solid, Vec3 } from './solid';
import { bounds, boxSolid, faceEdges, findFace, solidProblem, volume } from './solid';
import { pathLength, railingSolids, trimPath, trimSolid } from './trims';

const box = () => boxSolid({ x: 4, y: 3, z: 2 }, 'm');
const SOUTH = 3;
const TOP = 1;
const same = (v: Vec3) => v;

/** The edge of a face whose middle is at a point. */
const edgeAt = (solid: Solid, faceId: number, middle: Vec3) =>
  faceEdges(findFace(solid, faceId)!).find(([a, b]) =>
    middle.every((n, k) => Math.abs((solid.vertices[a][k] + solid.vertices[b][k]) / 2 - n) < 1e-3),
  )!;

const trim = (solid: Solid, faceId: number, middle: Vec3, around = true) =>
  trimPath(solid, faceId, edgeAt(solid, faceId, middle), around, same)!;

const sound = (solid: Solid | null) => {
  expect(solid && solidProblem(solid)).toBeNull();
  return solid!;
};

describe('when laying a trim', () => {
  it('should run a skirting around the foot of a block', () => {
    const path = trim(box(), SOUTH, [0, 0, -1]);
    expect(path).toMatchObject({ band: true, closed: true });
    expect(pathLength(path)).toBeCloseTo(12);
    const solid = sound(trimSolid(path, 0.2, 0.05, 'm'));
    const { min, max } = bounds(solid.vertices);
    expect(min).toEqual([-2.05, 0, -1.05]);
    expect(max).toEqual([2.05, 0.2, 1.05]);
  });

  it('should hang a cornice from the top of a wall', () => {
    const solid = sound(trimSolid(trim(box(), SOUTH, [0, 3, -1]), 0.2, 0.05, 'm'));
    const { min, max } = bounds(solid.vertices);
    expect([min[1], max[1]]).toEqual([2.8, 3]);
  });

  it('should keep to one edge when asked to', () => {
    const path = trim(box(), SOUTH, [0, 0, -1], false);
    expect(path.closed).toBe(false);
    const solid = sound(trimSolid(path, 0.2, 0.05, 'm'));
    expect(volume(solid)).toBeCloseTo(4 * 0.2 * 0.05);
  });

  it('should frame a level top on the inside', () => {
    const path = trim(box(), TOP, [0, 3, -1]);
    expect(path).toMatchObject({ band: false, closed: true });
    const { min, max } = bounds(sound(trimSolid(path, 0.2, 0.05, 'm')).vertices);
    expect(min).toEqual([-2, 3, -1]);
    expect(max).toEqual([2, 3.05, 1]);
  });

  it('should go up, over and down the opening of an arch and stop at the ground', () => {
    const arch = archSolid({ x: 4, y: 3, z: 1 }, 'x+', 'm');
    const wall = arch.faces.find(f => f.loop.length > 8)!;
    const jamb = faceEdges(wall).find(([a, b]) => {
      const [p, q] = [arch.vertices[a], arch.vertices[b]];
      return p[0] === q[0] && Math.abs(p[0]) < 2;
    })!;
    const path = trimPath(arch, wall.id, jamb, true, same)!;
    expect(path.closed).toBe(false);
    expect(path.points[0][1]).toBe(0);
    expect(path.points.at(-1)![1]).toBe(0);
    const { min, max } = bounds(sound(trimSolid(path, 0.1, 0.05, 'm')).vertices);
    expect(max[0] - min[0]).toBeCloseTo(3 + 0.2);
  });

  it('should refuse a frame wider than its face', () => {
    expect(trimSolid(trim(box(), TOP, [0, 3, -1]), 1.2, 0.05, 'm')).toBeNull();
  });

  it('should go round a cylinder', () => {
    const cylinder = makeSolid('cylinder', { x: 2, y: 2, z: 2 }, 'x+', 'm');
    const side = cylinder.faces[2];
    const foot = faceEdges(side).find(
      ([a, b]) => !cylinder.vertices[a][1] && !cylinder.vertices[b][1],
    )!;
    const path = trimPath(cylinder, side.id, foot, true, same)!;
    expect(path.points).toHaveLength(24);
    sound(trimSolid(path, 0.2, 0.05, 'm'));
  });

  it('should lie on a frame made by an inset', () => {
    const inset = insetFace(box(), TOP, 0.5);
    if ('problem' in inset) throw new Error(inset.problem);
    const face = findFace(inset.solid, TOP)!;
    sound(trimSolid(trimPath(inset.solid, TOP, faceEdges(face)[0], true, same)!, 0.1, 0.05, 'm'));
  });
});

describe('when putting up a railing', () => {
  const rails = (from: Vec3, to: Vec3, floor = (on: Vec3) => on[1]) =>
    railingSolids(from, to, { height: 1, spacing: 1 }, floor, 'm').map(sound);

  it('should space its posts evenly between both ends', () => {
    const solids = rails([0, 0, 0], [4, 0, 0]);
    expect(solids).toHaveLength(5 + 2);
    const { min, max } = bounds(solids.flatMap(s => s.vertices));
    expect(min).toEqual([-0.04, 0, -0.06]);
    expect(max).toEqual([4.04, 1, 0.06]);
  });

  it('should follow a slope at any angle, its posts on what is under them', () => {
    const solids = rails([0, 0, 0], [3, 2, 3], on => Math.floor(on[1]));
    expect(solids).toHaveLength(5 + 2);
    expect(bounds(solids[2].vertices).min[1]).toBe(1);
    const { max } = bounds(solids.flatMap(s => s.vertices));
    expect(max[1]).toBeGreaterThan(3);
  });
});
