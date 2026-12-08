import * as BABYLON from '@babylonjs/core';
import type { Emitter } from '../../utils/emitter';
import type { Entity } from '@dcl/ecs';
import type { Vector3 } from '@dcl/ecs-math';
import { Vector3 as DclVector3 } from '@dcl/ecs-math';

import type { SceneContext } from '../../babylon/decentraland/SceneContext';
import type { CameraManager } from '../../babylon/decentraland/camera';
import type { Gizmos } from '../../babylon/decentraland/GizmoManager';
import { getPointerCoords } from '../../babylon/decentraland/mouse-utils';
import { setupAxisHelper } from '../../babylon/setup/axisHelper';
import { GROUND_MESH_PREFIX } from '../../utils/scene';
import type { GizmoType } from '../../utils/gizmo';
import type {
  GroundPlane,
  IRenderer,
  RendererActivityTracking,
  RendererAnimation,
  RendererCamera,
  RendererDebug,
  RendererEvents,
  RendererGizmos,
  RendererMetrics,
  RendererViewport,
  SpawnPointController,
  SpawnPointTarget,
  Unsubscribe,
} from '../types';
import { createBabylonActivityTracking } from './activity';
import { computeEntitiesOutsideLayout, computeSceneMetrics } from './metrics';

const ZOOM_AXIS = new BABYLON.Vector3(0, 0, 1.1);

type AxisHelperHandle = { dispose(): void };

/**
 * Babylon implementation of IRenderer: a thin wiring layer over the Babylon modules.
 * Translates entity IDs to Babylon nodes so those objects never escape this file.
 */
export class BabylonRenderer implements IRenderer {
  // The bus lives on SceneContext so the input and gizmo code can emit onto it.
  readonly events: Emitter<RendererEvents>;

  readonly camera: RendererCamera;
  readonly gizmos: RendererGizmos;
  readonly metrics: RendererMetrics;
  readonly viewport: RendererViewport;
  readonly spawnPoints: SpawnPointController;
  readonly debug: RendererDebug;
  readonly activity: RendererActivityTracking;

  #axisHelper: AxisHelperHandle;
  #disposeSpeedBridge: () => void;
  #disposeCameraBridge: () => void;
  #disposed = false;

