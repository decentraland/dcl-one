import type {
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
  PBGltfNodeModifiers_GltfNodeModifier,
  PBVideoPlayer,
  TransformType,
} from '@dcl/ecs';
import { getComponentEntityTree, Transform as TransformEngine } from '@dcl/ecs';
import type { Action, Script } from '@dcl/asset-packs';
import {
  ActionType,
  ComponentName as AssetPackComponentNames,
  COMPONENTS_WITH_ID,
} from '@dcl/asset-packs';
import type { AssetData } from '../../../logic/catalog';
import { isValidHttpsUrl } from '../../../utils/url';
import { getRelativeResourcePath, getResourcesBasePath } from '../../../utils/path-utils';
import { CoreComponents, EditorComponentNames } from '../../components';
import { processMaterialTextures } from './utils';

const BASE_ENTITY_ID = 512 as Entity;
const SINGLE_ENTITY_ID = 0 as Entity;

const excludeComponents: string[] = [
  EditorComponentNames.Selection,
  EditorComponentNames.Nodes,
  EditorComponentNames.TransformConfig,
  EditorComponentNames.Hide,
  EditorComponentNames.Lock,
  EditorComponentNames.Ground,
  EditorComponentNames.Tile,
  EditorComponentNames.CustomAsset,
  CoreComponents.NETWORK_ENTITY,
];

const componentsWithResources: Record<string, string[][]> = {};

function handleResource(type: string, keys: string[]): void {
  if (!componentsWithResources[type]) {
    componentsWithResources[type] = [];
  }
  componentsWithResources[type].push(keys);
}

handleResource(CoreComponents.GLTF_CONTAINER, ['src']);
handleResource(CoreComponents.AUDIO_SOURCE, ['audioClipUrl']);
handleResource(CoreComponents.VIDEO_PLAYER, ['src']);
handleResource(AssetPackComponentNames.PLACEHOLDER, ['src']);

const PBR_TEXTURE_SLOTS = ['texture', 'alphaTexture', 'emissiveTexture', 'bumpTexture'];
for (const slot of PBR_TEXTURE_SLOTS) {
  handleResource(CoreComponents.MATERIAL, ['material', 'pbr', slot, 'tex', 'texture', 'src']);
}
handleResource(CoreComponents.MATERIAL, ['material', 'unlit', 'texture', 'tex', 'texture', 'src']);

const RESOURCE_ACTION_TYPES = [
  ActionType.SHOW_IMAGE,
  ActionType.PLAY_CUSTOM_EMOTE,
  ActionType.PLAY_SOUND,
] as string[];

function createRef(
  engine: IEngine,
  componentId: number,
  currentEntity: Entity,
  entityIds: Map<Entity, Entity>,
) {
  const componentNames = Object.values(AssetPackComponentNames);
  for (const componentName of componentNames) {
    const Component = engine.getComponent(
      componentName,
    ) as LastWriteWinElementSetComponentDefinition<{
      id: number;
    }>;
    const entities = Array.from(engine.getEntitiesWith(Component));
    const result = entities.find(([_entity, value]) => value.id === componentId);
    if (Array.isArray(result) && result.length > 0) {
      const [ownerEntity] = result;
      if (ownerEntity === currentEntity) {
        return `{self:${componentName}}`;
      } else {
        const mappedEntityId = entityIds.get(ownerEntity);
        if (typeof mappedEntityId !== 'undefined' && mappedEntityId !== null) {
          return `{${mappedEntityId}:${componentName}}`;
        } else {
          throw new Error(
            `Component with id ${componentId} not found in entity ${ownerEntity}.\nentityIds: ${JSON.stringify(
              entityIds,
              null,
              2,
            )}`,
          );
        }
      }
    }
  }
  throw new Error(`Component with id ${componentId} not found`);
}

function calculateCentroid(
  transformValues: Map<Entity, TransformType>,
  roots: Set<Entity>,
): { x: number; y: number; z: number } {
  const positions = Array.from(roots).map(entity => {
    const transform = transformValues.get(entity);
    return transform?.position || { x: 0, y: 0, z: 0 };
  });

  if (positions.length === 0) return { x: 0, y: 0, z: 0 };

  const sum = positions.reduce(
    (acc, pos) => ({
      x: acc.x + pos.x,
      y: acc.y + pos.y,
      z: acc.z + pos.z,
    }),
    { x: 0, y: 0, z: 0 },
  );

  return {
    x: sum.x / positions.length,
    y: sum.y / positions.length,
    z: sum.z / positions.length,
  };
}

