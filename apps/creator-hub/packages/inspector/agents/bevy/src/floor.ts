import { engine, Material, MeshRenderer, Transform } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Quaternion, Vector3 } from '@dcl/sdk/math';

/**
 * The floor under an open blueprint: a grid on nothing. The engine shows the blueprint alone, on a
 * plain colour (`/editor_isolate`). The grid follows the camera and has no colliders: clicks go
 * through.
 */

/**
 * The lines of the floor, as pictures that fade out towards their edge: the engine would show
 * lines that go on into the distance as a flicker of dots. Each picture moves by whole steps.
 */
const GRIDS = [
  { src: 'assets/grid_1m.png', size: 64, step: 1 },
  { src: 'assets/grid_10m.png', size: 200, step: 10 },
];
/** Under what stands on the floor, which would flicker with it. */
const GRID_Y = -0.01;

type Floor = { parent: Entity; grids: { entity: Entity; step: number }[] };
let floor: Floor | null = null;

/** Build the floor, with no size. It stays, so that it is there from the first frame. */
export function setupFloor(): void {
  floor = build();
  engine.addSystem(() => {
    if (floor && Transform.get(floor.parent).scale.x) follow(floor);
  });
}

export function setFloorShown(isShown: boolean): void {
  if (!floor) return;
  Transform.getMutable(floor.parent).scale = isShown ? Vector3.One() : Vector3.Zero();
  if (isShown) follow(floor);
}

/** Keeps the floor around the camera, with every line where it was. */
function follow({ parent, grids }: Floor): void {
  const camera = Transform.getOrNull(engine.CameraEntity)?.position;
  if (!camera) return;
  const { position } = Transform.get(parent);
  const middle = snap(camera, 10, 0);
  if (middle.x !== position.x || middle.z !== position.z) {
    Transform.getMutable(parent).position = middle;
  }
  for (const { entity, step } of grids) {
    const next = Vector3.subtract(
      snap(camera, step, GRID_Y),
      Vector3.create(middle.x, 0, middle.z),
    );
    const { position: current } = Transform.get(entity);
    if (next.x === current.x && next.z === current.z) continue;
    Transform.getMutable(entity).position = next;
  }
}

function snap({ x, z }: Vector3, step: number, y: number): Vector3 {
  return Vector3.create(Math.round(x / step) * step, y, Math.round(z / step) * step);
}

function build(): Floor {
  const parent = engine.addEntity();
  Transform.create(parent, { scale: Vector3.Zero() });
  const grids = GRIDS.map(({ src, size, step }, i) => {
    const entity = engine.addEntity();
    Transform.create(entity, {
      position: Vector3.create(0, GRID_Y * (i + 1), 0),
      rotation: Quaternion.fromEulerDegrees(90, 0, 0),
      scale: Vector3.create(size, size, 1),
      parent,
    });
    MeshRenderer.setPlane(entity);
    const texture = Material.Texture.Common({ src });
    Material.setBasicMaterial(entity, { texture, alphaTexture: texture, castShadows: false });
    return { entity, step };
  });
  return { parent, grids };
}