  constructor(
    private readonly context: SceneContext,
    private readonly cameraManager: CameraManager,
  ) {
    const scene = context.scene;
    const babylonGizmos = context.gizmos;
    const spawnPoints = context.spawnPoints;

    this.events = context.rendererEvents;
    this.camera = createCameraFacade(cameraManager, context);
    this.gizmos = createGizmosFacade(babylonGizmos);
    this.metrics = createMetricsFacade(scene, context);
    this.viewport = createViewportFacade(scene, context);
    this.spawnPoints = createSpawnPointsFacade(spawnPoints, babylonGizmos);
    this.debug = createDebugFacade(scene);
    this.activity = createBabylonActivityTracking(scene, cameraManager.getCamera());

    // The renderer owns the axis indicator, an editor visual; the inspector does not set it up.
    this.#axisHelper = setupAxisHelper(scene, () => {
      const camera = cameraManager.getCamera();
      const direction = camera.target.subtract(camera.position).normalize();
      return {
        alpha: Math.atan2(direction.x, direction.z),
        beta: Math.acos(direction.y),
      };
    });

    // Detach on dispose: the observable lives on the longer-lived CameraManager and would leak this bus.
    const speedEmitter = cameraManager.getSpeedChangeObservable();
    const onSpeed = (speed: number) => this.events.emit('cameraSpeedChange', { speed });
    speedEmitter.on('change', onSpeed);
    this.#disposeSpeedBridge = () => speedEmitter.off('change', onSpeed);

    // Emit cameraChange on every camera move, so framing and minimap state can mirror it.
    const babylonCamera = cameraManager.getCamera();
    const cameraObserver = babylonCamera.onViewMatrixChangedObservable.add(() => {
      this.events.emit('cameraChange', undefined);
    });
    this.#disposeCameraBridge = () =>
      babylonCamera.onViewMatrixChangedObservable.remove(cameraObserver);

    // Signal readiness in a microtask, so a subscriber made right after construction still receives it.
    queueMicrotask(() => {
      if (!this.#disposed) this.events.emit('ready', undefined);
    });
  }

  setSelection(_entities: Entity[]): void {
    // Selection is driven by the ECS Selection component; this method only stops callers reaching into Babylon.
  }

  async getPointerWorldPoint(ndc?: { x: number; y: number }): Promise<Vector3 | null> {
    const point = getPointerCoords(this.context.scene, ndc);
    return point ? DclVector3.create(point.x, point.y, point.z) : null;
  }

  async getEntityAnimations(entity: Entity): Promise<RendererAnimation[]> {
    const node = this.context.getEntityOrNull(entity);
    if (!node) return [];
    const container = await node.onGltfContainerLoaded();
    return container.animationGroups.map(group => ({
      name: group.name,
      // Babylon reports -1 for a group whose weight was never set (its "unset"
      // sentinel, not a real value) — omit it so the inspector default (1) applies.
      weight: group.weight >= 0 ? group.weight : undefined,
      speed: group.speedRatio,
      loop: group.loopAnimation,
      playing: group.isPlaying,
    }));
  }

  setGridVisible(visible: boolean): void {
    const layout = this.context.scene.getNodeByName('layout');
    layout?.setEnabled(visible);
  }

  dispose(): void {
    this.#disposed = true;
    this.#disposeSpeedBridge();
    this.#disposeCameraBridge();
    this.#axisHelper.dispose();
    this.events.all.clear();
  }
}

function createCameraFacade(cm: CameraManager, context: SceneContext): RendererCamera {
  return {
    getSpeed: () => cm.getSpeed(),
    reset: () => cm.resetCamera(),
    focusOnEntity: entity => {
      const node = context.getEntityOrNull(entity);
      if (node) cm.centerViewOnEntity(node);
    },
    setInvertRotation: invert => cm.setFreeCameraInvertRotation(invert),
    zoom: step => {
      const camera = cm.getCamera();
      const dir = camera.getDirection(ZOOM_AXIS);
      if (step < 0) dir.negateInPlace();
      camera.position.addInPlace(dir);
    },
    getPose: () => {
      const camera = cm.getCamera();
      return {
        position: DclVector3.create(camera.position.x, camera.position.y, camera.position.z),
        target: DclVector3.create(camera.target.x, camera.target.y, camera.target.z),
        fov: camera.fov,
      };
    },
    setPose: (position, target) => {
      const camera = cm.getCamera();
      camera.position.set(position.x, position.y, position.z);
      camera.setTarget(new BABYLON.Vector3(target.x, target.y, target.z));
    },
    setControlEnabled: enabled => {
      const camera = cm.getCamera();
      if (enabled) cm.reattachControl();
      else camera.detachControl();
    },
  };
}

function createGizmosFacade(g: Gizmos): RendererGizmos {
  return {
    isEnabled: () => g.isEnabled(),
    setEnabled: enabled => g.setEnabled(enabled),
    setMode: (mode: GizmoType) => g.setGizmoType(mode),
    isWorldAligned: () => g.isGizmoWorldAligned(),
    setWorldAligned: aligned => g.setGizmoWorldAligned(aligned),
    isWorldAlignmentDisabled: () => g.isGizmoWorldAlignmentDisabled(),
    onChange: (cb): Unsubscribe => g.onChange(cb),
  };
}

