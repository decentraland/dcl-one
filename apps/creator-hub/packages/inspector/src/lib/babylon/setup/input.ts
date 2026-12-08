import * as BABYLON from '@babylonjs/core';

import type { EcsEntity } from '../decentraland/EcsEntity';
import { snapManager } from '../decentraland/snap-manager';
import { keyState, Keys } from '../decentraland/keys';
import { createSpawnPointManager } from '../decentraland/spawn-point-manager';

let isSnapEnabled = snapManager.isEnabled();
let isShiftKeyDown = false;
let clickStartTimer: ReturnType<typeof setTimeout>;
let isDragging = false;

export function initKeyboard(canvas: HTMLCanvasElement, scene: BABYLON.Scene) {
  canvas.addEventListener('keydown', e => {
    keyState[Keys.KEY_SHIFT] = e.shiftKey;
    keyState[Keys.KEY_CTRL] = e.ctrlKey;
    keyState[Keys.KEY_ALT] = e.altKey;
    keyState[e.keyCode] = true;
    if (e.shiftKey) {
      isSnapEnabled = snapManager.toggle();
      isShiftKeyDown = true;
    }
  });

  canvas.addEventListener('keyup', e => {
    if (isShiftKeyDown) {
      snapManager.setEnabled(!isSnapEnabled);
      isShiftKeyDown = false;
    }

    keyState[Keys.KEY_SHIFT] = e.shiftKey;
    keyState[Keys.KEY_CTRL] = e.ctrlKey;
    keyState[Keys.KEY_ALT] = e.altKey;
    keyState[e.keyCode] = false;
  });

  canvas.addEventListener('blur', () => {
    keyState[Keys.KEY_SHIFT] = false;
    keyState[Keys.KEY_CTRL] = false;
    keyState[Keys.KEY_ALT] = false;
  });

  canvas.addEventListener('contextmenu', e => {
    keyState[Keys.KEY_CTRL] = e.ctrlKey;
  });

  scene.onPointerObservable.add(e => {
    if (e.type === BABYLON.PointerEventTypes.POINTERDOWN) {
      const evt = e.event as PointerEvent;
      scene.getEngine().getRenderingCanvas()!.focus();
      if (evt.button === 0)
        interactWithScene(scene, 'pointerDown', evt.offsetX, evt.offsetY, evt.pointerId);
    } else if (e.type === BABYLON.PointerEventTypes.POINTERUP) {
      const evt = e.event as PointerEvent;
      if (evt.button === 0)
        interactWithScene(scene, 'pointerUp', evt.offsetX, evt.offsetY, evt.pointerId);
    }
  });
}

function isEcsEntity(x: any): x is EcsEntity {
  return 'isDCLEntity' in x;
}

function findParentEntity<T extends BABYLON.Node & { isDCLEntity?: boolean }>(
  node: T,
): EcsEntity | null {
  let parent: BABYLON.Node | null = node.parent;

  while (parent && !isEcsEntity(parent)) {
    parent = parent.parent;

    if (!parent) return null;
  }

  return (parent as any) || null;
}

/** The ECS entity at a viewport position, resolved the way a click-pick resolves it. */
export function pickEntityAt(
  scene: BABYLON.Scene,
  x: number,
  y: number,
): { entity: EcsEntity; mesh: BABYLON.AbstractMesh; point: BABYLON.Vector3 | null } | null {
  const pickingResult = scene.pick(x, y, void 0, false);
  const mesh = pickingResult?.pickedMesh;
  if (!mesh || createSpawnPointManager(scene).isMeshSpawnPoint(mesh)) return null;
  const entity = findParentEntity(mesh);
  return entity ? { entity, mesh, point: pickingResult.pickedPoint } : null;
}

function getSceneContext(scene: BABYLON.Scene) {
  const ecsEntity = scene.transformNodes.find(n => isEcsEntity(n));
  return ecsEntity ? (ecsEntity.context.deref() ?? null) : null;
}

function startDragDetection(): void {
  clickStartTimer = setTimeout(() => {
    isDragging = true;
  }, 150);
}

function resetDragDetection(): void {
  clearTimeout(clickStartTimer);
  isDragging = false;
}

export function interactWithScene(
  scene: BABYLON.Scene,
  pointerEvent: 'pointerUp' | 'pointerDown',
  x: number,
  y: number,
  _pointerId: number,
) {
  const pickingResult = scene.pick(x, y, void 0, false);

  const mesh = pickingResult!.pickedMesh;

  // The renderer picks and classifies, then emits a semantic `pick` event; the inspector owns the ECS response.

  const spawnPointManager = createSpawnPointManager(scene);
  if (mesh && spawnPointManager.isMeshSpawnPoint(mesh)) {
    if (pointerEvent === 'pointerDown') {
      startDragDetection();
    } else if (pointerEvent === 'pointerUp') {
      if (!isDragging) {
        const spawnPointIndex = spawnPointManager.findSpawnPointByMesh(mesh);
        const context = getSceneContext(scene);
        if (spawnPointIndex !== null && context) {
          const isCameraTarget = spawnPointManager.isMeshCameraTarget(mesh);
          const currentIndex = spawnPointManager.getSelectedIndex();
          const currentTarget = spawnPointManager.getSelectedTarget();
          const sameSelection =
            currentIndex === spawnPointIndex &&
            currentTarget === (isCameraTarget ? 'cameraTarget' : 'position');

          if (sameSelection) {
            spawnPointManager.selectSpawnPoint(null);
          } else if (isCameraTarget) {
            spawnPointManager.selectCameraTarget(spawnPointIndex);
          } else {
            spawnPointManager.selectSpawnPoint(spawnPointIndex);
          }
          context.rendererEvents.emit('pick', {
            target: { kind: 'spawnPoint', selected: !sameSelection },
            modifiers: { multi: false },
          });
        }
      }
      resetDragDetection();
    }
    return;
  }

  const entity = mesh && findParentEntity(mesh);

  // With a gizmo on a spawn point, clicking a gizmo mesh must not deselect it.
  const context = getSceneContext(scene);
  const gizmoAttachedToSpawn = context?.gizmos.isAttachedToSpawnPoint() ?? false;

  if (entity && pointerEvent === 'pointerDown') {
    startDragDetection();
  } else if (!entity && mesh && gizmoAttachedToSpawn && pointerEvent === 'pointerDown') {
    // Unknown mesh picked, likely a gizmo: start drag detection so the gizmo drag works.
    startDragDetection();
  } else if (
    entity &&
    pointerEvent === 'pointerUp' &&
    !isDragging &&
    !entity.isLocked() &&
    !entity.isHidden() &&
    context
  ) {
    spawnPointManager.selectSpawnPoint(null);
    context.rendererEvents.emit('pick', {
      target: { kind: 'entity', entity: entity.entityId },
      modifiers: { multi: !!keyState[Keys.KEY_CTRL] || !!keyState[Keys.KEY_SHIFT] },
    });
  } else if (
    !entity &&
    pointerEvent === 'pointerUp' &&
    !isDragging &&
    // With a gizmo on a spawn point, suppress deselection only when a mesh was picked (not the sky).
    !(gizmoAttachedToSpawn && mesh) &&
    context
  ) {
    spawnPointManager.selectSpawnPoint(null);
    context.rendererEvents.emit('pick', {
      target: { kind: 'empty' },
      modifiers: { multi: false },
    });
  }

  if (pointerEvent === 'pointerUp') {
    resetDragDetection();
  }
}
