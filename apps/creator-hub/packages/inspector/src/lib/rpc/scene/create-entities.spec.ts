import type { Entity } from '@dcl/ecs';
import { EntityState } from '@dcl/ecs';
import * as components from '@dcl/ecs/dist/components';
import { InMemoryTransport, RPC } from '@dcl/mini-rpc';
import { EntityType } from '@dcl/schemas';

import { initTestEngine } from '../../../../test/data-layer/utils';
import type { Store } from '../../../redux/store';
import { getStorage } from '../../data-layer/client/storage';
import { MAX_CREATE_ENTITIES } from './create-entities';
import { SceneServer } from './server';

type Created = { entities: { entity: number; name: string }[] };

describe('create_entities', () => {
  const context = initTestEngine({
    baseUrl: '/',
    entity: {
      content: [],
      metadata: {},
      version: 'v3',
      type: EntityType.SCENE,
      timestamp: 1,
      pointers: ['0, 0'],
    },
    id: '123',
  });
  let host: RPC<string, any, any>;
  let compositeWrites: () => number;

  // The composite provider skips saves closer than 100 ms apart, so each case starts after
  // the previous save has settled and counts only its own writes.
  const settleAutosave = () => new Promise(resolve => setTimeout(resolve, 300));
  const nameOf = (entity: number) =>
    components.Name(context.dataLayerEngine).getOrNull(entity as Entity)?.value;
  const parentOf = (entity: number) =>
    components.Transform(context.dataLayerEngine).get(entity as Entity).parent;

  beforeAll(async () => {
    await context.dataLayerEngine.update(1);
    await context.tick();
    const parent = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    parent.connect(iframe);
    iframe.connect(parent);
    const store = { dispatch: vi.fn(), getState: vi.fn() } as unknown as Store;
    new SceneServer(
      iframe,
      store,
      undefined,
      undefined,
      context.inspectorOperations,
      context.inspectorEngine,
    );
    host = new RPC('SceneRpcInbound', parent);
  });

  beforeEach(async () => {
    await settleAutosave();
    const storage = getStorage()!;
    const writeFile = vi.spyOn(storage, 'writeFile');
    compositeWrites = () =>
      writeFile.mock.calls.filter(([path]) => String(path).endsWith('main.composite')).length;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('when every entry is valid', () => {
    let result: Created;

    beforeEach(async () => {
      result = await host.request('create_entities', {
        entities: [
          {
            name: 'Level',
            components: { GltfContainer: { src: 'assets/Models/level.glb' } },
          },
          {
            name: 'Tree',
            parent: { entry: 0 },
            components: { Transform: { position: { x: 2, y: 0, z: 3 } } },
          },
          { name: 'Tree', parent: { entry: 0 } },
          { name: 'Lamp', parent: { entry: 1 } },
        ],
      });
      await vi.waitFor(() => expect(compositeWrites()).toBeGreaterThan(0));
      await settleAutosave();
    });

    it('should return the new entities in input order, renumbering repeated names', () => {
      expect(result.entities.map(e => e.name)).toEqual(['Level', 'Tree', 'Tree_2', 'Lamp']);
      expect(result.entities.map(e => nameOf(e.entity))).toEqual([
        'Level',
        'Tree',
        'Tree_2',
        'Lamp',
      ]);
    });

    it('should parent entries to the earlier entries they reference', () => {
      const [level, tree, tree2, lamp] = result.entities.map(e => e.entity);
      expect([parentOf(level), parentOf(tree), parentOf(tree2), parentOf(lamp)]).toEqual([
        0,
        level,
        level,
        tree,
      ]);
    });

    it('should apply each entry its components', () => {
      const [level, tree] = result.entities.map(e => e.entity);
      expect(components.GltfContainer(context.dataLayerEngine).get(level as Entity).src).toBe(
        'assets/Models/level.glb',
      );
      expect(
        components.Transform(context.dataLayerEngine).get(tree as Entity).position,
      ).toMatchObject({ x: 2, y: 0, z: 3 });
    });

    it('should save the composite once for the whole batch', () => {
      expect(compositeWrites()).toBe(1);
    });

    it('should undo the whole batch in one step', async () => {
      await context.dataLayer.undo({});
      await context.tick();
      expect(result.entities.map(e => nameOf(e.entity))).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });
  });

  describe('when an entry is invalid', () => {
    let entitiesBefore: number;

    const countEntities = () =>
      [...context.inspectorEngine.getEntitiesWith(components.Name(context.inspectorEngine))].length;

    beforeEach(() => {
      entitiesBefore = countEntities();
    });

    it.each([
      [
        'a component the engine does not know',
        { name: 'Bad', components: { Nope: {} } },
        'Entry 1 ("Bad"): Unknown component "Nope".',
      ],
      [
        'a parent that does not exist',
        { name: 'Orphan', parent: 999 },
        'Entry 1 ("Orphan"): No entity with id 999 exists in the scene.',
      ],
      [
        'a reference to a later entry',
        { name: 'Ahead', parent: { entry: 1 } },
        'Entry 1 ("Ahead"): parent { entry: 1 } must name an earlier entry of this batch (0 to 0).',
      ],
      [
        'a value its component schema cannot write',
        { name: 'Broken', components: { Transform: { position: null } } },
        'Entry 1 ("Broken"): the value of "Transform" does not fit the core::Transform schema',
      ],
      [
        'a Transform that sets its own parent',
        { name: 'Sneaky', components: { Transform: { parent: 512 } } },
        'Entry 1 ("Sneaky"): a Transform value cannot set parent',
      ],
    ])('should create nothing for %s and name the entry', async (_case, bad, message) => {
      await expect(
        host.request('create_entities', { entities: [{ name: 'Fine' }, bad] }),
      ).rejects.toThrow(message);
      await settleAutosave();
      expect(countEntities()).toBe(entitiesBefore);
      expect(compositeWrites()).toBe(0);
    });

    it('should refuse a batch over the size limit', async () => {
      const entities = Array.from({ length: MAX_CREATE_ENTITIES + 1 }, () => ({ name: 'Rock' }));
      await expect(host.request('create_entities', { entities })).rejects.toThrow(
        `at most ${MAX_CREATE_ENTITIES} entities`,
      );
      expect(countEntities()).toBe(entitiesBefore);
    });
  });

  describe('when the first entry references another entry', () => {
    it('should refuse it, as there is no earlier entry', async () => {
      await expect(
        host.request('create_entities', { entities: [{ parent: { entry: 0 } }] }),
      ).rejects.toThrow('Entry 0: the first entry has no earlier entry to parent to');
    });
  });

  describe('when the parent is an existing entity', () => {
    let existing: number;
    let created: Created;

    beforeEach(async () => {
      existing = (await host.request('create_entity', { name: 'Room' })).entity;
      created = await host.request('create_entities', {
        entities: [{ name: 'Chair', parent: existing }],
      });
      await context.tick();
    });

    it('should add the entry under it', () => {
      expect(parentOf(created.entities[0].entity)).toBe(existing);
      expect(context.inspectorEngine.getEntityState(existing as Entity)).toBe(
        EntityState.UsedEntity,
      );
    });
  });
});
