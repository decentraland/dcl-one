import type { GizmoManager, IScaleGizmo, Mesh, Observer, PointerInfo } from '@babylonjs/core';
import {
  Vector3,
  TransformNode,
  Quaternion,
  Color3,
  PointerEventTypes,
  MeshBuilder,
  StandardMaterial,
} from '@babylonjs/core';
import type { Entity } from '@dcl/ecs';
import type { EcsEntity } from '../EcsEntity';
import { LEFT_BUTTON } from '../mouse-utils';
import type { IGizmoTransformer, PlaneType } from './types';
import { GizmoType } from './types';
import { configureGizmoButtons, createPlane, TransformUtils } from './utils';
import {
  AXIS_BLUE,
  AXIS_GREEN,
  AXIS_RED,
  FADE_ALPHA,
  FULL_ALPHA,
  GREY_INACTIVE_COLOR,
  PLANE_CONFIGS,
  YELLOW_HOVER_COLOR,
  YELLOW_HOVER_EMISSIVE,
} from './constants';

export class ScaleGizmo implements IGizmoTransformer {
  type = GizmoType.SCALE;
  private initialOffsets = new Map<Entity, Vector3>();
  private initialScales = new Map<Entity, Vector3>();
  private initialRotations = new Map<Entity, Quaternion>();
  private initialPositions = new Map<Entity, Vector3>();
  private pivotPosition: Vector3 | null = null;
  private initialGizmoScale: Vector3 | null = null;
  private isDragging = false;
  private dragStartObserver: Observer<unknown> | null = null;
  private dragObserver: Observer<unknown> | null = null;
  private dragEndObserver: Observer<unknown> | null = null;
  private currentEntities: EcsEntity[] = [];
  private updateEntityScale: ((entity: EcsEntity) => void) | null = null;
  private dispatchOperations: (() => void) | null = null;
  private isWorldAligned = true;

  private readonly scaleSensitivity = 2.0;
  // Minimum absolute scale value to prevent getting stuck at 0 (UI rounds values, so 0.01 is safe)
  private readonly minScaleValue = 0.01;
  private readonly positiveSensitivity = 200.0;
  private readonly negativeSensitivity = 600.0;
  private readonly negativeThreshold = -500.0;
  private planeCubesCreated = false;
  private planeCubeMeshes: Mesh[] = [];
  private planeMaterials: Map<
    Mesh,
    { material: StandardMaterial; originalDiffuse: Color3; originalEmissive: Color3 }
  > = new Map();
  private activelyDraggingPlane: Mesh | null = null;
  private planePointerObservers: Observer<PointerInfo>[] = [];
  private isDraggingUniformScale = false;
  private initialUniformScaleMousePos: { x: number; y: number } | null = null;
  private uniformScalePointerObservers: Observer<PointerInfo>[] = [];
  private uniformScaleCenterMesh: Mesh | null = null;

  constructor(
    private gizmoManager: GizmoManager,
    private snapScale: (scale: Vector3) => Vector3,
    private getUniformScaleOnly?: () => boolean,
  ) {}

  private clampScaleComponent(value: number): number {
    if (Math.abs(value) < this.minScaleValue) {
      return value >= 0 ? this.minScaleValue : -this.minScaleValue;
    }
    return value;
  }

  private clampScale(scale: Vector3): void {
    scale.x = this.clampScaleComponent(scale.x);
    scale.y = this.clampScaleComponent(scale.y);
    scale.z = this.clampScaleComponent(scale.z);
  }

  private calculateScaleFactor(dragDistance: number): number {
    let scaleFactor: number;

    if (dragDistance >= 0) {
      scaleFactor = 1.0 + (dragDistance / this.positiveSensitivity) * this.scaleSensitivity;
    } else if (dragDistance >= this.negativeThreshold) {
      scaleFactor = 1.0 + (dragDistance / this.negativeSensitivity) * this.scaleSensitivity;
      if (scaleFactor <= 0 || (scaleFactor > 0 && scaleFactor < this.minScaleValue)) {
        scaleFactor = this.minScaleValue;
      }
    } else {
      const thresholdScale =
        1.0 + (this.negativeThreshold / this.negativeSensitivity) * this.scaleSensitivity;
      const excessDrag = dragDistance - this.negativeThreshold;
      scaleFactor =
        thresholdScale + (excessDrag / this.positiveSensitivity) * this.scaleSensitivity;
      if (scaleFactor >= 0 && scaleFactor < this.minScaleValue) {
        scaleFactor = -this.minScaleValue;
      } else if (scaleFactor < 0 && scaleFactor > -this.minScaleValue) {
        scaleFactor = -this.minScaleValue;
      }
    }

    return scaleFactor;
  }

