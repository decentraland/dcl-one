import type { OnChangeFunction } from '@dcl/ecs';
import { Composite, Schemas, Name, Transform } from '@dcl/ecs';
import { feededFileSystem } from '../client/feeded-local-fs';
import { initRpcMethods } from './rpc-methods';
import { createEngineContext } from './utils/engine';
import { dumpEngineToComposite } from './utils/engine-to-composite';
import { getCurrentCompositePath } from './fs-utils';

async function mockedRpcInit() {
  const callbackFunctions: OnChangeFunction[] = [];
  const { fs } = await feededFileSystem();
  const engineContext = createEngineContext({
    onChangeFunction: (entity, operation, component, componentValue) => {
      callbackFunctions.forEach(func => func(entity, operation, component, componentValue));
    },
  });
  const engine = engineContext.engine;

  const addEngineListener = (fn: OnChangeFunction) => {
    callbackFunctions.push(fn);
  };

  return { fs, engine, addEngineListener };
}

describe('Init RPC Methods', () => {
  const originalError = console.error;
  const originalFetch = globalThis.fetch;
  beforeEach(async () => {
    console.error = () => {};
    (globalThis as any).fetch = () => {
      throw new Error('Fetch is mocked inside the tests');
    };
  });
  afterAll(() => {
    console.error = originalError;
    (globalThis as any).fetch = originalFetch;
  });

  it('should return default inspector preferences', async () => {
    const mocked = await mockedRpcInit();
    const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
    expect(await methods.getInspectorPreferences()).toMatchObject({
      freeCameraInvertRotation: false,
      autosaveEnabled: true,
    });
  });

  it('should create a legacy entity node and create the Name component instead', async () => {
    const mocked = await mockedRpcInit();
    const tempContext = createEngineContext();

    const LegacyEntityNode = tempContext.engine.defineComponent('inspector::EntityNode', {
      label: Schemas.String,
      parent: Schemas.Number,
    });
    const entity = tempContext.engine.addEntity();
    LegacyEntityNode.create(entity, { label: 'Boedo', parent: 10 });
    const composite = dumpEngineToComposite(tempContext.engine, 'json');
    const jsonComposite = Composite.toJson(composite);
    const compositeDest = getCurrentCompositePath();
    await mocked.fs.writeFile(compositeDest, Buffer.from(JSON.stringify(jsonComposite), 'utf-8'));
    await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);

    // After migration, the legacy EntityNode component should be removed
    const EntityNodeComponent = mocked.engine.getComponentOrNull('inspector::EntityNode');
    expect(EntityNodeComponent).toBeNull();

    // And the entity should have Name and Transform components instead
    const NameComponent = mocked.engine.getComponent(Name.componentId) as typeof Name;
    const TransformComponent = mocked.engine.getComponent(
      Transform.componentId,
    ) as typeof Transform;

    // Find the migrated entity by its Name component value
    const entitiesWithName = Array.from(mocked.engine.getEntitiesWith(NameComponent));
    const entityWithBoedo = entitiesWithName.find(([_, nameValue]) => nameValue.value === 'Boedo');
    expect(entityWithBoedo).toBeDefined();
    const [migratedEntity] = entityWithBoedo!;
    expect(NameComponent.get(migratedEntity)).toMatchObject({ value: 'Boedo' });
    expect(TransformComponent.get(migratedEntity).parent).toBe(10);
    expect(mocked.engine.getComponentOrNull('inspector::EntityNode')).toBe(null);

    await mocked.engine.update(1);
  });

  describe('getFile', () => {
    async function withModel() {
      const mocked = await mockedRpcInit();
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await mocked.fs.writeFile('assets/model.glb', Buffer.from('0123456789'));
      return methods;
    }

    describe('when no byte range is given', () => {
      it('should return the whole file', async () => {
        const methods = await withModel();

        const { content } = await methods.getFile({ path: 'assets/model.glb' });

        expect(Buffer.from(content).toString()).toBe('0123456789');
      });
    });

    describe('when a byte range is given', () => {
      it('should return only that range', async () => {
        const methods = await withModel();

        const { content } = await methods.getFile({
          path: 'assets/model.glb',
          offset: 4,
          length: 3,
        });

        expect(Buffer.from(content).toString()).toBe('456');
      });

      it('should start at the beginning of the file when no offset is given', async () => {
        const methods = await withModel();

        const { content } = await methods.getFile({ path: 'assets/model.glb', length: 2 });

        expect(Buffer.from(content).toString()).toBe('01');
      });
    });
  });

  describe('importAsset', () => {
    // file undo entries are committed after a short window (undo-redo-provider deferred mode)
    const settle = () => new Promise(resolve => setTimeout(resolve, 150));
    const A = 'assets/Batch/a.glb';
    const B = 'assets/Batch/b.glb';
    const toContent = (value: number) =>
      new Map([
        ['Batch/a.glb', new Uint8Array([value])],
        ['Batch/b.glb', new Uint8Array([value])],
      ]);
    const setup = async () => {
      const { fs, engine, addEngineListener } = await mockedRpcInit();
      const methods = await initRpcMethods(fs, engine, addEngineListener);
      const read = async (path: string) =>
        (await fs.existFile(path)) ? [...(await fs.readFile(path))] : null;
      const importBoth = (value: number) =>
        methods.importAsset({
          content: toContent(value),
          basePath: 'assets',
          assetPackageName: '',
        });
      return { fs, methods, read, importBoth, writeFile: fs.writeFile };
    };

    it('should leave every file as it was, with nothing to undo, when one of them fails', async () => {
      const { fs, methods, read, importBoth, writeFile } = await setup();
      await importBoth(1);
      await settle();
      fs.writeFile = async (path, content) => {
        if (path === B && content[0] === 2) throw new Error('disk full');
        return writeFile(path, content);
      };

      await expect(importBoth(2)).rejects.toThrow('disk full');
      expect([await read(A), await read(B)]).toEqual([[1], [1]]);

      await settle();
      await methods.undo({});
      expect([await read(A), await read(B)]).toEqual([null, null]);
    });

    it('should remove the new files it wrote before one of them failed', async () => {
      const { fs, read, importBoth, writeFile } = await setup();
      fs.writeFile = async (path, content) => {
        if (path === B) throw new Error('disk full');
        return writeFile(path, content);
      };

      await expect(importBoth(1)).rejects.toThrow('disk full');
      expect([await read(A), await read(B)]).toEqual([null, null]);
    });

    it('should leave to undo the file that can not be put back', async () => {
      const { fs, methods, read, importBoth, writeFile } = await setup();
      await importBoth(1);
      await settle();
      fs.writeFile = async (path, content) => {
        if (path === B || content[0] === 1) throw new Error('disk full');
        return writeFile(path, content);
      };
      await expect(importBoth(2)).rejects.toThrow('disk full');
      expect(await read(A)).toEqual([2]);

      fs.writeFile = writeFile;
      await settle();
      await methods.undo({});
      expect([await read(A), await read(B)]).toEqual([[1], [1]]);
    });

    it('should join a slow write to the one just before it into one undo step', async () => {
      const { fs, methods, read, importBoth, writeFile } = await setup();
      await importBoth(1);
      await settle();
      await importBoth(2);
      fs.writeFile = async (path, content) => {
        await settle();
        return writeFile(path, content);
      };
      await importBoth(3);
      fs.writeFile = writeFile;
      await settle();
      await methods.undo({});

      expect([await read(A), await read(B)]).toEqual([[1], [1]]);
    });
  });

  describe('getFiles and getFilesSizes', () => {
    async function importBatch(methods: Awaited<ReturnType<typeof initRpcMethods>>) {
      const content = new Map<string, Uint8Array>([
        ['Batch/a.glb', new Uint8Array([1])],
        ['Batch/sub/b.glb', new Uint8Array([2, 3])],
      ]);
      await methods.importAsset({ content, basePath: 'assets', assetPackageName: '' });
    }

    describe('when every listed file can be read', () => {
      it('should return them all', async () => {
        const mocked = await mockedRpcInit();
        const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
        await importBatch(methods);

        const { files } = await methods.getFiles({ path: 'assets/Batch', ignore: [] });
        expect(files.map(file => file.path).sort()).toEqual([
          'assets/Batch/a.glb',
          'assets/Batch/sub/b.glb',
        ]);
        const sizes = await methods.getFilesSizes({ path: 'assets/Batch', ignore: [] });
        expect(sizes.files.map(file => [file.path, file.size]).sort()).toEqual([
          ['assets/Batch/a.glb', 1],
          ['assets/Batch/sub/b.glb', 2],
        ]);
      });
    });

    // the callers take the list as complete: they copy, remove or scan what it names
    describe('when one of the listed files can not be read', () => {
      async function initWithUnreadable() {
        const mocked = await mockedRpcInit();
        const { readFile, stat } = mocked.fs;
        const unreadable = (path: string) => path.endsWith('Batch/a.glb');
        const refused = () => Promise.reject(new Error('outside the project folder'));
        mocked.fs.readFile = async (path: string) =>
          unreadable(path) ? refused() : readFile(path);
        mocked.fs.stat = async (path: string) => (unreadable(path) ? refused() : stat(path));
        const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
        await importBatch(methods);
        return methods;
      }

      it('should fail to return the contents, not return a shorter list', async () => {
        const methods = await initWithUnreadable();

        await expect(methods.getFiles({ path: 'assets/Batch', ignore: [] })).rejects.toThrow(
          'outside the project folder',
        );
      });

      it('should keep it in the list of sizes, with size 0', async () => {
        const methods = await initWithUnreadable();

        const { files } = await methods.getFilesSizes({ path: 'assets/Batch', ignore: [] });
        expect(files.map(file => [file.path, file.size]).sort()).toEqual([
          ['assets/Batch/a.glb', 0],
          ['assets/Batch/sub/b.glb', 2],
        ]);
      });
    });
  });

  describe('removeAssets', () => {
    // file undo entries are committed after a short window (undo-redo-provider deferred mode)
    const settle = () => new Promise(resolve => setTimeout(resolve, 150));

    async function importBatch(methods: Awaited<ReturnType<typeof initRpcMethods>>) {
      const content = new Map<string, Uint8Array>([
        ['Batch/a.glb', new Uint8Array([1])],
        ['Batch/sub/b.glb', new Uint8Array([2])],
      ]);
      await methods.importAsset({ content, basePath: 'assets', assetPackageName: '' });
    }

    it('should remove the files and undo them in one step', async () => {
      const mocked = await mockedRpcInit();
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();
      expect(await mocked.fs.existFile('assets/Batch/sub/b.glb')).toBe(true);

      await methods.removeAssets({
        paths: ['assets/Batch/a.glb', 'assets/Batch/sub/b.glb', 'assets/Batch/missing.glb'],
      });
      await settle();

      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(false);
      expect(await mocked.fs.existFile('assets/Batch/sub/b.glb')).toBe(false);

      await methods.undo({});
      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(true);
      expect(await mocked.fs.existFile('assets/Batch/sub/b.glb')).toBe(true);
    });

    it('should leave the folders the files were in, even when they end up empty', async () => {
      const mocked = await mockedRpcInit();
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();
      const rmdir = vi.spyOn(mocked.fs, 'rmdir');

      await methods.removeAssets({ paths: ['assets/Batch/a.glb', 'assets/Batch/sub/b.glb'] });

      expect(rmdir).not.toHaveBeenCalled();
    });

    it('should report the files it could not remove and keep the rest undoable', async () => {
      const mocked = await mockedRpcInit();
      const rm = mocked.fs.rm;
      mocked.fs.rm = async (path: string) =>
        path.endsWith('sub/b.glb') ? Promise.reject(new Error('EBUSY')) : rm(path);
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();

      const result = await methods.removeAssets({
        paths: ['assets/Batch/a.glb', 'assets/Batch/sub/b.glb', 'assets/Batch/missing.glb'],
      });
      await settle();

      expect(result).toEqual({
        success: ['assets/Batch/a.glb', 'assets/Batch/missing.glb'],
        failed: ['assets/Batch/sub/b.glb'],
      });
      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(false);
      expect(await mocked.fs.existFile('assets/Batch/sub/b.glb')).toBe(true);

      await methods.undo({});
      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(true);
    });

    it('should report as failed a listed entry that is not a file it can read, and leave it', async () => {
      const mocked = await mockedRpcInit();
      // what the file system of a project answers for a link to a place outside of it
      const linked = 'assets/Batch/linked.glb';
      const { existFile, readdir } = mocked.fs;
      mocked.fs.existFile = async (path: string) => (path === linked ? false : existFile(path));
      mocked.fs.readdir = async (path: string) => [
        ...(await readdir(path)),
        ...(path === 'assets/Batch' ? [{ name: 'linked.glb', isDirectory: false }] : []),
      ];
      const rm = vi.spyOn(mocked.fs, 'rm');
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();

      const result = await methods.removeAssets({
        paths: ['assets/Batch/a.glb', linked, 'assets/Batch/missing.glb'],
      });

      expect(result).toEqual({
        success: ['assets/Batch/a.glb', 'assets/Batch/missing.glb'],
        failed: [linked],
      });
      expect(rm).not.toHaveBeenCalledWith(linked);
    });

    it('should undo and redo an import and the removal of one file as a single step', async () => {
      const mocked = await mockedRpcInit();
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();

      const content = new Map<string, Uint8Array>([['Batch/a.glb', new Uint8Array([9])]]);
      await methods.importAsset({ content, basePath: 'assets', assetPackageName: '' });
      await methods.removeAsset({ path: 'assets/Batch/sub/b.glb' });
      await settle();
      const state = async () => ({
        a: [...(await mocked.fs.readFile('assets/Batch/a.glb'))],
        hasB: await mocked.fs.existFile('assets/Batch/sub/b.glb'),
      });
      const updated = await state();
      expect(updated).toEqual({ a: [9], hasB: false });

      await methods.undo({});
      const undone = await state();
      expect(undone.a).not.toEqual([9]);
      expect(undone.hasB).toBe(true);

      await methods.redo({});
      expect(await state()).toEqual(updated);
    });

    it('should undo a move (import followed by removal) as a single step', async () => {
      const mocked = await mockedRpcInit();
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      await importBatch(methods);
      await settle();

      const moved = new Map<string, Uint8Array>([['Moved/a.glb', new Uint8Array([1])]]);
      await methods.importAsset({ content: moved, basePath: 'assets', assetPackageName: '' });
      await methods.removeAssets({ paths: ['assets/Batch/a.glb'] });
      await settle();

      expect(await mocked.fs.existFile('assets/Moved/a.glb')).toBe(true);
      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(false);

      await methods.undo({});
      expect(await mocked.fs.existFile('assets/Moved/a.glb')).toBe(false);
      expect(await mocked.fs.existFile('assets/Batch/a.glb')).toBe(true);
      expect(await mocked.fs.existFile('assets/Batch/sub/b.glb')).toBe(true);
    });
  });

  describe('createCustomAsset', () => {
    const composite = Buffer.from(JSON.stringify({ version: 1, components: [] }));
    const request = (resources: string[]) => ({ name: 'Tree', composite, resources });

    const customItemWrites = (writeFile: { mock: { calls: [string, ...unknown[]][] } }) =>
      writeFile.mock.calls.map(([path]) => path).filter(path => path.startsWith('custom/'));

    async function setup() {
      const mocked = await mockedRpcInit();
      await mocked.fs.writeFile('assets/models/tree.glb', Buffer.from([1]));
      await mocked.fs.writeFile('assets/models/textures/bark.png', Buffer.from([2]));
      const methods = await initRpcMethods(mocked.fs, mocked.engine, mocked.addEngineListener);
      return { ...mocked, methods };
    }

    describe('when every resource path is relative', () => {
      it('should copy each resource into the item folder and write its data and composite', async () => {
        const { fs, methods } = await setup();

        await methods.createCustomAsset(
          request(['assets/models/tree.glb', 'assets/models/textures/bark.png']),
        );

        expect(await fs.existFile('custom/tree/tree.glb')).toBe(true);
        expect(await fs.existFile('custom/tree/textures/bark.png')).toBe(true);
        expect(await fs.existFile('custom/tree/composite.json')).toBe(true);
        expect(await fs.existFile('custom/tree/data.json')).toBe(true);
      });
    });

    describe('when a resource path is unsafe', () => {
      it.each([
        ['an encoded-backslash traversal, decoded', 'custom/foo/..\\other_item\\tex.png'],
        ['a backslash path', 'assets\\models\\textures\\bark.png'],
        ['an absolute path', '/assets/models/textures/bark.png'],
        ['a drive-letter path', 'C:/assets/models/textures/bark.png'],
        ['a ".." segment', 'assets/models/../../custom/other_item/bark.png'],
      ])('should refuse %s and write nothing', async (_case, unsafePath) => {
        const { fs, methods } = await setup();
        const writeFile = vi.spyOn(fs, 'writeFile');
        const readFile = vi.spyOn(fs, 'readFile');

        await expect(
          methods.createCustomAsset(request(['assets/models/tree.glb', unsafePath])),
        ).rejects.toThrow(`Invalid custom item resource path "${unsafePath}"`);

        expect(readFile).not.toHaveBeenCalledWith('assets/models/tree.glb');
        expect(customItemWrites(writeFile)).toEqual([]);
      });
    });

    describe('when a resource cannot be read', () => {
      it('should write nothing', async () => {
        const { fs, methods } = await setup();
        const writeFile = vi.spyOn(fs, 'writeFile');

        await expect(
          methods.createCustomAsset(
            request(['assets/models/tree.glb', 'assets/models/textures/missing.png']),
          ),
        ).rejects.toThrow();

        expect(customItemWrites(writeFile)).toEqual([]);
      });
    });

    describe('when copying a resource fails', () => {
      it('should remove the files it wrote and leave no item in the library', async () => {
        const { fs, methods } = await setup();
        const writeFile = fs.writeFile;
        fs.writeFile = async (path, content) =>
          path.endsWith('custom/tree/textures/bark.png')
            ? Promise.reject(new Error('ENOSPC'))
            : writeFile(path, content);

        await expect(
          methods.createCustomAsset(
            request(['assets/models/tree.glb', 'assets/models/textures/bark.png']),
          ),
        ).rejects.toThrow('ENOSPC');

        expect(await fs.existFile('custom/tree/tree.glb')).toBe(false);
        expect(await fs.existFile('custom/tree/composite.json')).toBe(false);
        expect(await fs.existFile('custom/tree/data.json')).toBe(false);
        expect((await methods.getCustomAssets({})).assets).toEqual([]);
      });
    });
  });
});
