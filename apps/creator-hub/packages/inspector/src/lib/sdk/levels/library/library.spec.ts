import type { Entity } from '@dcl/ecs';

import { createEngineContext } from '../../../data-layer/host/utils/engine';
import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import { createOperations } from '../../operations';
import { ROOT } from '../../tree';
import { hashBytes } from '../../../utils/hash';
import { buildContents, openContents } from '../document';
import { createSceneReader, prepareIncoming } from './incoming';
import { addDoor, DOOR_FILES, listFiles, nameFolder, openScene } from './library.testing';
import type { TestScene } from './library.testing';
import { getFingerprint, packLevel } from './package';
import { toFile } from '../level';
import { createStore, hasLibrary } from './store';

const AT = { x: 1, y: 0, z: 1 };

function openStore({ fs }: TestScene) {
  if (!hasLibrary(fs)) throw new Error('No library');
  return createStore(fs);
}

async function save(scene: TestScene, id: string) {
  const packed = await packLevel(scene.session.getState().levels, id, createSceneReader(scene.fs));
  await openStore(scene).write(packed, new Map([[id, new Uint8Array([1])]]));
}

async function getSource(scene: TestScene, id: string) {
  const store = openStore(scene);
  const level = (await store.read()).levels.get(id)!;
  return {
    id,
    levels: store.openLevels(level).levels,
    hashes: level.hashes,
    readFile: (path: string) => store.readFile(level, path),
  };
}

const place = async (scene: TestScene, id: string) =>
  scene.session.placeIncoming(
    id,
    async levels => prepareIncoming(await getSource(scene, id), levels, scene.fs),
    AT,
  );

const replace = async (scene: TestScene, id: string) =>
  scene.session.replace(async levels =>
    prepareIncoming(await getSource(scene, id), levels, scene.fs, { isReplacing: true }),
  );

async function getSceneFingerprint(scene: TestScene, id: string) {
  const { levels, files } = await packLevel(
    scene.session.getState().levels,
    id,
    createSceneReader(scene.fs),
  );
  const hashes = new Map<string, string>();
  for (const [path, content] of files) hashes.set(path, await hashBytes(content));
  return getFingerprint(
    levels.map(level => ({ id: level.id, composite: toFile(level).composite })),
    hashes,
  );
}

async function getLibraryFingerprint(scene: TestScene, id: string) {
  const { file, inner, hashes } = (await openStore(scene).read()).levels.get(id)!;
  return getFingerprint([file, ...inner], hashes);
}

