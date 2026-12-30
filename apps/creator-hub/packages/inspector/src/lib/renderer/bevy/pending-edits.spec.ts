import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { Composite, Engine, EntityMappingMode } from '@dcl/ecs';
import { ActionType, TriggerType } from '@dcl/asset-packs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createTempEngineContext,
  generateMinimalComposite,
} from '../../data-layer/client/feeded-local-fs';
import { createLocalDataLayer } from '../../data-layer/host';
import { dumpEngineToCrdtCommands } from '../../data-layer/host/utils/engine-to-composite';
import { createFileSystemInterface } from '../../logic/file-system-interface';
import { createInMemoryStorage } from '../../logic/storage/in-memory';
import { connectCrdtToEngine } from '../../sdk/connect-stream';
import { createInspectorEngine } from '../../sdk/inspector-engine';
import { createLevelSession } from '../../sdk/levels';
import { createOperations } from '../../sdk/operations';
import { BevySceneContext } from './BevySceneContext';
import type { PendingEdits } from './pending-edits';
import { createPendingEdits } from './pending-edits';
import { watchUnforwardedEdits } from './unforwarded-edits';

const COMPOSITE = 'assets/scene/main.composite';
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

type Components = ReturnType<typeof createInspectorEngine>['components'];

const TWEEN = {
  duration: 1500.5,
  easingFunction: 3,
  currentTime: 0,
  playing: true,
  mode: {
    $case: 'move' as const,
    move: { start: { x: 0.1, y: 1 / 3, z: -4.7 }, end: { x: 8, y: 0, z: 0 } },
  },
};

const VALUES = [
  [
    'Actions',
    { id: 1, value: [{ name: 'Log', type: ActionType.LOG_TO_CONSOLE, jsonPayload: '' }] },
  ],
  ['Triggers', { value: [{ type: TriggerType.ON_CLICK, conditions: [], actions: [{ id: 1 }] }] }],
  ['States', { id: 2, value: ['Open', 'Closed'], defaultValue: 'Open' }],
  ['Counter', { id: 3, value: 0.1 }],
  ['Tags', { tags: ['Doors', 'é'] }],
  ['Script', { value: [{ path: 'assets/a.tsx', priority: 0, layout: '{"params":{"a":0.1}}' }] }],
  ['SyncComponents', { componentIds: [1, 1102] }],
  ['NetworkEntity', { networkId: 0, entityId: 512 as Entity }],
  ['PointerEvents', { pointerEvents: [{ eventType: 1, eventInfo: { hoverText: 'Open' } }] }],
  ['Tween', TWEEN],
  ['TweenSequence', { sequence: [TWEEN], loop: 1 }],
  ['Name', { value: 'Crate' }],
] as const satisfies [keyof Components, unknown][];

/** A scene in the editor, saved by its data layer and built as `sdk-commands` does. */
async function openScene() {
  const composite = createTempEngineContext();
  const box = composite.engine.addEntity();
  composite.components.Name.create(box, { value: 'Box' });
  composite.components.Transform.create(box);
  const storage = createInMemoryStorage({
    [COMPOSITE]: Buffer.from(JSON.stringify(generateMinimalComposite(composite))),
    'scene.json': Buffer.from(
      JSON.stringify({ main: 'bin/index.js', scene: { base: '0,0', parcels: ['0,0'] } }),
    ),
  });
  const dataLayer = await createLocalDataLayer(createFileSystemInterface(storage));
  const { engine, components } = createInspectorEngine();
  const context = new BevySceneContext();
  const loadAsset = vi.fn((src: string): Promise<Uint8Array | null> => storage.readFile(src));
  const edits = createPendingEdits(loadAsset);
  watchUnforwardedEdits(context, edits.add);
  connectCrdtToEngine(engine, dataLayer.crdtStream, 'Inspector');
  connectCrdtToEngine(context.engine, dataLayer.crdtStream, 'Renderer');
  await settle();
  const operations = createOperations(engine);
  return {
    box,
    components,
    openLevels: () => createLevelSession({ engine, operations }, dataLayer),
    edits,
    loadAsset,
    operations,
    commit: async () => {
      await operations.dispatch();
      await settle();
    },
    build: async () => {
      const saved = JSON.parse((await storage.readFile(COMPOSITE)).toString());
      const built = Engine();
      Composite.instance(
        built,
        { src: COMPOSITE, composite: Composite.fromJson(saved) },
        { getCompositeOrNull: () => null },
        {
          entityMapping: {
            type: EntityMappingMode.EMM_DIRECT_MAPPING,
            getCompositeEntity: entity => entity as Entity,
          },
        },
      );
      await storage.writeFile('main.crdt', Buffer.from(dumpEngineToCrdtCommands(built)));
    },
  };
}

