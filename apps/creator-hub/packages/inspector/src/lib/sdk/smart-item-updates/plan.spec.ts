import type { Entity } from '@dcl/ecs';
import { beforeEach, describe, expect, it } from 'vitest';

import { CoreComponents, EditorComponentNames } from '../components';
import {
  childOf,
  createScene,
  NEW_ADMIN_TOOLS,
  NEW_ARROW,
  NEW_BUTTON,
  NEW_SIGN,
  OLD_ADMIN_TOOLS,
  OLD_ARROW,
  OLD_BUTTON,
  OLD_SIGN,
} from './test-utils';

const { Actions, AdminTools, Script, SmartItem, Triggers } = EditorComponentNames;

type ActionsValue = { id: number; value: { name: string; type: string; jsonPayload: string }[] };
type TriggersValue = { value: { type: string; actions: { id?: number; name?: string }[] }[] };

describe('updating placed smart items', () => {
  let scene: ReturnType<typeof createScene>;

  const actionsOf = (entity: Entity) => scene.get<ActionsValue>(entity, Actions);
  const triggersOf = (entity: Entity) => scene.get<TriggersValue>(entity, Triggers);
  const runOnClick = (button: Entity, ...actions: { id: number; name: string }[]) => {
    const triggers = structuredClone(triggersOf(button)!);
    triggers.value[0].actions.push(...actions);
    scene.set(button, Triggers, triggers);
  };

  beforeEach(() => {
    scene = createScene();
  });

  it('should record the new version on the item', async () => {
    const root = scene.place(NEW_BUTTON, OLD_BUTTON);
    await scene.update(NEW_BUTTON);

    expect(scene.get(root, SmartItem)).toEqual({ assetId: NEW_BUTTON.id, version: 2 });
    expect(await scene.find(NEW_BUTTON)).toEqual([]);
  });

  describe('when the item was placed, moved and edited', () => {
    let root: Entity;
    let text: Entity;

    beforeEach(async () => {
      root = scene.place(NEW_SIGN, OLD_SIGN);
      text = childOf(scene.engine, root);
      const transform = scene.get<object>(root, CoreComponents.TRANSFORM)!;
      scene.set(root, CoreComponents.TRANSFORM, {
        ...transform,
        position: { x: 9, y: 2, z: 3 },
        scale: { x: 2, y: 2, z: 2 },
      });
      const shape = scene.get<object>(text, CoreComponents.TEXT_SHAPE)!;
      scene.set(text, CoreComponents.TEXT_SHAPE, { ...shape, text: 'Welcome' });
      await scene.update(NEW_SIGN);
    });

    it('should keep where the item is and how big', () => {
      expect(scene.get(root, CoreComponents.TRANSFORM)).toMatchObject({
        position: { x: 9, y: 2, z: 3 },
        scale: { x: 2, y: 2, z: 2 },
      });
    });

    it('should keep what the creator changed and take the rest from the new version', () => {
      expect(scene.get(text, CoreComponents.TEXT_SHAPE)).toMatchObject({
        text: 'Welcome',
        fontSize: 3,
      });
    });

    it('should take away the sync that the new version no longer has', () => {
      expect(scene.get(text, CoreComponents.SYNC_COMPONENTS)).toBeNull();
      expect(scene.get(text, CoreComponents.NETWORK_ENTITY)).toBeNull();
    });
  });

  it('should keep the sync of an item that the creator set to sync something more', async () => {
    const root = scene.place(NEW_SIGN, OLD_SIGN);
    const text = childOf(scene.engine, root);
    const { componentIds } = scene.get<{ componentIds: number[] }>(
      text,
      CoreComponents.SYNC_COMPONENTS,
    )!;
    const added = scene.engine.getComponent(CoreComponents.VISIBILITY_COMPONENT).componentId;
    scene.set(text, CoreComponents.SYNC_COMPONENTS, { componentIds: [...componentIds, added] });
    await scene.update(NEW_SIGN);

    expect(scene.get(text, CoreComponents.SYNC_COMPONENTS)).toEqual({
      componentIds: [...componentIds, added],
    });
  });

  it('should leave out a part that the creator deleted', async () => {
    const root = scene.place(NEW_SIGN, OLD_SIGN);
    const text = childOf(scene.engine, root);
    scene.engine.removeEntity(text);
    await scene.engine.update(1);
    await scene.update(NEW_SIGN);

    expect(() => childOf(scene.engine, root)).toThrow();
  });

  describe('when a button made of triggers becomes a script', () => {
    let button: Entity;
    let door: Entity;

    beforeEach(() => {
      button = scene.place(NEW_BUTTON, OLD_BUTTON);
      door = scene.engine.addEntity();
      scene.set(door, Actions, {
        id: 77,
        value: [
          { name: 'Open', type: 'play_animation', jsonPayload: '{"animation":"open"}' },
          { name: 'Close', type: 'play_animation', jsonPayload: '{"animation":"close"}' },
        ],
      });
    });

    it('should replace the triggers, actions and sync with the script', async () => {
      await scene.update(NEW_BUTTON);

      expect(scene.params(button)).toMatchObject({ sound: 'click.mp3', animation: 'push' });
      expect(triggersOf(button)).toBeNull();
      expect(actionsOf(button)).toBeNull();
      expect(scene.get(button, CoreComponents.POINTER_EVENTS)).toBeNull();
      expect(scene.get(button, CoreComponents.SYNC_COMPONENTS)).toBeNull();
    });

    it('should keep the action it runs on another item', async () => {
      runOnClick(button, { id: 77, name: 'Open' });
      await scene.update(NEW_BUTTON);

      expect(scene.params(button).onClick).toEqual({ entity: door, action: 'Open' });
    });

    it('should keep the hover text that the creator wrote', async () => {
      const events = structuredClone(
        scene.get<{ pointerEvents: { eventInfo: { hoverText: string } }[] }>(
          button,
          CoreComponents.POINTER_EVENTS,
        )!,
      );
      events.pointerEvents[0].eventInfo.hoverText = 'Ring';
      scene.set(button, CoreComponents.POINTER_EVENTS, events);
      await scene.update(NEW_BUTTON);

      expect(scene.params(button).hoverText).toBe('Ring');
    });

    it('should keep its triggers when it runs more actions than the script can', async () => {
      runOnClick(button, { id: 77, name: 'Open' }, { id: 77, name: 'Close' });
      const before = structuredClone(triggersOf(button));
      await scene.update(NEW_BUTTON);

      expect(triggersOf(button)).toEqual(before);
      expect(actionsOf(button)?.value).toHaveLength(2);
      expect(scene.get(button, Script)).toBeNull();
      expect(scene.get(button, CoreComponents.SYNC_COMPONENTS)).toBeNull();
    });

    it('should not bring back the click that the creator took out of it', async () => {
      scene.remove(button, Triggers);
      scene.remove(button, CoreComponents.POINTER_EVENTS);
      await scene.update(NEW_BUTTON);

      expect(scene.get(button, Script)).toBeNull();
    });

    it('should keep the action of the button that another item runs', async () => {
      const { id } = actionsOf(button)!;
      const other = scene.engine.addEntity();
      scene.set(other, Triggers, {
        value: [{ type: 'on_spawn', actions: [{ id, name: 'Play Sound' }] }],
      });
      await scene.update(NEW_BUTTON);

      expect(actionsOf(button)).toMatchObject({ id, value: [{ name: 'Play Sound' }] });
    });
  });

  it('should keep the scripts and actions that the creator added', async () => {
    const root = scene.place(NEW_ARROW, OLD_ARROW);
    const own = { path: 'assets/scene/Scripts/Spin.ts', priority: 0, layout: '{"params":{}}' };
    const scripts = scene.get<{ value: object[] }>(root, Script)!;
    scene.set(root, Script, { value: [...scripts.value, own] });
    const actions = actionsOf(root)!;
    const jump = { name: 'Jump', type: 'play_animation', jsonPayload: '{"animation":"jump"}' };
    scene.set(root, Actions, { id: actions.id, value: [...actions.value, jump] });
    await scene.update(NEW_ARROW);

    expect(scene.get<{ value: object[] }>(root, Script)?.value).toMatchObject([{ path: own.path }]);
    expect(actionsOf(root)?.value.map(({ name }) => name)).toEqual(['Jump']);
  });

  it('should tell which items run an action that the new version no longer has', async () => {
    const arrow = scene.place(NEW_ARROW, OLD_ARROW);
    const other = scene.engine.addEntity();
    const { id } = actionsOf(arrow)!;
    scene.set(other, Triggers, { value: [{ type: 'on_spawn', actions: [{ id, name: 'Hide' }] }] });

    expect(await scene.update(NEW_ARROW)).toEqual([
      { kind: 'lost-action', from: other, to: arrow, action: 'Hide' },
    ]);
  });

  describe('when Admin Tools has its settings in a component', () => {
    let root: Entity;

    beforeEach(() => {
      root = scene.place(NEW_ADMIN_TOOLS, OLD_ADMIN_TOOLS);
      const settings = structuredClone(
        scene.get<{ authorizedAdminUsers: object; adminPermissions: string }>(root, AdminTools)!,
      );
      scene.set(root, AdminTools, {
        ...settings,
        adminPermissions: 'PRIVATE',
        authorizedAdminUsers: {
          me: true,
          sceneOwners: false,
          allowList: true,
          adminAllowList: ['0xadmin'],
        },
      });
    });

    it('should say that it may have to be configured again', async () => {
      expect(await scene.update(NEW_ADMIN_TOOLS)).toEqual([{ kind: 'admin-tools', entity: root }]);
    });

    it('should copy the settings to the script', async () => {
      await scene.update(NEW_ADMIN_TOOLS);

      expect(scene.get(root, AdminTools)).toBeNull();
      expect(scene.params(root)).toEqual({
        adminPermissions: 'PRIVATE',
        authorizedAdminUsers: {
          me: true,
          sceneOwners: false,
          allowList: true,
          adminAllowList: ['0xadmin'],
        },
      });
    });

    it('should show the item the way the new version does', async () => {
      await scene.update(NEW_ADMIN_TOOLS);

      expect(scene.get(root, CoreComponents.GLTF_CONTAINER)).toBeNull();
      expect(scene.get(root, CoreComponents.VISIBILITY_COMPONENT)).toBeNull();
      expect(scene.get(root, EditorComponentNames.Placeholder)).toEqual({
        src: 'assets/asset-packs/admin_tools/model.glb',
      });
    });
  });
});
