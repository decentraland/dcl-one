import type { Entity, PBTween } from '@dcl/ecs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import type { EditorComponents, SdkComponents } from '../components';
import { EditorComponentNames } from '../components';
import { createOperations } from '../operations';
import { ROOT } from '../tree';
import { copyEntities } from './clipboard';
import { findCopies, isInsideCopy } from './copies';
import type { LevelFile } from './format';
import { readWithout } from './overrides';
import { createLevelSession } from './session';

function createDataLayer(files = new Map<string, Uint8Array>()) {
  return {
    files,
    getFilesSizes: vi.fn(async ({ path }: { path: string }) => ({
      files: [...files]
        .filter(([name]) => name.startsWith(`${path}/`))
        .map(([name, content]) => ({ path: name, size: content.length })),
    })),
    getFilesList: vi.fn(async ({ paths }: { paths: string[] }) => ({
      files: paths.map(path => ({
        path,
        content: files.get(path) ?? new Uint8Array(),
        success: files.has(path),
        error: '',
      })),
    })),
    importAsset: vi.fn(async ({ content }: { content: Map<string, Uint8Array> }) => {
      for (const [path, file] of content) files.set(path, file);
      return {};
    }),
  };
}

type Files = Map<string, Uint8Array>;

function openScene(files?: Files, engine = createEngineContext().engine) {
  const dataLayer = createDataLayer(files);
  const operations = createOperations(engine);
  const get = <T>(name: string) => engine.getComponent(name) as T;
  const components = {
    Transform: get<SdkComponents['Transform']>('core::Transform'),
    Name: get<SdkComponents['Name']>('core-schema::Name'),
    MeshRenderer: get<SdkComponents['MeshRenderer']>('core::MeshRenderer'),
    Tween: get<SdkComponents['Tween']>('core::Tween'),
    Config: get<EditorComponents['Config']>(EditorComponentNames.Config),
    AdminTools: get<EditorComponents['AdminTools']>(EditorComponentNames.AdminTools),
    TextShape: get<SdkComponents['TextShape']>('core::TextShape'),
    Billboard: get<SdkComponents['Billboard']>('core::Billboard'),
    SyncComponents: get<SdkComponents['SyncComponents']>('core-schema::Sync-Components'),
    NetworkEntity: get<SdkComponents['NetworkEntity']>('core-schema::Network-Entity'),
    Actions: get<EditorComponents['Actions']>(EditorComponentNames.Actions),
    Triggers: get<EditorComponents['Triggers']>(EditorComponentNames.Triggers),
    Script: get<EditorComponents['Script']>(EditorComponentNames.Script),
    Nodes: get<EditorComponents['Nodes']>(EditorComponentNames.Nodes),
    Link: get<EditorComponents['LevelInstance']>(EditorComponentNames.LevelInstance),
  };
  if (!components.Nodes.has(ROOT)) {
    components.Nodes.create(ROOT, { value: [{ entity: ROOT, children: [] }] });
  }
  const session = createLevelSession({ engine, operations }, dataLayer as never);
  return { engine, dataLayer, operations, session, ...components };
}

type Scene = ReturnType<typeof openScene>;

/** A door with a handle, whose script names the handle and whose trigger opens the door. */
function addDoor({ operations, Transform, TextShape, Script, Actions, Triggers }: Scene) {
  const door = operations.addChild(ROOT, 'Door');
  const handle = operations.addChild(door, 'Handle');
  Transform.getMutable(door).position = { x: 4, y: 0, z: 4 };
  Transform.getMutable(handle).position = { x: 1, y: 1, z: 0 };
  TextShape.create(handle, { text: 'Pull', fontSize: 3 });
  const layout = JSON.stringify({
    params: { handle: { type: 'entity', value: handle }, speed: { type: 'number', value: 1 } },
    actions: [],
  });
  Script.create(door, { value: [{ path: 'assets/scripts/Door.ts', priority: 0, layout }] });
  Actions.create(door, { id: 71, value: [{ name: 'Open', type: 'delete', jsonPayload: '{}' }] });
  Triggers.create(handle, {
    value: [{ type: 'on_click', conditions: [], actions: [{ id: 71, name: 'Open' }] }],
  });
  return { door, handle };
}

const inputsOf = ({ Script }: Scene, entity: Entity) =>
  JSON.parse(Script.get(entity).value[0].layout!).params;
const childOf = ({ Nodes }: Scene, entity: Entity, index = 0) =>
  Nodes.get(ROOT).value.find(node => node.entity === entity)!.children[index] as Entity;

const pathOf = (scene: Scene, id: string) => scene.session.getState().levels.get(id)!.path;

/** Changes a level's file as another program would. */
function editFile(files: Files, path: string, edit: (file: LevelFile) => void) {
  const file = JSON.parse(new TextDecoder().decode(files.get(path))) as LevelFile;
  edit(file);
  files.set(path, new TextEncoder().encode(JSON.stringify(file)));
}

