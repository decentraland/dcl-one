import type * as BABYLON from '@babylonjs/core';
import { future } from '../../utils/future';
import { createEmitter } from '../../utils/emitter';
import type { Emitter } from '../../utils/emitter';
import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { CrdtMessageType, Engine } from '@dcl/ecs';
import * as components from '@dcl/ecs/dist/components';
import type * as Schemas from '@dcl/schemas';

import type { RendererEvents } from '../../renderer/types';

import { createEditorComponents } from '../../sdk/components';
import { createOperations } from '../../sdk/operations';
import { ParticleSystemSchema } from '../../sdk/components/ParticleSystem';
import { getDataLayerInterface } from '../../../redux/data-layer';
import { ROOT } from '../../sdk/tree';
import type { ComponentOperation } from './component-operations';
import { EcsEntity } from './EcsEntity';
import {
  deleteEntitySelectedComponent,
  putEntitySelectedComponent,
} from './editorComponents/selection';
import { putBillboardComponent } from './sdkComponents/billboard';
import { putGltfContainerComponent } from './sdkComponents/gltf-container';
import { putMeshRendererComponent } from './sdkComponents/mesh-renderer';
import { putTransformComponent } from './sdkComponents/transform';
import { putTextShapeComponent } from './sdkComponents/text-shape';
import { putSceneComponent } from './editorComponents/scene';
import { createGizmoManager } from './GizmoManager';
import { createSpawnPointManager } from './spawn-point-manager';
import { putMaterialComponent } from './sdkComponents/material';
import { putNftShapeComponent } from './sdkComponents/nft';
import { putVideoPlayerComponent } from './sdkComponents/video-player';
import { putAvatarAttachComponent } from './sdkComponents/avatar-attach';
import { putAvatarShapeComponent } from './sdkComponents/avatar-shape';
import { putHideComponent } from './editorComponents/hide';
import { putLockComponent } from './editorComponents/lock';
import { putPlaceholderComponent } from './sdkComponents/placeholder';
import { putParticleSystemComponent } from './sdkComponents/particle-system';

export type LoadableScene = {
  readonly entity: Readonly<Omit<Schemas.Entity, 'id'>>;
  readonly baseUrl: string;
  readonly id: string;
};

export class SceneContext {
  #entities = new Map<Entity, EcsEntity>();
  #weakThis = new WeakRef(this);
  rootNode: EcsEntity;

  logger = {
    log: console.log.bind(console),
    error: console.error.bind(console),
  };

  engine = Engine({
    onChangeFunction: (entity, op, component, _value) => {
      this.processEcsChange(entity, op, component);
    },
  });

  operations = createOperations(this.engine);
  gizmos = createGizmoManager(this);
  spawnPoints = createSpawnPointManager(this.scene);

  /**
   * Reverse-channel event bus (pick, gizmoCommit, ...). The inspector subscribes and owns the ECS response,
   * so this is the single path from viewport to ECS edits. {@link BabylonRenderer} re-exposes it as its `events`.
   */
  rendererEvents: Emitter<RendererEvents> = createEmitter<RendererEvents>();

  Billboard = components.Billboard(this.engine);
  Transform = components.Transform(this.engine);
  Material = components.Material(this.engine);
  MeshRenderer = components.MeshRenderer(this.engine);
  GltfContainer = components.GltfContainer(this.engine);
  TextShape = components.TextShape(this.engine);
  Name = components.Name(this.engine);
  Tags = components.Tags(this.engine);
  Animator = components.Animator(this.engine);
  NftShape = components.NftShape(this.engine);
  VideoPlayer = components.VideoPlayer(this.engine);
  AvatarAttach = components.AvatarAttach(this.engine);
  AvatarShape = components.AvatarShape(this.engine);
  // No render operation: they exist here so gizmo commits can mirror scale into their `area` field.
  AvatarModifierArea = components.AvatarModifierArea(this.engine);
  CameraModeArea = components.CameraModeArea(this.engine);
  ParticleSystem = this.engine.defineComponentFromSchema(
    'core::ParticleSystem',
    ParticleSystemSchema,
  );

  readonly editorComponents = createEditorComponents(this.engine);

  readonly componentPutOperations: Record<number, ComponentOperation> = {
    [this.Transform.componentId]: putTransformComponent,
    [this.MeshRenderer.componentId]: putMeshRendererComponent,
    [this.Material.componentId]: putMaterialComponent,
    [this.Billboard.componentId]: putBillboardComponent,
    [this.GltfContainer.componentId]: putGltfContainerComponent,
    [this.TextShape.componentId]: putTextShapeComponent,
    [this.NftShape.componentId]: putNftShapeComponent,
    [this.VideoPlayer.componentId]: putVideoPlayerComponent,
    [this.AvatarAttach.componentId]: putAvatarAttachComponent,
    [this.AvatarShape.componentId]: putAvatarShapeComponent,
    [this.editorComponents.Selection.componentId]: putEntitySelectedComponent,
    [this.editorComponents.Scene.componentId]: putSceneComponent,
    [this.editorComponents.Hide.componentId]: putHideComponent,
    [this.editorComponents.Lock.componentId]: putLockComponent,
    [this.editorComponents.Placeholder.componentId]: putPlaceholderComponent,
    [this.ParticleSystem.componentId]: putParticleSystemComponent,
  };

