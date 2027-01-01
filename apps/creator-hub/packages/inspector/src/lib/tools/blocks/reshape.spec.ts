import { cutAround, hasPart, insetFace, moveCorners, sectionLines } from './reshape';
import { makeSolid } from './shapes';
import type { PushPull, Solid, Vec3 } from './solid';
import {
  boxSolid,
  canonical,
  faceNormal,
  pushPull,
  solidEdges,
  solidProblem,
  volume,
} from './solid';

const box = () => boxSolid({ x: 2, y: 2, z: 2 }, 'm');
const TOP = 1;

const done = (result: PushPull): Solid => {
  if ('problem' in result) throw new Error(result.problem);
  expect(solidProblem(result.solid)).toBeNull();
  return result.solid;
};

describe('when moving corners', () => {
  it('should split only the faces a moved corner bends', () => {
    const solid = done(moveCorners(box(), [[1, 2, 1]], [0, 1, 0]));
    // The top becomes two triangles; the two sides at that corner stay flat.
    expect(solid.faces).toHaveLength(7);
    expect(volume(solid)).toBeCloseTo(8 + 2 / 3);
  });

  it('should keep faces whole while an edge moves', () => {
    const solid = done(
      moveCorners(
        box(),
        [
          [1, 2, -1],
          [1, 2, 1],
        ],
        [0, -1, 0],
      ),
    );
    expect(solid.faces).toHaveLength(6);
    expect(volume(solid)).toBeCloseTo(6);
  });

  it('should close an edge onto its neighbour', () => {
    const solid = done(
      moveCorners(
        box(),
        [
          [1, 2, -1],
          [1, 2, 1],
        ],
        [0, -2, 0],
      ),
    );
    expect(solid.faces).toHaveLength(5);
    expect(volume(solid)).toBeCloseTo(4);
  });

  it('should come back to the same volume', () => {
    const [from, by]: Vec3[] = [
      [1, 2, 1],
      [0, 0.5, 0.25],
    ];
    const there = done(moveCorners(box(), [from], by));
    const back = done(moveCorners(there, [[1, 2.5, 1.25]], [0, -0.5, -0.25]));
    expect(volume(back)).toBeCloseTo(8);
  });

  it('should refuse to turn the block inside out', () => {
    const top: Vec3[] = [
      [1, 2, 1],
      [1, 2, -1],
      [-1, 2, 1],
      [-1, 2, -1],
    ];
    expect(moveCorners(box(), top, [0, -3, 0])).toHaveProperty('problem');
    expect(moveCorners(box(), [[1, 2, 1]], [-4, 0, -4])).toHaveProperty('problem');
  });

  it('should hold a texture where it is on the pieces of a face', () => {
    const solid = done(moveCorners(box(), [[1, 2, 1]], [0, 1, 0]));
    const top = solid.faces.filter(f => faceNormal(solid, f)[1] > 0.3);
    expect(top).toHaveLength(2);
    expect(top[0].uv?.axes).toBeDefined();
    expect(top[1].uv).toEqual(top[0].uv);
  });
});

describe('when insetting a face', () => {
  it('should leave a smaller copy with the same id in a frame of four', () => {
    const solid = done(insetFace(box(), TOP, 0.5));
    expect(solid.faces).toHaveLength(10);
    const inner = solid.faces.find(f => f.id === TOP)!;
    expect(inner.loop.every(v => Math.abs(Math.abs(solid.vertices[v][0]) - 0.5) < 1e-6)).toBe(true);
  });

  it('should let the copy sink into the block', () => {
    const solid = done(pushPull(done(insetFace(box(), TOP, 0.5)), TOP, -1, false));
    expect(volume(solid)).toBeCloseTo(8 - 1);
  });

  it('should refuse a frame wider than the face', () => {
    expect(insetFace(box(), TOP, 1)).toHaveProperty('problem');
    expect(insetFace(box(), TOP, 1.5)).toHaveProperty('problem');
  });

  it('should measure the frame where the block stands when it is stretched', () => {
    const solid = done(
      insetFace(
        box(),
        TOP,
        0.5,
        ([x, y, z]) => [x * 4, y, z],
        ([x, y, z]) => [x / 4, y, z],
      ),
    );
    const inner = solid.faces.find(f => f.id === TOP)!.loop.map(v => solid.vertices[v]);
    expect(Math.max(...inner.map(v => v[0]))).toBeCloseTo(0.875);
    expect(Math.max(...inner.map(v => v[2]))).toBeCloseTo(0.5);
  });
});

describe('when cutting around a block', () => {
  it('should split every side it crosses and keep the shape', () => {
    const solid = done(cutAround(box(), [0, 0.5, 0], [0, 1, 0]));
    expect(solid.faces).toHaveLength(10);
    expect(volume(solid)).toBeCloseTo(8);
    expect(sectionLines(box(), [0, 0.5, 0], [0, 1, 0])).toHaveLength(4);
  });

  it('should keep the cut in a saved block, and pull the new part on its own', () => {
    const cut = canonical(done(cutAround(box(), [0, 0.5, 0], [0, 1, 0])));
    const low = cut.faces.find(
      f => faceNormal(cut, f)[0] > 0.9 && f.loop.every(v => cut.vertices[v][1] < 0.6),
    )!;
    expect(volume(done(pushPull(cut, low.id, 1, false)))).toBeCloseTo(8 + 1);
  });

  it('should cut both posts of an arch', () => {
    const arch = makeSolid('arch', { x: 4, y: 4, z: 1 }, 'x+', 'm');
    const solid = done(cutAround(arch, [0, 0.5, 0], [0, 1, 0]));
    expect(solid.faces).toHaveLength(arch.faces.length + 8);
  });

  it('should refuse a plane that misses the block', () => {
    expect(cutAround(box(), [0, 5, 0], [0, 1, 0])).toHaveProperty('problem');
    expect(cutAround(box(), [0, 2, 0], [0, 1, 0])).toHaveProperty('problem');
  });
});

describe('when looking for a corner or an edge', () => {
  it('should find each edge both ways and no diagonal', () => {
    const solid = box();
    for (const [a, b] of solidEdges(solid)) {
      const part = [solid.vertices[a], solid.vertices[b]];
      expect(hasPart(solid, part)).toBe(true);
      expect(hasPart(solid, part.reverse())).toBe(true);
    }
    expect(
      hasPart(solid, [
        [1, 2, 1],
        [-1, 2, -1],
      ]),
    ).toBe(false);
    expect(hasPart(solid, [[9, 9, 9]])).toBe(false);
  });
});
