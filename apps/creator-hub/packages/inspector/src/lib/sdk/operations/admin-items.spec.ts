import { ActionType } from '@dcl/asset-packs';
import type { Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createInspectorEngine } from '../inspector-engine';
import { createOperations } from './index';

describe('when Admin Tools controls smart items', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let operations: ReturnType<typeof createOperations>;
  let admin: Entity;
  let door: Entity;
  let lamp: Entity;

  const pick = (entities: Entity[], isEnabled = true) => {
    const { AdminTools } = inspector.components;
    operations.updateValue(AdminTools, admin, {
      smartItemsControl: {
        ...AdminTools.get(admin).smartItemsControl,
        isEnabled,
        smartItems: entities.map(entity => ({ entity, customName: '', defaultAction: '' })),
      },
    });
  };
  const getSynced = (entity: Entity) =>
    inspector.components.SyncComponents.getOrNull(entity)?.componentIds;

  beforeEach(() => {
    inspector = createInspectorEngine();
    const { components, engine } = inspector;
    operations = createOperations(engine);
    [admin, door, lamp] = ['Admin', 'Door', 'Lamp'].map(name =>
      operations.addChild(0 as Entity, name),
    );
    components.AdminTools.create(admin);
    for (const item of [door, lamp]) components.Actions.create(item, { id: item, value: [] });
  });

  afterEach(() => inspector.dispose());

  it('should sync an item once it is picked, in the same edit', async () => {
    await inspector.engine.update(1);
    const changed: string[] = [];
    inspector.events.on('change', ({ entity, component }) =>
      changed.push(`${entity} ${component!.componentName}`),
    );
    pick([door]);
    await operations.dispatch();

    const { AdminTools, NetworkEntity, SyncComponents, Transform } = inspector.components;
    expect(getSynced(door)).toEqual([Transform.componentId]);
    expect(NetworkEntity.has(door)).toBe(true);
    expect(getSynced(lamp)).toBeUndefined();
    expect(changed.sort()).toEqual(
      [
        `${admin} ${AdminTools.componentName}`,
        `${door} ${SyncComponents.componentName}`,
        `${door} ${NetworkEntity.componentName}`,
      ].sort(),
    );
  });

  it('should not sync items while their control is off, and do so once it is on', () => {
    pick([door], false);
    expect(getSynced(door)).toBeUndefined();
    pick([door]);
    expect(getSynced(door)).toBeDefined();
  });

  it('should sync the items that Admin Tools is added with', () => {
    const { AdminTools } = inspector.components;
    pick([door], false);
    const value = structuredClone(AdminTools.get(admin)) as ReturnType<
      typeof AdminTools.getMutable
    >;
    value.smartItemsControl.isEnabled = true;
    operations.addComponent(lamp, AdminTools.componentId, value);
    expect(getSynced(door)).toBeDefined();
    expect(getSynced(lamp)).toBeUndefined();
  });

  it('should give the settings to all items of an older scene with the next edit', () => {
    const { AdminTools } = inspector.components;
    const control = AdminTools.getMutable(admin).smartItemsControl;
    control.isEnabled = true;
    control.smartItems = [door, lamp].map(entity => ({
      entity,
      customName: '',
      defaultAction: '',
    }));
    operations.updateValue(AdminTools, admin, { id: 7 });
    expect(getSynced(door)).toBeDefined();
    expect(getSynced(lamp)).toBeDefined();
  });

  describe('and an item that it controls is edited', () => {
    const PLAY_SOUND = { name: 'Ring', type: ActionType.PLAY_SOUND, jsonPayload: '{}' };

    beforeEach(() => pick([door]));

    it('should sync what a new action changes', () => {
      const { Actions, AudioSource } = inspector.components;
      operations.updateValue(Actions, door, { value: [PLAY_SOUND] });
      expect(getSynced(door)).toContain(AudioSource.componentId);
    });

    it('should sync a new component that an action can change', () => {
      const { VideoPlayer } = inspector.components;
      operations.addComponent(door, VideoPlayer.componentId);
      expect(getSynced(door)).toContain(VideoPlayer.componentId);
    });

    it('should leave any other item alone', () => {
      const { Actions, VideoPlayer } = inspector.components;
      operations.updateValue(Actions, lamp, { value: [PLAY_SOUND] });
      operations.addComponent(lamp, VideoPlayer.componentId);
      expect(getSynced(lamp)).toBeUndefined();
    });

    it('should add nothing when it is moved', async () => {
      inspector.components.SyncComponents.deleteFrom(door);
      operations.updateValue(inspector.components.Transform, door, {
        position: { x: 1, y: 1, z: 1 },
      });
      expect(getSynced(door)).toBeUndefined();
    });
  });
});
