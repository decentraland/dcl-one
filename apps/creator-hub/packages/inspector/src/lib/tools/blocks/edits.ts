import type { Block, Shape } from './block';
import type { Placement } from './place';
import { t } from '../../i18n';
import { toLocal, toScene } from './place';
import type { Rise } from './shapes';
import type { SolidFace, SolidProblem, Vec3 } from './solid';
import { along, dot, faceNormal, mapLoops, round, sub, volume } from './solid';
import type { BlockMaterial } from './surface';
import { DEFAULT_UV, materialName, movedUv } from './surface';

/** What a refused move tells the creator. */
export const PROBLEMS: Record<SolidProblem, string> = {
  empty: t('Nothing would be left of this part.'),
  collides: t('That would run into another part of the block.'),
  touches: t('That would end flat against another part of the block. Stop a step short of it.'),
  unsupported: t('This can’t go that far. Try a shorter move.'),
};

/** What a cut-out, a join or an overlap that can't be made tells the creator. */
export const COMBINE_PROBLEMS: Record<SolidProblem | 'apart', string> = {
  apart: t('These blocks don’t overlap, so nothing would change.'),
  empty: t('Nothing would be left of the first block.'),
  collides: t('The result would run into itself. Move one of the blocks a little and try again.'),
  touches: t(
    'Parts of the result would only touch. Move one of the blocks a little and try again.',
  ),
  unsupported: t(
    'These blocks meet at a line or a point. Move one of them a little and try again.',
  ),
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

/** Which way steps rise once moved, or null when they no longer stand upright along an axis. */
function movedRise(rise: Rise, move: (v: Vec3) => Vec3): Rise | null {
  const origin = move([0, 0, 0]);
  const direction = (v: Vec3) => {
    const d = move(v).map((x, i) => x - origin[i]);
    const length = Math.hypot(...d);
    return d.map(x => Math.round((x / length) * 1e4) / 1e4);
  };
  const sign = rise[1] === '+' ? 1 : -1;
  const [x, y, z] = direction(rise[0] === 'x' ? [sign, 0, 0] : [0, 0, sign]);
  if (y !== 0 || direction([0, 1, 0])[1] !== 1) return null;
  if (Math.abs(x) === 1) return x > 0 ? 'x+' : 'x-';
  if (Math.abs(z) === 1) return z > 0 ? 'z+' : 'z-';
  return null;
}

/** Faces shaded as one curve up to `degrees` between them, or flat for null. */
export const shade = (
  block: Block,
  target: { shape: number; faceId: number } | null,
  degrees: number | null,
): Block =>
  changeFaces(block, target, ({ smooth: _, ...face }) =>
    degrees ? { ...face, smooth: degrees } : face,
  );

export type Placed = { block: Block; placement: Placement };

/** Shapes with every point moved, looking the same. `back` is the way `there` turned round. */
function movedShapes(shapes: Shape[], there: (v: Vec3) => Vec3, back: (v: Vec3) => Vec3): Shape[] {
  return shapes.map(({ solid, stairs }) => {
    const vertices = solid.vertices.map(v => round(there(v)));
    const faces = solid.faces.map(face => ({
      ...face,
      uv: movedUv(face.uv ?? DEFAULT_UV, faceNormal(solid, face), back),
    }));
    const moved = { ...solid, vertices, faces };
    const rise = stairs && movedRise(stairs, there);
    // A mirrored copy would be inside out.
    return {
      ...(rise ? { stairs: rise } : {}),
      solid:
        volume(moved) < 0
          ? { ...moved, faces: faces.map(f => mapLoops(f, loop => loop.slice().reverse())) }
          : moved,
    };
  });
}

/** A block's shapes in another block's space, looking and standing as they do now. */
export const shapesIn = (target: Placement, { block, placement }: Placed): Shape[] =>
  movedShapes(
    block.shapes,
    v => toLocal(target, toScene(placement, v)),
    v => toLocal(placement, toScene(target, v)),
  );

/** A block as a mirror on a scene plane shows it, as a block of its own. */
export function mirrored({ block, placement }: Placed, point: Vec3, normal: Vec3): Placed {
  const reflect = (v: Vec3) => along(v, normal, -2 * dot(sub(v, point), normal));
  const [own, ...above] = placement;
  const [x, y, z] = toLocal(above, reflect(toScene(placement, [0, 0, 0])));
  const target: Placement = [{ ...own, position: { x, y, z } as typeof own.position }, ...above];
  const shapes = movedShapes(
    block.shapes,
    v => toLocal(target, reflect(toScene(placement, v))),
    v => toLocal(placement, reflect(toScene(target, v))),
  );
  return { block: { ...block, shapes }, placement: target };
}

/** The materials of several blocks; the same name is the same look. */
export const allMaterials = (blocks: Block[]): Block['materials'] =>
  Object.assign({}, ...blocks.map(b => b.materials));

/** Every block's shapes in the first one's space, looking and standing as they do now. */
export const mergeBlocks = ([target, ...others]: Placed[]): Block => ({
  shapes: [...target.block.shapes, ...others.flatMap(o => shapesIn(target.placement, o))],
  materials: allMaterials([target.block, ...others.map(o => o.block)]),
});
