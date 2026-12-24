import { STAGE_DEPTH } from '@dcl/inspector-bevy-protocol';
import type { Entity } from '@dcl/ecs';

import { createStageContainer, PARKED } from '../../sdk/stage';
import { BevySceneContext } from './BevySceneContext';
import type { EngineWindow } from './console';
import { createForwardEditBridge } from './forward-edits';

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

/** What the engine would have: the parent of each entity, and the ones it was told to delete. */
function openViewport(snapshot: Record<string, unknown> = {}) {
  const context = new BevySceneContext();
  const parents = new Map<number, number>();
  const heights = new Map<number, number>();
  const sent: string[] = [];
  const bridge = createForwardEditBridge({
    context,
    engineWindow: {} as EngineWindow,
    shouldForward: () => true,
    send: async (command, args) => {
      sent.push([command, ...args.slice(0, 2)].join(' '));
      if (command === 'crdt_snapshot') return JSON.stringify(snapshot);
      if (command === 'set_component' && args[1] === 'Transform') {
        const { parent, position } = JSON.parse(args[2]);
        parents.set(Number(args[0]), parent ?? 0);
        heights.set(Number(args[0]), position?.y ?? 0);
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
    heights,
    sent,
    add,
    update,
    stage: () => add(generateEntity()),
  };
}

describe('the viewport while a blueprint is open', () => {
  it('should only have what is shown in view', async () => {
    const { bridge, parents, add, stage, update } = openViewport();
    const house = add(600 as Entity);
    const door = add(601 as Entity, house);
    const gate = stage();
    const tower = stage();
    await update();
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([0, PARKED, PARKED]);

    bridge.showStage(gate);
    await settle();
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([PARKED, 0, PARKED]);
    expect(parents.get(door)).toBe(house);

    bridge.showStage(tower);
    await settle();
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([PARKED, PARKED, 0]);

    bridge.showStage(null);
    await settle();
    expect([house, gate, tower].map(entity => parents.get(entity))).toEqual([0, PARKED, PARKED]);
  });

  it('should be far below the scene, whose place and that of the parts stay the same', async () => {
    const { context, bridge, heights, add, stage, update } = openViewport();
    const house = add(600 as Entity);
    const gate = stage();
    const { generateEntity } = createStageContainer(() => {});
    const door = add(generateEntity(), gate);
    await update();
    bridge.showStage(gate);
    await settle();
    context.Transform.getMutable(gate).position.y = 2;
    context.Transform.getMutable(door).position.y = 3;
    await update();
    expect(heights.get(gate)).toBe(2 - STAGE_DEPTH);
    expect(heights.get(door)).toBe(3);

    bridge.showStage(null);
    await settle();
    expect(heights.get(house)).toBe(0);
  });

  it('should also take away what the scene’s code made', async () => {
    const { bridge, parents, stage, update } = openViewport({
      700: { Transform: { position: { x: 1, y: 0, z: 0 }, parent: 0 } },
    });
    const gate = stage();
    await update();
    bridge.refreshEngineScene();
    await settle();
    bridge.showStage(gate);
    await settle();
    expect(parents.get(700)).toBe(PARKED);
    bridge.showStage(null);
    await settle();
    expect(parents.get(700)).toBe(0);
  });

  it('should bring a deleted part back without loading the scene again', async () => {
    const { context, bridge, sent, stage, update } = openViewport();
    const gate = stage();
    await update();
    bridge.showStage(gate);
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
    expect(parents.get(house)).toBe(PARKED);
    expect(parents.get(gate)).toBe(0);
    expect(sent.some(command => command.startsWith(`new_entity`))).toBe(true);
  });
});