describe('createPendingEdits', () => {
  let scene: Awaited<ReturnType<typeof openScene>>;
  let edits: PendingEdits;

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    scene = await openScene();
    edits = scene.edits;
    await scene.build();
  });

  describe.each(VALUES)('when %s is edited', (name, value) => {
    const component = () =>
      scene.components[name] as ComponentDefinition<unknown> & Components['Tags'];

    beforeEach(async () => {
      component().createOrReplace(scene.box, value as never);
      await scene.commit();
    });

    it('should drop the edit once a build has it', async () => {
      expect(edits.size).toBe(1);
      expect(await edits.takeBuilt(true)).toBe(false);
      expect(edits.size).toBe(1);

      await scene.build();
      expect(await edits.takeBuilt(true)).toBe(true);
      expect(edits.size).toBe(0);
      expect(await edits.takeBuilt(true)).toBe(false);
    });

    // An item without a name is a deleted one, which goes live.
    it.skipIf(name === 'Name')('should drop its removal once a build has it', async () => {
      await scene.build();
      await edits.takeBuilt(true);
      component().deleteFrom(scene.box);
      await scene.commit();
      expect(await edits.takeBuilt(true)).toBe(false);

      await scene.build();
      expect(await edits.takeBuilt(true)).toBe(true);
      expect(edits.size).toBe(0);
    });
  });

  describe('when a component is edited again after a build', () => {
    it('should keep the edit until a build has the last value', async () => {
      const { Counter } = scene.components;
      Counter.createOrReplace(scene.box, { id: 1, value: 1 });
      await scene.commit();
      await scene.build();
      Counter.createOrReplace(scene.box, { id: 1, value: 2 });
      await scene.commit();
      expect(await edits.takeBuilt(true)).toBe(false);

      await scene.build();
      expect(await edits.takeBuilt(true)).toBe(true);
    });
  });

  describe('when a build has one of two edits', () => {
    it('should keep the other', async () => {
      scene.components.Tags.createOrReplace(scene.box, { tags: ['A'] });
      await scene.commit();
      await scene.build();
      scene.components.Counter.createOrReplace(scene.box, { id: 1, value: 1 });
      await scene.commit();
      expect(await edits.takeBuilt(true)).toBe(true);
      expect(edits.size).toBe(1);
    });
  });

  describe('when an edit never matches what a build writes', () => {
    beforeEach(async () => {
      // As when the scene's SDK writes the component in another way.
      const { Counter } = scene.components;
      const toBuilt = (value: number) => ({ id: 1, value });
      Counter.createOrReplace(scene.box, toBuilt(1));
      await scene.commit();
      await scene.build();
      const built = await scene.loadAsset('main.crdt');
      scene.loadAsset.mockResolvedValue(built);
      Counter.createOrReplace(scene.box, toBuilt(2));
      await scene.commit();
    });

    it('should count it as built with the second save that lacks it', async () => {
      expect(await edits.takeBuilt(true)).toBe(false);
      expect(edits.size).toBe(1);
      expect(await edits.takeBuilt(true)).toBe(true);
      expect(edits.size).toBe(0);
    });

    it('should not count the builds that no save started', async () => {
      await edits.takeBuilt(true);
      expect(await edits.takeBuilt(false)).toBe(false);
      expect(edits.size).toBe(1);
    });

    it('should start again when it is edited again', async () => {
      await edits.takeBuilt(true);
      scene.components.Counter.createOrReplace(scene.box, { id: 1, value: 3 });
      await scene.commit();
      expect(await edits.takeBuilt(true)).toBe(false);
      expect(edits.size).toBe(1);
    });

    it('should not count a build whose scene was being read when it was made', async () => {
      await edits.takeBuilt(true);
      const reading = edits.takeBuilt(true);
      edits.add(scene.box, scene.components.Counter as ComponentDefinition<unknown>);
      expect(await reading).toBe(false);
      expect(await edits.takeBuilt(true)).toBe(false);
      expect(edits.size).toBe(1);
    });
  });

  describe('when a level is placed', () => {
    it('should drop what that wrote once a build has it, also after an update', async () => {
      const { box, components, openLevels, operations } = scene;
      for (const [name, value] of VALUES) {
        const component = components[name] as ComponentDefinition<unknown> & Components['Tags'];
        component.createOrReplace(box, value as never);
      }
      await scene.commit();
      const session = openLevels();
      await session.load();
      const top = await session.create([box], 'Crate');
      const { level } = components.LevelInstance.get(top);
      const other = session.place(level, { x: 0.1, y: 1 / 3, z: 7.7 });
      await scene.commit();
      expect(edits.size).toBeGreaterThan(VALUES.length);
      await scene.build();
      await edits.takeBuilt();
      expect(edits.size).toBe(0);

      components.Counter.getMutable(top).value = 7;
      await operations.dispatch();
      await session.applyToLevel(top);
      await scene.commit();
      expect(components.Counter.get(other).value).toBe(7);
      expect(edits.size).toBeGreaterThan(0);
      await scene.build();
      await edits.takeBuilt();
      expect(edits.size).toBe(0);
      session.dispose();
    });
  });

  describe('when the built scene can not be read', () => {
    it.each([
      ['is missing', async () => null],
      ['fails to load', () => Promise.reject(new Error('gone'))],
    ])('should count it as one with every edit when it %s', async (_when, load) => {
      scene.components.Tags.createOrReplace(scene.box, { tags: ['A'] });
      await scene.commit();
      scene.loadAsset.mockImplementation(load);
      expect(await edits.takeBuilt(true)).toBe(true);
      expect(edits.size).toBe(0);
    });
  });
});
