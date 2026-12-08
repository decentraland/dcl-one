import { createEmitter } from '../../utils/emitter';
import {
  GizmoManager as BabylonGizmoManager,
  Vector3,
  TransformNode,
  Quaternion,
} from '@babylonjs/core';
import { Vector3 as DclVector3 } from '@dcl/ecs-math';
import { GizmoType } from '../../utils/gizmo';
import type { RendererEvents } from '../../renderer/types';
import type { SceneContext } from './SceneContext';
import type { EcsEntity } from './EcsEntity';
import { GizmoType as TransformerType } from './gizmos/types';
import type { IGizmoTransformer } from './gizmos';
import { FreeGizmo, PositionGizmo, RotationGizmo, ScaleGizmo } from './gizmos';
import { snapManager, snapPosition, snapRotation, snapScale } from './snap-manager';
import { getLayoutManager } from './layout-manager';

export function createGizmoManager(context: SceneContext) {
  const events = createEmitter<{ change: void }>();

  let selectedEntities: EcsEntity[] = [];
  let isEnabled = true;
  let currentTransformer: IGizmoTransformer | null = null;
  let isUpdatingFromGizmo = false;

  let attachedSpawnPointIndex: number | null = null;
  let attachedSpawnPointTarget: 'position' | 'cameraTarget' = 'position';
  let onSpawnPointPositionChange: ((index: number, position: Vector3) => void) | null = null;
  let spawnPointDragStartPosition: Vector3 | null = null;
  let spawnPointAllowedAxes: Set<'x' | 'y' | 'z'> | null = null;
  const spawnPointSubGizmoObservers: Array<() => void> = [];

  function cleanupSubGizmoObservers(): void {
    for (const cleanup of spawnPointSubGizmoObservers) cleanup();
    spawnPointSubGizmoObservers.length = 0;
  }

  const gizmoManager = new BabylonGizmoManager(context.scene);
  gizmoManager.usePointerToAttachGizmos = false;

  const positionTransformer = new PositionGizmo(gizmoManager, snapPosition);
  const rotationTransformer = new RotationGizmo(gizmoManager, snapRotation);
  const scaleTransformer = new ScaleGizmo(gizmoManager, snapScale, () => {
    if (selectedEntities.length === 0) return false;
    return selectedEntities.some(
      e => !!context.editorComponents.TransformConfig.getOrNull(e.entityId)?.porportionalScaling,
    );
  });
  const freeTransformer = new FreeGizmo(context.scene);

  let isGizmoWorldAligned = true;
  const isGizmoWorldAlignmentDisabled = false;

  function getWorldRotation(entity: EcsEntity): Quaternion {
    if (!entity.rotationQuaternion) return Quaternion.Identity();

    if (!entity.parent || !(entity.parent instanceof TransformNode)) {
      return entity.rotationQuaternion.clone();
    }

    const parent = entity.parent as TransformNode;
    const parentWorldRotation =
      parent.rotationQuaternion || Quaternion.FromRotationMatrix(parent.getWorldMatrix());
    const entityLocalRotation = entity.rotationQuaternion || Quaternion.Identity();

    return parentWorldRotation.multiply(entityLocalRotation);
  }

  function syncGizmoRotation(
    gizmoNode: TransformNode,
    entities: EcsEntity[],
    isWorldAligned: boolean,
  ): void {
    if (entities.length === 0) return;

    const useLocalRotation =
      !isWorldAligned &&
      entities.length === 1 &&
      entities[0].rotationQuaternion &&
      gizmoNode.rotationQuaternion;

    if (useLocalRotation) {
      const worldRotation = getWorldRotation(entities[0]);
      gizmoNode.rotationQuaternion!.copyFrom(worldRotation);
    } else if (gizmoNode.rotationQuaternion) {
      gizmoNode.rotationQuaternion.set(0, 0, 0, 1);
    }

    gizmoNode.computeWorldMatrix(true);
  }

  // The gizmo is a renderer input device: it drags the local Babylon node, then
  // *emits* the committed transform. The inspector-side reverse-channel handler
  // performs the actual ECS write. `isUpdatingFromGizmo` still guards the
  // Transform.onChange re-sync: the emitter emits synchronously, so the ECS write
  // happens inline within emitGizmoCommit — same ordering as the old direct
  // write — and the flag brackets it correctly.
  function emitGizmoCommit(transforms: RendererEvents['gizmoCommit']['transforms']) {
    isUpdatingFromGizmo = true;
    context.rendererEvents.emit('gizmoCommit', { transforms });
  }

  function updateEntityPosition(entity: EcsEntity) {
    if (!context.Transform.getOrNull(entity.entityId)) return;
    emitGizmoCommit([
      {
        entity: entity.entityId,
        position: DclVector3.create(entity.position.x, entity.position.y, entity.position.z),
      },
    ]);
  }

  // A live position drag: the reverse channel merges it and emits
  // `previewTransforms` for the Transform panel, without writing the engine.
  function previewEntityPositions(entities: EcsEntity[]) {
    const transforms = entities
      .filter(entity => context.Transform.getOrNull(entity.entityId))
      .map(entity => ({
        entity: entity.entityId,
        position: DclVector3.create(entity.position.x, entity.position.y, entity.position.z),
      }));
    if (transforms.length > 0) context.rendererEvents.emit('gizmoDrag', { transforms });
  }

  function updateEntityRotation(entity: EcsEntity) {
    if (!context.Transform.getOrNull(entity.entityId) || !entity.rotationQuaternion) return;
    // The RotationGizmo already applies the rotation in local coordinates;
    // use the Babylon rotation directly.
    const { x, y, z, w } = entity.rotationQuaternion;
    emitGizmoCommit([{ entity: entity.entityId, rotation: { x, y, z, w } }]);
  }

  function updateEntityScale(entity: EcsEntity) {
    if (!context.Transform.getOrNull(entity.entityId)) return;
    emitGizmoCommit([
      {
        entity: entity.entityId,
        scale: DclVector3.create(entity.scaling.x, entity.scaling.y, entity.scaling.z),
        position: DclVector3.create(entity.position.x, entity.position.y, entity.position.z),
      },
    ]);
  }

  function calculateCentroid(): Vector3 {
    if (selectedEntities.length === 0) return Vector3.Zero();

    const sum = selectedEntities.reduce((acc, entity) => {
      const worldPosition = entity.getAbsolutePosition();
      return acc.add(worldPosition);
    }, Vector3.Zero());

    return sum.scale(1 / selectedEntities.length);
  }

  function getGizmoNode(): TransformNode {
    let node = context.scene.getTransformNodeByName('GIZMO_NODE');
    if (!node) {
      node = new TransformNode('GIZMO_NODE', context.scene);
      node.rotationQuaternion = Quaternion.Identity();
    } else if (!node.rotationQuaternion) {
      node.rotationQuaternion = Quaternion.Identity();
    }
    return node;
  }

  function updateGizmoPosition() {
    if (selectedEntities.length === 0) {
      gizmoManager.attachToNode(null);
      return;
    }

    const node = getGizmoNode();
    const centroid = calculateCentroid();
    node.position = centroid;

    if (!node.rotationQuaternion) {
      node.rotationQuaternion = Quaternion.Identity();
    }

    node.computeWorldMatrix(true);
    gizmoManager.attachToNode(node);
  }

  function updateGizmoTransform() {
    if (selectedEntities.length === 0) {
      gizmoManager.attachToNode(null);
      return;
    }

    const node = getGizmoNode();
    const centroid = calculateCentroid();
    node.position = centroid;

    if (!node.rotationQuaternion) {
      node.rotationQuaternion = Quaternion.Identity();
    }

    if (currentTransformer) {
      if (currentTransformer.type === TransformerType.ROTATION) {
        syncGizmoRotation(node, selectedEntities, isGizmoWorldAligned);
      } else if (currentTransformer.type === TransformerType.FREE) {
        (currentTransformer as FreeGizmo).updateGizmoIndicator();
      }
    }

    node.computeWorldMatrix(true);
    gizmoManager.attachToNode(node);
  }

  function restoreParents() {
    selectedEntities.forEach(entity => {
      const currentTransform = context.Transform.getOrNull(entity.entityId);
      if (currentTransform) {
        const parent = currentTransform.parent
          ? context.getEntityOrNull(currentTransform.parent)
          : null;
        entity.setParent(parent);
      }
    });
  }

  function setupTransformListeners() {
    selectedEntities.forEach(entity => {
      context.Transform.onChange(entity.entityId, _value => {
        if (!isUpdatingFromGizmo && selectedEntities.some(e => e.entityId === entity.entityId)) {
          setTimeout(() => updateGizmoTransform(), 0);
        }
      });
    });
  }

  function activateTransformer(transformer: IGizmoTransformer, snapValue: number): void {
    currentTransformer = transformer;
    transformer.setup();
    transformer.setEntities(selectedEntities);

    if ('setWorldAligned' in transformer) {
      transformer.setWorldAligned(isGizmoWorldAligned);
    }

    if ('enable' in transformer) {
      transformer.enable();
    }

    if ('setSnapDistance' in transformer) {
      transformer.setSnapDistance(snapManager.isEnabled() ? snapValue : 0);
    }
  }

  function dispatchAndClearFlag(): void {
    context.rendererEvents.emit('gizmoCommitEnd');
    isUpdatingFromGizmo = false;
  }

  function updateSnap() {
    if (currentTransformer && 'setSnapDistance' in currentTransformer) {
      if (gizmoManager.rotationGizmoEnabled) {
        currentTransformer.setSnapDistance(
          snapManager.isEnabled() ? snapManager.getRotationSnap() : 0,
        );
      } else if (gizmoManager.scaleGizmoEnabled) {
        currentTransformer.setSnapDistance(
          snapManager.isEnabled() ? snapManager.getScaleSnap() : 0,
        );
      } else {
        currentTransformer.setSnapDistance(
          snapManager.isEnabled() ? snapManager.getPositionSnap() : 0,
        );
      }
    }
  }
  snapManager.onChange(updateSnap);

  return {
    gizmoManager,
    /** The layers every gizmo draws in, to hide them all for a screenshot. */
    getUtilityLayers() {
      return [
        gizmoManager.utilityLayer,
        gizmoManager.keepDepthUtilityLayer,
        freeTransformer.getUtilityLayer(),
      ];
    },
    isEnabled() {
      return isEnabled;
    },
    setEnabled(value: boolean) {
      isEnabled = value;
      if (!isEnabled) {
        gizmoManager.attachToNode(null);
      }
    },
    restoreParents,
    addEntity(entity: EcsEntity) {
      if (selectedEntities.includes(entity) || !isEnabled) return;
      selectedEntities.push(entity);
      updateGizmoPosition();
      setupTransformListeners();
      if (currentTransformer) {
        currentTransformer.setEntities(selectedEntities);
      }
      events.emit('change');
    },
    getEntity() {
      return selectedEntities[0];
    },
    removeEntity(entity: EcsEntity) {
      selectedEntities = selectedEntities.filter(e => e.entityId !== entity.entityId);
      if (selectedEntities.length === 0 && attachedSpawnPointIndex === null) {
        gizmoManager.attachToNode(null);
        // Clean up if transformer is scale, needed for disposing custom plane meshes
        if (currentTransformer && currentTransformer.type === TransformerType.SCALE) {
          currentTransformer.cleanup();
        }
      } else if (selectedEntities.length > 0) {
        updateGizmoPosition();
      }

      if (currentTransformer) {
        currentTransformer.setEntities(selectedEntities);
      }
    },
    getGizmoTypes() {
      return [GizmoType.FREE, GizmoType.POSITION, GizmoType.ROTATION, GizmoType.SCALE] as const;
    },
    setGizmoType(type: GizmoType) {
      gizmoManager.positionGizmoEnabled = false;
      gizmoManager.rotationGizmoEnabled = false;
      gizmoManager.scaleGizmoEnabled = false;

      if (currentTransformer) {
        currentTransformer.cleanup();
        currentTransformer = null;
      }

      switch (type) {
        case GizmoType.POSITION: {
          gizmoManager.positionGizmoEnabled = true;
          activateTransformer(positionTransformer, snapManager.getPositionSnap());
          if ('setUpdateCallbacks' in positionTransformer) {
            positionTransformer.setUpdateCallbacks(
              updateEntityPosition,
              dispatchAndClearFlag,
              previewEntityPositions,
            );
          }
          break;
        }
        case GizmoType.ROTATION: {
          gizmoManager.rotationGizmoEnabled = true;
          activateTransformer(rotationTransformer, snapManager.getRotationSnap());
          if ('setUpdateCallbacks' in rotationTransformer) {
            rotationTransformer.setUpdateCallbacks(
              updateEntityRotation,
              updateEntityPosition,
              dispatchAndClearFlag,
              context,
            );
          }
          break;
        }
        case GizmoType.SCALE: {
          gizmoManager.scaleGizmoEnabled = true;
          activateTransformer(scaleTransformer, snapManager.getScaleSnap());
          if ('setUpdateCallbacks' in scaleTransformer) {
            scaleTransformer.setUpdateCallbacks(updateEntityScale, dispatchAndClearFlag);
          }
          break;
        }
        case GizmoType.FREE: {
          activateTransformer(freeTransformer, snapManager.getPositionSnap());

          if ('setGizmoManager' in freeTransformer) {
            (freeTransformer as any).setGizmoManager(calculateCentroid);
          }
          if ('setUpdateCallbacks' in freeTransformer) {
            freeTransformer.setUpdateCallbacks(updateEntityPosition, dispatchAndClearFlag);
          }
          if ('setOnDragEndCallback' in freeTransformer) {
            freeTransformer.setOnDragEndCallback?.(() => updateGizmoPosition());
          }
          break;
        }
      }
      events.emit('change');
    },
    isGizmoWorldAligned() {
      return isGizmoWorldAligned;
    },
    setGizmoWorldAligned(value: boolean) {
      isGizmoWorldAligned = value;
      if (currentTransformer && 'setWorldAligned' in currentTransformer) {
        currentTransformer.setWorldAligned(value);
      }
      events.emit('change');
    },
    isGizmoWorldAlignmentDisabled() {
      return isGizmoWorldAlignmentDisabled;
    },
    onChange(cb: () => void) {
      events.on('change', cb);
      return () => {
        events.off('change', cb);
      };
    },
    forceUpdateGizmo() {
      if (selectedEntities.length > 0) {
        updateGizmoTransform();
      }
    },
    attachToSpawnPoint(
      spawnPointNode: TransformNode,
      spawnPointIndex: number,
      onPositionChange: (index: number, position: Vector3) => void,
      target: 'position' | 'cameraTarget' = 'position',
    ) {
      if (selectedEntities.length > 0) {
        restoreParents();
        selectedEntities = [];
      }

      attachedSpawnPointIndex = spawnPointIndex;
      attachedSpawnPointTarget = target;
      onSpawnPointPositionChange = onPositionChange;
      spawnPointDragStartPosition = null;
      spawnPointAllowedAxes = null;

      cleanupSubGizmoObservers();

      gizmoManager.positionGizmoEnabled = false;
      gizmoManager.rotationGizmoEnabled = false;
      gizmoManager.scaleGizmoEnabled = false;

      if (currentTransformer) {
        currentTransformer.cleanup();
        currentTransformer = null;
      }

      currentTransformer = positionTransformer;
      currentTransformer.setup();
      currentTransformer.setEntities([]);

      // Emit position change filtered to only the axes affected by the active sub-gizmo.
      // Babylon's planar gizmo can leak movement into the plane-normal axis due to world matrix
      // decomposition, so we record which axes are allowed at drag start and mask the rest.
      if ('setUpdateCallbacks' in currentTransformer) {
        const emitPositionChange = () => {
          if (attachedSpawnPointIndex !== null && onSpawnPointPositionChange) {
            if (spawnPointNode.isDisposed()) return;
            const rawPosition = spawnPointNode.position.clone();
            if (spawnPointDragStartPosition && spawnPointAllowedAxes) {
              if (!spawnPointAllowedAxes.has('x')) rawPosition.x = spawnPointDragStartPosition.x;
              if (!spawnPointAllowedAxes.has('y')) rawPosition.y = spawnPointDragStartPosition.y;
              if (!spawnPointAllowedAxes.has('z')) rawPosition.z = spawnPointDragStartPosition.z;
              spawnPointNode.position.copyFrom(rawPosition);
            }
            onSpawnPointPositionChange(attachedSpawnPointIndex, rawPosition);
          }
        };
        currentTransformer.setUpdateCallbacks(emitPositionChange, emitPositionChange);
      }

      if ('setWorldAligned' in currentTransformer) {
        currentTransformer.setWorldAligned(true);
      }

      gizmoManager.positionGizmoEnabled = true;

      if ('enable' in currentTransformer) {
        currentTransformer.enable();
      }

      if ('setSnapDistance' in currentTransformer) {
        currentTransformer.setSnapDistance(
          snapManager.isEnabled() ? snapManager.getPositionSnap() : 0,
        );
      }

      // Subscribe to individual sub-gizmo drag starts to track which axes should change.
      // Each sub-gizmo constrains movement to specific axes:
      //   axis gizmos: single axis  |  planar gizmos: two axes (plane normal is locked)
      const positionGizmo = gizmoManager.gizmos.positionGizmo;
      if (positionGizmo) {
        type AxesSet = Set<'x' | 'y' | 'z'>;
        // Use `any` because Babylon's IAxisDragGizmo/IPlaneDragGizmo interfaces don't
        // expose onDragStartObservable in their public type, but the concrete classes do.
        const subGizmoAxes: Array<{ gizmo: any; axes: AxesSet }> = [
          { gizmo: positionGizmo.xGizmo, axes: new Set(['x']) },
          { gizmo: positionGizmo.yGizmo, axes: new Set(['y']) },
          { gizmo: positionGizmo.zGizmo, axes: new Set(['z']) },
          { gizmo: positionGizmo.xPlaneGizmo, axes: new Set(['y', 'z']) },
          { gizmo: positionGizmo.yPlaneGizmo, axes: new Set(['x', 'z']) },
          { gizmo: positionGizmo.zPlaneGizmo, axes: new Set(['x', 'y']) },
        ];

        for (const { gizmo, axes } of subGizmoAxes) {
          const observable = gizmo?.dragBehavior?.onDragStartObservable;
          if (!observable) continue;
          const observer = observable.add(() => {
            spawnPointDragStartPosition = spawnPointNode.position.clone();
            spawnPointAllowedAxes = axes;
          });
          spawnPointSubGizmoObservers.push(() => {
            observable.remove(observer);
          });
        }

        const layoutMgr = getLayoutManager(context.scene);
        const dragObserver = positionGizmo.onDragObservable.add(() => {
          if (spawnPointNode.isDisposed()) return;
          const pos = spawnPointNode.position;
          if (target === 'cameraTarget') {
            const isOutside = !layoutMgr.isPositionInBounds(pos);
            context.spawnPoints.setCameraTargetOutOfBoundsVisible(spawnPointIndex, isOutside);
          } else {
            const extents = context.spawnPoints.getSpawnAreaHalfExtents(spawnPointIndex);
            const ex = extents?.x ?? 0;
            const ez = extents?.z ?? 0;
            const isOutside =
              !layoutMgr.isPositionInBounds(new Vector3(pos.x - ex, pos.y, pos.z - ez)) ||
              !layoutMgr.isPositionInBounds(new Vector3(pos.x + ex, pos.y, pos.z - ez)) ||
              !layoutMgr.isPositionInBounds(new Vector3(pos.x - ex, pos.y, pos.z + ez)) ||
              !layoutMgr.isPositionInBounds(new Vector3(pos.x + ex, pos.y, pos.z + ez));
            context.spawnPoints.setSpawnPointOutOfBoundsVisible(spawnPointIndex, isOutside);
          }
        });
        const dragEndObserver = positionGizmo.onDragEndObservable.add(() => {
          if (target === 'cameraTarget') {
            context.spawnPoints.setCameraTargetOutOfBoundsVisible(spawnPointIndex, false);
          } else {
            context.spawnPoints.setSpawnPointOutOfBoundsVisible(spawnPointIndex, false);
          }
        });
        spawnPointSubGizmoObservers.push(() => {
          positionGizmo.onDragObservable.remove(dragObserver);
          positionGizmo.onDragEndObservable.remove(dragEndObserver);
        });
      }

      gizmoManager.attachToNode(spawnPointNode);
      events.emit('change');
    },
    detachFromSpawnPoint() {
      if (attachedSpawnPointIndex === null) return;

      if (attachedSpawnPointTarget === 'cameraTarget') {
        context.spawnPoints.setCameraTargetOutOfBoundsVisible(attachedSpawnPointIndex, false);
      } else {
        context.spawnPoints.setSpawnPointOutOfBoundsVisible(attachedSpawnPointIndex, false);
      }

      attachedSpawnPointIndex = null;
      attachedSpawnPointTarget = 'position';
      onSpawnPointPositionChange = null;
      spawnPointDragStartPosition = null;
      spawnPointAllowedAxes = null;

      cleanupSubGizmoObservers();

      if (currentTransformer) {
        currentTransformer.cleanup();
        currentTransformer = null;
      }

      gizmoManager.positionGizmoEnabled = false;
      gizmoManager.attachToNode(null);
      events.emit('change');
    },
    isAttachedToSpawnPoint() {
      return attachedSpawnPointIndex !== null;
    },
  };
}

export type Gizmos = ReturnType<typeof createGizmoManager>;
