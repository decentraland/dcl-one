import type { Scene } from '@dcl/schemas';
import {
  createTempEngineContext,
  generateFeededComposite,
  generateMinimalComposite,
} from '../../../client/feeded-local-fs';
import { Engine } from '@dcl/ecs';
import type { Entity } from '@dcl/ecs';
import { createComponents, createEditorComponents } from '../../../../sdk/components';
import { buildNodesHierarchy, buildNodesHierarchyIfNotExists } from './build-nodes-hierarchy';
import { addNodesComponentsToPlayerAndCamera } from './add-nodes-to-player-and-camera';

const scene: Scene = {
  main: '',
  display: {
    title: 'Feeded Scene',
    description: 'This is a feeded scene.json into memory',
    navmapThumbnail: 'assets/scene/feeded-thumbnail.png',
  },
  scene: {
    parcels: ['2,2', '2,3', '3,2', '3,3'],
    base: '2,2',
  },
  contact: {
    name: 'John Doe',
    email: 'johndoe@email.com',
  },
  tags: ['game', 'art', 'super fun', 'cool'],
  spawnPoints: [
    {
      name: 'Feeded Spawn Point',
      default: true,
      position: {
        x: [4, 6],
        y: [1, 1],
        z: [4, 6],
      },
      cameraTarget: {
        x: 8,
        y: 1,
        z: 8,
      },
    },
  ],
  featureToggles: {
    voiceChat: 'disabled',
  },
};

describe('Migration: Build Node component hierarchy', () => {
  let engineCtx: ReturnType<typeof createTempEngineContext>;
  beforeEach(() => {
    engineCtx = createTempEngineContext();
  });
  it('should build same hierarchy as in main composite', () => {
    generateFeededComposite(engineCtx, scene); // create entities & components

    const { engine, components } = engineCtx;

    const hierarchy = buildNodesHierarchy(engineCtx.engine);
    const expected = components.Nodes.getMutable(engine.RootEntity).value;

    expect(hierarchy).toEqual(expect.arrayContaining(expected));
  });

  it('should build same hierarchy as in minimal composite', () => {
    generateMinimalComposite(engineCtx); // create entities & components

    const { engine, components } = engineCtx;

    const hierarchy = buildNodesHierarchy(engineCtx.engine);
    const expected = components.Nodes.getMutable(engine.RootEntity).value;

    expect(hierarchy).toEqual(expect.arrayContaining(expected));
  });

  it('should build hierarchy with RootEntity as only node', () => {
    const { engine } = engineCtx;
    const hierarchy = buildNodesHierarchy(engineCtx.engine);
    expect(hierarchy).toEqual([
      { entity: engine.RootEntity, open: true, children: [] },
      { entity: engine.PlayerEntity, children: [] },
      { entity: engine.CameraEntity, children: [] },
    ]);
  });

  describe('when the composite has no Nodes and the editor components come later', () => {
    it('should still build a hierarchy with the root', async () => {
      const engine = Engine();
      const core = createComponents(engine);
      const item = engine.addEntity();
      core.Transform.create(item, {});
      // The host runs the migrations right after loading such a composite...
      buildNodesHierarchyIfNotExists(engine);
      addNodesComponentsToPlayerAndCamera(engine);
      // ...and registers the editor components after them.
      const { Nodes } = createEditorComponents(engine);
      await engine.update(1);

      const value = Nodes.get(engine.RootEntity).value;
      expect(value.find(n => n.entity === engine.RootEntity)?.children).toEqual([item]);
      expect(value.some(n => n.entity === engine.PlayerEntity)).toBe(true);
      expect(value.some(n => n.entity === engine.CameraEntity)).toBe(true);
    });
  });

  describe('when the saved Nodes lack the root', () => {
    it('should add it back with the entities no node lists', async () => {
      const engine = Engine();
      createComponents(engine);
      const { Nodes } = createEditorComponents(engine);
      const terrain = 512 as Entity;
      const chunk = 513 as Entity;
      Nodes.create(engine.RootEntity, {
        value: [
          { entity: engine.PlayerEntity, children: [] },
          { entity: engine.CameraEntity, children: [] },
          { entity: terrain, children: [chunk] },
          { entity: chunk, children: [] },
        ],
      });
      buildNodesHierarchyIfNotExists(engine);
      await engine.update(1);
      const value = Nodes.get(engine.RootEntity).value;
      expect(value[0]).toEqual({ entity: engine.RootEntity, open: true, children: [terrain] });
      expect(value).toHaveLength(5);
    });
  });
});
