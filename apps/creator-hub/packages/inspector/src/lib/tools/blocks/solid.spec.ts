import type { Solid, Vec3 } from './solid';
import {
  boxSolid,
  faceNormal,
  findFace,
  isSound,
  pushPull as tryPushPull,
  raycastSolid,
  solidEdges,
  triangulate,
  volume,
} from './solid';

/** The moved solid, or null when the move is refused. */
const pushPull = (...args: Parameters<typeof tryPushPull>) => {
  const result = tryPushPull(...args);
  return 'solid' in result ? result.solid : null;
};

const box = () => boxSolid({ x: 2, y: 2, z: 2 }, 'grey');
const facing = (solid: Solid, dir: Vec3) =>
  solid.faces.filter(f => faceNormal(solid, f).every((n, i) => Math.abs(n - dir[i]) < 1e-6));
const top = (solid: Solid) => facing(solid, [0, 1, 0]);
const centreOf = (solid: Solid, loop: number[], axis: number) =>
  loop.reduce((s, v) => s + solid.vertices[v][axis], 0) / loop.length;

/** A 2 m box with a second storey: its east side is a lower and an upper face. */
const twoStoreys = () => {
  const solid = pushPull(box(), top(box())[0].id, 2, true)!;
  const [lower, upper] = facing(solid, [1, 0, 0]).sort(
    (a, b) => centreOf(solid, a.loop, 1) - centreOf(solid, b.loop, 1),
  );
  return { solid, lower, upper };
};

describe('when making a box', () => {
  it('should be a closed solid of the asked size, faces pointing out', () => {
    expect(isSound(box())).toBe(true);
    expect(volume(box())).toBeCloseTo(8);
    expect(solidEdges(box())).toHaveLength(12);
  });
});

describe('when pushing or pulling a face', () => {
  it('should stay a six-sided box when its sides follow', () => {
    for (const face of box().faces) {
      for (const [by, size] of [
        [1, 12],
        [-1.5, 2],
      ]) {
        const solid = pushPull(box(), face.id, by)!;
        expect(volume(solid)).toBeCloseTo(size);
        expect(solid.vertices).toHaveLength(8);
        expect(solid.faces.map(f => f.id)).toEqual([1, 2, 3, 4, 5, 6]);
      }
    }
  });

  it('should add four sides when extruding, and keep the face id and material', () => {
    const { solid } = twoStoreys();
    expect(solid.faces).toHaveLength(10);
    expect(volume(solid)).toBeCloseTo(16);
    expect(findFace(solid, 1)).toBeDefined();
    expect(new Set(solid.faces.map(f => f.material))).toEqual(new Set(['grey']));
    expect(solid.nextFaceId).toBe(11);
  });

  it('should make an L shape from the upper storey', () => {
    const { solid, upper } = twoStoreys();
    const out = pushPull(solid, upper.id, 1)!;
    expect(volume(out)).toBeCloseTo(20);
    // The roof followed; the overhang got an underside.
    expect(top(out)).toHaveLength(1);
    expect(facing(out, [0, -1, 0])).toHaveLength(2);
  });

  it('should leave a ledge when the upper storey is pushed in', () => {
    const { solid, upper } = twoStoreys();
    const inward = pushPull(solid, upper.id, -0.5)!;
    expect(volume(inward)).toBeCloseTo(14);
    expect(top(inward)).toHaveLength(2);
  });

  it('should undo itself when pushed back by the same distance', () => {
    const { solid, upper } = twoStoreys();
    const back = pushPull(pushPull(solid, upper.id, 1)!, upper.id, -1)!;
    expect(volume(back)).toBeCloseTo(16);
    expect(back.faces).toHaveLength(solid.faces.length);
    expect(back.vertices).toHaveLength(solid.vertices.length);
  });

  it('should refuse a push that flattens or turns the block inside out', () => {
    expect(pushPull(box(), 1, -2)).toBeNull();
    expect(pushPull(box(), 1, -3)).toBeNull();
    const { solid, upper } = twoStoreys();
    expect(pushPull(solid, upper.id, -2)).toBeNull();
    expect(pushPull(solid, upper.id, -5)).toBeNull();
  });

  it('should refuse a face pulled through another part of the block', () => {
    // A U: two towers on a base, then one tower's inner side pulled into the other tower.
    let solid = boxSolid({ x: 2, y: 1, z: 2 }, 'grey');
    solid = pushPull(solid, 5, 2, true)!; // a second bay to the east
    solid = pushPull(solid, 5, 2, true)!; // and a third
    const roofs = top(solid).sort(
      (a, b) => centreOf(solid, a.loop, 0) - centreOf(solid, b.loop, 0),
    );
    solid = pushPull(solid, roofs[0].id, 2)!;
    solid = pushPull(solid, roofs[2].id, 2)!;
    const inner = facing(solid, [1, 0, 0]).find(f => centreOf(solid, f.loop, 0) < 2)!;
    expect(pushPull(solid, inner.id, 1)).not.toBeNull();
    expect(tryPushPull(solid, inner.id, 2)).toEqual({ problem: 'touches' });
    expect(pushPull(solid, inner.id, 3)).toBeNull();
  });

  it('should stay sound through a long run of random edits', () => {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let run = 0; run < 40; run++) {
      let solid = box();
      let applied = 0;
      for (let step = 0; step < 25; step++) {
        const face = solid.faces[Math.floor(random() * solid.faces.length)];
        const by = Math.round((random() * 4 - 2) * 4) / 4;
        const before = volume(solid);
        const next = pushPull(solid, face.id, by, random() < 0.4);
        if (!next) continue;
        expect(isSound(next)).toBe(true);
        if (by !== 0) expect(Math.sign(volume(next) - before)).toBe(Math.sign(by));
        solid = next;
        applied++;
      }
      expect(applied).toBeGreaterThan(5);
    }
  });
});

describe('when splitting a face into triangles', () => {
  it('should cover a concave face with corners along an edge', () => {
    const vertices: Vec3[] = [
      [0, 0, 0],
      [0, 0, 3],
      [1, 0, 3],
      [1, 0, 1],
      [2, 0, 1],
      [3, 0, 1],
      [3, 0, 0],
    ];
    const triangles = triangulate(vertices, { loop: [0, 1, 2, 3, 4, 5, 6] });
    expect(triangles).toHaveLength(15);
    let area = 0;
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = triangles.slice(t, t + 3).map(v => vertices[v]);
      area += ((b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2])) / 2;
    }
    expect(area).toBeCloseTo(5);
  });
});

describe('when casting a ray', () => {
  it('should hit the nearest face from outside, not its back', () => {
    const hit = raycastSolid(box(), [5, 1, 0], [-1, 0, 0]);
    expect(hit).toMatchObject({ faceId: 5, distance: 4 });
    expect(raycastSolid(box(), [5, 5, 0], [-1, 0, 0])).toBeNull();
  });
});
