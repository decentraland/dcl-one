import type { TransformType } from '@dcl/ecs';
import { describe, expect, it } from 'vitest';

import type { Placement } from './place';
import { toScene } from './place';
import type { RowItem } from './repeat-item';
import { lengthAlong, modelBox, rowOf } from './repeat-item';
import type { Vec3 } from './solid';

const HALF = Math.SQRT1_2;
const placed = (rotation = { x: 0, y: 0, z: 0, w: 1 }, scale = [1, 1, 1]): Placement => [
  {
    position: { x: 9, y: 3, z: 9 },
    rotation,
    scale: { x: scale[0], y: scale[1], z: scale[2] },
    parent: 0,
  } as unknown as TransformType,
];
/** A fence panel 2 m long, off its origin to one side. */
const fence: RowItem = { box: { min: [0, 0, -0.1], max: [2, 1, 0.1] }, placement: placed() };
const post: RowItem = { box: { min: [-0.1, 0, -0.1], max: [0.1, 1, 0.1] }, placement: placed() };
const flat = () => 0;
const row = (
  item: RowItem,
  to: Vec3,
  every: number,
  turn = 0,
  stands: (at: Vec3) => number = flat,
) => rowOf(item, [[1, 0, 1], to], { every, turn, most: 50 }, stands);
/** Where a copy's box ends up in the scene. */
const spans = (item: RowItem, copies: ReturnType<typeof rowOf>) =>
  copies.map(copy => {
    const ends = [item.box.min, item.box.max].map(v => toScene([copy as TransformType], v));
    return [0, 1, 2].map(k => [ends[0][k], ends[1][k]].sort((a, b) => a - b));
  });

describe('when repeating an item along a line', () => {
  it('should lay panels end to end along it, whichever way it runs', () => {
    const along = spans(fence, row(fence, [7, 0, 1], 2));
    expect(along.map(([x]) => x.map(n => Math.round(n * 100) / 100))).toEqual([
      [1, 3],
      [3, 5],
      [5, 7],
    ]);
    for (const [, , z] of along) expect(z[0]).toBeCloseTo(0.9);
    const across = spans(fence, row(fence, [1, 0, 5], 2));
    expect(across).toHaveLength(2);
    expect(across[1][2][1]).toBeCloseTo(5);
    expect(across[0][0][0]).toBeCloseTo(0.9);
  });

  it('should stand narrow items on both ends', () => {
    const copies = row(post, [7, 0, 1], 2);
    expect(copies.map(c => Math.round(c.position.x * 100) / 100)).toEqual([1, 3, 5, 7]);
  });

  it('should keep the scale of the item, and go by how it lies and not by its turn', () => {
    // Turned a quarter in the scene and stretched, it still lies along the line.
    const item = { ...fence, placement: placed({ x: 0, y: HALF, z: 0, w: HALF }, [1.5, 2, 1]) };
    expect(lengthAlong(item, 0)).toBeCloseTo(3);
    expect(lengthAlong(item, 90)).toBeCloseTo(0.2);
    const [first] = spans(item, row(item, [7, 0, 1], 3));
    expect(first[0][0]).toBeCloseTo(1);
    expect(first[0][1]).toBeCloseTo(4);
    expect(first[1][1]).toBeCloseTo(2);
  });

  it('should stand each copy on what is under it, by its foot', () => {
    const steps = ([x]: Vec3) => (x > 4 ? 1 : 0);
    expect(row(post, [7, 0, 1], 2, 0, steps).map(c => c.position.y)).toEqual([0, 0, 1, 1]);
    const middled = { ...post, box: { min: [-0.1, -0.5, -0.1], max: [0.1, 0.5, 0.1] } } as RowItem;
    expect(row(middled, [7, 0, 1], 2)[0].position.y).toBeCloseTo(0.5);
  });

  it('should make one at least, and no more than it may', () => {
    expect(row(fence, [1.3, 0, 1], 2)).toHaveLength(1);
    expect(
      rowOf(
        post,
        [
          [0, 0, 0],
          [90, 0, 0],
        ],
        { every: 1, turn: 0, most: 50 },
        flat,
      ),
    ).toHaveLength(50);
  });
});

describe('when reading the size of a model', () => {
  const model = (gltf: object) => new TextEncoder().encode(JSON.stringify(gltf));
  const mesh = (accessor: number, name?: string) => ({
    name,
    primitives: [{ attributes: { POSITION: accessor } }],
  });

  it('should go through its nodes, as the scene shows it, without its collider', () => {
    const box = modelBox(
      model({
        nodes: [
          { translation: [1, 0, 0], scale: [2, 1, 1], children: [1, 2] },
          { mesh: 0 },
          { name: 'fence_collider', mesh: 1 },
        ],
        meshes: [mesh(0), mesh(1)],
        accessors: [
          { min: [0, 0, 0], max: [1, 1, 1] },
          { min: [-9, -9, -9], max: [9, 9, 9] },
        ],
      }),
    );
    expect(box!.min.map(n => n + 0)).toEqual([-3, 0, 0]);
    expect(box!.max).toEqual([-1, 1, 1]);
  });

  it('should read whole-number positions as the fractions they stand for', () => {
    const box = modelBox(
      model({
        nodes: [{ mesh: 0, matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 5, 1] }],
        meshes: [mesh(0)],
        accessors: [
          {
            min: [-32767, 0, -32767],
            max: [32767, 32767, 32767],
            normalized: true,
            componentType: 5122,
          },
        ],
      }),
    );
    expect(box).toEqual({ min: [-2, 0, 3], max: [2, 2, 7] });
  });

  it('should say nothing of a file it can’t read', () => {
    expect(modelBox(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(modelBox(model({ nodes: [{}] }))).toBeNull();
  });
});