  readonly componentDeleteOperations: Record<number, ComponentOperation> = {
    [this.Transform.componentId]: putTransformComponent,
    [this.MeshRenderer.componentId]: putMeshRendererComponent,
    [this.Material.componentId]: putMaterialComponent,
    [this.Billboard.componentId]: putBillboardComponent,
    [this.GltfContainer.componentId]: putGltfContainerComponent,
    [this.TextShape.componentId]: putTextShapeComponent,
    [this.NftShape.componentId]: putNftShapeComponent,
    [this.VideoPlayer.componentId]: putVideoPlayerComponent,
    [this.AvatarAttach.componentId]: putAvatarAttachComponent,
    [this.AvatarShape.componentId]: putAvatarShapeComponent,
    [this.editorComponents.Selection.componentId]: deleteEntitySelectedComponent,
    [this.editorComponents.Scene.componentId]: putSceneComponent,
    [this.editorComponents.Hide.componentId]: putHideComponent,
    [this.editorComponents.Lock.componentId]: putLockComponent,
    [this.editorComponents.Placeholder.componentId]: putPlaceholderComponent,
    [this.ParticleSystem.componentId]: putParticleSystemComponent,
  };

  readonly stopped = future<void>();

  /**
   * How file bytes are fetched: the data layer, or a `loadAsset` injected across an out-of-process renderer iframe.
   */
  #assetLoader?: (src: string) => Promise<Uint8Array | null>;

  constructor(
    public babylon: BABYLON.Engine,
    public scene: BABYLON.Scene,
    public loadableScene: LoadableScene,
    assetLoader?: (src: string) => Promise<Uint8Array | null>,
  ) {
    this.#assetLoader = assetLoader;
    this.rootNode = this.getOrCreateEntity(ROOT);
    Object.assign(globalThis, { babylon: this.engine });
  }

  private processEcsChange(
    entityId: Entity,
    op: CrdtMessageType,
    component?: ComponentDefinition<any>,
  ) {
    if (op === CrdtMessageType.PUT_COMPONENT) {
      const entity = this.getOrCreateEntity(entityId);
      entity.putComponent(component!);
    } else if (op === CrdtMessageType.DELETE_COMPONENT) {
      const entity = this.getOrCreateEntity(entityId);
      if (entity) {
        entity.deleteComponent(component!);
        if (shouldEntityBeDeleted(entity)) {
          this.removeEntity(entityId);
        }
      }
    } else if (op === CrdtMessageType.DELETE_ENTITY) {
      this.removeEntity(entityId);
    }
  }

  removeEntity(entityId: Entity) {
    const entity = this.getEntityOrNull(entityId);
    if (entity) {
      entity.dispose();
      this.#entities.delete(entityId);
    }
  }

  getOrCreateEntity(entityId: Entity): EcsEntity {
    let entity = this.#entities.get(entityId);
    if (!entity) {
      entity = new EcsEntity(entityId, this.#weakThis, this.scene);
      this.#entities.set(entityId, entity);
    }
    return entity;
  }

  getEntityOrNull(entityId: Entity): EcsEntity | null {
    return this.#entities.get(entityId) || null;
  }

  getAllEntities(): Iterable<EcsEntity> {
    return this.#entities.values();
  }

  resolveFile(src: string): string | null {
    // filenames are lower cased as per https://adr.decentraland.org/adr/ADR-80
    const normalized = src.toLowerCase();

    for (const { file, hash } of this.loadableScene.entity.content) {
      if (file.toLowerCase() === normalized) return hash;
    }

    return null;
  }

  async getFile(src: string, retryCount = 3): Promise<Uint8Array | null> {
    if (!src) return null;
    try {
      if (this.#assetLoader) return await this.#assetLoader(src);
      // In-process: read from the inspector's data layer directly.
      // TODO: how we handle this with redux ?
      const dataLayer = getDataLayerInterface();
      if (!dataLayer) return null;
      const response = await dataLayer.getAssetData({ path: src });
      return response.data;
    } catch (err) {
      if (retryCount > 0) {
        await new Promise(resolve => setTimeout(resolve, 500));
        console.log(`Retrying fetch for ${src}, attempts remaining: ${retryCount - 1}`);
        return this.getFile(src, retryCount - 1);
      }
      console.error('Error fetching file ' + src, err);
      return null;
    }
  }

  resolveFileAbsolute(src: string): string | null {
    const resolved = this.resolveFile(src);

    if (src) return this.loadableScene.baseUrl + resolved;

    return null;
  }

  dispose() {
    this.stopped.resolve();
    this.spawnPoints.dispose();
    for (const [entityId] of this.#entities) {
      this.removeEntity(entityId);
    }
    this.rootNode.parent = null;
    this.rootNode.dispose();
  }
}

function shouldEntityBeDeleted(entity: EcsEntity) {
  return entity.usedComponents.size === 0;
}
