import type { Entity } from '@dcl/ecs';
import { Tags as TagsEngine } from '@dcl/ecs';
import type { AssetComposite } from '@dcl/asset-packs';
import { ActionType, ComponentName } from '@dcl/asset-packs';

import { addAnimatorToPlaced } from '../../../../components/EntityInspector/AnimatorInspector/utils';
import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import { parseGltfAnimationNames } from '../../../renderer/bevy/gltf-animations';
import type { SdkComponents } from '../../components';
import { CoreComponents } from '../../components';
import { connectCrdtToEngine } from '../../connect-stream';
import { createEnumEntityId } from '../../enum-entity';
import { createCustomAsset } from '../../operations/create-custom-asset';
import { ROOT } from '../../tree';
import {
  addDoor,
  addItem,
  AT,
  compositeOf,
  type createTabs,
  DOOR_FILES,
  LAMP,
  LAMP_FILES,
  listFiles,
  lock,
  nameFolder,
  openMyLevels,
  openScene,
  PICTURE,
  writeShared,
} from './library.testing';
import type { TestScene } from './library.testing';
import type { MyLevels } from './my-levels';
import { LOST_REFERENCES_NOTE } from './my-levels';

describe('My levels', () => {
  let shared: Storage;
  let scene: TestScene;
  let mine: MyLevels;

  const getNames = () => [...mine.getState().levels.values()].map(({ name }) => name).sort();
  const getReason = (id: string) => mine.getState().failed.find(item => item.id === id)?.reason;

  beforeEach(async () => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => `blob:${crypto.randomUUID()}`,
      revokeObjectURL: () => {},
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    shared = createInMemoryStorage();
    scene = await openScene(DOOR_FILES, shared);
    ({ mine } = await openMyLevels(scene));
  });

  afterEach(() => {
    mine.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('when the user has custom items', () => {
    it('should make a level of each, and leave the items as they are', async () => {
      await addItem(shared, 'lamp', LAMP, { name: 'Lamp', files: LAMP_FILES });
      const before = await listFiles(shared, 'custom');
      await mine.convertItems();

      expect(mine.getState()).toMatchObject({ failed: [], hasNotice: true });
      expect(mine.getState().levels.get('lamp')).toMatchObject({ name: 'Lamp', parts: 1 });
      expect(mine.getState().pictures.has('lamp')).toBe(true);
      expect(await listFiles(shared)).toEqual([
        '~my-levels/converted.json',
        ...['files.json', 'files/lamp.glb', 'level.json', 'picture.jpg'].map(
          name => `~my-levels/${nameFolder('lamp', 'lamp')}/${name}`,
        ),
      ]);
      expect(await listFiles(shared, 'custom')).toEqual(before);
    });

    it('should place what the item had, and be the same as in My levels', async () => {
      await addItem(shared, 'lamp', LAMP, { name: 'Lamp', files: LAMP_FILES });
      await mine.convertItems();
      const { top } = await mine.place('lamp', async () => AT);

      expect(scene.GltfContainer.get(top).src).toBe('assets/levels/lamp/files/lamp.glb');
      expect(await scene.read('assets/levels/lamp/files/lamp.glb')).toBe('lamp');
      expect(mine.getState().isSame.get('lamp')).toBe(true);
    });

    describe('and the editor completes what is dropped into a scene', () => {
      const FOX = compositeOf({ 'core::GltfContainer': { 0: { src: '{assetPath}/fox.gltf' } } });
      const model = (...animations: object[]) => ({
        'fox.gltf': JSON.stringify({ asset: { version: '2.0' }, animations }),
      });
      const STILL = { weight: 1, playing: false, speed: 1, loop: false, shouldReset: false };

      /** The one that is placed from the level, and the one that is dropped as an item. */
      const placeBoth = async (folder: string, composite: AssetComposite) => {
        await mine.convertItems();
        expect(mine.getState().failed).toEqual([]);
        const { top } = await mine.place(folder, async () => AT);
        const { engine, operations } = scene;
        const base = `custom/${folder}`;
        const ids = createEnumEntityId(engine);
        const item = operations.addAsset(ROOT, '', 'Item', AT, base, ids, composite, folder, true);
        const renderer = {
          getEntityAnimations: async () =>
            parseGltfAnimationNames(await shared.readFile(`${base}/fox.gltf`)).map(name => ({
              name,
            })),
        };
        const components = { Animator: getAnimator(), GltfContainer: scene.GltfContainer };
        await addAnimatorToPlaced({ operations, renderer, components } as never, item);
        return { top, item };
      };
      const getAnimator = () =>
        scene.engine.getComponent(CoreComponents.ANIMATOR) as SdkComponents['Animator'];

      it('should have an animated model stand still, as the item does', async () => {
        await addItem(shared, 'fox', FOX, { files: model({ name: 'Idle' }, {}) });
        const { top, item } = await placeBoth('fox', FOX);
        expect(getAnimator().get(top)).toEqual({
          states: [
            { ...STILL, clip: 'Idle' },
            { ...STILL, clip: 'Animation1' },
          ],
        });
        expect(getAnimator().get(top)).toEqual(getAnimator().get(item));
      });

      it('should leave a model without animations, and an Animator that is there', async () => {
        await addItem(shared, 'fox', FOX, { files: model() });
        const { top, item } = await placeBoth('fox', FOX);
        expect([top, item].map(entity => getAnimator().has(entity))).toEqual([false, false]);

        const states = [{ clip: 'Run', playing: true }];
        const running = compositeOf({
          'core::GltfContainer': { 0: { src: '{assetPath}/fox.gltf' } },
          'core::Animator': { 0: { states } },
        });
        await addItem(shared, 'runner', running, { files: model({ name: 'Run' }) });
        const runner = await placeBoth('runner', running);
        expect(getAnimator().get(runner.top)).toMatchObject({ states });
        expect(getAnimator().get(runner.top)).toEqual(getAnimator().get(runner.item));
      });

      it('should have a smart platform move from where it stands, as the item does', async () => {
        const start = { x: 40, y: 0, z: 40 };
        const lift = compositeOf({
          'inspector::Config': {
            0: {
              componentName: 'Vertical Platform',
              fields: [{ name: 'Tween', type: 'core::Tween' }],
            },
          },
          'core::Tween': {
            0: {
              duration: 1000,
              easingFunction: 0,
              mode: { $case: 'move', move: { start, end: { ...start, y: 4 } } },
            },
          },
        });
        await addItem(shared, 'lift', lift);
        const { top, item } = await placeBoth('lift', lift);
        const Tween = scene.engine.getComponent(CoreComponents.TWEEN) as SdkComponents['Tween'];
        expect(Tween.get(top).mode).toEqual({
          $case: 'move',
          move: { start: AT, end: { ...AT, y: 4 } },
        });
        expect(Tween.get(top)).toEqual(Tween.get(item));
        expect(mine.getState().isSame.get('lift')).toBe(true);
      });
    });

    it('should convert what the editor makes of a group with a script and actions', async () => {
      const door = addDoor(scene);
      const button = scene.operations.addChild(ROOT, 'Button');
      const Triggers = scene.engine.getComponent(ComponentName.TRIGGERS) as never as {
        create: (entity: Entity, value: unknown) => void;
      };
      scene.Actions.create(door, {
        id: 7,
        value: [
          {
            name: 'Creak',
            type: ActionType.PLAY_SOUND,
            jsonPayload: JSON.stringify({ src: 'assets/sounds/creak.mp3', loop: false }),
          },
        ],
      });
      Triggers.create(button, {
        value: [{ type: 'on_click', conditions: [], actions: [{ id: 7, name: 'Creak' }] }],
      });
      await scene.operations.dispatch();
      const { composite, resources } = createCustomAsset(scene.engine)([door, button]);
      expect(resources).toHaveLength(3);
      await addItem(shared, 'door', JSON.parse(JSON.stringify(composite)), {
        // Items never brought along what a script imports.
        files: {
          'models/door.gltf': JSON.stringify({ asset: { version: '2.0' } }),
          'sounds/creak.mp3': 'creak',
          'scripts/Door.ts': DOOR_FILES['assets/scripts/Door.ts'].replace(/import .*lib.*\n/, ''),
        },
      });
      await mine.convertItems();
      expect(mine.getState().failed).toEqual([]);

      const other = await openScene({}, shared);
      const { mine: others } = await openMyLevels(other);
      await others.place('door', async () => AT);
      const [[owner, actions]] = [...other.engine.getEntitiesWith(other.Actions)];
      expect(JSON.parse(actions.value[0].jsonPayload).src).toBe(
        'assets/levels/door/files/sounds/creak.mp3',
      );
      const [[, triggers]] = [
        ...other.engine.getEntitiesWith(other.engine.getComponent(ComponentName.TRIGGERS)),
      ] as never as [[Entity, { value: { actions: { id: number }[] }[] }]];
      expect(triggers.value[0].actions[0].id).toBe(actions.id);
      expect(other.Script.get(owner).value[0].path).toBe(
        'assets/levels/door/files/scripts/Door.ts',
      );
      expect(others.getState().isSame.get('door')).toBe(true);
    });

    it('should clear what points at an entity of another scene, and say so', async () => {
      const layout = {
        params: { target: { type: 'entity', value: 530 }, count: { type: 'number', value: 530 } },
        actions: [],
      };
      await addItem(
        shared,
        'switch',
        compositeOf({
          [ComponentName.SCRIPT]: {
            0: {
              value: [{ path: '{assetPath}/a.ts', priority: 0, layout: JSON.stringify(layout) }],
            },
          },
        }),
        {
          files: {
            'a.ts': `import { Entity } from '@dcl/sdk/ecs'
export class A { constructor(public src: string, public entity: Entity, public target: Entity, public count: number) {} }`,
          },
        },
      );
      await mine.convertItems();
      expect(mine.getState().failed).toEqual([]);
      expect(mine.getState().notes.get('switch')).toBe(LOST_REFERENCES_NOTE);

      const { top } = await mine.place('switch', async () => AT);
      const { params } = JSON.parse(scene.Script.get(top).value[0].layout!);
      expect(params.target.value).toBe(0);
      expect(params.count.value).toBe(530);
    });

    it.each([
      ['has nothing in it', compositeOf({}), 'There is nothing in it'],
      ['can’t be read', '{', 'Its files can’t be read'],
      ['names a file that is missing', LAMP, 'lamp.glb is missing'],
      [
        'has a component that the editor doesn’t know',
        compositeOf({ 'x::Nope': { 0: { a: 1 } } }),
        'It uses “x::Nope”, which this version of the editor doesn’t know',
      ],
    ])('should refuse one that %s, with the reason', async (_, composite, reason) => {
      await addItem(shared, 'bad', composite, { name: 'Bad' });
      await addItem(shared, 'lamp', LAMP, { files: LAMP_FILES });
      await mine.convertItems();
      expect(getNames()).toEqual(['lamp']);
      expect(mine.getState().failed).toEqual([{ id: 'bad', name: 'Bad', reason }]);
      expect((await listFiles(shared)).filter(path => path.includes('bad'))).toEqual([]);
      expect((await listFiles(shared)).filter(path => path.includes('/~'))).toEqual([]);
    });

    it('should convert one that was put right on another try', async () => {
      await addItem(shared, 'lamp', LAMP);
      await mine.convertItems();
      expect(await mine.retry('lamp')).toBe(false);
      await writeShared(shared, 'custom/lamp/lamp.glb', 'lamp');
      expect(await mine.retry('lamp')).toBe(true);
      expect(mine.getState().failed).toEqual([]);
    });

    it('should not show one again that was hidden', async () => {
      await addItem(shared, 'lamp', LAMP);
      await mine.convertItems();
      await mine.hide('lamp');
      expect(mine.getState().failed).toEqual([]);

      const { mine: later } = await openMyLevels(scene);
      await later.convertItems();
      expect(later.getState().failed).toEqual([]);
      expect(await shared.exists('custom/lamp/data.json')).toBe(true);
    });

    it('should not bring one back that was deleted, and add items made since', async () => {
      await addItem(shared, 'lamp', LAMP, { files: LAMP_FILES });
      await mine.convertItems();
      await mine.remove('lamp');
      await mine.closeNotice();
      await addItem(shared, 'new', LAMP, { files: LAMP_FILES });

      const { mine: later } = await openMyLevels(scene);
      await later.convertItems();
      expect([...later.getState().levels.keys()]).toEqual(['new']);
      expect(later.getState().hasNotice).toBe(false);
    });

    it('should have both of two folders with the same id', async () => {
      await addItem(shared, 'a', LAMP, { id: 'lamp', files: LAMP_FILES });
      await addItem(shared, 'b', LAMP, { id: 'lamp', files: LAMP_FILES });
      await mine.convertItems();
      expect([...mine.getState().levels.keys()].sort()).toEqual(['lamp', 'lamp-b']);
    });

    describe('and one has a folder that was copied by hand', () => {
      const add = (folder: string) =>
        addItem(shared, folder, LAMP, {
          id: 'lamp',
          name: folder,
          files: { 'lamp.glb': `lamp of ${folder}` },
        });
      const openLater = async () => {
        const { mine: later } = await openMyLevels(scene);
        await later.convertItems();
        return later;
      };
      const readNames = ({ getState }: MyLevels) =>
        Object.fromEntries([...getState().levels].map(([id, { name }]) => [id, name]));

      beforeEach(() => add('lamp'));

      it('should have both once, also when the copy is the first by name', async () => {
        await mine.convertItems();
        await add('a-lamp');
        expect(readNames(await openLater())).toEqual({ lamp: 'lamp', 'lamp-a-lamp': 'a-lamp' });
        expect(readNames(await openLater())).toEqual({ lamp: 'lamp', 'lamp-a-lamp': 'a-lamp' });
      });

      it('should not bring the first back after it was deleted', async () => {
        await mine.convertItems();
        await mine.remove('lamp');
        await add('a-lamp');
        expect(readNames(await openLater())).toEqual({ 'lamp-a-lamp': 'a-lamp' });
      });

      it('should not show one again that was hidden', async () => {
        await shared.delete('custom/lamp/lamp.glb');
        await mine.convertItems();
        await mine.hide('lamp');
        await add('a-lamp');
        const later = await openLater();
        expect(readNames(later)).toEqual({ 'lamp-a-lamp': 'a-lamp' });
        expect(later.getState().failed).toEqual([]);
      });

      it('should know the first by a new name of its folder too', async () => {
        await mine.convertItems();
        await mine.remove('lamp');
        await shared.move('custom/lamp', 'custom/old-lamp');
        expect(readNames(await openLater())).toEqual({});
        await add('a-lamp');
        expect(readNames(await openLater())).toEqual({ 'lamp-a-lamp': 'a-lamp' });
      });

      it('should add another item that has the folder by now', async () => {
        await mine.convertItems();
        await addItem(shared, 'lamp', LAMP, { id: 'other', name: 'Other', files: LAMP_FILES });
        expect(readNames(await openLater())).toEqual({ lamp: 'lamp', other: 'Other' });
      });
    });

    it('should say what one lacks that its model names', async () => {
      const composite = compositeOf({
        'core::GltfContainer': { 0: { src: '{assetPath}/door.gltf' } },
      });
      const files = { 'door.gltf': DOOR_FILES['assets/models/door.gltf'], 'door.bin': 'geometry' };
      await addItem(shared, 'door', composite, { files });
      await mine.convertItems();
      expect(mine.getState().notes.get('door')).toBe(
        'red wood.png was missing when it was saved, so it may not look right.',
      );
    });

    it('should not take a file of another item for one that it lacks', async () => {
      await addItem(shared, 'lamp', LAMP, { files: { ...LAMP_FILES, 'wood.png': 'wood' } });
      const gltf = JSON.stringify({
        asset: { version: '2.0' },
        images: [{ uri: '../lamp/wood.png' }],
      });
      await addItem(
        shared,
        'door',
        compositeOf({ 'core::GltfContainer': { 0: { src: '{assetPath}/door.gltf' } } }),
        { files: { 'door.gltf': gltf } },
      );
      await mine.convertItems();
      expect(mine.getState().notes.get('door')).toContain('wood.png was missing');
      const { folder } = mine.getState().levels.get('door')!;
      const files = await listFiles(shared, `~my-levels/${folder}/files`);
      expect(files.map(path => path.split('/').at(-1))).toEqual(['door.gltf']);
    });

    it('should have a script with the name of the package that it imports', async () => {
      const composite = compositeOf({
        'core::GltfContainer': { 0: { src: '{assetPath}/lamp.glb' } },
        'asset-packs::Script': { 0: { value: [{ path: '{assetPath}/mitt.ts', priority: 0 }] } },
      });
      const code = `import mitt from 'mitt'\nexport class Bus { start() { mitt() } }`;
      await addItem(shared, 'bus', composite, { files: { ...LAMP_FILES, 'mitt.ts': code } });
      await mine.convertItems();
      expect(mine.getState().failed).toEqual([]);
      await expect(mine.place('bus', async () => AT)).rejects.toThrow('needs the package "mitt"');
      await scene.write('package.json', JSON.stringify({ dependencies: { mitt: '3.0.0' } }));
      expect(await mine.place('bus', async () => AT)).toMatchObject({ isNew: true });
    });

    it('should keep levels apart whose ids only differ in what a folder can’t have', async () => {
      await addItem(shared, 'one', LAMP, { id: 'lamp:1', files: LAMP_FILES });
      await addItem(shared, 'two', LAMP, { id: 'lamp/1', files: LAMP_FILES });
      await mine.convertItems();
      const tops = [];
      for (const id of ['lamp:1', 'lamp/1']) {
        tops.push((await mine.place(id, async () => AT)).top);
      }
      const gate = scene.Link.get(await scene.session.create(tops, 'Gate')).level;
      await mine.save(gate);
      const { mine: others } = await openMyLevels(await openScene({}, shared));
      expect(others.getState().broken).toEqual([]);
      const { inner } = others.getState().levels.get(gate)!;
      expect(inner.map(({ id }) => id).sort()).toEqual(['lamp/1', 'lamp:1']);
    });

    it('should add their tags to the ones of the scene, and take them off with the undo', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const Tags = scene.engine.getComponent(TagsEngine.componentName) as typeof TagsEngine;
      const settle = () => new Promise(resolve => setTimeout(resolve, 150));
      connectCrdtToEngine(scene.engine, scene.dataLayer.crdtStream, 'Inspector');
      await settle();
      Tags.createOrReplace(ROOT, { tags: ['Friend', 'Friend'] });
      await scene.operations.dispatch();
      await settle();
      const composite = compositeOf({
        'core::GltfContainer': { 0: { src: '{assetPath}/lamp.glb' } },
        'core-schema::Tags': { 0: { tags: ['Enemy', 'Friend'] } },
      });
      await addItem(shared, 'lamp', composite, { files: LAMP_FILES });
      await mine.convertItems();

      const { top } = await mine.place('lamp', async () => AT);
      await settle();
      expect(Tags.get(top).tags).toEqual(['Enemy', 'Friend']);
      expect(Tags.get(ROOT).tags).toEqual(['Friend', 'Friend', 'Enemy']);
      await scene.dataLayer.undo({});
      await settle();
      expect(Tags.has(top)).toBe(false);
      expect(Tags.get(ROOT).tags).toEqual(['Friend', 'Friend']);

      // The scene has the level by now, and the creator took its tag off the list.
      await mine.place('lamp', async () => AT);
      Tags.createOrReplace(ROOT, { tags: [] });
      await mine.place('lamp', async () => AT);
      expect(Tags.get(ROOT).tags).toEqual(['Enemy', 'Friend']);
    });

    describe('and what became of them can’t be written or read for a moment', () => {
      beforeEach(() => addItem(shared, 'lamp', LAMP, { files: LAMP_FILES }));
      const isRecords = (path: string) => path === '~my-levels/converted.json';

      it('should show one that is a level only as that, and note it the next time', async () => {
        const unlock = lock(scene.fs, 'move', isRecords);
        await mine.convertItems();
        expect(getNames()).toEqual(['lamp']);
        expect(mine.getState().failed).toEqual([]);
        await expect(mine.remove('lamp')).rejects.toThrow('can’t be written. Try again');
        expect(getNames()).toEqual(['lamp']);

        unlock();
        const { mine: later } = await openMyLevels(scene);
        await later.convertItems();
        await later.remove('lamp');
        await later.convertItems();
        expect(later.getState().levels.size).toBe(0);
      });

      it('should bring none back, and forget nothing', async () => {
        await mine.convertItems();
        await mine.remove('lamp');
        await mine.closeNotice();
        const before = await scene.read('~my-levels/converted.json');

        const unlock = lock(scene.fs, 'readFile', isRecords);
        const { mine: blind } = await openMyLevels(scene);
        const message = 'What became of your custom items can’t be read. Try again';
        await expect(blind.convertItems()).rejects.toThrow(message);
        await expect(blind.setSavesNewLevels(true)).rejects.toThrow(message);
        unlock();
        expect(await scene.read('~my-levels/converted.json')).toBe(before);
        const { mine: later } = await openMyLevels(scene);
        await later.convertItems();
        expect(later.getState()).toMatchObject({ hasNotice: false, failed: [] });
        expect(later.getState().levels.size).toBe(0);
      });
    });

    it('should have each once when two windows convert at the same time', async () => {
      for (let index = 0; index < 5; index++) {
        await addItem(shared, `lamp${index}`, LAMP, { files: LAMP_FILES });
      }
      const other = await openScene({}, shared);
      const { mine: others } = await openMyLevels(other);
      await Promise.all([mine.convertItems(), others.convertItems()]);
      await mine.load();
      expect(mine.getState()).toMatchObject({ broken: [], failed: [] });
      expect(mine.getState().levels.size).toBe(5);
      const files = await listFiles(shared);
      expect(files.filter(path => path.endsWith('/level.json'))).toHaveLength(5);
    });

    it('should leave no half level when writing fails, and go on with the next', async () => {
      await addItem(shared, 'a', LAMP, { files: LAMP_FILES });
      await addItem(shared, 'b', LAMP, { files: LAMP_FILES });
      const { writeFile } = scene.fs;
      let hasFailed = false;
      scene.fs.writeFile = async (path, content) => {
        if (!hasFailed && path.endsWith('files.json')) {
          hasFailed = true;
          throw new Error('The disk is full');
        }
        return writeFile(path, content);
      };
      await mine.convertItems();
      expect(getReason('a')).toBe('It could not be read. Try again');
      expect((await listFiles(shared)).filter(path => !path.includes('/b-'))).toEqual([
        '~my-levels/converted.json',
      ]);
      expect(getNames()).toEqual(['b']);
    });
  });

  describe('when a level of the scene is saved', () => {
    let id: string;
    let top: Entity;
    let other: TestScene;
    let others: MyLevels;
    let tabs: ReturnType<typeof createTabs>;

    beforeEach(async () => {
      top = await scene.session.create([addDoor(scene)], 'Red Door');
      id = scene.Link.get(top).level;
      other = await openScene({}, shared);
    });

    const openOther = async () => ({ mine: others, tabs } = await openMyLevels(other));
    const change = async () => {
      scene.GltfContainer.getMutable(top).visibleMeshesCollisionMask = 2;
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
      await mine.compare();
    };

    it('should be there for another scene, with its picture', async () => {
      await scene.fs.writeFile(`.editor/levels/${id}.jpg`, Buffer.from(PICTURE));
      expect(await mine.save(id)).toEqual({
        name: 'Red Door',
        isUpdate: false,
        named: [],
        missing: [],
      });
      expect(mine.getState().isSame.get(id)).toBe(true);

      await openOther();
      expect(await others.place(id, async () => AT)).toMatchObject({ isOther: false });
      expect(tabs.pictures.get(id)).toEqual(Buffer.from(PICTURE));
    });

    it('should keep its picture while the scene has none', async () => {
      const path = `.editor/levels/${id}.jpg`;
      await scene.fs.writeFile(path, Buffer.from(PICTURE));
      await mine.save(id);
      await scene.fs.rm(path);
      await mine.save(id);
      expect(mine.getState().pictures.has(id)).toBe(true);
    });

    it('should differ after an edit, until it is saved again, under its name there', async () => {
      await mine.save(id);
      await mine.rename(id, 'Blue Door');
      expect(mine.getState().isSame.get(id)).toBe(true);
      await change();
      expect(mine.getState().isSame.get(id)).toBe(false);
      expect(await mine.save(id)).toMatchObject({ name: 'Blue Door', isUpdate: true });
      expect(mine.getState().isSame.get(id)).toBe(true);
      expect(getNames()).toEqual(['Blue Door']);
    });

    describe('and a file that its model names is not there', () => {
      const TEXTURE = 'assets/textures/red wood.png';

      it('should say so the first time, also on its card, until it is saved with it', async () => {
        await scene.fs.rm(TEXTURE);
        expect(await mine.save(id)).toMatchObject({ missing: [TEXTURE] });
        const { notes } = JSON.parse(await scene.read('~my-levels/converted.json'));
        expect(notes).toEqual({ [id]: { missing: ['red wood.png'] } });
        expect(mine.getState().notes.get(id)).toBe(
          'red wood.png was missing when it was saved, so it may not look right.',
        );
        // The one that is there has no better version of it.
        expect(await mine.save(id)).toMatchObject({ isUpdate: true, missing: [TEXTURE] });

        expect(mine.getState().isSame.get(id)).toBe(true);
        await scene.write(TEXTURE, 'wood');
        await mine.compare();
        expect(mine.getState().isSame.get(id)).toBe(false);
        expect(await mine.save(id)).toMatchObject({ missing: [] });
        expect(mine.getState().isSame.get(id)).toBe(true);
        expect(mine.getState().notes.has(id)).toBe(false);
      });

      it.each([TEXTURE, 'assets/models/door.bin'])(
        'should keep the version that has it, and name the file: %s',
        async path => {
          await mine.save(id);
          const before = await listFiles(shared);
          await scene.fs.rm(path);
          await expect(mine.save(id)).rejects.toThrow(`${path} is missing`);
          expect(await listFiles(shared)).toEqual(before);
        },
      );

      it('should keep the version that has it when an input of a script names it', async () => {
        const path = 'assets/images/map.png';
        await scene.write(path, 'map');
        const script = scene.Script.getMutable(top).value[0];
        const layout = JSON.parse(script.layout!);
        layout.params.src = { type: 'string', value: path };
        script.layout = JSON.stringify(layout);
        await scene.operations.dispatch();
        await scene.session.applyToLevel(top);
        await mine.save(id);
        await scene.fs.rm(path);
        await expect(mine.save(id)).rejects.toThrow(`${path} is missing`);
      });

      it('should not take one that can’t be read for a missing one', async () => {
        const unlock = lock(scene.fs, 'readFile', path => path === TEXTURE);
        await expect(mine.save(id)).rejects.toThrow(`${TEXTURE} can’t be read. Try again`);
        expect(await listFiles(shared)).toEqual([]);
        unlock();
        expect(await mine.save(id)).toMatchObject({ missing: [] });
      });
    });

    it('should say nothing of custom items to who never had one', async () => {
      await mine.save(id);
      await mine.remove(id);
      expect(mine.getState().hasNotice).toBe(false);
      await openOther();
      await others.convertItems();
      expect(others.getState().hasNotice).toBe(false);
    });

    it('should place the scene’s one when that is another version, and say so', async () => {
      await mine.save(id);
      await openOther();
      await others.place(id, async () => AT);
      await change();
      await mine.save(id);
      await others.load();
      await others.compare();
      expect(others.getState().isSame.get(id)).toBe(false);
      expect(await others.place(id, async () => AT)).toMatchObject({ isOther: true });

      await others.get(id);
      expect(others.getState().isSame.get(id)).toBe(true);
      const masks = [...other.engine.getEntitiesWith(other.GltfContainer)].map(
        ([, value]) => value.visibleMeshesCollisionMask,
      );
      expect(masks).toEqual([2, 2]);
    });

    it('should ask to save it first while it is open with changes', async () => {
      await mine.save(id);
      await openOther();
      await others.place(id, async () => AT);
      tabs.dirty.set(id, 'Red Door');
      const message = 'Red Door has changes that are not saved. Save or discard them first';
      await expect(others.save(id)).rejects.toThrow(message);
      await expect(others.get(id)).rejects.toThrow(message);
    });

    it('should ask the same while a level is open that got a copy of it a moment ago', async () => {
      await mine.save(id);
      await openOther();
      await others.place(id, async () => AT);
      tabs.dirty.set('gate', 'Gate');
      await expect(others.get(id)).resolves.toEqual([]);
      tabs.uses.set('gate', [id]);
      await expect(others.get(id)).rejects.toThrow('Gate has changes that are not saved');
    });

    it('should have compared once any comparison is done, also one that started before', async () => {
      await mine.save(id);
      scene.GltfContainer.getMutable(top).visibleMeshesCollisionMask = 2;
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
      const first = mine.compare();
      void mine.compare();
      await first;
      expect(mine.getState().isSame.get(id)).toBe(false);
    });

    it('should stay in the scenes that have it when it is deleted', async () => {
      await mine.save(id);
      await openOther();
      await others.place(id, async () => AT);
      await mine.remove(id);
      expect(
        (await listFiles(shared)).filter(path => path !== '~my-levels/converted.json'),
      ).toEqual([]);
      expect(other.session.getState().levels.has(id)).toBe(true);
    });

    it('should only get another name when another window has changed it or deleted it', async () => {
      await mine.save(id);
      await openOther();
      await change();
      await mine.save(id);
      await others.rename(id, 'Blue Door');
      await mine.load();
      await mine.compare();
      expect(getNames()).toEqual(['Blue Door']);
      expect(mine.getState().isSame.get(id)).toBe(true);

      await mine.remove(id);
      await expect(others.rename(id, 'Green Door')).rejects.toThrow('no longer in My levels');
      expect((await listFiles(shared)).filter(path => path.endsWith('level.json'))).toEqual([]);
    });

    it('should not come back when an old version was still there as it was deleted', async () => {
      await mine.save(id);
      const folder = nameFolder('red-door', id);
      for (const path of await listFiles(shared, `~my-levels/${folder}`)) {
        const old = path.replace(folder, `~old-${Date.now()}-1-${folder}`);
        await shared.writeFile(old, await shared.readFile(path));
      }
      await mine.remove(id);
      await mine.load();
      expect(getNames()).toEqual([]);
    });

    it('should not differ when the editor read more about the inputs of a script', async () => {
      await mine.save(id);
      const setInput = async (input: object) => {
        const script = scene.Script.getMutable(top).value[0];
        const layout = JSON.parse(script.layout!);
        Object.assign(layout.params.speed, input);
        script.layout = JSON.stringify({ ...layout, events: [] });
        const level = scene.session.getState().levels.get(id)!;
        const Script = level.engine.getComponent(scene.Script.componentId) as typeof scene.Script;
        const [[part]] = [...level.engine.getEntitiesWith(Script)];
        Script.createOrReplace(part, structuredClone(scene.Script.get(top)));
        await scene.session.save(level);
        await mine.compare();
      };
      await setInput({ optional: true });
      expect(mine.getState().isSame.get(id)).toBe(true);
      await setInput({ value: 5 });
      expect(mine.getState().isSame.get(id)).toBe(false);
    });

    it('should differ after an edit of a big file that leaves its size as it was', async () => {
      const big = 'a'.repeat(2 * 1024 * 1024);
      await scene.write('assets/models/door.bin', big);
      await mine.save(id);
      expect(mine.getState().isSame.get(id)).toBe(true);
      await scene.write('assets/models/door.bin', `b${big.slice(1)}`);
      await mine.compare();
      expect(mine.getState().isSame.get(id)).toBe(false);
    });

    it('should tell of the files that its code only names', async () => {
      await scene.write('assets/images/map.png', 'map');
      await scene.write(
        'assets/lib/turn.ts',
        `export const turn = (_: unknown) => 'assets/images/map.png'`,
      );
      expect(await mine.save(id)).toMatchObject({ named: ['assets/images/map.png'] });
    });
  });

  it('should remember what was chosen for new levels', async () => {
    await mine.setSavesNewLevels(true);
    const { mine: later } = await openMyLevels(scene);
    expect(later.getState().savesNewLevels).toBe(true);
  });
});
