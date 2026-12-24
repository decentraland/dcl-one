import { engine, Material, MeshRenderer, Transform } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math';

/**
 * What is around an open blueprint: a dark room with a grid for a floor. The engine has no
 * command to hide its landscape, sea and sky outside a preview, so the blueprint is drawn far
 * below them (`STAGE_DEPTH`) and this shuts them out. The room follows the camera, which so
 * never gets to a wall. It has no colliders: clicks go through.
 */

/** From the middle of the room to each wall. Its ceiling stays below the scene. */
const HALF = 900;
const WALL_COLOR = Color4.fromHexString('#3b3941ff');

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

const WALLS = [
  { at: Vector3.Up(), rotation: Quaternion.fromEulerDegrees(90, 0, 0) },
  { at: Vector3.Down(), rotation: Quaternion.fromEulerDegrees(90, 0, 0) },
  { at: Vector3.Right(), rotation: Quaternion.fromEulerDegrees(0, 90, 0) },
  { at: Vector3.Left(), rotation: Quaternion.fromEulerDegrees(0, 90, 0) },
  { at: Vector3.Forward(), rotation: Quaternion.Identity() },
  { at: Vector3.Backward(), rotation: Quaternion.Identity() },
];

type Room = { parent: Entity; grids: { entity: Entity; step: number }[] };
let room: Room | null = null;

/**
 * Build the room, with no size. It stays: a new one takes some frames to be drawn, in which an
 * opening blueprint would be in front of a white sky.
 */
export function setupRoom(): void {
  room = build();
  engine.addSystem(() => {
    if (room && Transform.get(room.parent).scale.x) follow(room);
  });
}

/** Show the room around `origin` (engine-world) and the camera, or hide it. */
export function setRoom(origin: Vector3 | null): void {
  if (!room) return;
  const transform = Transform.getMutable(room.parent);
  transform.scale = origin ? Vector3.One() : Vector3.Zero();
  if (!origin) return;
  transform.position = Vector3.create(0, origin.y, 0);
  follow(room);
}

/** Keeps the walls and the floor around the camera, with every line where it was. */
function follow({ parent, grids }: Room): void {
  const camera = Transform.getOrNull(engine.CameraEntity)?.position;
  if (!camera) return;
  const { position } = Transform.get(parent);
  const middle = snap(camera, 10, position.y);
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

function build(): Room {
  const parent = engine.addEntity();
  Transform.create(parent, { scale: Vector3.Zero() });
  for (const { at, rotation } of WALLS) {
    const wall = engine.addEntity();
    Transform.create(wall, {
      position: Vector3.scale(at, HALF),
      rotation,
      scale: Vector3.create(HALF * 2, HALF * 2, 1),
      parent,
    });
    MeshRenderer.setPlane(wall);
    Material.setBasicMaterial(wall, { diffuseColor: WALL_COLOR, castShadows: false });
  }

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
