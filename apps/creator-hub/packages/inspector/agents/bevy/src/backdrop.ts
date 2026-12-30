import { engine, Material, MeshRenderer, Transform } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Color3, Color4, Vector3 } from '@dcl/sdk/math';

/**
 * One colour behind an open blueprint, for a picture of it. The plain colour of the engine is
 * nearly black, on which the dark parts of a model would not show.
 */

/** Behind everything a blueprint can have, and wide enough for any window. */
const DISTANCE = 20_000;
const SIZE = 200_000;

/**
 * The engine grades and tone maps whatever it draws, unlit or not, which makes a dark color darker
 * and more saturated. Drawn this much brighter, the color of a card comes out as itself.
 */
const BRIGHTER = { r: 1.367, g: 1.274, b: 1.215 };

let backdrop: Entity | null = null;

/** Build the backdrop, with no size. It stays, so that it is there from the first frame. */
export function setupBackdrop(): void {
  backdrop = engine.addEntity();
  Transform.create(backdrop, { scale: Vector3.Zero() });
  MeshRenderer.setPlane(backdrop);
  engine.addSystem(() => {
    if (backdrop !== null && Transform.get(backdrop).scale.x) follow(backdrop);
  });
}

/** Show a backdrop of a color ('#rrggbb'), or none. */
export function setBackdrop(color: string | null): void {
  if (backdrop === null) return;
  Transform.getMutable(backdrop).scale = color ? Vector3.create(SIZE, SIZE, 1) : Vector3.Zero();
  if (!color) return;
  const { r, g, b } = Color3.fromHexString(color);
  Material.setBasicMaterial(backdrop, {
    diffuseColor: Color4.create(r * BRIGHTER.r, g * BRIGHTER.g, b * BRIGHTER.b),
    castShadows: false,
  });
  follow(backdrop);
}

/** Keeps the backdrop in front of the camera, far away. */
function follow(entity: Entity): void {
  const camera = Transform.getOrNull(engine.CameraEntity);
  if (!camera) return;
  const forward = Vector3.rotate(Vector3.Forward(), camera.rotation);
  const transform = Transform.getMutable(entity);
  transform.position = Vector3.add(camera.position, Vector3.scale(forward, DISTANCE));
  transform.rotation = camera.rotation;
}