export function createCustomAsset(engine: IEngine) {
  return function createCustomAsset(entities: Entity[]): {
    composite: AssetData['composite'];
    resources: string[];
  } {
    const resources: string[] = [];
    const composite: AssetData['composite'] = {
      version: 1,
      components: [],
    };

    const componentsByName: Record<string, { data: Record<string, { json: any }> }> = {};

    let entityCount = 0;
    const entityIds = new Map<Entity, Entity>();
    const allEntities = new Set<Entity>();
    const roots = new Set<Entity>();

    for (const [index, entity] of entities.entries()) {
      const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
      const tree = Array.from(getComponentEntityTree(engine, entity, Transform));
      for (const sceneEntity of tree) {
        allEntities.add(sceneEntity);
        const isRoot = sceneEntity === entity;
        const assetEntity: Entity =
          entities.length === 1 && isRoot
            ? SINGLE_ENTITY_ID
            : ((BASE_ENTITY_ID + (isRoot ? index : entities.length + entityCount++)) as Entity);

        entityIds.set(sceneEntity, assetEntity);
        if (isRoot) {
          roots.add(sceneEntity);
        }
      }
    }

    const transformValues = new Map<Entity, TransformType>();
    for (const entity of allEntities) {
      const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
      if (Transform.has(entity)) {
        const transform = Transform.get(entity);
        if (transform) {
          transformValues.set(entity, transform);
        }
      }
    }

    let centroid = { x: 0, y: 0, z: 0 };
    if (roots.size > 1) {
      centroid = calculateCentroid(transformValues, roots);
    }

    const collectedResources: string[] = [];
    for (const entity of allEntities) {
      for (const component of engine.componentsIter()) {
        const { componentName } = component;
        if (excludeComponents.includes(componentName)) continue;

        const Component = engine.getComponent(
          component.componentId,
        ) as LastWriteWinElementSetComponentDefinition<unknown>;
        if (!Component.has(entity)) continue;
        const componentValue = Component.get(entity);
        if (!componentValue) continue;

        const value = JSON.parse(JSON.stringify(componentValue)) as Record<string, unknown>;

        if (componentsWithResources[componentName]) {
          for (const propertyKeys of componentsWithResources[componentName]) {
            let nestedValue: unknown = value;
            for (let i = 0; i < propertyKeys.length - 1; i++) {
              if (nestedValue === undefined || nestedValue === null) break;
              nestedValue = (nestedValue as Record<string, unknown>)[propertyKeys[i]];
            }
            if (nestedValue && propertyKeys.length > 0) {
              const originalValue = (nestedValue as Record<string, string>)[
                propertyKeys[propertyKeys.length - 1]
              ];
              if (originalValue && !isValidHttpsUrl(originalValue)) {
                collectedResources.push(originalValue);
              }
            }
          }
        }

        if (componentName === AssetPackComponentNames.ACTIONS) {
          const actions = value.value as Action[] | undefined;
          if (Array.isArray(actions)) {
            for (const action of actions) {
              if (RESOURCE_ACTION_TYPES.includes(action.type)) {
                const payload = JSON.parse(action.jsonPayload) as { src?: string };
                if (payload.src && !isValidHttpsUrl(payload.src)) {
                  collectedResources.push(payload.src);
                }
              }
            }
          }
        }

        if (componentName === EditorComponentNames.Script) {
          const scriptValue = value.value as { path?: string }[] | undefined;
          if (Array.isArray(scriptValue)) {
            for (const scriptItem of scriptValue) {
              if (scriptItem.path && !isValidHttpsUrl(scriptItem.path)) {
                collectedResources.push(scriptItem.path);
              }
            }
          }
        }
      }
    }
    const resourcesBasePath = getResourcesBasePath(collectedResources);

    for (const entity of allEntities) {
      const isRoot = roots.has(entity);
      const assetEntity = entityIds.get(entity)!;

      for (const component of engine.componentsIter()) {
        const { componentId, componentName } = component;

        if (excludeComponents.includes(componentName)) {
          continue;
        }

        if (componentName === CoreComponents.TRANSFORM) {
          if (isRoot && roots.size === 1) {
            continue;
          }

          const Component = engine.getComponent(
            componentId,
          ) as LastWriteWinElementSetComponentDefinition<TransformType>;
          if (!Component.has(entity)) continue;
          const componentValue = Component.get(entity);
          if (!componentValue) continue;

          const processedComponentValue: TransformType = JSON.parse(JSON.stringify(componentValue));

          if (isRoot && roots.size > 1) {
            processedComponentValue.position = {
              x: processedComponentValue.position.x - centroid.x,
              y: processedComponentValue.position.y - centroid.y,
              z: processedComponentValue.position.z - centroid.z,
            };
          }

          if (!componentsByName[componentName]) {
            componentsByName[componentName] = { data: {} };
          }

          componentsByName[componentName].data[assetEntity] = { json: processedComponentValue };
          continue;
        }

        const Component = engine.getComponent(
          componentId,
        ) as LastWriteWinElementSetComponentDefinition<unknown>;

        if (!Component.has(entity)) continue;
        const componentValue = Component.get(entity);
        if (!componentValue) continue;

        let processedComponentValue: any = JSON.parse(JSON.stringify(componentValue));

        if (componentsWithResources[componentName]) {
          for (const propertyKeys of componentsWithResources[componentName]) {
            let value = processedComponentValue;

            for (let i = 0; i < propertyKeys.length - 1; i++) {
              if (value === undefined || value === null) break;
              value = value[propertyKeys[i]];
            }

            if (value && propertyKeys.length > 0) {
              const finalKey = propertyKeys[propertyKeys.length - 1];
              const originalValue: string = value[finalKey];
              if (originalValue && !isValidHttpsUrl(originalValue)) {
                const relativePath = getRelativeResourcePath(originalValue, resourcesBasePath);
                value[finalKey] = `{assetPath}/${relativePath}`;
                resources.push(originalValue);
              }
            }
          }
        }

        if (componentName === AssetPackComponentNames.ACTIONS) {
          if (Array.isArray(processedComponentValue.value)) {
            const actions = processedComponentValue.value as Action[];
            processedComponentValue.value = actions.map(action => {
              if (RESOURCE_ACTION_TYPES.includes(action.type)) {
                const payload = JSON.parse(action.jsonPayload);
                if (payload.src) {
                  const originalValue: string = payload.src;
                  const relativePath = getRelativeResourcePath(originalValue, resourcesBasePath);
                  payload.src = `{assetPath}/${relativePath}`;
                  resources.push(originalValue);
                }
                action.jsonPayload = JSON.stringify(payload);
              }
              return action;
            });
          }
        }

        if (componentName === EditorComponentNames.Script) {
          if (Array.isArray(processedComponentValue.value)) {
            processedComponentValue.value = (processedComponentValue as Script).value.map(
              scriptItem => {
                const updatedScriptItem = { ...scriptItem };

                if (scriptItem.path) {
                  const originalPath: string = scriptItem.path;
                  const relativePath = getRelativeResourcePath(originalPath, resourcesBasePath);
                  updatedScriptItem.path = `{assetPath}/${relativePath}`;
                  resources.push(originalPath);
                }

                return updatedScriptItem;
              },
            );
          }
        }

        if (COMPONENTS_WITH_ID.includes(componentName)) {
          processedComponentValue.id = '{self}';
        }

        if (componentName === AssetPackComponentNames.TRIGGERS) {
          const newValue = processedComponentValue.value.map((trigger: any) => ({
            ...trigger,
            conditions: (trigger.conditions || []).map((condition: any) => {
              const ref = createRef(engine, condition.id, entity, entityIds);
              return {
                ...condition,
                id: ref,
              };
            }),
            actions: trigger.actions.map((action: any) => {
              const ref = createRef(engine, action.id, entity, entityIds);
              return {
                ...action,
                id: ref,
              };
            }),
          }));
          processedComponentValue = { ...processedComponentValue, value: newValue };
        }

        if (componentName === CoreComponents.GLTF_NODE_MODIFIERS) {
          const VideoPlayer = engine.getComponent(
            CoreComponents.VIDEO_PLAYER,
          ) as LastWriteWinElementSetComponentDefinition<PBVideoPlayer>;
          if (VideoPlayer.has(entity)) {
            const newValue = processedComponentValue.modifiers?.map(
              (modifier: PBGltfNodeModifiers_GltfNodeModifier) => {
                if (!modifier.material) return modifier;

                return {
                  ...modifier,
                  material: processMaterialTextures(modifier.material, entity),
                };
              },
            );

            processedComponentValue = { ...processedComponentValue, modifiers: newValue };
          }
        }

        if (componentName === CoreComponents.MATERIAL) {
          const VideoPlayer = engine.getComponent(
            CoreComponents.VIDEO_PLAYER,
          ) as LastWriteWinElementSetComponentDefinition<PBVideoPlayer>;
          if (VideoPlayer.has(entity)) {
            processedComponentValue = processMaterialTextures(processedComponentValue, entity);
          }
        }

        if (!componentsByName[componentName]) {
          componentsByName[componentName] = { data: {} };
        }

        componentsByName[componentName].data[assetEntity] = { json: processedComponentValue };
      }
    }

    if (componentsByName[CoreComponents.TRANSFORM]) {
      const transform = componentsByName[CoreComponents.TRANSFORM] as {
        data: { [key: Entity]: { json: TransformType } };
      };
      for (const transformData of Object.values(transform.data)) {
        if (transformData.json.parent) {
          const targetEntityId = entityIds.get(transformData.json.parent);
          if (typeof targetEntityId !== 'undefined') {
            transformData.json.parent = targetEntityId;
          }
        }
      }
    }

    composite.components = Object.entries(componentsByName).map(([name, data]) => ({
      name,
      data: data.data,
    }));

    return { composite, resources };
  };
}

export default createCustomAsset;
