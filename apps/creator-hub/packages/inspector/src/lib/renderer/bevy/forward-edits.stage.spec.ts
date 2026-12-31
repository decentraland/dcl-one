import type { Entity } from '@dcl/ecs';

import { createStageContainer, PARKED } from '../../sdk/stage';
import { BevySceneContext } from './BevySceneContext';
import type { EngineWindow } from './console';
import { createForwardEditBridge } from './forward-edits';

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

/** What the engine would have: the parent of each entity, and the ones it was told to delete. */
function openViewport(engine: { isBroken?: boolean; isAway?: boolean } = {}) {
  const context = new BevySceneContext();
  const parents = new Map<number, number>();
  const created: number[] = [];
  const sent: string[] = [];
  const bridge = createForwardEditBridge({
    context,
    engineWindow: {} as EngineWindow,
    shouldForward: () => true,
    send: async (command, args) => {
      sent.push([command, ...args.slice(0, command === 'editor_isolate' ? 1 : 2)].join(' '));
      if (command === 'crdt_snapshot') return '{}';
      if (engine.isAway && command !== 'scene_stats') throw new Error('no scene');
      if (command === 'new_entity') created.push(Number(args[args.indexOf('--ids') + 1]));
      if (command === 'editor_isolate' && engine.isBroken) throw new Error('no such entity');
      if (command === 'set_component' && args[1] === 'Transform') {
        const { parent } = JSON.parse(args[2]);
        parents.set(Number(args[0]), parent ?? 0);
      }
      return '';
    },
    requestReload: reason => sent.push(`reload: ${reason}`),
  });
  const { generateEntity } = createStageContainer(() => {});
  const add = (entity: Entity, parent?: Entity) => {
    // As when the entity arrives over the stream.
    context.engine.entityContainer.updateUsedEntity(entity);
    context.Name.create(entity, { value: `Entity ${entity}` });
    context.Transform.create(entity, { parent });
    return entity;
  };
  const update = async () => {
    await context.engine.update(1);
    await settle();
  };
  return {
    context,
    bridge,
    parents,
    created,
    sent,
    add,
    update,
    stage: () => add(generateEntity()),
  };
}