describe('levels that all scenes share', () => {
  let shared: Storage;
  let scene: TestScene;
  let id: string;
  let folder: string;

  beforeEach(async () => {
    shared = createInMemoryStorage();
    scene = await openScene(DOOR_FILES, shared);
    const top = await scene.session.create([addDoor(scene)], 'Red Door');
    id = scene.Link.get(top).level;
    folder = nameFolder('red-door', id);
  });

  describe('when one is saved', () => {
    beforeEach(() => save(scene, id));

    it('should bring every file along, also the ones that other files name', async () => {
      expect(await listFiles(shared)).toEqual(
        [
          'files.json',
          'files/lib/turn.ts',
          'files/models/door.bin',
          'files/models/door.gltf',
          'files/scripts/Door.ts',
          'files/sounds/creak.mp3',
          'files/textures/red wood.png',
          'level.json',
          'picture.jpg',
        ].map(name => `~my-levels/${folder}/${name}`),
      );
    });

    it('should not name a folder of the scene it is from', async () => {
      const text = new TextDecoder().decode(
        await shared.readFile(`~my-levels/${folder}/level.json`),
      );
      expect(text).toContain('{assetPath}/models/door.gltf');
      expect(text).not.toContain('assets/');
    });

    it('should be listed with its name and size', async () => {
      const { levels, broken } = await openStore(scene).read();
      expect(broken).toEqual([]);
      expect(levels.get(id)).toMatchObject({ name: 'Red Door', folder, parts: 1 });
    });

    it('should be the same as the one in the scene', async () => {
      expect(await getLibraryFingerprint(scene, id)).toBe(await getSceneFingerprint(scene, id));
    });

    it('should not be the same once a file has other contents', async () => {
      await scene.write('assets/lib/turn.ts', 'export const turn = () => 1');
      expect(await getLibraryFingerprint(scene, id)).not.toBe(await getSceneFingerprint(scene, id));
    });

    it('should take the place of the version from before, with nothing left of it', async () => {
      scene.AudioSource.deleteFrom([...scene.engine.getEntitiesWith(scene.AudioSource)][0][0]);
      await scene.operations.dispatch();
      await scene.session.applyToLevel([...scene.engine.getEntitiesWith(scene.Link)][0][0]);
      await save(scene, id);

      const files = await listFiles(shared);
      expect(files).not.toContain(`~my-levels/${folder}/files/sounds/creak.mp3`);
      expect(files.every(path => path.startsWith(`~my-levels/${folder}/`))).toBe(true);
    });
  });

  describe('when a file that it names is missing', () => {
    it('should not be saved, and say which file', async () => {
      await scene.fs.rm('assets/sounds/creak.mp3');
      await expect(save(scene, id)).rejects.toThrow('assets/sounds/creak.mp3 is missing');
      await expect(listFiles(shared)).resolves.toEqual([]);
    });

    it('should say which import of a script is', async () => {
      await scene.fs.rm('assets/lib/turn.ts');
      await expect(save(scene, id)).rejects.toThrow(
        'assets/scripts/Door.ts imports "../lib/turn", which is missing',
      );
    });

    it('should be saved without a texture that only the model names', async () => {
      await scene.fs.rm('assets/textures/red wood.png');
      await save(scene, id);
      expect((await openStore(scene).read()).levels.has(id)).toBe(true);
    });
  });

  describe('when writing it fails halfway', () => {
    it('should leave the version from before as it was', async () => {
      await save(scene, id);
      const before = await listFiles(shared);
      const write = scene.fs.writeFile;
      let count = 0;
      scene.fs.writeFile = async (path, content) => {
        if (++count > 3) throw new Error('The disk is full');
        return write(path, content);
      };
      await expect(save(scene, id)).rejects.toThrow('The disk is full');

      expect(await listFiles(shared)).toEqual(before);
      expect((await openStore(scene).read()).levels.has(id)).toBe(true);
    });

    it('should still have the old version when the editor closed between two moves', async () => {
      await save(scene, id);
      await shared.move(`~my-levels/${folder}`, `~my-levels/~old-${Date.now()}-1-${folder}`);
      expect((await openStore(scene).read()).levels.get(id)?.name).toBe('Red Door');

      await save(scene, id);
      const files = await listFiles(shared);
      expect(files.every(path => path.startsWith(`~my-levels/${folder}/`))).toBe(true);
    });
  });

  it('should keep an old version that is all there is while it can’t be read', async () => {
    await save(scene, id);
    const long = Date.now() - 2 * 60 * 60 * 1000;
    await shared.move(`~my-levels/${folder}`, `~my-levels/~old-${long}-1-${folder}`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.spyOn(scene.fs, 'readFile').mockRejectedValue(new Error('EBUSY'));
    const { levels, broken } = await openStore(scene).read();
    expect(levels.size).toBe(0);
    expect(broken).toMatchObject([{ name: 'red door' }]);
    read.mockRestore();
    expect((await openStore(scene).read()).levels.has(id)).toBe(true);
    vi.restoreAllMocks();
  });

  describe('when it is placed in a scene that never had it', () => {
    let other: TestScene;

    beforeEach(async () => {
      await save(scene, id);
      other = await openScene({ 'package.json': '{}' }, shared);
    });

    it('should bring its files and place a copy', async () => {
      const top = await place(other, id);

      expect(other.Name.get(top).value).toBe('Red Door');
      expect(other.GltfContainer.get(top).src).toBe(
        'assets/levels/red-door/files/models/door.gltf',
      );
      expect(await other.read('assets/levels/red-door/files/textures/red wood.png')).toBe('wood');
      expect(await other.read('assets/levels/red-door/files/lib/turn.ts')).toBe(
        DOOR_FILES['assets/lib/turn.ts'],
      );
      expect(other.session.getStatus({ top, link: other.Link.get(top) })).toBe('ok');
    });

    it('should be the same as the one in My levels', async () => {
      await place(other, id);
      expect(await getSceneFingerprint(other, id)).toBe(await getLibraryFingerprint(other, id));
    });

    it('should use its files again after it was deleted from the scene', async () => {
      const top = await place(other, id);
      await other.session.remove(id);
      const again = await place(other, id);
      expect(other.GltfContainer.get(again).src).toBe(other.GltfContainer.get(top).src);
    });

    it('should never write over a file with other contents', async () => {
      const path = 'assets/levels/red-door/files/scripts/Door.ts';
      await other.write(path, '// mine');
      const top = await place(other, id);
      expect(await other.read(path)).toBe('// mine');
      expect(other.Script.get(top).value[0].path).toBe(
        'assets/levels/red-door/files-2/scripts/Door.ts',
      );
    });

    it('should be refused when its code needs a package that the scene lacks', async () => {
      await scene.write('assets/lib/turn.ts', `import x from 'left-pad/x'; export const turn = x`);
      await save(scene, id);
      await expect(place(other, id)).rejects.toThrow('the package "left-pad"');
      expect(await listFiles(other.storage, 'assets/levels')).toEqual([]);

      await other.write('package.json', '{"dependencies":{"left-pad":"1"}}');
      await expect(place(other, id)).resolves.toBeDefined();
    });
  });

  describe('when it has another level inside', () => {
    let gate: string;
    let other: TestScene;

    beforeEach(async () => {
      const [[door]] = [...scene.engine.getEntitiesWith(scene.Link)];
      const wall = scene.operations.addChild(ROOT, 'Wall');
      await scene.operations.dispatch();
      const top = await scene.session.create([wall, door], 'Gate');
      gate = scene.Link.get(top).level;
      await save(scene, gate);
      other = await openScene({}, shared);
    });

    it('should bring that one along', async () => {
      const top = await place(other, gate);
      const { levels } = other.session.getState();
      expect([...levels.values()].map(({ name }) => name).sort()).toEqual(['Gate', 'Red Door']);
      expect(levels.get(gate)!.uses).toEqual(new Set([id]));
      expect(other.session.getStatus({ top, link: other.Link.get(top) })).toBe('ok');
      expect(await getSceneFingerprint(other, gate)).toBe(await getLibraryFingerprint(other, gate));
    });

    it('should not be changed by opening the scene again', async () => {
      await place(other, gate);
      const before = await other.read('assets/levels/gate/level.json');
      other.session.dispose();
      await other.session.load();
      expect(await other.read('assets/levels/gate/level.json')).toBe(before);
    });

    it('should use the one that the scene has already', async () => {
      await save(scene, id);
      const door = await place(other, id);
      other.AudioSource.getMutable(
        [...other.engine.getEntitiesWith(other.AudioSource)][0][0],
      ).loop = true;
      await other.operations.dispatch();
      await other.session.applyToLevel(door);
      const { revision } = other.session.getState().levels.get(id)!;

      await place(other, gate);
      expect(other.session.getState().levels.get(id)!.revision).toBe(revision);
      const loops = [...other.engine.getEntitiesWith(other.AudioSource)].map(
        ([, { loop }]) => loop,
      );
      expect(loops).toEqual([true, true]);
    });

    it('should bring a level that it only loads along too', async () => {
      const button = scene.operations.addChild(ROOT, 'Button');
      scene.Actions.create(button, {
        id: 1,
        value: [{ name: 'Go', type: 'load_level', jsonPayload: JSON.stringify({ level: gate }) }],
      });
      await scene.operations.dispatch();
      const top = await scene.session.create([button], 'Button');
      const { level } = scene.Link.get(top);
      await save(scene, level);
      await place(other, level);
      expect(other.session.getState().levels.size).toBe(3);
    });
  });

  describe('when a level has one inside whose script it changed', () => {
    let gate: string;

    const readDoor = (from: TestScene, top: Entity) => {
      const { parts } = from.Link.get(top);
      const door = parts.map(({ entity }) => entity as Entity).find(it => from.Script.has(it))!;
      const { path, layout } = from.Script.get(door).value[0];
      const [{ jsonPayload }] = from.Actions.get(door).value;
      return {
        path,
        speed: JSON.parse(layout!).params.speed.value,
        called: JSON.parse(jsonPayload).scriptPath,
      };
    };

    beforeEach(async () => {
      const [[door]] = [...scene.engine.getEntitiesWith(scene.Link)];
      const wall = scene.operations.addChild(ROOT, 'Wall');
      await scene.operations.dispatch();
      const top = await scene.session.create([wall, door], 'Gate');
      gate = scene.Link.get(top).level;
      const script = scene.Script.getMutable(door).value[0];
      const layout = JSON.parse(script.layout!);
      layout.params.speed.value = 9;
      script.layout = JSON.stringify(layout);
      const payload = { scriptPath: script.path, methodName: 'start', params: {} };
      scene.Actions.create(door, {
        id: 1,
        value: [{ name: 'Go', type: 'call_script_method', jsonPayload: JSON.stringify(payload) }],
      });
      await scene.operations.dispatch();
      await scene.session.applyToLevel(top);
      await save(scene, id);
      await save(scene, gate);
    });

    it('should keep that in a scene that has the one inside already', async () => {
      const other = await openScene({}, shared);
      await place(other, id);
      const top = await place(other, gate);

      const path = 'assets/levels/red-door/files/scripts/Door.ts';
      expect(readDoor(other, top)).toEqual({ path, speed: 9, called: path });
      expect(other.session.getStatus({ top, link: other.Link.get(top) })).toBe('ok');
      expect(await getSceneFingerprint(other, gate)).toBe(await getLibraryFingerprint(other, gate));
    });

    it('should keep that in its own scene, after it was deleted there', async () => {
      await scene.session.remove(gate);
      const path = 'assets/scripts/Door.ts';
      expect(readDoor(scene, await place(scene, gate))).toEqual({ path, speed: 9, called: path });
    });
  });

  describe('when a scene gets the newer version', () => {
    let other: TestScene;

    beforeEach(async () => {
      await save(scene, id);
      other = await openScene({}, shared);
    });

    const changeDoor = async () => {
      await scene.write(
        'assets/scripts/Door.ts',
        DOOR_FILES['assets/scripts/Door.ts'].replace('start() {', 'start() { console.log(1);'),
      );
      await save(scene, id);
    };

    it('should have the new contents in every copy, and keep its own name', async () => {
      const top = await place(other, id);
      await other.session.rename(id, 'My Door');
      await changeDoor();
      await replace(other, id);

      expect(other.session.getState().levels.get(id)!.name).toBe('My Door');
      expect(await other.read(other.Script.get(top).value[0].path)).toContain('console.log(1)');
      expect(await getSceneFingerprint(other, id)).toBe(await getLibraryFingerprint(other, id));
    });

    it('should keep what was changed of a script on a copy, also inside another level', async () => {
      const top = await place(other, id);
      const setSpeed = (speed: number) => {
        const script = other.Script.getMutable(top).value[0];
        const layout = JSON.parse(script.layout!);
        layout.params.speed.value = speed;
        script.layout = JSON.stringify(layout);
      };
      setSpeed(7);
      await other.operations.dispatch();
      const wall = other.operations.addChild(ROOT, 'Wall');
      await other.operations.dispatch();
      const outer = await other.session.create([wall, top], 'Gate');
      setSpeed(9);
      await other.operations.dispatch();
      const before = other.Script.get(top).value[0].path;

      await changeDoor();
      await replace(other, id);

      const script = other.Script.get(top).value[0];
      expect(script.path).not.toBe(before);
      expect(JSON.parse(script.layout!).params.speed.value).toBe(9);
      const gate = other.session.getState().levels.get(other.Link.get(outer).level)!;
      const [, inner] = [
        ...gate.engine.getEntitiesWith(gate.engine.getComponent(other.Script.componentId)),
      ][0];
      expect(
        JSON.parse((inner as never as { value: { layout: string }[] }).value[0].layout).params.speed
          .value,
      ).toBe(7);
      expect(other.session.getStatus({ top: outer, link: other.Link.get(outer) })).toBe('ok');
    });

    describe('and it has scripts with the same name', () => {
      const code = (note = '') =>
        `export class It { constructor(public src: string, public speed: number = 1) {} start() {} } // ${note}`;
      const LAYOUT = JSON.stringify({
        params: { src: { type: 'string', value: '' }, speed: { type: 'number', value: 1 } },
        actions: [],
      });

      /** Saves a level with these scripts, and places it in the other scene. */
      const share = async (scripts: readonly string[], model?: string) => {
        for (const path of scripts) await scene.write(path, code(path));
        const entity = scene.operations.addChild(ROOT, 'Machine');
        if (model) scene.GltfContainer.create(entity, { src: model } as never);
        scene.Script.create(entity, {
          value: scripts.map(path => ({ path, priority: 0, layout: LAYOUT })),
        });
        await scene.operations.dispatch();
        const top = await scene.session.create([entity], 'Machine');
        const machine = scene.Link.get(top).level;
        await save(scene, machine);
        return { top, machine, copy: await place(other, machine) };
      };
      const setSpeed = async (copy: Entity, index: number, speed: number) => {
        const script = other.Script.getMutable(copy).value[index];
        const layout = JSON.parse(script.layout!);
        layout.params.speed.value = speed;
        script.layout = JSON.stringify(layout);
        await other.operations.dispatch();
      };
      const getSpeeds = (copy: Entity) =>
        other.Script.get(copy).value.map(({ layout }) => JSON.parse(layout!).params.speed.value);
      const removeScript = async (top: Entity, index: number) => {
        scene.Script.getMutable(top).value.splice(index, 1);
        await scene.operations.dispatch();
        await scene.session.applyToLevel(top);
      };

      it('should keep what was changed of the one that has new contents', async () => {
        const scripts = ['assets/scripts/door.ts', 'assets/scripts/old/door.ts'];
        const { machine, copy } = await share(scripts);
        await setSpeed(copy, 0, 7);
        await scene.write(scripts[0], code('new'));
        await save(scene, machine);
        await replace(other, machine);
        expect(await other.read(other.Script.get(copy).value[0].path)).toContain('new');
        expect(getSpeeds(copy)).toEqual([7, 1]);
      });

      it.each([
        ['', 'assets/models/door.gltf'],
        [' and its files have another folder in common', undefined],
      ])('should not give what was changed of one that is gone to another%s', async (_, model) => {
        const { top, machine, copy } = await share(
          ['assets/scripts/door/index.ts', 'assets/scripts/lamp/index.ts'],
          model,
        );
        await setSpeed(copy, 1, 7);
        await removeScript(top, 1);
        await save(scene, machine);
        await replace(other, machine);
        expect(getSpeeds(copy)).toEqual([1]);
        expect(other.Link.get(copy).overrides).toEqual([]);
      });

      it('should keep what was changed of one while another is gone', async () => {
        const { top, machine, copy } = await share([
          'assets/scripts/door/index.ts',
          'assets/scripts/lamp/index.ts',
        ]);
        await setSpeed(copy, 0, 7);
        await removeScript(top, 1);
        await save(scene, machine);
        await replace(other, machine);
        expect(getSpeeds(copy)).toEqual([7]);
      });
    });

    it('should only have the undo wait for the scene when that changes too', async () => {
      const top = await place(other, id);
      const importAsset = vi.spyOn(other.dataLayer, 'importAsset');
      await changeDoor();
      await replace(other, id);
      expect(importAsset.mock.lastCall![0].editFollows).toBe(true);

      other.operations.removeEntity(top);
      await other.operations.dispatch();
      await scene.write('assets/scripts/Door.ts', `${DOOR_FILES['assets/scripts/Door.ts']}\n// 3`);
      await save(scene, id);
      await replace(other, id);
      expect(importAsset.mock.lastCall![0].editFollows).toBe(false);
    });

    it('should not take a part that both scenes added for the same one', async () => {
      const addPart = async (to: TestScene, name: string) => {
        const level = to.session.getState().levels.get(id)!;
        const { engine } = createEngineContext();
        const contents = openContents(engine, level, []);
        createOperations(engine).addChild(contents.top, name);
        await to.session.save(buildContents(engine, contents, level).level);
      };
      const findPart = (name: string) =>
        [...other.engine.getEntitiesWith(other.Name)].find(([, { value }]) => value === name)?.[0];

      await place(other, id);
      await addPart(other, 'Lamp');
      other.Transform.getMutable(findPart('Lamp')!).position.y = 50;
      await other.operations.dispatch();
      await addPart(scene, 'Knob');
      await save(scene, id);
      await replace(other, id);

      expect(findPart('Lamp')).toBeUndefined();
      expect(other.Transform.get(findPart('Knob')!).position.y).toBe(0);
    });

    it('should use the files of the scene that are the same, and leave the others', async () => {
      const [[top]] = [...scene.engine.getEntitiesWith(scene.Link)];
      await scene.write('assets/scripts/Door.ts', `${DOOR_FILES['assets/scripts/Door.ts']}\n// 2`);
      await save(scene, id);
      await scene.write('assets/scripts/Door.ts', DOOR_FILES['assets/scripts/Door.ts']);
      await replace(scene, id);

      expect(scene.GltfContainer.get(top).src).toBe('assets/models/door.gltf');
      expect(scene.Script.get(top).value[0].path).toBe(
        'assets/levels/red-door/files/scripts/Door.ts',
      );
      expect(await scene.read('assets/scripts/Door.ts')).toBe(DOOR_FILES['assets/scripts/Door.ts']);
    });
  });

  describe('when it gets another name', () => {
    it('should have it in its file, and be the same as before', async () => {
      await save(scene, id);
      const store = openStore(scene);
      const before = await getLibraryFingerprint(scene, id);
      await store.rename(id, 'Blue Door');
      expect((await store.read()).levels.get(id)!.name).toBe('Blue Door');
      expect(await getLibraryFingerprint(scene, id)).toBe(before);
    });
  });
});
