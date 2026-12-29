import { parseGltfJson } from '../../utils/gltf';
import type { Block } from './block';
import { bakeBlock, blockMesh, blockPath, canonicalBlock, isBlockPath, readBlock } from './block';
import type { Placement } from './place';
import { closestOnAxis, toLocal, toScene } from './place';
import { insetFace, moveCorners } from './reshape';
import { makeSolid } from './shapes';
import type { Solid, Vec3 } from './solid';
import { boxSolid, pushPull } from './solid';
import { fitUv, plainMaterial } from './surface';

const pulled = (solid: Solid, by: number, newSides = false) => {
  const result = pushPull(solid, 1, by, newSides);
  if ('problem' in result) throw new Error(result.problem);
  return result.solid;
};

const twoColours = (): Block => {
  const solid = pulled(boxSolid({ x: 2, y: 1, z: 1 }, 'grey'), 1.25, true);
  solid.faces[2] = { ...solid.faces[2], material: 'brick' };
  const materials = {
    grey: plainMaterial('#c4c4c4'),
    brick: plainMaterial('#ffffff', 'brick-0123456789abcdef.jpg'),
  };
  return { shapes: [{ solid }], materials };
};

/** A box with a square hole all the way through it from top to bottom. */
const withWindow = (): Solid => {
  const box = boxSolid({ x: 2, y: 1, z: 2 }, 'm');
  const [top, bottom] = [1, 2];
  const upper = insetFace(box, top, 0.5);
  if ('problem' in upper) throw new Error(upper.problem);
  const { vertices, faces, nextFaceId } = upper.solid;
  const inner = faces.find(f => f.id === top)!.loop;
  const below = inner.map(v => vertices.push([vertices[v][0], 0, vertices[v][2]]) - 1);
  const sides = inner.map((v, i) => {
    const j = (i + 1) % inner.length;
    return { id: nextFaceId + i, material: 'm', loop: [inner[j], v, below[i], below[j]] };
  });
  return {
    vertices,
    nextFaceId: nextFaceId + sides.length,
    faces: [
      ...faces.filter(f => f.id !== top).map(f => (f.id === bottom ? { ...f, holes: [below] } : f)),
      ...sides.map(s => ({ ...s, loop: s.loop.reverse() })),
    ],
  };
};

