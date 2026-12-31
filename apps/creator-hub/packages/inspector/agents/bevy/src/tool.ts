import {
  engine,
  Transform,
  MeshRenderer,
  Material,
  PointerLock,
  VisibilityComponent,
} from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Color3, Color4, Vector3 } from '@dcl/sdk/math';
import type { ToolOverlayLine } from '@dcl/inspector-bevy-protocol';

import { bus } from './bus';
import { getSceneOffset, pointerRay } from './gizmo';
import { createOverlayBoxes } from './overlay-boxes';
import { setToolCapturingPointer } from './tool-capture';
import { rayKey, segmentBoxes, type SegmentBox } from './tool-plan';

/**
 * The editor tool surface (terrain): streams the pointer ray to the host and draws the
 * tool's lines. Button presses are read by the host from the DOM: a release the engine
 * misses would otherwise leave a stroke running. The host computes hits against its own data; this only reports where
 * the pointer aims and draws what it is told. While it captures the pointer, gizmo.tsx leaves
 * the primary button to the tool (no pick, no gizmo grab).
 */

const LINE_WIDTH = 0.06;

let stream = false;
let lastRay: string | null = null;
/** Whether the engine may lock the mouse to turn the camera; the host decides. */
let cameraLockAllowed = true;

type Drawn = { entity: Entity; color: string; at: string };
type ColoredBox = SegmentBox & { color: ToolOverlayLine['color'] };

const overlays = createOverlayBoxes<Drawn, ColoredBox>({
  create: () => {
    const entity = engine.addEntity();
    MeshRenderer.setBox(entity);
    return { entity, color: '', at: '' };
  },
  place: (part, box) => {
    const { position: p, rotation: r } = box;
    const at = [p.x, p.y, p.z, r.x, r.y, r.z, r.w, box.length].join(',');
    if (part.at !== at) {
      part.at = at;
      Transform.createOrReplace(part.entity, {
        position: p,
        rotation: r,
        scale: Vector3.create(LINE_WIDTH, LINE_WIDTH, box.length),
      });
    }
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
  },
  setShown: (part, visible) => {
    VisibilityComponent.createOrReplace(part.entity, { visible });
  },
});

export function setToolPointer(capture: boolean, nextStream: boolean): void {
  setToolCapturingPointer(capture);
  stream = nextStream;
  lastRay = null;
}

export function setCameraLockAllowed(allowed: boolean): void {
  cameraLockAllowed = allowed;
}

export function setToolOverlay(id: string, lines: ToolOverlayLine[]): void {
  overlays.set(id, () => {
    const offset = getSceneOffset();
    return lines.flatMap(line =>
      segmentBoxes(line.points, offset).map(box => ({ ...box, color: line.color })),
    );
  });
}

export function setupToolSurface(): void {
  engine.addSystem(() => overlays.flush());
  // While the user edits, the camera turns only while the right button is held. The engine
  // also turns it after a quick right click (a click toggles mouse-look on, with the cursor
  // hidden, until the next one), so that lock is turned off. A scene write overrides the
  // engine's lock for that frame.
  engine.addSystem(() => {
    if (cameraLockAllowed) return;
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