const dataOf = <T>(file: LevelFile, component: string) =>
  file.composite.components.find(({ name }) => name === component)!.data as Record<
    string,
    { json: T }
  >;

const setText = (files: Files, path: string, part: number, text: string) =>
  editFile(files, path, file => {
    dataOf<{ text: string }>(file, 'core::TextShape')[part].json.text = text;
  });

/** The scene as it is after it was saved and opened again. */
function reopen({ engine, dataLayer }: Scene): Scene {
  const next = createEngineContext().engine;
  for (const component of engine.componentsIter()) {
    for (const [entity, value] of engine.getEntitiesWith(component)) {
      const same = next.getComponent(component.componentName) as Scene['Transform'];
      if ('createOrReplace' in same) {
        same.createOrReplace(entity, JSON.parse(JSON.stringify(value)));
      }
    }
  }
  return openScene(dataLayer.files, next);
}

describe('levels', () => {
  let scene: Scene;
  let door: Entity;
  let handle: Entity;
  let top: Entity;
  let id: string;

  beforeEach(async () => {
    scene = openScene();
    await scene.session.load();
    ({ door, handle } = addDoor(scene));
    await scene.operations.dispatch();
    top = await scene.session.create([door], 'Red Door');
    id = scene.Link.get(top).level;
  });

  const placeAt = (x: number) => scene.session.place(id, { x, y: 0, z: 0 });

  describe('when one is created', () => {
    it('should write its file and leave the entities as they were', () => {
      expect([...scene.dataLayer.files.keys()]).toEqual(['assets/levels/red-door/level.json']);
      expect(top).toBe(door);
      expect(scene.Transform.get(door).position).toEqual({ x: 4, y: 0, z: 4 });
      expect(scene.Name.get(door).value).toBe('Door');
      expect(scene.Link.get(door)).toMatchObject({
        parts: [
          { part: 512, entity: door },
          { part: 513, entity: handle },
        ],
        overrides: [],
      });
    });

    it('should not take another folder’s place', async () => {
      await scene.session.create([scene.operations.addChild(ROOT, 'Other')], 'Red door!');
      expect([...scene.dataLayer.files.keys()]).toContain('assets/levels/red-door-2/level.json');
    });

    it('should keep out of folders that builds and published scenes leave out', async () => {
      await scene.session.create([scene.operations.addChild(ROOT, 'Other')], 'Dist');
      expect([...scene.dataLayer.files.keys()]).toContain('assets/levels/dist-2/level.json');
    });

    it('should keep on the first copy what a part names outside', async () => {
      const lamp = scene.operations.addChild(ROOT, 'Lamp');
      scene.Billboard.create(lamp, { targetEntity: door });
      scene.Triggers.create(lamp, {
        value: [{ type: 'on_click', conditions: [], actions: [{ id: 71, name: 'Open' }] }],
      });
      const first = await scene.session.create([lamp], 'Lamp');
      const second = scene.session.place(scene.Link.get(first).level, { x: 0, y: 0, z: 0 });
      expect(scene.Billboard.get(first).targetEntity).toBe(door);
      expect(scene.Billboard.get(second).targetEntity).toBeUndefined();
      expect(scene.Triggers.get(second).value[0].actions).toEqual([]);
      expect(
        scene.Link.get(first)
          .overrides.map(({ component }) => component)
          .sort(),
      ).toEqual(['asset-packs::Triggers', 'core::Billboard']);
    });

    it('should hold several entities under a new one, where they were', async () => {
      const [a, b] = ['A', 'B'].map(name => scene.operations.addChild(ROOT, name));
      scene.Transform.getMutable(a).position = { x: 2, y: 0, z: 0 };
      scene.Transform.getMutable(b).position = { x: 6, y: 0, z: 0 };
      const group = await scene.session.create([a, b], 'Pair');
      expect(scene.Transform.get(group).position).toMatchObject({ x: 4, y: 0, z: 0 });
      expect(scene.Transform.get(a)).toMatchObject({ parent: group, position: { x: -2 } });
      expect(scene.Link.get(group).overrides).toEqual([]);
      expect(scene.Nodes.get(ROOT).value.find(node => node.entity === group)!.children).toEqual([
        a,
        b,
      ]);
    });

    it('should refuse a part of a copy', async () => {
      await expect(scene.session.create([handle], 'Handle')).rejects.toThrow();
    });
  });

  describe('when a copy is placed', () => {
    it('should have its own entities, which name each other', () => {
      const copy = placeAt(9);
      const copyHandle = childOf(scene, copy);
      expect(copyHandle).not.toBe(handle);
      expect(inputsOf(scene, copy).handle.value).toBe(copyHandle);
      const { id: actionsId } = scene.Actions.get(copy);
      expect(actionsId).not.toBe(71);
      expect(scene.Triggers.get(copyHandle).value[0].actions).toEqual([
        { id: actionsId, name: 'Open' },
      ]);
      expect(scene.Transform.get(copy).position).toEqual({ x: 9, y: 0, z: 0 });
      expect(scene.Name.get(copyHandle).value).toBe('Handle_2');
    });

    it('should not let its parts be told apart from the outside', () => {
      const copy = placeAt(9);
      expect(isInsideCopy(scene.engine, copy)).toBe(false);
      expect(isInsideCopy(scene.engine, childOf(scene, copy))).toBe(true);
    });
  });

  describe('when a value of a copy changes', () => {
    let copy: Entity;

    beforeEach(async () => {
      copy = placeAt(9);
      await scene.operations.dispatch();
    });

    it('should note the property and nothing else', async () => {
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Push';
      await scene.operations.dispatch();
      expect(scene.Link.get(copy).overrides).toEqual([
        { part: 513, component: 'core::TextShape', path: ['text'] },
      ]);
    });

    it('should note one input of a script', async () => {
      const [script] = scene.Script.get(copy).value;
      const layout = JSON.parse(script.layout!);
      layout.params.speed.value = 5;
      scene.Script.createOrReplace(copy, {
        value: [{ ...script, layout: JSON.stringify(layout) }],
      });
      await scene.operations.dispatch();
      expect(scene.Link.get(copy).overrides).toEqual([
        {
          part: 512,
          component: 'asset-packs::Script',
          path: ['value', 'script:assets/scripts/Door.ts', 'layout', 'params', 'speed', 'value'],
        },
      ]);
    });

    it('should forget it once the value is back', async () => {
      const text = scene.TextShape.getMutable(childOf(scene, copy));
      text.text = 'Push';
      await scene.operations.dispatch();
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Pull';
      await scene.operations.dispatch();
      expect(scene.Link.get(copy).overrides).toEqual([]);
    });

    it('should not note where the copy stands or what it is called', async () => {
      scene.Transform.getMutable(copy).position = { x: 1, y: 2, z: 3 };
      scene.Name.getMutable(copy).value = 'Front door';
      await scene.operations.dispatch();
      expect(scene.Link.get(copy).overrides).toEqual([]);
    });

    it('should note a component that was added or removed', async () => {
      scene.MeshRenderer.create(copy, { mesh: { $case: 'box', box: { uvs: [] } } });
      scene.TextShape.deleteFrom(childOf(scene, copy));
      await scene.operations.dispatch();
      expect(scene.Link.get(copy).overrides).toEqual([
        { part: 512, component: 'core::MeshRenderer', path: [] },
        { part: 513, component: 'core::TextShape', path: [] },
      ]);
    });

    it('should give the level’s value back on reset', async () => {
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Push';
      scene.TextShape.getMutable(childOf(scene, copy)).fontSize = 9;
      await scene.operations.dispatch();
      const [override] = scene.Link.get(copy).overrides;
      await scene.session.reset(copy, [override as never]);
      expect(scene.TextShape.get(childOf(scene, copy))).toMatchObject({
        text: 'Pull',
        fontSize: 9,
      });
      await scene.session.reset(copy);
      expect(scene.TextShape.get(childOf(scene, copy)).fontSize).toBe(3);
      expect(scene.Link.get(copy).overrides).toEqual([]);
    });

    it('should make it the level’s on apply', async () => {
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Push';
      await scene.operations.dispatch();
      await scene.session.applyToLevel(copy);
      expect(scene.TextShape.get(handle).text).toBe('Push');
      expect(scene.Link.get(copy).overrides).toEqual([]);
      expect(findCopies(scene.engine).map(item => scene.session.getStatus(item))).toEqual([
        'ok',
        'ok',
      ]);
    });
  });

  describe('when its file changes', () => {
    it('should update twenty copies, and keep what one of them changed', async () => {
      const copies = Array.from({ length: 19 }, (_, index) => placeAt(index));
      await scene.operations.dispatch();
      scene.TextShape.getMutable(childOf(scene, copies[4])).fontSize = 8;
      await scene.operations.dispatch();
      const handles = copies.map(copy => childOf(scene, copy));
      editFile(scene.dataLayer.files, pathOf(scene, id), file => {
        const text = dataOf<{ text: string; fontSize: number }>(file, 'core::TextShape')[513];
        text.json = { ...text.json, text: 'Knock', fontSize: 5 };
      });

      const again = reopen(scene);
      await again.session.load();

      expect(copies.map(copy => childOf(again, copy))).toEqual(handles);
      expect(handles.map(entity => again.TextShape.get(entity).text)).toEqual(
        Array(19).fill('Knock'),
      );
      expect(handles.map(entity => again.TextShape.get(entity).fontSize)).toEqual(
        handles.map((_, index) => (index === 4 ? 8 : 5)),
      );
      expect(copies.map((copy, index) => again.Transform.get(copy).position.x === index)).toEqual(
        Array(19).fill(true),
      );
    });

    it('should add and remove parts', async () => {
      const copy = placeAt(9);
      const oldHandle = childOf(scene, copy);
      await scene.operations.dispatch();
      editFile(scene.dataLayer.files, pathOf(scene, id), file => {
        for (const { name, data } of file.composite.components) {
          if (name === 'inspector::Nodes') {
            data[0] = {
              json: {
                value: [
                  { entity: 0, children: [512] },
                  { entity: 512, children: [514] },
                  { entity: 514, children: [] },
                ],
              },
            };
          } else delete data[513];
        }
        const transform = { position: { x: 0, y: 3, z: 0 }, parent: 512 };
        dataOf(file, 'core::Transform')[514] = { json: transform };
        dataOf(file, 'core-schema::Name')[514] = { json: { value: 'Bell' } };
      });
      await scene.session.load();

      expect(scene.Transform.has(oldHandle)).toBe(false);
      const bell = childOf(scene, copy);
      expect(scene.Name.get(bell).value).toMatch(/^Bell/);
      expect(scene.Transform.get(bell)).toMatchObject({ parent: copy, position: { y: 3 } });
      expect(scene.Link.get(copy).parts).toEqual([
        { part: 512, entity: copy },
        { part: 514, entity: bell },
      ]);
    });

    it('should keep the changes that an editor without levels made', async () => {
      const copy = placeAt(9);
      await scene.operations.dispatch();
      const again = reopen(scene);
      again.TextShape.getMutable(childOf(again, copy)).text = 'Old editor';
      await again.session.load();
      setText(again.dataLayer.files, pathOf(again, id), 513, 'New');
      await again.session.load();
      expect(again.TextShape.get(childOf(again, copy)).text).toBe('Old editor');
      expect(again.TextShape.get(handle).text).toBe('New');
    });

    it('should leave a copy that lost a part until it is updated', async () => {
      const copy = placeAt(9);
      const extra = scene.operations.addChild(copy, 'Extra');
      scene.operations.removeEntity(childOf(scene, copy));
      await scene.operations.dispatch();
      setText(scene.dataLayer.files, pathOf(scene, id), 513, 'New');
      await scene.session.load();
      const status = () => scene.session.getStatus({ top: copy, link: scene.Link.get(copy) });
      expect(status()).toBe('changed');

      await scene.session.update(copy);
      expect(status()).toBe('ok');
      expect(scene.TextShape.get(childOf(scene, copy)).text).toBe('New');
      expect(scene.Transform.get(extra).parent).toBe(ROOT);
    });

    it('should not bring an undone version back', async () => {
      const path = pathOf(scene, id);
      const before = scene.dataLayer.files.get(path)!;
      setText(scene.dataLayer.files, path, 513, 'New');
      await scene.session.load();
      scene.dataLayer.files.set(path, before);
      const writes = scene.dataLayer.importAsset.mock.calls.length;
      await scene.session.loadAfterHistory();
      await scene.session.load();
      expect(scene.dataLayer.importAsset).toHaveBeenCalledTimes(writes);
      expect(scene.TextShape.get(handle).text).toBe('New');
      expect(scene.session.getStatus({ top, link: scene.Link.get(top) })).toBe('outdated');
    });

    it('should report a file that can’t be read and keep its copies', async () => {
      const path = pathOf(scene, id);
      scene.dataLayer.files.set(path, new TextEncoder().encode('{'));
      await scene.session.load();
      expect(scene.session.getState().problems).toMatchObject([{ path }]);
      expect(scene.session.getStatus({ top, link: scene.Link.get(top) })).toBe('missing');
      expect(scene.TextShape.get(handle).text).toBe('Pull');
    });

    it('should report a file the host can’t read, and not write over it', async () => {
      const path = pathOf(scene, id);
      const text = scene.dataLayer.files.get(path)!;
      const list = scene.dataLayer.getFilesSizes.getMockImplementation()!;
      scene.dataLayer.files.delete(path);
      scene.dataLayer.getFilesSizes.mockImplementation(async request => {
        const { files } = await list(request);
        return { files: [...files, { path, size: text.length }] };
      });
      await scene.session.load();
      expect(scene.session.getState().problems).toMatchObject([{ path }]);

      const tree = scene.operations.addChild(ROOT, 'Tree');
      const other = await scene.session.create([tree], 'Red Door');
      expect(pathOf(scene, scene.Link.get(other).level)).not.toBe(path);
    });

    it('should put a part that moved inside its copy back where it was', async () => {
      const lever = scene.operations.addChild(door, 'Lever');
      scene.Transform.getMutable(lever).position = { x: 2, y: 0, z: 0 };
      await scene.operations.dispatch();
      await scene.session.unlink(top);
      const lock = await scene.session.create([door], 'Lock');
      const copy = scene.session.place(scene.Link.get(lock).level, { x: 9, y: 0, z: 0 });
      await scene.operations.dispatch();
      const [ownHandle, ownLever] = [0, 1].map(index => childOf(scene, copy, index));
      scene.operations.setParent(ownLever, ownHandle);
      await scene.operations.dispatch();
      const status = () => scene.session.getStatus({ top: copy, link: scene.Link.get(copy) });
      expect(status()).toBe('changed');

      await scene.session.update(copy);

      expect(status()).toBe('ok');
      expect(scene.Transform.get(ownLever)).toMatchObject({ parent: copy, position: { x: 2 } });
      expect(scene.Link.get(copy).overrides).toEqual([]);
    });

    it('should not give a level the values of a part that its copy lost', async () => {
      const copy = placeAt(9);
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Push';
      await scene.operations.dispatch();
      scene.operations.removeEntity(childOf(scene, copy));
      await scene.operations.dispatch();
      const file = scene.dataLayer.files.get(pathOf(scene, id));

      await expect(scene.session.applyToLevel(copy)).rejects.toThrow('Repair this copy first');
      await expect(scene.session.reset(copy)).rejects.toThrow('Repair this copy first');

      expect(scene.dataLayer.files.get(pathOf(scene, id))).toBe(file);
      expect(scene.TextShape.get(handle).text).toBe('Pull');
    });
  });

  describe('when the version of a copy is not known', () => {
    let copy: Entity;
    let file: Uint8Array;

    beforeEach(async () => {
      scene.TextShape.create(top, { text: 'Base' });
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
      copy = placeAt(9);
      await scene.operations.dispatch();
      file = scene.dataLayer.files.get(pathOf(scene, id))!;
      scene.session.dispose();
      scene = openScene(scene.dataLayer.files, scene.engine);
    });

    it('should keep what changed on the top until its file is back', async () => {
      const [path] = scene.dataLayer.files.keys();
      scene.dataLayer.files.delete(path);
      await scene.session.load();
      scene.TextShape.getMutable(copy).text = 'Mine';
      await scene.operations.dispatch();
      scene.dataLayer.files.set(path, file);
      setText(scene.dataLayer.files, path, 512, 'New');
      await scene.session.load();

      expect(scene.TextShape.get(copy).text).toBe('Mine');
      expect(scene.TextShape.get(top).text).toBe('New');
    });

    it('should note only the changed property once it is known', async () => {
      scene.TextShape.getMutable(childOf(scene, copy)).text = 'Early';
      scene.Transform.getMutable(copy).position = { x: 1, y: 0, z: 0 };
      await scene.operations.dispatch();
      await scene.session.load();
      expect(scene.Link.get(copy).overrides).toEqual([
        { part: 513, component: 'core::TextShape', path: ['text'] },
      ]);
    });

    it('should let a duplicate follow the level like the copy it is of', async () => {
      const duplicate = scene.operations.duplicateEntity(copy);
      await scene.operations.dispatch();
      expect(scene.Link.get(duplicate).overrides).toEqual([]);
    });
  });

  describe('when its files can’t be written', () => {
    const fail = () => scene.dataLayer.importAsset.mockRejectedValueOnce(new Error('disk full'));

    it('should load once they can', async () => {
      const wall = scene.operations.addChild(ROOT, 'Wall');
      scene.session.place(id, { x: 1, y: 0, z: 0 }, wall);
      await scene.operations.dispatch();
      const room = await scene.session.create([wall], 'Room');
      const inner = childOf(scene, room);
      setText(scene.dataLayer.files, pathOf(scene, id), 513, 'New');
      scene = reopen(scene);
      fail();
      await expect(scene.session.load()).rejects.toThrow('disk full');
      expect(scene.session.getState().isLoaded).toBe(false);

      await scene.session.load();
      expect(scene.session.getState().levels.size).toBe(2);
      expect(scene.TextShape.get(childOf(scene, inner)).text).toBe('New');
    });

    it('should apply a change to the levels around it at the next try', async () => {
      const wall = scene.operations.addChild(ROOT, 'Wall');
      scene.session.place(id, { x: 1, y: 0, z: 0 }, wall);
      await scene.operations.dispatch();
      const room = await scene.session.create([wall], 'Room');
      scene.TextShape.getMutable(handle).text = 'Push';
      await scene.operations.dispatch();
      fail();
      await expect(scene.session.applyToLevel(top)).rejects.toThrow('disk full');
      expect(scene.Link.get(top).overrides).toHaveLength(1);

      await scene.session.applyToLevel(top);
      expect(scene.TextShape.get(childOf(scene, childOf(scene, room))).text).toBe('Push');
    });
  });

  describe('when a value changes while it is given to the level', () => {
    it('should keep the newer one on the copy', async () => {
      const text = () => scene.TextShape.getMutable(handle);
      text().text = 'Push';
      await scene.operations.dispatch();
      const write = scene.dataLayer.importAsset.getMockImplementation()!;
      scene.dataLayer.importAsset.mockImplementationOnce(async request => {
        text().text = 'Push hard';
        text().fontSize = 9;
        await scene.operations.dispatch();
        return write(request);
      });
      await scene.session.applyToLevel(top);

      expect(scene.TextShape.get(handle)).toMatchObject({ text: 'Push hard', fontSize: 9 });
      expect(scene.Link.get(top).overrides.map(({ path }) => path)).toEqual([
        ['text'],
        ['fontSize'],
      ]);
      expect(scene.TextShape.get(childOf(scene, placeAt(9)))).toMatchObject({
        text: 'Push',
        fontSize: 3,
      });
    });
  });

  describe('when the connection is lost', () => {
    it('should not hold an undo back', async () => {
      scene.dataLayer.getFilesSizes.mockReturnValueOnce(new Promise(() => {}));
      void scene.session.load();
      const settled = scene.session.settle();
      scene.session.dispose();
      await expect(settled).resolves.toBeUndefined();
    });
  });

  describe('when a level is inside another', () => {
    let room: Entity;
    let roomId: string;

    beforeEach(async () => {
      const wall = scene.operations.addChild(ROOT, 'Wall');
      const inner = scene.session.place(id, { x: 1, y: 0, z: 0 }, wall);
      scene.TextShape.getMutable(childOf(scene, inner)).fontSize = 7;
      await scene.operations.dispatch();
      room = await scene.session.create([wall], 'Room');
      roomId = scene.Link.get(room).level;
    });

    it('should update both from the file of the inner one', async () => {
      const second = scene.session.place(roomId, { x: 20, y: 0, z: 0 });
      await scene.operations.dispatch();
      setText(scene.dataLayer.files, pathOf(scene, id), 513, 'Ring');
      await scene.session.load();
      for (const copy of [room, second]) {
        const innerHandle = childOf(scene, childOf(scene, copy));
        expect(scene.TextShape.get(innerHandle)).toMatchObject({ text: 'Ring', fontSize: 7 });
        expect(scene.session.getStatus({ top: copy, link: scene.Link.get(copy) })).toBe('ok');
      }
      const file = new TextDecoder().decode(scene.dataLayer.files.get(pathOf(scene, roomId)));
      expect(file).toContain('Ring');
    });

    it('should note a change inside on the outer copy only', async () => {
      const inner = childOf(scene, room);
      const before = structuredClone(scene.Link.get(inner));
      scene.TextShape.getMutable(childOf(scene, inner)).text = 'Mine';
      await scene.operations.dispatch();
      expect(scene.Link.get(room).overrides).toMatchObject([{ path: ['text'] }]);
      expect(scene.Link.get(inner)).toEqual(before);
    });

    it('should give the inner copy its changes when the outer one is unlinked', async () => {
      const inner = childOf(scene, room);
      scene.TextShape.getMutable(childOf(scene, inner)).text = 'Mine';
      await scene.operations.dispatch();
      await scene.session.unlink(room);
      expect(scene.Link.has(room)).toBe(false);
      expect(scene.Link.get(inner).overrides.map(({ path }) => path)).toEqual([
        ['fontSize'],
        ['text'],
      ]);
    });

    it('should leave levels that contain each other as they are', async () => {
      editFile(scene.dataLayer.files, pathOf(scene, id), file => {
        const { components } = file.composite;
        components.push({
          name: EditorComponentNames.LevelInstance,
          jsonSchema: scene.Link.schema.jsonSchema,
          data: {
            513: {
              json: {
                level: roomId,
                revision: '',
                parts: [{ part: 512, entity: 513 }],
                overrides: [],
              },
            },
          },
        });
      });
      await scene.session.load();
      expect([...scene.session.getState().loops].sort()).toEqual([id, roomId].sort());
    });
  });

  describe('when levels ask for more parts than an editor can hold', () => {
    /** Each has ten copies of the one before, that have none of its parts yet. */
    const addNest = async (scene: Scene, depth: number) => {
      const group = scene.operations.addChild(ROOT, 'Nest');
      for (let i = 0; i < 10; i++) scene.operations.addChild(group, `Slot ${i}`);
      await scene.operations.dispatch();
      const top = await scene.session.create([group], 'Nest');
      const base = scene.Link.get(top).level;
      const path = pathOf(scene, base);
      const text = new TextDecoder().decode(scene.dataLayer.files.get(path));
      for (let step = 1; step <= depth; step++) {
        const file = JSON.parse(text) as LevelFile;
        file.id = `nest-${step}`;
        file.name = `Nest ${step}`;
        const slots = Object.keys(dataOf(file, 'core::Transform')).map(Number);
        file.composite.components.push({
          name: EditorComponentNames.LevelInstance,
          jsonSchema: scene.Link.schema.jsonSchema,
          data: Object.fromEntries(
            slots
              .filter(slot => slot !== 512)
              .map(entity => [
                entity,
                {
                  json: {
                    level: step === 1 ? base : `nest-${step - 1}`,
                    revision: '',
                    parts: [{ part: 512, entity }],
                    overrides: [],
                  },
                },
              ]),
          ),
        });
        scene.dataLayer.files.set(
          `assets/levels/nest-${step}/level.json`,
          new TextEncoder().encode(JSON.stringify(file)),
        );
      }
    };

    it('should leave those copies as they are, and say which', async () => {
      const nest = openScene();
      await addNest(nest, 6);
      const again = reopen(nest);
      await again.session.load();

      const { levels, skipped } = again.session.getState();
      const sizeOf = (step: number) => levels.get(`nest-${step}`)!.parts.size;
      expect([1, 2, 3].map(sizeOf)).toEqual([111, 1111, 11111]);
      expect(sizeOf(4)).toBe(11);
      expect(skipped).toEqual(new Set(['nest-3']));
    });
  });

  describe('when a smart platform becomes a level', () => {
    const FROM = { x: 1, y: 0, z: 1.1 };
    const UP = 4.3;
    const above = ({ x, y, z }: typeof FROM, distance = UP) => ({ x, y: y + distance, z });
    const getMove = ({ Tween }: Scene, entity: Entity) => {
      const { mode } = Tween.get(entity);
      return mode?.$case === 'move' ? mode.move : undefined;
    };
    const expectMove = (scene: Scene, entity: Entity, distance = UP) => {
      const { position } = scene.Transform.get(entity);
      const { start, end } = getMove(scene, entity)!;
      expect(start).toEqual(position);
      const expected = above(position, distance);
      for (const axis of ['x', 'y', 'z'] as const) expect(end![axis]).toBeCloseTo(expected[axis]);
    };
    const setDistance = async (scene: Scene, entity: Entity, distance: number) => {
      const start = { ...scene.Transform.get(entity).position };
      const move = { start, end: above(start, distance) };
      scene.Tween.getMutable(entity).mode = { $case: 'move', move };
      await scene.operations.dispatch();
    };
    const addPlatform = (scene: Scene) => {
      const { operations, Transform, Tween, Config } = scene;
      const platform = operations.addChild(ROOT, 'Platform');
      Transform.createOrReplace(platform, { parent: ROOT, position: { ...FROM } });
      Config.create(platform, {
        componentName: 'Vertical Platform',
        fields: [{ name: 'Tween', type: 'core::Tween' }],
      } as never);
      Tween.create(platform, {
        duration: 1000,
        easingFunction: 0,
        mode: { $case: 'move', move: { start: { ...FROM }, end: above(FROM) } },
      });
      return platform;
    };

    it('should move each copy from where it stands, which is no change to it', async () => {
      const scene = openScene();
      const { session, operations, Link, Transform } = scene;
      const top = await session.create([addPlatform(scene)], 'Lift');
      const { level } = Link.get(top);
      expect(Link.get(top).overrides).toEqual([]);
      const other = session.place(level, { x: 9.7, y: 2.2, z: 5.3 });
      await operations.dispatch();
      expectMove(scene, top);
      expectMove(scene, other);

      operations.updateValue(Transform, other, { position: { x: 3.1, y: 1, z: 2 } });
      await operations.dispatch();
      expectMove(scene, other);
      expect(Link.get(other).overrides).toEqual([]);
    });

    it('should show the field without a change as it would be there', async () => {
      const scene = openScene();
      const { session, engine, operations, Link } = scene;
      const top = await session.create([addPlatform(scene)], 'Lift');
      const { level } = Link.get(top);
      const other = session.place(level, { x: 9.7, y: 2.2, z: 5.3 });
      await operations.dispatch();
      await setDistance(scene, other, 8);
      const copy = { top: other, link: Link.get(other) };
      const definition = session.getState().levels.get(level)!;
      const { mode } = readWithout(engine, copy, definition, copy.link.overrides[0]) as PBTween;
      const start = { x: 9.7, y: 2.2, z: 5.3 };
      expect(mode).toEqual({ $case: 'move', move: { start, end: above(start) } });
    });

    it('should count no change when it also moved another way before', async () => {
      const scene = openScene();
      const { session, operations, Link, Tween } = scene;
      const platform = addPlatform(scene);
      const end = { ...above(FROM), x: 30 };
      Tween.getMutable(platform).mode = { $case: 'move', move: { start: { ...FROM }, end } };
      const top = await session.create([platform], 'Lift');
      const other = session.place(Link.get(top).level, { x: 9.7, y: 2.2, z: 5.3 });
      await operations.dispatch();
      expectMove(scene, other);
      expect(Link.get(top).overrides).toEqual([]);
      expect(Link.get(other).overrides).toEqual([]);
    });

    it('should give a new distance to the level and to the other copies', async () => {
      const scene = openScene();
      const { session, operations, Link } = scene;
      const top = await session.create([addPlatform(scene)], 'Lift');
      const other = session.place(Link.get(top).level, { x: 9.7, y: 2.2, z: 5.3 });
      await operations.dispatch();
      await setDistance(scene, other, 8);
      expect(Link.get(other).overrides.map(({ path }) => path)).toEqual([['mode', 'move', 'end']]);
      expectMove(scene, top);
      await session.applyToLevel(other);
      expectMove(scene, top, 8);
      expectMove(scene, other, 8);
      expect(Link.get(other).overrides).toEqual([]);

      await setDistance(scene, other, 2);
      await session.reset(other);
      expectMove(scene, other, 8);
    });

    it('should move it from its place in the group that holds it', async () => {
      const scene = openScene();
      const { session, operations, Link, Transform } = scene;
      const platform = addPlatform(scene);
      const wall = operations.addChild(ROOT, 'Wall');
      Transform.createOrReplace(wall, { parent: ROOT, position: { x: 5, y: 0, z: 5 } });
      const top = await session.create([platform, wall], 'Room');
      expect(Transform.get(platform).position).not.toEqual(FROM);
      expectMove(scene, platform);
      expect(Link.get(top).overrides).toEqual([]);
      const other = session.place(Link.get(top).level, { x: 20, y: 0, z: 20 });
      const [, part] = Link.get(other).parts;
      expectMove(scene, part.entity as Entity);
    });

    it('should move it from where it is pasted', async () => {
      const scene = openScene();
      const { session, engine, operations, Tween, Transform } = scene;
      const platform = addPlatform(scene);
      await operations.dispatch();
      const clip = copyEntities(engine, [platform])!;
      operations.updateValue(Transform, platform, { position: { x: 7, y: 7, z: 7 } });
      await session.paste(clip);
      const pasted = [...engine.getEntitiesWith(Tween)].map(([entity]) => entity);
      expect(pasted).toHaveLength(2);
      for (const entity of pasted) expectMove(scene, entity);
    });
  });

  describe('when Admin Tools and what it controls become a level', () => {
    it('should sync the item of each copy, once a copy gives it to the level', async () => {
      const scene = openScene();
      const { session, operations, Link, AdminTools, SyncComponents, NetworkEntity } = scene;
      const admin = operations.addChild(ROOT, 'Admin');
      const door = operations.addChild(admin, 'Door');
      AdminTools.create(admin);
      scene.Actions.create(door, { id: 7, value: [] });
      await operations.dispatch();
      const top = await session.create([admin], 'Office');
      const other = session.place(Link.get(top).level, { x: 5, y: 0, z: 5 });
      await operations.dispatch();
      const otherDoor = Link.get(other).parts[1].entity as Entity;

      operations.updateValue(AdminTools, admin, {
        smartItemsControl: {
          ...AdminTools.get(admin).smartItemsControl,
          isEnabled: true,
          smartItems: [{ entity: door, customName: '', defaultAction: '' }],
        },
      });
      await operations.dispatch();
      expect(SyncComponents.has(door)).toBe(true);
      expect(SyncComponents.has(otherDoor)).toBe(false);

      await session.applyToLevel(top);
      expect(SyncComponents.get(otherDoor)).toEqual(SyncComponents.get(door));
      expect(NetworkEntity.get(otherDoor).entityId).not.toBe(NetworkEntity.get(door).entityId);
      const [item] = AdminTools.get(other).smartItemsControl.smartItems!;
      expect(item.entity).toBe(otherDoor);
      expect(Link.get(top).overrides).toEqual([]);
      expect(Link.get(other).overrides).toEqual([]);
    });
  });

  describe('when a script of a level gets a new input', () => {
    it('should give it to the level and to every copy', async () => {
      const copy = placeAt(9);
      await scene.operations.dispatch();
      const source = `export class Door {
        constructor(public src: string, public entity: Entity, public handle: Entity, public sound: string = 'creak', public speed: number = 1) {}
        start() {}
      }`;
      scene.dataLayer.files.set('assets/scripts/Door.ts', new TextEncoder().encode(source));
      const again = reopen(scene);
      await again.session.load();
      for (const entity of [door, copy]) {
        expect(Object.keys(inputsOf(again, entity))).toEqual(['handle', 'sound', 'speed']);
        expect(inputsOf(again, entity).handle.value).toBe(childOf(again, entity));
        expect(again.Link.get(entity).overrides).toEqual([]);
      }
    });
  });

  describe('when a copy is duplicated', () => {
    it('should make another copy with the same changes', async () => {
      scene.TextShape.getMutable(handle).text = 'Push';
      await scene.operations.dispatch();
      const duplicate = scene.operations.duplicateEntity(top);
      await scene.operations.dispatch();
      const link = scene.Link.get(duplicate);
      expect(link.parts).toEqual([
        { part: 512, entity: duplicate },
        { part: 513, entity: childOf(scene, duplicate) },
      ]);
      expect(link.overrides).toEqual(scene.Link.get(top).overrides);
      expect(scene.session.getStatus({ top: duplicate, link })).toBe('ok');
    });
  });
});