describe('when saving a block as a model', () => {
  it('should read back the same shape, face ids and materials', () => {
    const block = twoColours();
    expect(readBlock(bakeBlock(block))).toEqual(block);
  });

  it('should carry a hidden collider and one part per material', () => {
    const json = parseGltfJson(bakeBlock(twoColours())) as any;
    expect(json.nodes.map((n: any) => n.name)).toEqual(['block', 'block_collider']);
    expect(json.meshes[0].primitives).toHaveLength(2);
    expect(json.materials.map((m: any) => m.name)).toEqual(['grey', 'brick']);
    expect(json.meshes[1].primitives[0].material).toBeUndefined();
  });

  it('should name its texture by file, once', () => {
    const json = parseGltfJson(bakeBlock(twoColours())) as any;
    expect(json.images.map((i: any) => i.uri)).toEqual(['brick-0123456789abcdef.jpg']);
  });

  it('should make the same file for a shape reached another way', () => {
    const block = twoColours();
    const solid = pulled(pulled(block.shapes[0].solid, 0.5), -0.5);
    const there = bakeBlock(canonicalBlock(block));
    expect(bakeBlock(canonicalBlock({ ...block, shapes: [{ solid }] }))).toEqual(there);
  });

  it('should name the file by its content', async () => {
    const block = twoColours();
    const path = await blockPath(bakeBlock(block));
    expect(await blockPath(bakeBlock(block))).toBe(path);
    const other = { ...block, shapes: [{ solid: pulled(block.shapes[0].solid, 0.25) }] };
    expect(await blockPath(bakeBlock(other))).not.toBe(path);
    expect(isBlockPath(path)).toBe(true);
    expect(isBlockPath(path.replace('assets/blocks', 'assets/custom/my_item'))).toBe(true);
    expect(isBlockPath('assets/scene/block.glb')).toBe(false);
  });

  it('should find no block in a model without a sound source', () => {
    const block = twoColours();
    const { solid } = block.shapes[0];
    const broken = { ...block, shapes: [{ solid: { ...solid, faces: solid.faces.slice(1) } }] };
    expect(readBlock(bakeBlock(broken))).toBeNull();
    expect(readBlock(new Uint8Array(40))).toBeNull();
  });

  it('should find no block in a source that can’t number its next face', () => {
    const block = twoColours();
    const { solid } = block.shapes[0];
    const unnumbered = { ...solid, nextFaceId: undefined as unknown as number };
    expect(readBlock(bakeBlock({ ...block, shapes: [{ solid: unnumbered }] }))).toBeNull();
  });

  it('should read back a bent face with its texture fitted', () => {
    let solid = boxSolid({ x: 2, y: 2, z: 2 }, 'm');
    const moves: Array<[Vec3, Vec3]> = [
      [
        [1, 2, -1],
        [0, 0, 0.5],
      ],
      [
        [-1, 2, -1],
        [2, 0, 0],
      ],
    ];
    for (const [corner, by] of moves) {
      const moved = moveCorners(solid, [corner], by);
      if ('problem' in moved) throw new Error(moved.problem);
      solid = moved.solid;
    }
    const faces = solid.faces.map(f => ({ ...f, uv: fitUv(solid, f) }));
    for (const { uv } of faces) expect(Math.min(...uv.scale)).toBeGreaterThan(0.1);
    const materials = { m: plainMaterial('#ffffff') };
    const block = canonicalBlock({ shapes: [{ solid: { ...solid, faces } }], materials });
    expect(readBlock(bakeBlock(block))?.shapes[0].solid.faces).toHaveLength(faces.length);
  });

  it('should find no block in a file of another version', () => {
    const text = Buffer.from(bakeBlock(twoColours())).toString('latin1');
    expect(text).toContain('"version":1');
    const newer = Buffer.from(text.replace('"version":1', '"version":2'), 'latin1');
    expect(readBlock(new Uint8Array(newer))).toBeNull();
  });

  it('should keep openings and smooth faces', () => {
    const solid = withWindow();
    solid.faces[3] = { ...solid.faces[3], smooth: 40 };
    const block: Block = { shapes: [{ solid }], materials: { m: plainMaterial('#ffffff') } };
    expect(readBlock(bakeBlock(block))).toEqual(block);
  });

  it('should bend the shading of smooth faces round their corners only', () => {
    const material = { m: plainMaterial('#ffffff') };
    const solid = makeSolid('cylinder', { x: 2, y: 2, z: 2 }, 'x+', 'm');
    const { normals, positions } = blockMesh({ shapes: [{ solid }], materials: material });
    for (let i = 0; i < normals.length; i += 3) {
      const [x, y, z] = normals.subarray(i, i + 3);
      if (Math.abs(y) > 0.5) expect(Math.abs(y)).toBeCloseTo(1);
      else {
        // Straight out from the middle, as on a round one.
        expect(x).toBeCloseTo(positions[i], 2);
        expect(z).toBeCloseTo(positions[i + 2], 2);
      }
    }
  });

  it('should point every triangle out of the block', () => {
    const { positions, normals, indices } = blockMesh(twoColours());
    const at = (list: Float32Array, i: number) => Array.from(list.subarray(i * 3, i * 3 + 3));
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map(k => at(positions, indices[t + k]));
      const n = at(normals, indices[t]);
      const [u, v] = [b, c].map(p => p.map((x, k) => x - a[k]));
      const face = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
      ];
      expect(face.reduce((s, x, k) => s + x * n[k], 0)).toBeGreaterThan(0);
    }
  });
});

describe('when an entity is moved, turned and scaled under a parent', () => {
  const half = Math.SQRT1_2;
  const placement = [
    {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: half, z: 0, w: half },
      scale: { x: 2, y: 1, z: 0.5 },
    },
    {
      position: { x: -4, y: 0, z: 8 },
      rotation: { x: half, y: 0, z: 0, w: half },
      scale: { x: 1, y: 3, z: 1 },
    },
  ] as unknown as Placement;

  it('should turn like the engine: a quarter turn about y takes +z to +x', () => {
    toScene([placement[0]], [0, 0, 1], true).forEach((n, i) =>
      expect(n).toBeCloseTo([0.5, 0, 0][i]),
    );
  });

  it('should come back to the same local point and direction', () => {
    const v: Vec3 = [0.5, -1.25, 2];
    for (const direction of [false, true]) {
      toLocal(placement, toScene(placement, v, direction), direction).forEach((n, i) =>
        expect(n).toBeCloseTo(v[i]),
      );
    }
  });
});

describe('when following an axis with the pointer', () => {
  it('should give the point of the axis nearest to the ray', () => {
    const ray = { origin: [0, 5, -10] as Vec3, dir: [0, -0.2, 1] as Vec3 };
    expect(closestOnAxis(ray, [0, 0, 0], [0, 1, 0])).toBeCloseTo(3);
    expect(
      closestOnAxis(ray, [0, 0, 0], [0, -0.2, 1].map(n => n / Math.hypot(0.2, 1)) as Vec3),
    ).toBeNull();
  });
});
