import { readGlbJson } from '../terrain/glb';
import type { Block } from './block';
import { bakeBlock, blockMesh, blockPath, canonicalBlock, isBlockPath, readBlock } from './block';
import type { Placement } from './place';
import { closestOnAxis, toLocal, toScene } from './place';
import type { Vec3 } from './solid';
import type { Solid } from './solid';
import { boxSolid, pushPull } from './solid';
import { plainMaterial } from './surface';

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

describe('when saving a block as a model', () => {
  it('should read back the same shape, face ids and materials', () => {
    const block = twoColours();
    expect(readBlock(bakeBlock(block))).toEqual(block);
  });

  it('should carry a hidden collider and one part per material', () => {
    const json = readGlbJson(bakeBlock(twoColours())) as any;
    expect(json.nodes.map((n: any) => n.name)).toEqual(['block', 'block_collider']);
    expect(json.meshes[0].primitives).toHaveLength(2);
    expect(json.materials.map((m: any) => m.name)).toEqual(['grey', 'brick']);
    expect(json.meshes[1].primitives[0].material).toBeUndefined();
  });

  it('should name its texture by file, once', () => {
    const json = readGlbJson(bakeBlock(twoColours())) as any;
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
    expect(isBlockPath(path.replace('assets/level', 'assets/custom/my_item'))).toBe(true);
    expect(isBlockPath('assets/scene/block.glb')).toBe(false);
  });

  it('should find no block in a model without a sound source', () => {
    const block = twoColours();
    const { solid } = block.shapes[0];
    const broken = { ...block, shapes: [{ solid: { ...solid, faces: solid.faces.slice(1) } }] };
    expect(readBlock(bakeBlock(broken))).toBeNull();
    expect(readBlock(new Uint8Array(40))).toBeNull();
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
