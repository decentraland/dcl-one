import type { ManifoldToplevel } from 'manifold-3d';
import Module from 'manifold-3d';

import type { Shape } from './block';
import type { CombineKind } from './combine';
import { combineShapes } from './combine';
import { shapesIn } from './edits';
import type { Placement } from './place';
import type { FaceUv, Solid, SolidFace, Vec3 } from './solid';
import { boxSolid, dot, faceNormal, pushPull, solidProblem, volume } from './solid';
import { DEFAULT_UV, faceAxes, faceUvs } from './surface';

let manifold: ManifoldToplevel;

beforeAll(async () => {
  manifold = await Module();
  manifold.setup();
});

const box = (size: Vec3, material: string, at: Vec3 = [0, 0, 0]): Shape => {
  const solid = boxSolid({ x: size[0], y: size[1], z: size[2] }, material);
  return {
    solid: { ...solid, vertices: solid.vertices.map(v => v.map((n, i) => n + at[i]) as Vec3) },
  };
};

const combine = (kind: CombineKind, shapes: Shape[], tools: Shape[]) => {
  const result = combineShapes(manifold, { kind, shapes, tools });
  if ('problem' in result) throw new Error(result.problem);
  return result.shapes;
};

/** Where the texture sits at a point of a face. */
const uvAt = (solid: Solid, face: SolidFace, p: Vec3) =>
  faceUvs(
    { ...solid, vertices: [...solid.vertices, p] },
    {
      ...face,
      uv: { ...DEFAULT_UV, axes: faceAxes(faceNormal(solid, face)), ...face.uv },
      holes: [[solid.vertices.length]],
    },
  ).at(-1)!;

describe('when cutting a door and a window into a wall', () => {
  const wall = box([4, 3, 0.2], 'wall');
  const door = box([1, 2, 1], 'frame', [-1, 0, 0]);
  const window = box([1, 1, 1], 'frame', [1, 1, 0]);

  it('should leave one shape with whole polygons for faces', () => {
    const [{ solid }, ...rest] = combine('subtract', [wall], [door, window]);
    expect(rest).toHaveLength(0);
    expect(solidProblem(solid)).toBeNull();
    // Front and back, two sides, the top, the floor in two, three door sides, four window sides.
    expect(solid.faces).toHaveLength(14);
    expect(solid.faces.filter(f => f.holes)).toHaveLength(2);
    expect(volume(solid)).toBeCloseTo(4 * 3 * 0.2 - 2 * 0.2 - 0.2);
  });

  it('should keep the material of the block each face came from', () => {
    const [{ solid }] = combine('subtract', [wall], [door, window]);
    const count = (name: string) => solid.faces.filter(f => f.material === name).length;
    expect([count('wall'), count('frame')]).toEqual([7, 7]);
  });

  it('should keep every texture where it was, on the wall and on a turned cutter', () => {
    const uv: FaceUv = { scale: [1.5, 0.7], offset: [0.3, 0.1], rotation: 20 };
    const textured = (shape: Shape): Shape => ({
      solid: { ...shape.solid, faces: shape.solid.faces.map(f => ({ ...f, uv })) },
    });
    const turned: Placement = [
      {
        position: { x: 0.4, y: 0.5, z: 0 },
        rotation: { x: 0, y: 0, z: Math.sin(0.3), w: Math.cos(0.3) },
        scale: { x: 1, y: 1.3, z: 1 },
        parent: 0,
      } as unknown as Placement[number],
    ];
    const cutter = {
      block: { shapes: [textured(box([1, 1, 1], 'frame'))], materials: {} },
      placement: turned,
    };
    const target = textured(wall);
    const tools = shapesIn([], cutter);
    const [{ solid }] = combine('subtract', [target], tools);
    let compared = 0;
    for (const face of solid.faces) {
      const from = face.material === 'wall' ? target.solid : tools[0].solid;
      const sign = face.material === 'wall' ? 1 : -1;
      const normal = faceNormal(solid, face);
      const source = from.faces.find(f => dot(faceNormal(from, f), normal) * sign > 0.9999)!;
      for (const v of face.loop) {
        const [a, b] = [
          uvAt(solid, face, solid.vertices[v]),
          uvAt(from, source, solid.vertices[v]),
        ];
        expect(a[0]).toBeCloseTo(b[0], 3);
        expect(a[1]).toBeCloseTo(b[1], 3);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(30);
  });

  it('should cut all the way through into two shapes', () => {
    const pieces = combine('subtract', [wall], [box([1, 9, 1], 'frame', [0, -1, 0])]);
    expect(pieces).toHaveLength(2);
    for (const { solid } of pieces) expect(solid.faces).toHaveLength(6);
  });

  it('should leave shapes the cutter misses as they are', () => {
    const far = { ...box([1, 1, 1], 'far', [10, 0, 0]), stairs: 'x+' as const };
    expect(combine('subtract', [wall, far], [door])).toContain(far);
    expect(combineShapes(manifold, { kind: 'subtract', shapes: [far], tools: [door] })).toEqual({
      problem: 'apart',
    });
  });

  it('should refuse to cut everything away', () => {
    const all = box([9, 9, 9], 'frame', [0, -1, 0]);
    expect(combineShapes(manifold, { kind: 'subtract', shapes: [wall], tools: [all] })).toEqual({
      problem: 'empty',
    });
  });

  it('should give shapes that can be cut and pulled again', () => {
    const [once] = combine('subtract', [wall], [door]);
    const [twice] = combine('subtract', [once], [window]);
    expect(volume(twice.solid)).toBeCloseTo(4 * 3 * 0.2 - 2 * 0.2 - 0.2);
    const front = twice.solid.faces.find(f => f.holes)!;
    const pulled = pushPull(twice.solid, front.id, 0.1, false);
    expect('solid' in pulled && volume(pulled.solid)).toBeCloseTo((4 * 3 - 2 - 1) * 0.3);
  });
});

describe('when joining and intersecting', () => {
  const a = box([2, 2, 2], 'a');
  const b = box([2, 2, 2], 'b', [1, 1, 0]);

  it('should make overlapping blocks one shape', () => {
    const [{ solid }, ...rest] = combine('union', [a], [b]);
    expect(rest).toHaveLength(0);
    expect(volume(solid)).toBeCloseTo(16 - 2);
  });

  it('should make blocks that meet at a face one shape', () => {
    const [{ solid }, ...rest] = combine('union', [a], [box([2, 2, 2], 'b', [2, 0, 0])]);
    expect(rest).toHaveLength(0);
    expect(volume(solid)).toBeCloseTo(16);
  });

  it('should keep only what both cover', () => {
    const [{ solid }] = combine('intersect', [a], [b]);
    expect(volume(solid)).toBeCloseTo(2);
    expect(solid.faces).toHaveLength(6);
  });

  it('should say when blocks do not meet', () => {
    const tools = [box([1, 1, 1], 'b', [9, 0, 0])];
    for (const kind of ['union', 'intersect'] as const) {
      expect(combineShapes(manifold, { kind, shapes: [a], tools })).toEqual({ problem: 'apart' });
    }
  });
});