describe('the viewport while a level is open', () => {
  it('should only have what is shown in view', async () => {
    const { bridge, parents, sent, add, stage, update } = openViewport();
    const house = add(600 as Entity);
    const door = add(601 as Entity, house);
    const gate = stage();
    const tower = stage();
    await update();
    // Nobody looks at a level yet.
    expect([...parents.keys()]).toEqual([house, door]);

    const views = () => sent.filter(command => command.startsWith('editor_isolate'));
    sent.length = 0;
    await bridge.showStage(gate);
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([0, 0, PARKED]);
    expect(parents.get(door)).toBe(house);
    expect(views()).toEqual([`editor_isolate ${gate}`]);
    // The scene is not touched, and the level is in place before it is shown.
    expect(sent.some(command => command.includes(` ${house}`))).toBe(false);
    expect(sent.at(-1)).toBe(`editor_isolate ${gate}`);

    sent.length = 0;
    await bridge.showStage(tower);
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([0, PARKED, 0]);
    expect(views()).toEqual([`editor_isolate ${tower}`]);

    sent.length = 0;
    await bridge.showStage(null);
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([0, PARKED, PARKED]);
    // Out of the way of the scene before that is in view.
    expect(sent).toEqual([`set_component ${tower} Transform`, 'editor_isolate off']);
  });

  it('should say so when the engine refuses, and have the scene back after it', async () => {
    const { bridge, parents, stage, update } = openViewport({ isBroken: true });
    const gate = stage();
    await update();
    await expect(bridge.showStage(gate)).rejects.toThrow('no such entity');
    await expect(bridge.showStage(null)).rejects.toThrow('no such entity');
    expect(parents.get(gate)).toBe(PARKED);
  });

  it('should go on when the scene is loaded again meanwhile, and be shown after it', async () => {
    const engine = { isBroken: true };
    const { bridge, sent, stage, update } = openViewport(engine);
    const gate = stage();
    await update();
    bridge.noteReloadStarted(1);
    await bridge.showStage(gate);
    engine.isBroken = false;
    sent.length = 0;
    bridge.reconcileAfterReload(1);
    await settle();
    expect(sent).toContain(`editor_isolate ${gate}`);
  });

  it('should have all of it when it is shown while the scene is away', async () => {
    const engine = { isAway: false };
    const { context, bridge, created, stage, update } = openViewport(engine);
    const gate = stage();
    const tower = stage();
    context.Transform.getMutable(tower).parent = gate;
    await update();
    bridge.noteReloadStarted(1);
    engine.isAway = true;
    await bridge.showStage(gate);
    engine.isAway = false;
    created.length = 0;
    bridge.reconcileAfterReload(1);
    await settle();
    expect(created).toEqual([PARKED, gate, tower]);
  });

  it('should be shown again after the engine replaced the scene on its own', async () => {
    const { bridge, parents, created, sent, stage, update } = openViewport();
    const gate = stage();
    await update();
    await bridge.showStage(gate);
    parents.clear();
    created.length = 0;
    sent.length = 0;
    bridge.reconcileAfterReplacement();
    await settle();
    expect(created).toEqual([PARKED, gate]);
    expect(parents.get(gate)).toBe(0);
    expect(sent).toContain(`editor_isolate ${gate}`);
  });

  it('should bring back a part that was deleted before the scene was loaded again', async () => {
    const { context, bridge, created, sent, stage, update } = openViewport();
    const gate = stage();
    const tower = stage();
    await update();
    await bridge.showStage(gate);
    bridge.reconcileAfterReload();
    await settle();
    context.Name.deleteFrom(tower);
    context.Transform.deleteFrom(tower);
    await update();
    bridge.reconcileAfterReload();
    await settle();

    created.length = 0;
    context.Name.create(tower, { value: 'Tower' });
    context.Transform.create(tower);
    await update();
    expect(created).toEqual([tower]);
    expect(sent.filter(command => command.startsWith('reload'))).toEqual([]);
  });

  it('should bring a deleted part back without loading the scene again', async () => {
    const { context, bridge, sent, stage, update } = openViewport();
    const gate = stage();
    await update();
    await bridge.showStage(gate);
    context.Name.deleteFrom(gate);
    context.Transform.deleteFrom(gate);
    await update();
    expect(sent).not.toContain(`delete_entity ${gate}`);

    sent.length = 0;
    context.Name.create(gate, { value: 'Gate' });
    context.Transform.create(gate);
    await update();
    expect(sent).toContain(`set_component ${gate} Transform`);
    expect(sent.filter(command => command.startsWith('reload'))).toEqual([]);

    context.engine.removeEntity(gate);
    await update();
    expect(sent).toContain(`delete_entity ${gate}`);
  });

  it('should be as it was after the scene was loaded again', async () => {
    const { bridge, parents, sent, add, stage, update } = openViewport();
    const house = add(600 as Entity);
    const gate = stage();
    await update();
    bridge.showStage(gate);
    await settle();

    parents.clear();
    sent.length = 0;
    bridge.reconcileAfterReload();
    await settle();
    expect(parents.has(house)).toBe(false);
    expect(parents.get(gate)).toBe(0);
    expect(sent.at(-1)).toBe(`editor_isolate ${gate}`);
    expect(sent.some(command => command.startsWith(`new_entity`))).toBe(true);
  });

  describe('and the scene is to run', () => {
    const openAndLeave = async () => {
      const viewport = openViewport();
      const { bridge, sent, add, stage, update } = viewport;
      add(600 as Entity);
      const gate = stage();
      await update();
      await bridge.showStage(gate);
      await bridge.showStage(null);
      const isUsed = bridge.takeStage();
      sent.length = 0;
      return { ...viewport, gate, isUsed };
    };
    /** Everything the engine was told about a part of a level, or about where they are kept. */
    const getStaged = (sent: string[]) =>
      sent.filter(command => command.split(' ').some(arg => Number(arg) >= 0x8000));

    it('should ask for the scene to be loaded again, once', async () => {
      const { bridge, isUsed } = await openAndLeave();
      expect(isUsed).toBe(true);
      expect(bridge.takeStage()).toBe(false);
    });

    it('should not ask for it when no level was shown', async () => {
      const { bridge, stage, update } = openViewport();
      stage();
      await update();
      expect(bridge.takeStage()).toBe(false);
    });

    it('should not ask for it while one is on screen, which would come back with the scene', async () => {
      const { bridge, gate } = await openAndLeave();
      await bridge.showStage(gate);
      expect(bridge.takeStage()).toBe(false);
    });

    it('should ask for it when one was shown and left while the scene was loading', async () => {
      const { bridge, stage, update } = openViewport();
      const gate = stage();
      await update();
      bridge.noteReloadStarted(1);
      await bridge.showStage(gate);
      await bridge.showStage(null);
      bridge.reconcileAfterReload(1);
      expect(bridge.takeStage()).toBe(true);
    });

    it('should still ask for it when the engine replaced the scene after one was left', async () => {
      const { bridge, stage, update } = openViewport();
      const gate = stage();
      await update();
      await bridge.showStage(gate);
      await bridge.showStage(null);
      // The edits held since the loss, which can be of that level, are sent before this.
      bridge.reconcileAfterReplacement();
      await settle();
      expect(bridge.takeStage()).toBe(true);
    });

    it('should leave the open levels out of the scene that was loaded', async () => {
      const { context, bridge, sent, gate, stage, update } = await openAndLeave();
      bridge.reconcileAfterReload();
      bridge.setSceneFrozen(false);
      await settle();
      context.Transform.getMutable(gate).position.x = 3;
      context.engine.removeEntity(stage());
      await update();
      expect(getStaged(sent)).toEqual([]);
      expect(sent.some(command => command.startsWith('new_entity'))).toBe(false);
      expect(bridge.takeStage()).toBe(false);
    });

    it('should bring them in as they are now when one is shown again', async () => {
      const { bridge, parents, sent, gate, stage, update } = await openAndLeave();
      bridge.reconcileAfterReload();
      const tower = stage();
      await update();
      parents.clear();
      await bridge.showStage(tower);
      expect([gate, tower].map(entity => parents.get(entity))).toEqual([PARKED, 0]);
      expect(sent.at(-1)).toBe(`editor_isolate ${tower}`);
    });

    it.each([1, 2, 3])('should bring them in after the scene was loaded %i times', async times => {
      const { bridge, parents, created, sent, gate } = await openAndLeave();
      created.length = 0;
      for (let time = 0; time < times; time++) {
        bridge.reconcileAfterReload();
        await settle();
      }
      expect([...created, ...getStaged(sent)]).toEqual([]);

      await bridge.showStage(gate);
      expect(created).toEqual([PARKED, gate]);
      expect(parents.get(gate)).toBe(0);
      expect(sent.at(-1)).toBe(`editor_isolate ${gate}`);
    });

    it('should bring in one that was opened before the scene was loaded again and never shown', async () => {
      const { bridge, parents, created, sent, stage, update } = openViewport();
      const gate = stage();
      await update();
      bridge.reconcileAfterReload();
      await settle();
      expect([...created, ...getStaged(sent)]).toEqual([]);

      await bridge.showStage(gate);
      expect(created).toEqual([PARKED, gate]);
      expect(parents.get(gate)).toBe(0);
    });
  });
});
