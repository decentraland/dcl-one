import type { Entity } from '@dcl/ecs';
import { ActionType } from '@dcl/asset-packs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalDataLayer } from '../../data-layer/host';
import { createLocalDataLayer } from '../../data-layer/host';
import {
  createTempEngineContext,
  generateMinimalComposite,
} from '../../data-layer/client/feeded-local-fs';
import { createFileSystemInterface } from '../../logic/file-system-interface';
import { createInMemoryStorage } from '../../logic/storage/in-memory';
import { connectCrdtToEngine } from '../../sdk/connect-stream';
import { createInspectorEngine } from '../../sdk/inspector-engine';
import { createOperations } from '../../sdk/operations';
import { BevySceneContext } from './BevySceneContext';
import { watchUnforwardedEdits } from './unforwarded-edits';

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

/** The scene as Creator Hub opens it: a data layer with an engine for the panels and one for Bevy. */
async function openScene() {
  const composite = createTempEngineContext();
  const door = composite.engine.addEntity();
  composite.components.Name.create(door, { value: 'Door' });
  composite.components.Transform.create(door);
  composite.components.Actions.create(door, { id: 1, value: [] });
  composite.components.Placeholder.create(door, { src: 'door.glb' });
  const handle = composite.engine.addEntity();
  composite.components.Name.create(handle, { value: 'Handle' });
  composite.components.Transform.create(handle, { parent: door });
  composite.components.Actions.create(handle, { id: 2, value: [] });
  const cube = composite.engine.addEntity();
  composite.components.Name.create(cube, { value: 'Cube' });
  composite.components.Transform.create(cube);
  const storage = createInMemoryStorage({
    'assets/scene/main.composite': Buffer.from(JSON.stringify(generateMinimalComposite(composite))),
    'scene.json': Buffer.from(
      JSON.stringify({ main: 'bin/index.js', scene: { base: '0,0', parcels: ['0,0'] } }),
    ),
  });
  const dataLayer = (await createLocalDataLayer(
    createFileSystemInterface(storage),
  )) as LocalDataLayer;
  const { engine, components } = createInspectorEngine();
  const context = new BevySceneContext();
  const onEdit = vi.fn();
  const stop = watchUnforwardedEdits(context, onEdit);
  connectCrdtToEngine(engine, dataLayer.crdtStream, 'Inspector');
  connectCrdtToEngine(context.engine, dataLayer.crdtStream, 'Renderer');
  await settle();
  return {
    context,
    dataLayer,
    door,
    handle,
    cube,
    components,
    operations: createOperations(engine),
    onEdit,
    stop,
  };
}

type Components = ReturnType<typeof createInspectorEngine>['components'];

/** All that the editor can add to an item, by what the loaded scene gets of it. */
const LIVE = [
  'Animator',
  'AudioSource',
  'AudioStream',
  'AvatarAttach',
  'AvatarLocomotionSettings',
  'AvatarModifierArea',
  'AvatarShape',
  'Billboard',
  'CameraModeArea',
  'GltfContainer',
  'GltfNodeModifiers',
  'InputModifier',
  'LightSource',
  'Material',
  'MeshCollider',
  'MeshRenderer',
  'NftShape',
  'ParticleSystem',
  'TextShape',
  'Transform',
  'VideoPlayer',
  'VirtualCamera',
  'VisibilityComponent',
] as const satisfies (keyof Components)[];
const AFTER_RELOAD = [
  'ActionTypes',
  'Actions',
  'AdminTools',
  'Counter',
  'CounterBar',
  'NetworkEntity',
  'PointerEvents',
  'Rewards',
  'Script',
  'States',
  'SyncComponents',
  'Tags',
  'Triggers',
  'Tween',
  'TweenSequence',
  'VideoScreen',
] as const satisfies (keyof Components)[];
const EDITOR_ONLY = [
  'Config',
  'CustomAsset',
  'Ground',
  'Hide',
  'InspectorUIState',
  'LevelInstance',
  'Lock',
  'Nodes',
  'Placeholder',
  'Scene',
  'Selection',
  'SmartItem',
  'Tile',
  'TransformConfig',
] as const satisfies (keyof Components)[];

const LOG = { id: 1, value: [{ name: 'Log', type: ActionType.LOG_TO_CONSOLE, jsonPayload: '{}' }] };

