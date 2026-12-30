import type { Entity } from '@dcl/ecs';

import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import { isOutside } from '../../../utils/path-utils';
import { ROOT } from '../../tree';
import {
  addDoor,
  addItem,
  AT,
  DOOR_FILES,
  LAMP,
  LAMP_FILES,
  listFiles,
  lock,
  nameFolder,
  openMyLevels,
  openScene,
  writeShared,
} from './library.testing';
import type { TestScene } from './library.testing';
import type { MyLevels } from './my-levels';

type State = 'locked' | 'missing' | 'damaged';

const LOCKED = 'can’t be read right now. Try again, or delete it there';
const DAMAGED = 'is damaged. Save it again from a scene that has it, or delete it there';
const RECORDS = '~my-levels/converted.json';
const READ_ONLY = 'What became of your custom items can’t be read. Try again';

describe('when something of My levels can’t be used', () => {
  let shared: Storage;
  let scene: TestScene;
  let mine: MyLevels;
  /** Has the level `door` inside. */
  let gate: string;
  let door: string;
  let box: string;
  let unlock: () => void;

  const getFolder = () => `~my-levels/${nameFolder('gate', gate)}`;
  const getNames = ({ getState }: MyLevels) =>
    [...getState().levels.values()].map(({ name }) => name).sort();
  const countLevels = async () =>
    (await listFiles(shared)).filter(path => /^~my-levels\/[^/]+\/level\.json$/.test(path)).length;

  /** As the editor has them when a scene opens. */
  const reopen = async () => {
    mine.dispose();
    ({ mine } = await openMyLevels(scene));
  };

  const damage = async (path: string, state: State) => {
    expect(await shared.exists(path)).toBe(true);
    if (state === 'locked') unlock = lock(scene.fs, 'readFile', other => other === path);
    else if (state === 'damaged') await writeShared(shared, path, '{"format":1');
    else await shared.delete(path);
  };

  beforeEach(async () => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => `blob:${crypto.randomUUID()}`,
      revokeObjectURL: () => {},
    });
    for (const method of ['error', 'warn'] as const) {
      vi.spyOn(console, method).mockImplementation(() => {});
    }
    unlock = () => {};
    shared = createInMemoryStorage();
    scene = await openScene(DOOR_FILES, shared);
    ({ mine } = await openMyLevels(scene));

    const inner = await scene.session.create([addDoor(scene)], 'Door');
    door = scene.Link.get(inner).level;
    const wall = scene.operations.addChild(ROOT, 'Wall');
    await scene.operations.dispatch();
    gate = scene.Link.get(await scene.session.create([wall, inner], 'Gate')).level;
    const side = scene.operations.addChild(ROOT, 'Side');
    await scene.operations.dispatch();
    box = scene.Link.get(await scene.session.create([side], 'Box')).level;
    for (const id of [gate, box]) {
      await scene.fs.writeFile(`.editor/levels/${id}.jpg`, Buffer.from([1]));
    }
    await scene.fs.writeFile(`.editor/levels/${door}.jpg`, Buffer.from([1]));
    await mine.save(gate);
    await mine.save(box);
  });

  afterEach(() => {
    mine.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const FILES = {
    'level.json': () => `${getFolder()}/level.json`,
    'the level.json of the one inside': () => `${getFolder()}/levels/${door}/level.json`,
    'files.json': () => `${getFolder()}/files.json`,
  };
  type File = keyof typeof FILES;

  const UNUSABLE: [File, State, string][] = [
    ['level.json', 'locked', LOCKED],
    ['level.json', 'missing', DAMAGED],
    ['level.json', 'damaged', DAMAGED],
    ['the level.json of the one inside', 'locked', LOCKED],
    ['the level.json of the one inside', 'missing', DAMAGED],
    ['the level.json of the one inside', 'damaged', DAMAGED],
    ['files.json', 'locked', LOCKED],
  ];

  describe.each([true, false])('and it could be read before: %s', wasRead => {
    const breakIt = async (file: File, state: State) => {
      if (!wasRead) await reopen();
      // A session that starts now has never seen the level.
      if (!wasRead) mine.dispose();
      await damage(FILES[file](), state);
      if (wasRead) await mine.load();
      else ({ mine } = await openMyLevels(scene));
    };

    describe.each(UNUSABLE)('%s, %s', (file, state, message) => {
      beforeEach(() => breakIt(file, state));

      it('should have a card that says so, and hold up nothing else', async () => {
        expect(getNames(mine)).toEqual(['Box']);
        const { broken } = mine.getState();
        expect(broken).toHaveLength(1);
        expect(broken[0].name.toLowerCase()).toBe('gate');
        expect(mine.getState().pictures.has(broken[0].key)).toBe(true);

        await addItem(shared, 'lamp', LAMP, { files: LAMP_FILES });
        await mine.convertItems();
        expect(getNames(mine)).toEqual(['Box', 'lamp']);
        expect(await mine.save(box)).toMatchObject({ isUpdate: true });
        await mine.place(box, async () => AT);
        await mine.get(box);
        await mine.rename(box, 'Crate');
        await mine.remove('lamp');
        const top = await scene.session.create(
          [scene.operations.addChild(ROOT, 'New')] as Entity[],
          'New',
        );
        await mine.save(scene.Link.get(top).level);
        expect(getNames(mine)).toEqual(['Crate', 'New']);
      });

      it('should not be placed or renamed, and say why', async () => {
        await expect(mine.place(gate, async () => AT)).rejects.toThrow(message);
        await expect(mine.get(gate)).rejects.toThrow(message);
        await expect(mine.rename(gate, 'Arch')).rejects.toThrow(message);
      });

      it('should be deleted from its card', async () => {
        await mine.remove(mine.getState().broken[0].key);
        unlock();
        expect(mine.getState().broken).toEqual([]);
        await reopen();
        expect(getNames(mine)).toEqual(['Box']);
        expect(mine.getState().broken).toEqual([]);
      });

      it('should never become two when it is saved', async () => {
        if (state === 'locked') {
          const before = await listFiles(shared);
          await expect(mine.save(gate)).rejects.toThrow(message);
          expect(await listFiles(shared)).toEqual(before);
          const [{ key }] = mine.getState().broken;
          expect(await mine.retry(key)).toBe(false);
          unlock();
          expect(await mine.retry(key)).toBe(true);
          expect(mine.getState().pictures.has(key)).toBe(false);
        }
        expect(await mine.save(gate)).toMatchObject({ isUpdate: true });
        expect(mine.getState().broken).toEqual([]);
        expect(await countLevels()).toBe(2);
        await reopen();
        expect(getNames(mine)).toEqual(['Box', 'Gate']);
        expect(mine.getState().broken).toEqual([]);
        await mine.compare();
        expect(mine.getState().isSame.get(gate)).toBe(true);
      });
    });

    it.each<State>(['missing', 'damaged'])(
      'should be as before without its files.json: %s',
      async state => {
        await breakIt('files.json', state);
        expect(getNames(mine)).toEqual(['Box', 'Gate']);
        await mine.compare();
        expect(mine.getState().isSame.get(gate)).toBe(true);
        const other = await openScene({}, shared);
        const { mine: others } = await openMyLevels(other);
        expect(await others.place(gate, async () => AT)).toMatchObject({
          isNew: true,
          missing: [],
        });
        await mine.rename(gate, 'Arch');
        await mine.save(gate);
        expect(await shared.exists(`~my-levels/${nameFolder('arch', gate)}/files.json`)).toBe(true);
        await mine.remove(gate);
        expect(getNames(mine)).toEqual(['Box']);
      },
    );
  });

  it.each(['files.json', 'level.json'] as const)(
    'should lose no file when it is saved to repair it: %s',
    async file => {
      const texture = 'assets/textures/red wood.png';
      await damage(FILES[file](), 'damaged');
      await scene.fs.rm(texture);
      const before = await listFiles(shared);
      await expect(mine.save(gate)).rejects.toThrow(`${texture} is missing`);
      expect(await listFiles(shared)).toEqual(before);
      await scene.write(texture, 'wood');
      expect(await mine.save(gate)).toMatchObject({ missing: [] });
    },
  );

  it('should say which file it has lost, and take that from a scene again', async () => {
    const texture = `${getFolder()}/files/textures/red wood.png`;
    await shared.delete(texture);
    const other = await openScene({}, shared);
    const { mine: others } = await openMyLevels(other);
    await expect(others.place(gate, async () => AT)).rejects.toThrow(
      '“Gate” in My levels has lost its red wood.png. Save it again from a scene that has it',
    );
    await mine.save(gate);
    expect(await shared.exists(texture)).toBe(true);

    // Nothing gets worse by a scene that lacks it too.
    await shared.delete(texture);
    await scene.fs.rm('assets/textures/red wood.png');
    expect(await mine.save(gate)).toMatchObject({ missing: ['assets/textures/red wood.png'] });
    expect(await others.place(gate, async () => AT)).toMatchObject({
      missing: ['textures/red wood.png'],
    });
  });

  it('should not replace one that a newer editor made', async () => {
    await writeShared(shared, FILES['level.json'](), { format: 99 });
    await mine.load();
    expect(mine.getState().broken).toMatchObject([
      { name: 'Gate', reason: 'It was made with a newer Creator Hub' },
    ]);
    const before = await listFiles(shared);
    await expect(mine.save(gate)).rejects.toThrow('was made with a newer Creator Hub');
    expect(await listFiles(shared)).toEqual(before);
  });

  it('should show a folder that was copied by hand, and only delete that one', async () => {
    for (const path of await listFiles(shared, getFolder())) {
      await shared.writeFile(
        path.replace(getFolder(), '~my-levels/a copy'),
        await shared.readFile(path),
      );
    }
    await reopen();
    expect(getNames(mine)).toEqual(['Box', 'Gate']);
    const [copy] = mine.getState().broken;
    expect(copy).toMatchObject({ folder: 'a copy', name: 'Gate' });
    await mine.remove(copy.key);
    await reopen();
    expect(getNames(mine)).toEqual(['Box', 'Gate']);
    expect(mine.getState().broken).toEqual([]);
  });

  it('should keep the version from before while the new one can’t be used', async () => {
    const old = `~my-levels/~old-${Date.now() - 2 * 60 * 60 * 1000}-1-${nameFolder('gate', gate)}`;
    for (const path of await listFiles(shared, getFolder())) {
      await shared.writeFile(path.replace(getFolder(), old), await shared.readFile(path));
    }
    await damage(FILES['level.json'](), 'damaged');
    await mine.load();
    expect(getNames(mine)).toEqual(['Box']);
    expect(await shared.exists(old)).toBe(true);
    await mine.remove(mine.getState().broken[0].key);
    expect(getNames(mine)).toEqual(['Box', 'Gate']);
  });

  describe('and that is the record of the custom items', () => {
    beforeEach(async () => {
      for (const id of ['lamp', 'gone']) await addItem(shared, id, LAMP, { files: LAMP_FILES });
      await mine.convertItems();
      await mine.remove('gone');
    });

    it.each<State>(['locked', 'missing', 'damaged'])(
      'should hold up no level that was no item: %s',
      async state => {
        await damage(RECORDS, state);
        await reopen();
        expect(getNames(mine)).toEqual(['Box', 'Gate', 'lamp']);
        await mine.save(gate);
        await mine.place('lamp', async () => AT);
        await mine.rename('lamp', 'Lantern');
        await mine.remove(box);
        expect(getNames(mine)).toEqual(['Gate', 'Lantern']);
      },
    );

    it('should convert and delete no item while it can’t be read', async () => {
      const before = new TextDecoder().decode(await shared.readFile(RECORDS));
      await damage(RECORDS, 'locked');
      await reopen();
      await expect(mine.convertItems()).rejects.toThrow(READ_ONLY);
      await expect(mine.remove('lamp')).rejects.toThrow(READ_ONLY);
      expect(getNames(mine)).toEqual(['Box', 'Gate', 'lamp']);
      unlock();
      expect(new TextDecoder().decode(await shared.readFile(RECORDS))).toBe(before);
      await mine.convertItems();
      await mine.remove('lamp');
      await mine.convertItems();
      expect(getNames(mine)).toEqual(['Box', 'Gate']);
    });

    it.each<[string, unknown]>([
      ['gone', null],
      ['cut off', '{"items":'],
      ['something else', '{"items":[1],"notes":null}'],
      ['nothing', 'null'],
    ])('should have each item once after it is %s', async (_, content) => {
      if (content === null) await shared.delete(RECORDS);
      else await writeShared(shared, RECORDS, content);
      await reopen();
      await mine.convertItems();
      expect(getNames(mine)).toEqual(['Box', 'Gate', 'gone', 'lamp']);
      expect(mine.getState()).toMatchObject({ failed: [], broken: [] });
      expect(await countLevels()).toBe(4);
    });

    it.each<State>(['locked', 'damaged'])(
      'should not convert an item again whose level can’t be used: %s',
      async state => {
        await shared.delete(RECORDS);
        await damage(`~my-levels/${nameFolder('lamp', 'lamp')}/level.json`, state);
        await reopen();
        await mine.convertItems();
        expect(mine.getState().failed).toEqual([]);
        expect(mine.getState().broken).toHaveLength(1);
        await mine.remove(mine.getState().broken[0].key);
        unlock();
        await reopen();
        await mine.convertItems();
        expect(getNames(mine)).toEqual(['Box', 'Gate', 'gone']);
      },
    );
  });

  describe('and a model names a file that is not there', () => {
    const model = (uri: string, tag = '') =>
      JSON.stringify({ asset: { version: '2.0', generator: tag }, images: [{ uri }] });
    let top: Entity;
    let id: string;

    const addModel = (src: string) => {
      const entity = scene.operations.addChild(ROOT, 'Model');
      scene.GltfContainer.create(entity, { src } as never);
      return entity;
    };
    const create = async (...paths: string[]) => {
      const group = paths.map(addModel);
      await scene.operations.dispatch();
      top = await scene.session.create(group, 'Room');
      id = scene.Link.get(top).level;
    };
    const swap = async (from: string, to: string) => {
      const [[entity]] = [...scene.engine.getEntitiesWith(scene.GltfContainer)].filter(
        ([, { src }]) => src === from,
      );
      scene.GltfContainer.getMutable(entity).src = to;
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
    };
    const CHAIR = 'assets/chair/chair.gltf';
    const CRATE = 'assets/crate/crate.gltf';
    const TABLE = 'assets/table/table.gltf';

    beforeEach(async () => {
      await scene.write(CHAIR, model('texture.png', 'chair'));
      await scene.write(CRATE, model('texture.png', 'crate'));
      await scene.write('assets/crate/texture.png', 'crate');
      await scene.write(TABLE, model('data:image/png;base64,AA==', 'table'));
    });

    it('should be the same as it was saved when that is outside of the scene', async () => {
      const { existFile } = scene.fs;
      // As the Creator Hub answers.
      scene.fs.existFile = async path => {
        if (isOutside(path)) throw new Error('Path is outside its allowed directory');
        return existFile(path);
      };
      await scene.write('assets/lamp.ts', `export const file = 'assets/../../wood.png'`);
      const path = 'assets/lamp.gltf';
      await scene.write(path, model('../../textures/wood.png'));
      await create(path, TABLE);
      scene.Script.create(top, { value: [{ path: 'assets/lamp.ts', priority: 0 }] });
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
      expect(await mine.save(id)).toMatchObject({ missing: ['../textures/wood.png'] });
      for (let count = 0; count < 3; count++) {
        await mine.compare();
        expect(mine.getState().isSame.get(id)).toBe(true);
      }
    });

    it('should not take the file of another model for it', async () => {
      await create(CHAIR, CRATE);
      expect(await mine.save(id)).toMatchObject({ missing: ['assets/chair/texture.png'] });
      await swap(CRATE, TABLE);
      expect(await mine.save(id)).toMatchObject({
        isUpdate: true,
        missing: ['assets/chair/texture.png'],
      });
    });

    it('should refuse when that model had it, also after it was moved', async () => {
      await create(CHAIR, CRATE);
      await mine.save(id);
      await scene.fs.rm('assets/crate/texture.png');
      await expect(mine.save(id)).rejects.toThrow('assets/crate/texture.png is missing');
      await scene.write('assets/other/box.gltf', model('texture.png', 'crate'));
      await swap(CRATE, 'assets/other/box.gltf');
      await scene.write('assets/other/texture.png', 'crate');
      await mine.save(id);
      await scene.fs.rm('assets/other/texture.png');
      await expect(mine.save(id)).rejects.toThrow('assets/other/texture.png is missing');
    });
  });
});
