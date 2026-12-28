import { describe, it, expect, beforeEach } from 'vitest';
import type { Entity, IEngine, Transform as TransformEngine } from '@dcl/ecs';
import { Engine, Name as NameEngine } from '@dcl/ecs';
import * as components from '@dcl/ecs/dist/components';
import { ActionType, ComponentName } from '@dcl/asset-packs';
import type { AssetData } from '../../../logic/catalog';
import type { EditorComponents, SdkComponents } from '../../components';
import { CoreComponents } from '../../components';
import { createComponents, createEditorComponents } from '../../components';
import { createEnumEntityId } from '../../enum-entity';
import { addAsset } from '../add-asset';
import { createCustomAsset } from '.';

type CustomAssetResult = { composite: AssetData['composite']; resources: string[] };

const findComponentValue = (
  result: CustomAssetResult,
  componentName: string,
  entityId: Entity,
): any => result.composite.components.find(c => c.name === componentName)?.data[entityId]?.json;

describe('createCustomAsset', () => {
  let engine: IEngine;
  let Transform: typeof TransformEngine;
  let Name: typeof NameEngine;
  let Selection: EditorComponents['Selection'];
  let Nodes: EditorComponents['Nodes'];

  beforeEach(() => {
    engine = Engine();
    Transform = components.Transform(engine);
    Name = components.Name(engine);
    const editorComponents = createEditorComponents(engine);
    Selection = editorComponents.Selection;
    Nodes = editorComponents.Nodes;

    // Initialize root node
    Nodes.create(engine.RootEntity, {
      value: [{ entity: engine.RootEntity, children: [] }],
    });
  });

  it('should create a custom asset from selected entities', () => {
    const entity1 = engine.addEntity();
    const entity2 = engine.addEntity();

    Transform.create(entity1, { position: { x: 1, y: 1, z: 1 } });
    Transform.create(entity2, { parent: entity1, position: { x: 0, y: 1, z: 0 } });
    Name.create(entity1, { value: 'Parent' });
    Name.create(entity2, { value: 'Child' });

    Selection.create(entity1);
    Selection.create(entity2);

    const createCustomAssetFn = createCustomAsset(engine);
    const result = createCustomAssetFn([entity1, entity2]);

    expect(result).toBeDefined();
    expect(result.composite).toBeDefined();
    expect(result.composite.components).toBeDefined();
    expect(result.composite.components.length).toBeGreaterThan(0);
  });

  it('should leave out which catalog item an entity came from', () => {
    const entity = engine.addEntity();
    Transform.create(entity);
    const { SmartItem } = createEditorComponents(engine);
    SmartItem.create(entity, { assetId: 'red-button', version: 2 });

    const { composite } = createCustomAsset(engine)([entity]);

    expect(composite.components.map(({ name }) => name)).not.toContain(SmartItem.componentName);
  });

  it('should handle empty selection', () => {
    const createCustomAssetFn = createCustomAsset(engine);
    const result = createCustomAssetFn([]);

    expect(result).toBeDefined();
    expect(result.composite).toBeDefined();
    expect(result.composite.components).toEqual([]);
    expect(result.resources).toEqual([]);
  });

  it('should preserve component data in the composite', () => {
    const entity = engine.addEntity();
    Transform.create(entity, { position: { x: 1, y: 2, z: 3 } });
    Name.create(entity, { value: 'TestEntity' });
    Selection.create(entity);

    const createCustomAssetFn = createCustomAsset(engine);
    const result = createCustomAssetFn([entity]);
    const nameComponent = result.composite.components.find(
      c => c.name === NameEngine.componentName,
    );
    expect(nameComponent).toBeDefined();
    expect(nameComponent?.data[0].json.value).toEqual('TestEntity');
  });

  describe('resource path handling', () => {
    let GltfContainer: SdkComponents['GltfContainer'];
    let Material: SdkComponents['Material'];
    let Script: EditorComponents['Script'];
    let Placeholder: EditorComponents['Placeholder'];
    let Actions: EditorComponents['Actions'];

    beforeEach(() => {
      const sdkComponents = createComponents(engine);
      GltfContainer = sdkComponents.GltfContainer;
      Material = sdkComponents.Material;
      const editorComponents = createEditorComponents(engine);
      Script = editorComponents.Script;
      Placeholder = editorComponents.Placeholder;
      Actions = editorComponents.Actions;
    });

    describe('GltfContainer resources', () => {
      describe('when a single resource is in a subfolder', () => {
        it('should use the filename since the base path includes the subfolder', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(entity, { src: 'scene/assets/pack/subfolder/model.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const gltfValue = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltfValue.src).toBe('{assetPath}/model.glb');
          expect(result.resources).toContain('scene/assets/pack/subfolder/model.glb');
        });
      });

      describe('when multiple resources are in different subfolders', () => {
        it('should preserve subfolder structure relative to the common base', () => {
          const entity1 = engine.addEntity();
          const entity2 = engine.addEntity();
          Transform.create(entity1, { position: { x: 0, y: 0, z: 0 } });
          Transform.create(entity2, { parent: entity1, position: { x: 1, y: 0, z: 0 } });
          GltfContainer.create(entity1, { src: 'scene/assets/pack/sub1/model.glb' });
          GltfContainer.create(entity2, { src: 'scene/assets/pack/sub2/texture.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity1]);

          const gltf1 = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltf1.src).toBe('{assetPath}/sub1/model.glb');

          const childEntity = (512 + 1) as Entity;
          const gltf2 = findComponentValue(result, CoreComponents.GLTF_CONTAINER, childEntity);
          expect(gltf2.src).toBe('{assetPath}/sub2/texture.glb');

          expect(result.resources).toContain('scene/assets/pack/sub1/model.glb');
          expect(result.resources).toContain('scene/assets/pack/sub2/texture.glb');
        });
      });

      describe('when multiple resources are in the same subfolder', () => {
        it('should preserve the subfolder relative to the common base', () => {
          const entity1 = engine.addEntity();
          const entity2 = engine.addEntity();
          Transform.create(entity1, { position: { x: 0, y: 0, z: 0 } });
          Transform.create(entity2, { parent: entity1, position: { x: 1, y: 0, z: 0 } });
          GltfContainer.create(entity1, { src: 'scene/assets/pack/models/a.glb' });
          GltfContainer.create(entity2, { src: 'scene/assets/pack/models/b.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity1]);

          const gltf1 = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltf1.src).toBe('{assetPath}/a.glb');

          const childEntity = (512 + 1) as Entity;
          const gltf2 = findComponentValue(result, CoreComponents.GLTF_CONTAINER, childEntity);
          expect(gltf2.src).toBe('{assetPath}/b.glb');
        });
      });

      describe('when many entities share one model', () => {
        it('should list the model once', () => {
          const group = engine.addEntity();
          Transform.create(group, { position: { x: 0, y: 0, z: 0 } });
          for (let i = 0; i < 50; i++) {
            const tree = engine.addEntity();
            Transform.create(tree, { parent: group, position: { x: i, y: 0, z: 0 } });
            GltfContainer.create(tree, { src: 'scene/assets/models/birch.glb' });
          }

          const result = createCustomAsset(engine)([group]);

          expect(result.resources).toEqual(['scene/assets/models/birch.glb']);
          const gltf = result.composite.components.find(
            c => c.name === CoreComponents.GLTF_CONTAINER,
          );
          expect(Object.keys(gltf!.data)).toHaveLength(50);
        });
      });

      describe('when the resource is in a flat directory', () => {
        it('should produce filename-only asset path', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(entity, { src: 'scene/assets/pack/model.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const gltfValue = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltfValue.src).toBe('{assetPath}/model.glb');
          expect(result.resources).toContain('scene/assets/pack/model.glb');
        });
      });
    });

    describe('Material texture resources', () => {
      describe('when the bump texture is a single resource', () => {
        it('should produce filename-only asset path', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          Material.create(entity, {
            material: {
              $case: 'pbr',
              pbr: {
                bumpTexture: {
                  tex: {
                    $case: 'texture',
                    texture: { src: 'scene/assets/pack/textures/bump.png' },
                  },
                },
              },
            },
          });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const materialValue = findComponentValue(result, CoreComponents.MATERIAL, 0 as Entity);
          expect(materialValue.material.pbr.bumpTexture.tex.texture.src).toBe(
            '{assetPath}/bump.png',
          );
          expect(result.resources).toContain('scene/assets/pack/textures/bump.png');
        });
      });

      describe('when the bump texture and a model are in different subfolders', () => {
        it('should preserve subfolder structure relative to the common base', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(entity, { src: 'scene/assets/pack/models/mesh.glb' });
          Material.create(entity, {
            material: {
              $case: 'pbr',
              pbr: {
                bumpTexture: {
                  tex: {
                    $case: 'texture',
                    texture: { src: 'scene/assets/pack/textures/bump.png' },
                  },
                },
              },
            },
          });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const gltfValue = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltfValue.src).toBe('{assetPath}/models/mesh.glb');

          const materialValue = findComponentValue(result, CoreComponents.MATERIAL, 0 as Entity);
          expect(materialValue.material.pbr.bumpTexture.tex.texture.src).toBe(
            '{assetPath}/textures/bump.png',
          );

          expect(result.resources).toContain('scene/assets/pack/models/mesh.glb');
          expect(result.resources).toContain('scene/assets/pack/textures/bump.png');
        });
      });
    });

    describe('Script component resources', () => {
      describe('when the script is a single resource', () => {
        it('should produce filename-only asset path', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          Script.create(entity, {
            value: [{ path: 'scene/assets/pack/scripts/main.ts', priority: 0 }],
          });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const scriptValue = findComponentValue(result, 'asset-packs::Script', 0 as Entity);
          expect(scriptValue.value[0].path).toBe('{assetPath}/main.ts');
          expect(result.resources).toContain('scene/assets/pack/scripts/main.ts');
        });
      });

      describe('when the script and a model are in different subfolders', () => {
        it('should preserve subfolder structure relative to the common base', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(entity, { src: 'scene/assets/pack/models/mesh.glb' });
          Script.create(entity, {
            value: [{ path: 'scene/assets/pack/scripts/main.ts', priority: 0 }],
          });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const gltfValue = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltfValue.src).toBe('{assetPath}/models/mesh.glb');

          const scriptValue = findComponentValue(result, 'asset-packs::Script', 0 as Entity);
          expect(scriptValue.value[0].path).toBe('{assetPath}/scripts/main.ts');

          expect(result.resources).toContain('scene/assets/pack/models/mesh.glb');
          expect(result.resources).toContain('scene/assets/pack/scripts/main.ts');
        });
      });
    });

    describe('Script method actions', () => {
      const SCRIPT_PATH = 'assets/asset-packs/clap_meter/ClapMeter.ts';
      const CUSTOM_BASE = 'assets/custom/my_item';

      const callScriptMethod = (scriptPath: string) => ({
        name: 'Reset',
        type: ActionType.CALL_SCRIPT_METHOD,
        jsonPayload: JSON.stringify({ scriptPath, methodName: 'reset', params: { who: 'me' } }),
        allowedInBasicView: true,
      });

      const createScripted = (parent: Entity | undefined, path: string, actionPath = path) => {
        const entity = engine.addEntity();
        Transform.create(entity, { parent, position: { x: 0, y: 0, z: 0 } });
        Script.create(entity, { value: [{ path, priority: 0 }] });
        Actions.create(entity, { id: 1, value: [callScriptMethod(actionPath)] });
        return entity;
      };

      const payloadIn = (result: CustomAssetResult, entityId: Entity) =>
        JSON.parse(
          findComponentValue(result, ComponentName.ACTIONS, entityId).value[0].jsonPayload,
        );

      const place = (result: CustomAssetResult) =>
        addAsset(engine)(
          engine.RootEntity,
          '',
          'My Item',
          { x: 0, y: 0, z: 0 },
          CUSTOM_BASE,
          createEnumEntityId(engine),
          result.composite,
          'my-item-id',
          true,
        );

      const placedPaths = (entity: Entity) => ({
        script: Script.get(entity).value[0].path,
        action: JSON.parse(Actions.get(entity).value[0].jsonPayload).scriptPath,
      });

      describe('when the action calls a script of the same entity', () => {
        it('should make the script path of the action portable and keep the rest of it', () => {
          const result = createCustomAsset(engine)([createScripted(undefined, SCRIPT_PATH)]);

          expect(payloadIn(result, 0 as Entity)).toEqual({
            scriptPath: '{assetPath}/ClapMeter.ts',
            methodName: 'reset',
            params: { who: 'me' },
          });
          expect(result.resources).toEqual([SCRIPT_PATH]);
        });

        it('should point the action of a placed item at the script of that item', () => {
          const result = createCustomAsset(engine)([createScripted(undefined, SCRIPT_PATH)]);

          expect(placedPaths(place(result))).toEqual({
            script: `${CUSTOM_BASE}/ClapMeter.ts`,
            action: `${CUSTOM_BASE}/ClapMeter.ts`,
          });
        });
      });

      describe('when the script and its action are on a child entity', () => {
        it('should point the action of the placed child at the script of that item', () => {
          const parent = engine.addEntity();
          Transform.create(parent, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(parent, { src: 'assets/asset-packs/stage/stage.glb' });
          createScripted(parent, SCRIPT_PATH);

          const placed = place(createCustomAsset(engine)([parent]));
          const [child] = Array.from(engine.getEntitiesWith(Transform))
            .filter(([, transform]) => transform.parent === placed)
            .map(([entity]) => entity);

          expect(placedPaths(child)).toEqual({
            script: `${CUSTOM_BASE}/clap_meter/ClapMeter.ts`,
            action: `${CUSTOM_BASE}/clap_meter/ClapMeter.ts`,
          });
        });
      });

      describe('when several entities with scripts are saved together', () => {
        it('should point the action of each placed entity at its own script', () => {
          const roots = [
            createScripted(undefined, SCRIPT_PATH),
            createScripted(undefined, 'assets/asset-packs/chest/Chest.ts'),
          ];

          const placed = place(createCustomAsset(engine)(roots));
          const paths = Array.from(engine.getEntitiesWith(Transform))
            .filter(([, transform]) => transform.parent === placed)
            .map(([entity]) => placedPaths(entity));

          expect(paths).toHaveLength(2);
          expect(paths).toEqual(
            expect.arrayContaining(
              ['clap_meter/ClapMeter.ts', 'chest/Chest.ts'].map(file => ({
                script: `${CUSTOM_BASE}/${file}`,
                action: `${CUSTOM_BASE}/${file}`,
              })),
            ),
          );
        });
      });

      describe('when the path of the script is a url', () => {
        it('should keep the action and the script on the same path', () => {
          const entity = createScripted(undefined, 'https://example.com/scripts/Remote.ts');

          const result = createCustomAsset(engine)([entity]);

          const script = findComponentValue(result, 'asset-packs::Script', 0 as Entity).value[0];
          expect(payloadIn(result, 0 as Entity).scriptPath).toBe(script.path);
        });
      });

      describe.each(['', '{not json', 'null', '{}'])('when the action payload is %j', payload => {
        it('should save the item and leave the action alone', () => {
          const entity = createScripted(undefined, SCRIPT_PATH);
          Actions.getMutable(entity).value[0].jsonPayload = payload;

          const result = createCustomAsset(engine)([entity]);

          const actions = findComponentValue(result, ComponentName.ACTIONS, 0 as Entity);
          expect(actions.value[0].jsonPayload).toBe(payload);
          expect(result.resources).toEqual([SCRIPT_PATH]);
        });
      });

      describe('when the script of the action is not part of the item', () => {
        it('should leave the action alone and not add the script to the item', () => {
          const otherScript = 'assets/scripts/Other.ts';
          createScripted(undefined, otherScript);
          const entity = createScripted(undefined, SCRIPT_PATH, otherScript);

          const result = createCustomAsset(engine)([entity]);

          expect(payloadIn(result, 0 as Entity).scriptPath).toBe(otherScript);
          expect(result.resources).toEqual([SCRIPT_PATH]);
        });
      });
    });

    describe('Placeholder resources', () => {
      describe('when a single placeholder model is in a subfolder', () => {
        it('should use the filename since the base path includes the subfolder', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          Placeholder.create(entity, { src: 'scene/assets/pack/subfolder/placeholder.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const placeholderValue = findComponentValue(
            result,
            'asset-packs::Placeholder',
            0 as Entity,
          );
          expect(placeholderValue.src).toBe('{assetPath}/placeholder.glb');
          expect(result.resources).toContain('scene/assets/pack/subfolder/placeholder.glb');
        });
      });

      describe('when a placeholder model and a gltf model are in different subfolders', () => {
        it('should preserve subfolder structure relative to the common base', () => {
          const entity = engine.addEntity();
          Transform.create(entity, { position: { x: 0, y: 0, z: 0 } });
          GltfContainer.create(entity, { src: 'scene/assets/pack/models/mesh.glb' });
          Placeholder.create(entity, { src: 'scene/assets/pack/placeholders/placeholder.glb' });

          const createCustomAssetFn = createCustomAsset(engine);
          const result = createCustomAssetFn([entity]);

          const gltfValue = findComponentValue(result, CoreComponents.GLTF_CONTAINER, 0 as Entity);
          expect(gltfValue.src).toBe('{assetPath}/models/mesh.glb');

          const placeholderValue = findComponentValue(
            result,
            'asset-packs::Placeholder',
            0 as Entity,
          );
          expect(placeholderValue.src).toBe('{assetPath}/placeholders/placeholder.glb');

          expect(result.resources).toContain('scene/assets/pack/models/mesh.glb');
          expect(result.resources).toContain('scene/assets/pack/placeholders/placeholder.glb');
        });
      });
    });
  });
});