describe('watchUnforwardedEdits', () => {
  let scene: Awaited<ReturnType<typeof openScene>>;
  let door: Entity;

  const commit = async () => {
    await scene.operations.dispatch();
    await settle();
  };

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    scene = await openScene();
    door = scene.door;
  });

  afterEach(() => {
    scene.stop();
    vi.restoreAllMocks();
  });

  it('should not take the load of the scene for an edit', () => {
    expect(scene.context.editorComponents.Actions.has(door)).toBe(true);
    expect(scene.onEdit).not.toHaveBeenCalled();
  });

  it('should tell of an action edited right after the load', async () => {
    scene.components.Actions.createOrReplace(door, LOG);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
  });

  it('should tell of the undo and of the redo of an edit', async () => {
    scene.components.Actions.createOrReplace(door, LOG);
    await commit();
    await scene.dataLayer.undo({});
    await settle();
    expect(scene.onEdit).toHaveBeenCalledTimes(2);
    await scene.dataLayer.redo({});
    await settle();
    expect(scene.onEdit).toHaveBeenCalledTimes(3);
  });

  it('should tell of a component taken off', async () => {
    scene.components.Actions.deleteFrom(door);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
  });

  it('should tell of a component taken off an entity without a name', async () => {
    const { engine } = scene.context;
    scene.components.Actions.createOrReplace(engine.RootEntity, LOG);
    await commit();
    scene.onEdit.mockClear();
    scene.components.Actions.deleteFrom(engine.RootEntity);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
  });

  describe('when an item is deleted with the items under it', () => {
    beforeEach(async () => {
      scene.operations.removeEntity(door);
      await commit();
    });

    it('should not tell of it, since the loaded scene loses them at once', () => {
      expect(scene.context.editorComponents.Actions.has(door)).toBe(false);
      expect(scene.context.editorComponents.Actions.has(scene.handle)).toBe(false);
      expect(scene.onEdit).not.toHaveBeenCalled();
    });

    it('should tell of the undo, and not of the redo', async () => {
      await scene.dataLayer.undo({});
      await settle();
      expect(scene.context.editorComponents.Actions.has(scene.handle)).toBe(true);
      expect(scene.onEdit).toHaveBeenCalled();
      scene.onEdit.mockClear();

      await scene.dataLayer.redo({});
      await settle();
      expect(scene.context.editorComponents.Actions.has(door)).toBe(false);
      expect(scene.onEdit).not.toHaveBeenCalled();
    });
  });

  it('should tell of a component taken off one item while another is deleted', async () => {
    scene.components.Actions.deleteFrom(door);
    scene.operations.removeEntity(scene.handle);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
  });

  it('should have a place for each component that the editor has', () => {
    expect([...LIVE, ...AFTER_RELOAD, ...EDITOR_ONLY, 'Name'].sort()).toEqual(
      Object.keys(scene.components).sort(),
    );
  });

  describe.each(AFTER_RELOAD)('when %s is edited', name => {
    beforeEach(async () => {
      const component = scene.components[name] as Components['Tags'];
      component.createOrReplace(scene.cube);
      await commit();
    });

    it('should tell of it when it is added', () => {
      expect(scene.onEdit).toHaveBeenCalledTimes(1);
    });

    it('should tell of it when it is taken off', async () => {
      scene.onEdit.mockClear();
      (scene.components[name] as Components['Tags']).deleteFrom(scene.cube);
      await commit();
      expect(scene.onEdit).toHaveBeenCalledTimes(1);
    });

    it('should not tell of it when its item is deleted', async () => {
      scene.onEdit.mockClear();
      scene.operations.removeEntity(scene.cube);
      await commit();
      expect(scene.context.Name.has(scene.cube)).toBe(false);
      expect(scene.onEdit).not.toHaveBeenCalled();
    });
  });

  it.each([...LIVE, ...EDITOR_ONLY])('should not tell of %s', async name => {
    const component = scene.components[name] as Components['Tags'];
    component.createOrReplace(scene.cube);
    await commit();
    component.deleteFrom(scene.cube);
    await commit();
    expect(scene.onEdit).not.toHaveBeenCalled();
  });

  it.each([
    ['PointerEvents', { pointerEvents: [{ eventType: 1, eventInfo: { hoverText: 'Open' } }] }],
    ['Tween', { duration: 500, easingFunction: 0, mode: undefined }],
    ['Tags', { tags: ['Doors'] }],
    ['SyncComponents', { componentIds: [1] }],
  ] as const)('should tell of a changed value of %s', async (name, value) => {
    const component = scene.components[name] as Components['Tags'];
    component.createOrReplace(scene.cube);
    await commit();
    scene.onEdit.mockClear();
    component.createOrReplace(scene.cube, value as never);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
  });

  it('should tell of a renamed item, and of the undo', async () => {
    scene.components.Name.createOrReplace(door, { value: 'Gate' });
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
    await scene.dataLayer.undo({});
    await settle();
    expect(scene.context.Name.get(door).value).toBe('Door');
    expect(scene.onEdit).toHaveBeenCalledTimes(2);
  });

  it('should not tell of a new item, which goes live with its name', async () => {
    const box = scene.operations.addChild(0 as Entity, 'Box');
    await commit();
    expect(scene.context.Name.get(box).value).toBe('Box');
    expect(scene.onEdit).not.toHaveBeenCalled();
  });

  it('should not tell of a new item in the place of a deleted one', async () => {
    scene.operations.removeEntity(scene.cube);
    await commit();
    scene.components.Name.createOrReplace(scene.cube, { value: 'Ball' });
    await commit();
    expect(scene.context.Name.get(scene.cube).value).toBe('Ball');
    expect(scene.onEdit).not.toHaveBeenCalled();
  });

  it('should not tell of a value written again as it was', async () => {
    scene.components.Actions.createOrReplace(door, { id: 1, value: [] });
    await commit();
    expect(scene.onEdit).not.toHaveBeenCalled();
  });

  it('should not tell of a moved item', async () => {
    scene.components.Transform.getMutable(door).position = { x: 4, y: 0, z: 4 };
    await commit();
    expect(scene.context.Transform.get(door).position.x).toBe(4);
    expect(scene.onEdit).not.toHaveBeenCalled();
  });
});
