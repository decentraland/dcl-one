import type { Entity } from '@dcl/ecs';
import { ActionType, TriggerType } from '@dcl/asset-packs';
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
    components,
    operations: createOperations(engine),
    onEdit,
    stop,
  };
}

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

  it.each([
    [
      'Triggers',
      {
        value: [{ type: TriggerType.ON_CLICK, conditions: [], actions: [{ id: 1, name: 'Log' }] }],
      },
    ],
    ['States', { id: 2, value: ['open', 'closed'], defaultValue: 'open' }],
    ['Counter', { id: 3, value: 7 }],
    ['CounterBar', { primaryColor: '#FF0000' }],
    ['Rewards', { campaignId: 'one', dispenserKey: '', captcha: false, testMode: true }],
    ['Script', { value: [] }],
  ] as const)('should tell of %s added to an item that had none', async (name, value) => {
    scene.components[name].createOrReplace(door, value as never);
    await commit();
    expect(scene.onEdit).toHaveBeenCalledTimes(1);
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

  it('should not tell of a Placeholder, which only the editor draws', async () => {
    scene.components.Placeholder.createOrReplace(door, { src: 'gate.glb' });
    await commit();
    expect(scene.onEdit).not.toHaveBeenCalled();
  });
});
