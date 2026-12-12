import type { Entity } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { vi } from 'vitest';

import { createComponents, createEditorComponents } from './components';
import { repairNodesRootOnLoad } from './repair-nodes';

describe('repairNodesRootOnLoad', () => {
  describe('when the loaded Nodes lack the root', () => {
    it('should add the root once the scene arrives, and only once', async () => {
      const engine = Engine();
      createComponents(engine);
      const { Nodes } = createEditorComponents(engine);
      const onRepaired = vi.fn();
      repairNodesRootOnLoad(engine, onRepaired);
      await engine.update(1);
      expect(Nodes.getOrNull(engine.RootEntity)).toBeNull();

      const terrain = 512 as Entity;
      Nodes.create(engine.RootEntity, {
        value: [
          { entity: engine.PlayerEntity, children: [] },
          { entity: terrain, children: [] },
        ],
      });
      await engine.update(1);
      expect(Nodes.get(engine.RootEntity).value[0]).toEqual({
        entity: engine.RootEntity,
        open: true,
        children: [terrain],
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(onRepaired).toHaveBeenCalledTimes(1);

      // Later edits are the creator's: the repair has stopped watching.
      Nodes.createOrReplace(engine.RootEntity, { value: [{ entity: terrain, children: [] }] });
      await engine.update(1);
      expect(Nodes.get(engine.RootEntity).value).toEqual([{ entity: terrain, children: [] }]);
    });
  });

  describe('when the loaded Nodes have the root', () => {
    it('should change nothing', async () => {
      const engine = Engine();
      createComponents(engine);
      const { Nodes } = createEditorComponents(engine);
      const value = [{ entity: engine.RootEntity, children: [] }];
      Nodes.create(engine.RootEntity, { value });
      const onRepaired = vi.fn();
      repairNodesRootOnLoad(engine, onRepaired);
      await engine.update(1);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(Nodes.get(engine.RootEntity).value).toEqual(value);
      expect(onRepaired).not.toHaveBeenCalled();
    });
  });
});
