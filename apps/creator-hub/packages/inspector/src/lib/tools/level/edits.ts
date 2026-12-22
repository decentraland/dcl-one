import type { Block, Shape } from './block';
import type { Placement } from './place';
import { toLocal, toScene } from './place';
import type { SolidFace, SolidProblem, Vec3 } from './solid';
import { faceNormal, round, volume } from './solid';
import type { BlockMaterial } from './surface';
import { DEFAULT_UV, materialName, movedUv } from './surface';

/** What a refused move tells the creator. */
export const PROBLEMS: Record<SolidProblem, string> = {
  empty: 'Nothing would be left of this part.',
  collides: 'That would run into another part of the block.',
  touches: 'That would end flat against another part of the block. Stop a step short of it.',
  unsupported: 'This face can’t move there. Try a shorter move.',
};

/** The block with a change to one face, or to every face of every shape (`target` null). */
export function changeFaces(
  block: Block,
  target: { shape: number; faceId: number } | null,
  change: (face: SolidFace, shape: Shape) => SolidFace,
): Block {
  return {
    ...block,
    shapes: block.shapes.map((shape, i) => {
      if (target && target.shape !== i) return shape;
      const faces = shape.solid.faces.map(face =>
        !target || face.id === target.faceId ? change(face, shape) : face,
      );
      return { ...shape, solid: { ...shape.solid, faces } };
    }),
  };
}

/** The block with a material's faces looking different. */
export function paint(
  block: Block,
  target: { shape: number; faceId: number } | null,
  look: (now: BlockMaterial) => BlockMaterial,
): Block {
  const materials = { ...block.materials };
  const painted = changeFaces(block, target, face => {
    const next = look(block.materials[face.material]);
    const name = materialName(next);
    materials[name] = next;
    return { ...face, material: name };
  });
  return { ...painted, materials };
}

type Placed = { block: Block; placement: Placement };

/** Every block's shapes in the first one's space, looking and standing as they do now. */
export function mergeBlocks([target, ...others]: Placed[]): Block {
  const shapes = [...target.block.shapes];
  const materials = { ...target.block.materials };
  for (const { block, placement } of others) {
    Object.assign(materials, block.materials);
    const there = (v: Vec3) => toLocal(target.placement, toScene(placement, v));
    const back = (v: Vec3) => toLocal(placement, toScene(target.placement, v));
    for (const { solid } of block.shapes) {
      const vertices = solid.vertices.map(v => round(there(v)));
      const faces = solid.faces.map(face => ({
        ...face,
        uv: movedUv(face.uv ?? DEFAULT_UV, faceNormal(solid, face), back),
      }));
      const moved = { ...solid, vertices, faces };
      // A mirrored copy would be inside out.
      shapes.push({
        solid:
          volume(moved) < 0
            ? { ...moved, faces: faces.map(f => ({ ...f, loop: f.loop.slice().reverse() })) }
            : moved,
      });
    }
  }
  return { shapes, materials };
}
