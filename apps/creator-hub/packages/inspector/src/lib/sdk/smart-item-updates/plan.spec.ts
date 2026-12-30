import type { Entity } from '@dcl/ecs';
import { beforeEach, describe, expect, it } from 'vitest';

import { CoreComponents, EditorComponentNames } from '../components';
import {
  childOf,
  composite,
  createAsset,
  createScene,
  NEW_ADMIN_TOOLS,
  NEW_ARROW,
  NEW_BUTTON,
  NEW_SIGN,
  OLD_ADMIN_TOOLS,
  OLD_ARROW,
  OLD_BUTTON,
  OLD_SIGN,
  script,
} from './test-utils';

const { Actions, AdminTools, Script, SmartItem, Triggers } = EditorComponentNames;

type ActionsValue = { id: number; value: { name: string; type: string; jsonPayload: string }[] };
type TriggersValue = { value: { type: string; actions: { id?: number; name?: string }[] }[] };

const model = { src: '{assetPath}/model.glb' };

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

  it('should keep the sync of an item that the creator gave an action', async () => {
    const root = scene.place(NEW_SIGN, OLD_SIGN);
    const text = childOf(scene.engine, root);
    const sync = structuredClone(scene.get(text, CoreComponents.SYNC_COMPONENTS));
    scene.set(text, Actions, {
      id: 50,
      value: [{ name: 'Change', type: 'change_text', jsonPayload: '{"text":"Open"}' }],
    });
    await scene.update(NEW_SIGN);

    expect(scene.get(text, CoreComponents.SYNC_COMPONENTS)).toEqual(sync);
    expect(scene.get(text, CoreComponents.NETWORK_ENTITY)).not.toBeNull();
  });

  it('should set up the network of an item that gets synced', async () => {
    const unsynced = composite(1, { 'core::GltfContainer': { 0: model } });
    const synced = createAsset(
      'Scoreboard',
      composite(2, {
        'core::GltfContainer': { 0: model },
        'core-schema::Sync-Components': { 0: { value: ['core::GltfContainer'] } },
      }),
    );
    const root = scene.place(synced, unsynced);
    await scene.update(synced);

    expect(scene.get(root, CoreComponents.SYNC_COMPONENTS)).not.toBeNull();
    expect(scene.get(root, CoreComponents.NETWORK_ENTITY)).toMatchObject({
      entityId: expect.any(Number),
    });
  });

  it('should add the part that only the new version has, beside renumbered ones', async () => {
    const part = (parent: number) => ({
      parent,
      position: { x: 0, y: 1, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
    const lamp = createAsset(
      'Lamp',
      composite(2, {
        'core::Transform': { 513: part(0), 514: part(0) },
        'core::GltfContainer': { 0: model },
        'core::TextShape': { 513: { text: 'New' }, 514: { text: 'Old', fontSize: 5 } },
        'core-schema::Name': {
          0: { value: 'Lamp' },
          513: { value: 'Switch' },
          514: { value: 'Label' },
        },
      }),
    );
    const root = scene.place(
      lamp,
      composite(1, {
        'core::Transform': { 513: part(0) },
        'core::GltfContainer': { 0: model },
        'core::TextShape': { 513: { text: 'Old', fontSize: 2 } },
        'core-schema::Name': { 0: { value: 'Lamp' }, 513: { value: 'Label' } },
      }),
    );
    const label = childOf(scene.engine, root);
    await scene.update(lamp);

    expect(scene.get(label, CoreComponents.TEXT_SHAPE)).toMatchObject({ text: 'Old', fontSize: 5 });
    expect(scene.childrenOf(root)).toHaveLength(2);
  });

  it('should update an item whose old composite is gone', async () => {
    const root = scene.place(NEW_SIGN, OLD_SIGN);
    const text = childOf(scene.engine, root);
    scene.files.clear();
    scene.set(text, CoreComponents.TEXT_SHAPE, { text: 'Welcome', fontSize: 2 });
    await scene.update(NEW_SIGN);

    expect(scene.get(text, CoreComponents.TEXT_SHAPE)).toMatchObject({
      text: 'Welcome',
      fontSize: 2,
    });
    expect(scene.get(root, SmartItem)).toMatchObject({ version: 2 });
  });

  it('should keep the sync of an item when there is no telling who gave it', async () => {
    const text = childOf(scene.engine, scene.place(NEW_SIGN, OLD_SIGN));
    const sync = structuredClone(scene.get(text, CoreComponents.SYNC_COMPONENTS));
    scene.files.clear();
    await scene.update(NEW_SIGN);

    expect(scene.get(text, CoreComponents.SYNC_COMPONENTS)).toEqual(sync);
  });

  it('should compare a copy placed beside older ones with the defaults of its version', async () => {
    const recent = scene.place(NEW_SIGN, NEW_SIGN.composite, { recorded: true });
    const old = scene.place(NEW_SIGN, OLD_SIGN);
    scene.files.set('assets/asset-packs/road_sign/composite.v2.json', NEW_SIGN.composite);
    const latest = structuredClone({ ...NEW_SIGN.composite, version: 3 });
    const text = latest.components.find(({ name }) => name === CoreComponents.TEXT_SHAPE)!;
    text.data['513'] = { json: { text: 'Hello', fontSize: 4 } };
    await scene.update(createAsset('Road Sign', latest));

    for (const root of [recent, old]) {
      expect(scene.get(childOf(scene.engine, root), CoreComponents.TEXT_SHAPE)).toMatchObject({
        fontSize: 4,
      });
    }
  });

  it('should not add again the part of a copy newer than the composite in its folder', async () => {
    const root = scene.place(NEW_SIGN, NEW_SIGN.composite, { recorded: true });
    const [, ...components] = NEW_SIGN.composite.components;
    const withoutText = {
      version: 1,
      components: components.filter(({ name }) => name === 'core::GltfContainer'),
    };
    scene.files.set('assets/asset-packs/road_sign/composite.json', withoutText);
    const sign = createAsset('Road Sign', { ...NEW_SIGN.composite, version: 3 });
    await scene.update(sign);

    expect(scene.childrenOf(root)).toHaveLength(1);
    expect(scene.get(root, SmartItem)).toMatchObject({ version: 3 });
  });

  describe('when the new version has no place for some settings', () => {
    const action = { type: 'action', optional: true, value: { entity: 0, action: '' } };
    const settings = { sound: { type: 'string', value: 'click.mp3' }, onOpen: action };
    const OLD_OPEN_SIGN = composite(1, { [Script]: { 0: script('Sign.ts', settings) } });
    const openTheDoor = (root: Entity) => {
      const scripts = structuredClone(scene.get<{ value: { layout: string }[] }>(root, Script)!);
      const layout = JSON.parse(scripts.value[0].layout);
      layout.params.onOpen.value = { entity: 600, action: 'Open' };
      scripts.value[0].layout = JSON.stringify(layout);
      scene.set(root, Script, scripts);
    };

    it.each([
      ['script', composite(2, { 'core::VisibilityComponent': { 0: { visible: true } } })],
      ['setting', composite(2, { [Script]: { 0: script('Sign.ts', { sound: settings.sound }) } })],
    ])('should tell which ones the creator changed when the %s is gone', async (_name, current) => {
      const sign = createAsset('Open Sign', current);
      const root = scene.place(sign, OLD_OPEN_SIGN);
      openTheDoor(root);

      expect(await scene.update(sign)).toEqual([
        { kind: 'lost-setting', entity: root, setting: 'onOpen' },
      ]);
    });

    it('should say nothing about settings left at their default', async () => {
      const sign = createAsset(
        'Open Sign',
        composite(2, { [Script]: { 0: script('Sign.ts', {}) } }),
      );
      scene.place(sign, OLD_OPEN_SIGN);

      expect(await scene.update(sign)).toEqual([]);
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
