import { engine, Transform, MeshRenderer, Material, PointerLock } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Color3, Color4, Vector3 } from '@dcl/sdk/math';
import type { ToolOverlayLine } from '@dcl/inspector-bevy-protocol';

import { bus } from './bus';
import { getSceneOffset, pointerRay } from './gizmo';
import { setToolCapturingPointer } from './tool-capture';
import { rayKey, segmentBoxes } from './tool-plan';

/**
 * The editor tool surface (terrain): streams the pointer ray to the host and draws the
 * tool's lines. Button presses are read by the host from the DOM: a release the engine
 * misses would otherwise leave a stroke running. The host computes hits against its own data; this only reports where
 * the pointer aims and draws what it is told. While it captures the pointer, gizmo.tsx leaves
 * the primary button to the tool (no pick, no gizmo grab).
 */

const LINE_WIDTH = 0.06;

let stream = false;
let capture = false;
let lastRay: string | null = null;
/** Whether the host saw the camera button (right) held over the viewport. */
let cameraHeld = false;

type Drawn = { entity: Entity; color: string };
const overlays = new Map<string, Drawn[]>();

export function setToolPointer(nextCapture: boolean, nextStream: boolean): void {
  setToolCapturingPointer(nextCapture);
  capture = nextCapture;
  stream = nextStream;
  lastRay = null;
}

export function setToolCameraHeld(held: boolean): void {
  cameraHeld = held;
}

export function setToolOverlay(id: string, lines: ToolOverlayLine[]): void {
  const offset = getSceneOffset();
  const boxes = lines.flatMap(line =>
    segmentBoxes(line.points, offset).map(box => ({ ...box, color: line.color })),
  );
  const drawn = overlays.get(id) ?? [];
  while (drawn.length > boxes.length) engine.removeEntity(drawn.pop()!.entity);
  boxes.forEach((box, i) => {
    let part = drawn[i];
    if (!part) {
      part = { entity: engine.addEntity(), color: '' };
      MeshRenderer.setBox(part.entity);
      drawn.push(part);
    }
    Transform.createOrReplace(part.entity, {
      position: box.position,
      rotation: box.rotation,
      scale: Vector3.create(LINE_WIDTH, LINE_WIDTH, box.length),
    });
    const color = box.color.join(',');
    if (part.color !== color) {
      part.color = color;
      const c = Color3.create(...box.color);
      Material.setPbrMaterial(part.entity, {
        albedoColor: Color4.create(c.r, c.g, c.b, 1),
        emissiveColor: c,
        emissiveIntensity: 1,
      });
    }
  });
  if (drawn.length === 0) overlays.delete(id);
  else overlays.set(id, drawn);
}

export function setupToolSurface(): void {
  // While a tool works in the viewport the camera turns only while the right button is held.
  // The engine also turns it after a quick right click (a click toggles mouse-look on, with
  // the cursor hidden, until the next one), so any lock the host's held button does not
  // explain is turned off. A scene write overrides the engine's lock for that frame.
  engine.addSystem(() => {
    if ((!capture && !stream) || cameraHeld) return;
    if (PointerLock.getOrNull(engine.CameraEntity)?.isPointerLocked) {
      PointerLock.createOrReplace(engine.CameraEntity, { isPointerLocked: false });
    }
  });
  engine.addSystem(() => {
    if (!stream) return;
    const ray = pointerRay();
    if (ray === null) return;
    const offset = getSceneOffset();
    const origin = Vector3.subtract(ray.origin, offset);
    const direction = ray.dir;
    const key = rayKey(origin, direction);
    if (key === lastRay) return;
    lastRay = key;
    bus.postToPage({
      kind: 'tool-ray',
      origin: { x: origin.x, y: origin.y, z: origin.z },
      direction: { x: direction.x, y: direction.y, z: direction.z },
    });
  });
}
