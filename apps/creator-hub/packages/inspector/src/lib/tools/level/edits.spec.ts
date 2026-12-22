import type { Block } from './block';
import { mergeBlocks, mirrored, paint } from './edits';
import { outsideScene, sceneBudget } from './limits';
import type { Placement } from './place';
import { toScene } from './place';
import { stairsRamp, stairsSolid } from './shapes';
import type { Vec3 } from './solid';
import { boxSolid, findFace, isSound, volume } from './solid';
import { faceUvs, fitUv, plainMaterial } from './surface';

const box = (): Block => ({
  shapes: [{ solid: boxSolid({ x: 2, y: 1, z: 1 }, 'a') }],
  materials: { a: plainMaterial('#ffffff', 'brick.jpg') },
});
const half = Math.SQRT1_2;
const placed = (x: number, scale: number[], turned = false) =>
  [
    {
      position: { x, y: 0, z: 0 },
      rotation: turned ? { x: 0, y: half, z: 0, w: half } : { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: scale[0], y: scale[1], z: scale[2] },
    },
  ] as unknown as Placement;

describe('when merging blocks', () => {
  it.each([
    ['turned and stretched', placed(5, [2, 1, 1], true)],
    ['mirrored', placed(5, [-1, 1, 1])],
  ])('should keep a %s block where it stands, with its texture', (_, there) => {
    const here = placed(1, [1, 2, 1]);
    const other = box();
    const merged = mergeBlocks([
      { block: box(), placement: here },
      { block: other, placement: there },
    ]);
    const [, moved] = merged.shapes;
    expect(isSound(moved.solid)).toBe(true);
    const [before] = other.shapes;
    for (const face of before.solid.faces) {
      const now = findFace(moved.solid, face.id)!;
      const uvs = faceUvs(moved.solid, now);
      const corners = now.loop.map(v => toScene(here, moved.solid.vertices[v]));
      face.loop.forEach((v, i) => {
        const at = toScene(there, before.solid.vertices[v]);
        const k = corners.findIndex(c => c.every((n, axis) => Math.abs(n - at[axis]) < 1e-3));
        expect(k).toBeGreaterThanOrEqual(0);
        faceUvs(before.solid, face)[i].forEach((n, axis) => expect(uvs[k][axis]).toBeCloseTo(n, 3));
      });
    }
    expect(volume(moved.solid)).toBeGreaterThan(0);
  });

  it.each([
    ['as they stand', placed(5, [1, 1, 1]), 'x+'],
    ['turned', placed(5, [1, 1, 1], true), 'z-'],
    ['mirrored', placed(5, [-1, 1, 1]), 'x-'],
  ])('should keep stairs smooth to walk up, %s', (_, there, rise) => {
    const solid = stairsSolid({ x: 4, y: 2, z: 1 }, 'x+', 'a');
    const stairs: Block = { shapes: [{ solid, stairs: 'x+' }], materials: box().materials };
    const merged = mergeBlocks([
      { block: box(), placement: placed(1, [1, 1, 1]) },
      { block: stairs, placement: there },
    ]);
    const moved = merged.shapes[1];
    expect(moved.stairs).toBe(rise);
    expect(stairsRamp(moved.solid, moved.stairs!)).not.toBeNull();
  });
});

describe('when texturing a face', () => {
  it('should cover it exactly once after a fit', () => {
    const [{ solid }] = box().shapes;
    const face = { ...solid.faces[0], uv: fitUv(solid, solid.faces[0]) };
    const uvs = faceUvs(solid, face);
    for (const axis of [0, 1]) {
      const values = uvs.map(uv => uv[axis]);
      expect(Math.max(...values) - Math.min(...values)).toBeCloseTo(1);
    }
  });

  it('should share one material between faces that look the same', () => {
    const block = paint(box(), { shape: 0, faceId: 1 }, () => plainMaterial('#FF0000'));
    const again = paint(block, { shape: 0, faceId: 2 }, () => plainMaterial('#ff0000'));
    const [{ solid }] = again.shapes;
    expect(findFace(solid, 1)!.material).toBe(findFace(solid, 2)!.material);
  });
});

describe('when checking a block against the scene', () => {
  // An L of three parcels around a missing one, away from the world's origin.
  const layout = {
    base: { x: 10, y: -4 },
    parcels: [
      { x: 10, y: -4 },
      { x: 11, y: -4 },
      { x: 10, y: -3 },
    ],
  };
  const at = (x: number, y: number, z: number) =>
    outsideScene(
      layout,
      [boxSolid({ x: 4, y: 1, z: 4 }, 'a')],
      (v: Vec3): Vec3 => [v[0] + x, v[1] + y, v[2] + z],
    );

  it('should allow it across parcels of the scene and up to their edge', () => {
    expect(at(16, 0, 8)).toBeNull();
    expect(at(2, 0, 2)).toBeNull();
  });

  it('should refuse the missing parcel, the outside and the sky', () => {
    expect(at(17, 0, 17)).toMatch(/parcels/);
    expect(at(1, 0, 2)).toMatch(/parcels/);
    expect(at(8, 60, 8)).toMatch(/height/);
  });

  it('should use the documented budgets', () => {
    expect(sceneBudget(1)).toMatchObject({ triangles: 10_000, materials: 20, textures: 10 });
  });
});

describe('when mirroring a block', () => {
  it.each([
    ['turned and stretched', placed(5, [2, 1, 1], true)],
    ['level', placed(5, [1, 1, 1])],
  ])('should stand a %s block on the other side of the plane', (_, placement) => {
    const block = {
      ...box(),
      shapes: [{ solid: stairsSolid({ x: 2, y: 1, z: 1 }, 'x+', 'a'), stairs: 'x+' as const }],
    };
    const plane: Vec3 = [7, 0, 0];
    const copy = mirrored({ block, placement }, plane, [1, 0, 0]);
    const at = (of: { block: Block; placement: Placement }) =>
      of.block.shapes[0].solid.vertices.map(v => toScene(of.placement, v));
    const seen = at({ block, placement });
    at(copy).forEach(([x, y, z], i) => {
      expect(x).toBeCloseTo(14 - seen[i][0]);
      expect([y, z]).toEqual([expect.closeTo(seen[i][1]), expect.closeTo(seen[i][2])]);
    });
    const [{ solid, stairs }] = copy.block.shapes;
    expect(isSound(solid)).toBe(true);
    expect(stairsRamp(solid, stairs!)).not.toBeNull();
  });
});