function createMetricsFacade(scene: BABYLON.Scene, context: SceneContext): RendererMetrics {
  return {
    getSceneMetrics: () => computeSceneMetrics(scene),
    getEntitiesOutsideLayout: () => computeEntitiesOutsideLayout(scene, context),
    onChange: (cb): Unsubscribe => {
      // Coalesce a synchronous burst (a scene load fires N mesh observables) into one microtask callback.
      let queued = false;
      const handler = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          cb();
        });
      };
      // Mesh lifecycle, async loads and the bounds visual's multi-material change triangle, material and texture counts.
      scene.onDataLoadedObservable.add(handler);
      scene.onMeshRemovedObservable.add(handler);
      scene.onNewMeshAddedObservable.add(handler);
      scene.onNewMultiMaterialAddedObservable.add(handler);
      scene.onMaterialRemovedObservable.add(handler);
      return () => {
        scene.onDataLoadedObservable.removeCallback(handler);
        scene.onMeshRemovedObservable.removeCallback(handler);
        scene.onNewMeshAddedObservable.removeCallback(handler);
        scene.onNewMultiMaterialAddedObservable.removeCallback(handler);
        scene.onMaterialRemovedObservable.removeCallback(handler);
      };
    },
  };
}

function createViewportFacade(scene: BABYLON.Scene, context: SceneContext): RendererViewport {
  return {
    onFrame: (cb): Unsubscribe => {
      const observer = scene.onAfterRenderObservable.add(() => cb());
      return () => scene.onAfterRenderObservable.remove(observer);
    },
    getGroundPlanes: (): GroundPlane[] =>
      scene.meshes
        .filter(mesh => mesh.name.startsWith(GROUND_MESH_PREFIX))
        .map(mesh => ({ x: mesh.absolutePosition.x, z: mesh.absolutePosition.z })),
    getEntityWorldPositions: (entities: Entity[]): Map<Entity, Vector3> => {
      const positions = new Map<Entity, Vector3>();
      for (const entity of entities) {
        const node = context.getEntityOrNull(entity);
        if (!node || !node.isEnabled()) continue;
        const p = node.absolutePosition;
        positions.set(entity, DclVector3.create(p.x, p.y, p.z));
      }
      return positions;
    },
  };
}

function createSpawnPointsFacade(
  sp: SceneContext['spawnPoints'],
  gizmos: Gizmos,
): SpawnPointController {
  const nodeFor = (index: number, target: SpawnPointTarget) =>
    target === 'cameraTarget' ? sp.getCameraTargetNode(index) : sp.getSpawnPointNode(index);

  return {
    getSelectedIndex: () => sp.getSelectedIndex(),
    getSelectedTarget: () => sp.getSelectedTarget() as SpawnPointTarget | null,
    isHidden: name => sp.isSpawnPointHidden(name),
    select: index => sp.selectSpawnPoint(index),
    selectCameraTarget: index => sp.selectCameraTarget(index),
    setVisible: (index, name, visible) => sp.setSpawnPointVisible(index, name, visible),
    onSelectionChange: cb =>
      sp.onSelectionChange(({ index, target }) =>
        cb({ index, target: target as SpawnPointTarget | null }),
      ),
    onVisibilityChange: cb => sp.onVisibilityChange(({ name, visible }) => cb({ name, visible })),
    attachGizmo: (index, target, onPositionChange) => {
      const node = nodeFor(index, target);
      if (!node) return;
      gizmos.attachToSpawnPoint(
        node,
        index,
        (i, p) => onPositionChange(i, DclVector3.create(p.x, p.y, p.z)),
        target,
      );
    },
    detachGizmo: () => gizmos.detachFromSpawnPoint(),
    setPosition: (index, target, position) => {
      const node = nodeFor(index, target);
      node?.position.set(position.x, position.y, position.z);
    },
  };
}

function createDebugFacade(scene: BABYLON.Scene): RendererDebug {
  return {
    isVisible: () => scene.debugLayer.isVisible(),
    toggle: () => {
      if (scene.debugLayer.isVisible()) scene.debugLayer.hide();
      else void scene.debugLayer.show({ showExplorer: true, embedMode: true });
    },
  };
}