  setup(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;
    const scaleGizmo = this.gizmoManager.gizmos.scaleGizmo;
    scaleGizmo.updateGizmoRotationToMatchAttachedMesh = true;

    this.configureUniformScaleGizmo();
  }

  private createPlaneCubes(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo || this.planeCubesCreated) return;

    const scene = this.gizmoManager.gizmos.scaleGizmo?._rootMesh?.getScene();
    if (!scene) return;

    const rootMesh = this.gizmoManager.gizmos.scaleGizmo._rootMesh;
    if (!rootMesh) return;

    for (const config of PLANE_CONFIGS) {
      const [plane, material] = createPlane(
        scene,
        rootMesh,
        `scalePlane${config.type}`,
        config.dimensions[0],
        config.dimensions[1],
        config.dimensions[2],
        config.position,
        config.diffuse,
        config.emissive,
      );

      this.planeCubeMeshes.push(plane);
      this.planeMaterials.set(plane, {
        material,
        originalDiffuse: config.diffuse,
        originalEmissive: config.emissive,
      });

      this.addPlaneHoverBehavior(plane);
      this.addPlaneDragBehavior(plane, config.type);
    }

    this.planeCubesCreated = true;
  }

  private addPlaneHoverBehavior(planeMesh: Mesh): void {
    const scene = planeMesh.getScene();
    const matInfo = this.planeMaterials.get(planeMesh);
    if (!matInfo) return;

    const onPointerMove = (pointerInfo: PointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERMOVE) return;
      const pickInfo = pointerInfo.pickInfo;
      const isHovering = pickInfo?.hit && pickInfo.pickedMesh === planeMesh;

      if (this.activelyDraggingPlane && this.activelyDraggingPlane !== planeMesh) return;

      if (isHovering && !this.activelyDraggingPlane) {
        matInfo.material.diffuseColor = YELLOW_HOVER_COLOR;
        matInfo.material.emissiveColor = YELLOW_HOVER_EMISSIVE;
      } else if (!isHovering && this.activelyDraggingPlane !== planeMesh && !this.isDragging) {
        matInfo.material.diffuseColor = matInfo.originalDiffuse;
        matInfo.material.emissiveColor = matInfo.originalEmissive;
      }
    };

    const hoverObserver = scene.onPointerObservable.add(onPointerMove);
    this.planePointerObservers.push(hoverObserver);
  }

  private static readonly UNIFORM_CUBE_EMISSIVE_DEFAULT = new Color3(0.75, 0.75, 0.75);
  private static readonly UNIFORM_CUBE_EMISSIVE_HOVER = new Color3(1, 1, 1);

  private addUniformScaleDragBehavior(uniformGizmo: any): void {
    const scene = uniformGizmo._rootMesh?.getScene();
    if (!scene) return;

    // Remove any existing observers so we always register for the current cube.
    // configureUniformScaleGizmo runs twice (from setup() and from enable() next frame) and
    // replaces the center cube on the second run; without re-registering we'd keep observers
    // pointing at the disposed cube/material and hover would stop working after switching away and back.
    for (const obs of this.uniformScalePointerObservers) {
      scene.onPointerObservable.remove(obs);
    }
    this.uniformScalePointerObservers = [];

    const uniformMesh = uniformGizmo._rootMesh || uniformGizmo._mesh || uniformGizmo._gizmoMesh;
    if (!uniformMesh) return;

    const scaleGizmoRoot = this.gizmoManager.gizmos.scaleGizmo?._rootMesh;
    if (!scaleGizmoRoot) return;

    const onPointerDown = (pointerInfo: PointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERDOWN) return;

      const pickInfo = pointerInfo.pickInfo;
      if (!pickInfo || !pickInfo.hit || !pickInfo.pickedMesh) return;

      if (pointerInfo.event.button !== LEFT_BUTTON) return;

      let currentMesh: Mesh | null = pickInfo.pickedMesh as Mesh;
      let isUniformScaleMesh = false;

      if (currentMesh === uniformMesh) {
        isUniformScaleMesh = true;
      } else {
        while (currentMesh && currentMesh !== scaleGizmoRoot) {
          if (currentMesh === uniformMesh || currentMesh.parent === uniformMesh) {
            isUniformScaleMesh = true;
            break;
          }
          currentMesh = currentMesh.parent as Mesh | null;
        }
      }

      if (!isUniformScaleMesh && pickInfo.pickedMesh.name) {
        const meshName = pickInfo.pickedMesh.name.toLowerCase();
        if (meshName.includes('uniform') || meshName.includes('uniformscale')) {
          isUniformScaleMesh = true;
        }
      }

      if (isUniformScaleMesh) {
        this.isDraggingUniformScale = true;
        this.initialUniformScaleMousePos = {
          x: pointerInfo.event.clientX,
          y: pointerInfo.event.clientY,
        };

        if (this.gizmoManager.attachedNode) {
          this.onDragStart(this.currentEntities, this.gizmoManager.attachedNode as TransformNode);
        }
      }
    };

    const onPointerMove = (pointerInfo: PointerInfo) => {
      if (
        !this.isDraggingUniformScale ||
        !this.initialUniformScaleMousePos ||
        pointerInfo.type !== PointerEventTypes.POINTERMOVE ||
        !this.pivotPosition ||
        !this.gizmoManager.attachedNode
      )
        return;

      const currentMousePos = {
        x: pointerInfo.event.clientX,
        y: pointerInfo.event.clientY,
      };
      const deltaX = currentMousePos.x - this.initialUniformScaleMousePos.x;
      const deltaY = currentMousePos.y - this.initialUniformScaleMousePos.y;

      const dragDistance = deltaX - deltaY;
      const scaleFactor = this.calculateScaleFactor(dragDistance);

      for (const entity of this.currentEntities) {
        const offset = this.initialOffsets.get(entity.entityId);
        const initialScale = this.initialScales.get(entity.entityId);
        const initialRotation = this.initialRotations.get(entity.entityId);
        const initialPosition = this.initialPositions.get(entity.entityId);

        if (!offset || !initialScale || !initialRotation || !initialPosition) continue;

        const scaleChange = new Vector3(scaleFactor, scaleFactor, scaleFactor);
        this.applyScaleTransform(entity, scaleChange, offset, initialScale, initialRotation);

        if (this.updateEntityScale) {
          this.updateEntityScale(entity);
        }
      }
    };

    const onPointerUp = (pointerInfo: PointerInfo) => {
      if (!this.isDraggingUniformScale || pointerInfo.type !== PointerEventTypes.POINTERUP) return;

      this.isDraggingUniformScale = false;
      this.initialUniformScaleMousePos = null;
      this.onDragEnd();

      if (this.dispatchOperations) {
        this.dispatchOperations();
      }
    };

    const onPointerMoveHover = (pointerInfo: PointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERMOVE) return;
      const centerCube = this.uniformScaleCenterMesh;
      const centerMaterial =
        centerCube?.material instanceof StandardMaterial ? centerCube.material : null;
      if (!centerMaterial) return;
      const pickInfo = pointerInfo.pickInfo;
      const isHovering = pickInfo?.hit && pickInfo.pickedMesh === centerCube;
      centerMaterial.emissiveColor = isHovering
        ? ScaleGizmo.UNIFORM_CUBE_EMISSIVE_HOVER
        : ScaleGizmo.UNIFORM_CUBE_EMISSIVE_DEFAULT;
    };

    const downObserver = scene.onPointerObservable.add(onPointerDown);
    const moveObserver = scene.onPointerObservable.add(onPointerMove);
    const upObserver = scene.onPointerObservable.add(onPointerUp);
    const hoverObserver = scene.onPointerObservable.add(onPointerMoveHover);
    this.uniformScalePointerObservers.push(downObserver, moveObserver, upObserver, hoverObserver);
  }

  private addPlaneDragBehavior(planeMesh: Mesh, planeType: PlaneType): void {
    const scene = planeMesh.getScene();
    let isDragging = false;
    let initialMousePos: { x: number; y: number } | null = null;
    const initialEntityScales = new Map<Entity, Vector3>();

    const onPointerDown = (pointerInfo: PointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERDOWN) return;

      const pickInfo = pointerInfo.pickInfo;
      if (!pickInfo || !pickInfo.hit || pickInfo.pickedMesh !== planeMesh) return;

      if (pointerInfo.event.button !== LEFT_BUTTON) return;

      isDragging = true;
      initialMousePos = { x: pointerInfo.event.clientX, y: pointerInfo.event.clientY };

      this.activelyDraggingPlane = planeMesh;

      const matInfo = this.planeMaterials.get(planeMesh);
      if (matInfo) {
        matInfo.material.diffuseColor = YELLOW_HOVER_COLOR;
        matInfo.material.emissiveColor = YELLOW_HOVER_EMISSIVE;
      }

      this.setPlaneMaterialsAppearance('inactive', planeMesh);
      this.setBuiltInGizmoAppearance('inactive');

      initialEntityScales.clear();
      for (const entity of this.currentEntities) {
        initialEntityScales.set(entity.entityId, entity.scaling.clone());
      }

      this.onDragStart(this.currentEntities, this.gizmoManager.attachedNode as TransformNode);
    };

    const onPointerMove = (pointerInfo: PointerInfo) => {
      if (
        !isDragging ||
        !initialMousePos ||
        pointerInfo.type !== PointerEventTypes.POINTERMOVE ||
        !this.pivotPosition
      )
        return;

      const currentMousePos = { x: pointerInfo.event.clientX, y: pointerInfo.event.clientY };
      const deltaX = currentMousePos.x - initialMousePos.x;
      const deltaY = currentMousePos.y - initialMousePos.y;

      const dragDistance = deltaX - deltaY;
      const scaleFactor = this.calculateScaleFactor(dragDistance);

      const uniformOnly = this.getUniformScaleOnly?.() ?? false;
      for (const entity of this.currentEntities) {
        const initialScale = initialEntityScales.get(entity.entityId);
        const offset = this.initialOffsets.get(entity.entityId);
        const initialRotation = this.initialRotations.get(entity.entityId);
        const initialPosition = this.initialPositions.get(entity.entityId);

        if (!initialScale || !offset || !initialRotation || !initialPosition) continue;

        let scaleChange: Vector3;
        if (uniformOnly) {
          scaleChange = new Vector3(scaleFactor, scaleFactor, scaleFactor);
        } else if (planeType === 'XY') {
          scaleChange = new Vector3(scaleFactor, scaleFactor, 1);
        } else if (planeType === 'XZ') {
          scaleChange = new Vector3(scaleFactor, 1, scaleFactor);
        } else {
          scaleChange = new Vector3(1, scaleFactor, scaleFactor);
        }
        this.applyScaleTransform(entity, scaleChange, offset, initialScale, initialRotation);

        if (this.updateEntityScale) {
          this.updateEntityScale(entity);
        }
      }
    };

    const onPointerUp = (pointerInfo: PointerInfo) => {
      if (!isDragging || pointerInfo.type !== PointerEventTypes.POINTERUP) return;

      isDragging = false;
      initialMousePos = null;
      initialEntityScales.clear();
      this.activelyDraggingPlane = null;
      this.onDragEnd();

      if (this.dispatchOperations) {
        this.dispatchOperations();
      }
    };

    const downObserver = scene.onPointerObservable.add(onPointerDown);
    const moveObserver = scene.onPointerObservable.add(onPointerMove);
    const upObserver = scene.onPointerObservable.add(onPointerUp);
    this.planePointerObservers.push(downObserver, moveObserver, upObserver);
  }

  private setPlaneMaterialsAppearance(mode: 'inactive' | 'restore', activePlane?: Mesh): void {
    for (const [mesh, matInfo] of this.planeMaterials.entries()) {
      if (mode === 'inactive' && mesh !== activePlane) {
        matInfo.material.diffuseColor = GREY_INACTIVE_COLOR;
        matInfo.material.emissiveColor = Color3.Black();
        matInfo.material.alpha = FADE_ALPHA;
      } else if (mode === 'restore') {
        matInfo.material.diffuseColor = matInfo.originalDiffuse;
        matInfo.material.emissiveColor = matInfo.originalEmissive;
        matInfo.material.alpha = FULL_ALPHA;
      }
    }
  }

  private setBuiltInGizmoAppearance(mode: 'inactive' | 'restore'): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;
    const scaleGizmo = this.gizmoManager.gizmos.scaleGizmo as IScaleGizmo;

    const isInactive = mode === 'inactive';

    const axisConfig = [
      { gizmo: scaleGizmo.xGizmo, restoreColor: AXIS_RED },
      { gizmo: scaleGizmo.yGizmo, restoreColor: AXIS_GREEN },
      { gizmo: scaleGizmo.zGizmo, restoreColor: AXIS_BLUE },
    ];

    for (const { gizmo, restoreColor } of axisConfig) {
      if (gizmo?.coloredMaterial) {
        gizmo.coloredMaterial.diffuseColor = isInactive ? GREY_INACTIVE_COLOR : restoreColor;
        gizmo.coloredMaterial.alpha = isInactive ? FADE_ALPHA : FULL_ALPHA;
      }
    }
  }

  private configureUniformScaleGizmo(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;
    const scaleGizmo = this.gizmoManager.gizmos.scaleGizmo;

    const uniformGizmo = scaleGizmo.uniformScaleGizmo;
    if (!uniformGizmo) return;
    uniformGizmo.scaleRatio = 2;

    const scene = this.gizmoManager.gizmos.scaleGizmo?._rootMesh?.getScene();
    if (!scene) return;

    // Dispose the previous cube and its material before creating a new one.
    // configureUniformScaleGizmo runs twice per activation (from setup() and from enable() deferred
    // via addOnce), so without this, the first cube and material would leak into the scene.
    if (this.uniformScaleCenterMesh) {
      this.uniformScaleCenterMesh.material?.dispose();
      this.uniformScaleCenterMesh.dispose();
      this.uniformScaleCenterMesh = null;
    }

    const cube = MeshBuilder.CreateBox('uniformScaleCenter', { size: 1 }, scene);
    cube.scaling.scaleInPlace(0.01);
    uniformGizmo.setCustomMesh(cube);
    const whiteMaterial = new StandardMaterial('uniformScaleCenterMat', scene);
    whiteMaterial.diffuseColor = Color3.White();
    whiteMaterial.emissiveColor = ScaleGizmo.UNIFORM_CUBE_EMISSIVE_DEFAULT.clone();
    cube.material = whiteMaterial;
    this.uniformScaleCenterMesh = cube;

    this.createPlaneCubes();

    this.addUniformScaleDragBehavior(uniformGizmo);
  }

  enable(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;

    this.setupDragObservables();

    configureGizmoButtons(this.gizmoManager.gizmos.scaleGizmo, [LEFT_BUTTON]);

    // Defer configuration to next render frame — gizmo meshes aren't fully initialized until then
    const scene = this.gizmoManager.gizmos.scaleGizmo?._rootMesh?.getScene();
    if (scene) {
      scene.onBeforeRenderObservable.addOnce(() => this.configureUniformScaleGizmo());
    }
  }

  cleanup(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;
    this.gizmoManager.scaleGizmoEnabled = false;

    this.cleanupDragObservables();

    const scene = this.gizmoManager.gizmos.scaleGizmo?._rootMesh?.getScene();
    if (scene) {
      for (const observer of this.planePointerObservers) {
        scene.onPointerObservable.remove(observer);
      }
      for (const observer of this.uniformScalePointerObservers) {
        scene.onPointerObservable.remove(observer);
      }
    }

    if (this.uniformScaleCenterMesh) {
      this.uniformScaleCenterMesh.material?.dispose();
      this.uniformScaleCenterMesh.dispose();
      this.uniformScaleCenterMesh = null;
    }

    for (const mesh of this.planeCubeMeshes) {
      if (mesh && mesh.dispose) {
        mesh.dispose();
      }
    }
    this.planeCubeMeshes = [];
    this.planeCubesCreated = false;
    this.planePointerObservers = [];
    this.uniformScalePointerObservers = [];
    this.isDraggingUniformScale = false;
    this.initialUniformScaleMousePos = null;
    this.currentEntities = [];
    this.clearInitialState();
  }

  setEntities(entities: EcsEntity[]): void {
    this.currentEntities = entities;
    this.syncGizmoAlignment();
  }

  setUpdateCallbacks(
    updateEntityScale: (entity: EcsEntity) => void,
    dispatchOperations: () => void,
  ): void {
    this.updateEntityScale = updateEntityScale;
    this.dispatchOperations = dispatchOperations;
  }

  setWorldAligned(_value: boolean): void {
    this.isWorldAligned = false;
    if (this.gizmoManager.gizmos.scaleGizmo) {
      this.gizmoManager.gizmos.scaleGizmo.updateGizmoRotationToMatchAttachedMesh = true;
    }

    this.syncGizmoAlignment();
  }

  setSnapDistance(distance: number): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;
    this.gizmoManager.gizmos.scaleGizmo.snapDistance = distance;
  }

  private syncGizmoAlignment(): void {
    if (!this.gizmoManager.attachedNode || this.currentEntities.length === 0) return;

    const gizmoNode = this.gizmoManager.attachedNode as TransformNode;

    TransformUtils.alignGizmo(gizmoNode, this.currentEntities);
  }

  private setupDragObservables(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;

    const scaleGizmo = this.gizmoManager.gizmos.scaleGizmo;

    this.dragStartObserver = scaleGizmo.onDragStartObservable.add(() => {
      if (this.gizmoManager.attachedNode) {
        this.onDragStart(this.currentEntities, this.gizmoManager.attachedNode as TransformNode);
      }
    });

    this.dragObserver = scaleGizmo.onDragObservable.add(() => {
      if (this.gizmoManager.attachedNode) {
        this.update(this.currentEntities, this.gizmoManager.attachedNode as TransformNode);

        if (this.updateEntityScale) {
          this.currentEntities.forEach(this.updateEntityScale);
        }
      }
    });

    this.dragEndObserver = scaleGizmo.onDragEndObservable.add(() => {
      this.onDragEnd();

      if (this.dispatchOperations) {
        this.dispatchOperations();
      }
    });
  }

  private cleanupDragObservables(): void {
    if (!this.gizmoManager.gizmos.scaleGizmo) return;

    const scaleGizmo = this.gizmoManager.gizmos.scaleGizmo;

    if (this.dragStartObserver) {
      scaleGizmo.onDragStartObservable.remove(this.dragStartObserver);
      this.dragStartObserver = null;
    }

    if (this.dragObserver) {
      scaleGizmo.onDragObservable.remove(this.dragObserver);
      this.dragObserver = null;
    }

    if (this.dragEndObserver) {
      scaleGizmo.onDragEndObservable.remove(this.dragEndObserver);
      this.dragEndObserver = null;
    }
  }

  onDragStart(entities: EcsEntity[], gizmoNode: TransformNode): void {
    if (this.isDragging) return;

    this.isDragging = true;
    this.setPlaneMaterialsAppearance('inactive');

    this.pivotPosition = new Vector3();
    for (const entity of entities) {
      const worldPosition = entity.getAbsolutePosition();
      this.pivotPosition.addInPlace(worldPosition);
    }
    this.pivotPosition.scaleInPlace(1 / entities.length);

    this.initialGizmoScale = gizmoNode.scaling.clone();

    this.initialOffsets.clear();
    this.initialScales.clear();
    this.initialRotations.clear();
    this.initialPositions.clear();

    for (const entity of entities) {
      const worldPosition = entity.getAbsolutePosition();

      this.initialPositions.set(entity.entityId, entity.position.clone());
      this.initialScales.set(entity.entityId, entity.scaling.clone());
      this.initialRotations.set(
        entity.entityId,
        entity.rotationQuaternion?.clone() || Quaternion.Identity(),
      );

      const offset = worldPosition.subtract(this.pivotPosition);
      this.initialOffsets.set(entity.entityId, offset);
    }
  }

  update(entities: EcsEntity[], gizmoNode: TransformNode): void {
    if (!this.isDragging || !this.initialGizmoScale || !this.pivotPosition) return;

    if (this.isDraggingUniformScale) {
      return;
    }

    const scaleChange = new Vector3(
      gizmoNode.scaling.x / this.initialGizmoScale.x,
      gizmoNode.scaling.y / this.initialGizmoScale.y,
      gizmoNode.scaling.z / this.initialGizmoScale.z,
    );

    if (this.getUniformScaleOnly?.()) {
      const product = scaleChange.x * scaleChange.y * scaleChange.z;
      const s = product <= 0 ? this.minScaleValue : Math.pow(product, 1 / 3);
      scaleChange.set(s, s, s);
      gizmoNode.scaling.copyFrom(this.initialGizmoScale).scaleInPlace(s);
    }

    for (const entity of entities) {
      const offset = this.initialOffsets.get(entity.entityId);
      const initialScale = this.initialScales.get(entity.entityId);
      const initialRotation = this.initialRotations.get(entity.entityId);
      const initialPosition = this.initialPositions.get(entity.entityId);

      if (!offset || !initialScale || !initialRotation || !initialPosition) continue;

      this.applyScaleTransform(entity, scaleChange, offset, initialScale, initialRotation);
    }
  }

  private applyScaleTransform(
    entity: EcsEntity,
    scaleChange: Vector3,
    offset: Vector3,
    initialScale: Vector3,
    initialRotation: Quaternion,
  ): void {
    if (!this.pivotPosition) return;

    const scaledOffset = new Vector3(
      offset.x * scaleChange.x,
      offset.y * scaleChange.y,
      offset.z * scaleChange.z,
    );
    const newWorldPosition = this.pivotPosition.add(scaledOffset);

    const newWorldScale = new Vector3(
      initialScale.x * scaleChange.x,
      initialScale.y * scaleChange.y,
      initialScale.z * scaleChange.z,
    );

    this.clampScale(newWorldScale);

    const parent = entity.parent instanceof TransformNode ? entity.parent : null;

    if (parent) {
      const parentWorldMatrix = parent.getWorldMatrix();
      const parentWorldMatrixInverse = parentWorldMatrix.clone().invert();

      const localPosition = Vector3.TransformCoordinates(
        newWorldPosition,
        parentWorldMatrixInverse,
      );

      const localScale = new Vector3(
        initialScale.x * scaleChange.x,
        initialScale.y * scaleChange.y,
        initialScale.z * scaleChange.z,
      );

      const snappedLocalScale = this.snapScale(localScale);

      this.clampScale(snappedLocalScale);

      entity.position.copyFrom(localPosition);
      entity.scaling.copyFrom(snappedLocalScale);

      if (!entity.rotationQuaternion) {
        entity.rotationQuaternion = new Quaternion();
      }
      entity.rotationQuaternion.copyFrom(initialRotation);
      entity.rotationQuaternion.normalize();
    } else {
      entity.position.copyFrom(newWorldPosition);
      const snappedWorldScale = this.snapScale(newWorldScale);

      this.clampScale(snappedWorldScale);

      entity.scaling.copyFrom(snappedWorldScale);
      if (!entity.rotationQuaternion) {
        entity.rotationQuaternion = new Quaternion();
      }
      entity.rotationQuaternion.copyFrom(initialRotation);
      entity.rotationQuaternion.normalize();
    }

    entity.computeWorldMatrix(true);
  }

  onDragEnd(): void {
    this.setPlaneMaterialsAppearance('restore');
    this.setBuiltInGizmoAppearance('restore');
    if (this.gizmoManager.attachedNode) {
      const gizmoNode = this.gizmoManager.attachedNode as TransformNode;

      gizmoNode.scaling.set(1, 1, 1);

      TransformUtils.alignGizmo(gizmoNode, this.currentEntities);
    }

    this.isDraggingUniformScale = false;
    this.initialUniformScaleMousePos = null;
    this.clearInitialState();
  }

  private clearInitialState(): void {
    this.initialOffsets.clear();
    this.initialScales.clear();
    this.initialRotations.clear();
    this.initialPositions.clear();
    this.initialGizmoScale = null;
    this.pivotPosition = null;
    this.isDragging = false;
  }
}
