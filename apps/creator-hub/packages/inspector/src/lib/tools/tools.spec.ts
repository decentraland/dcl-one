import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { vi } from 'vitest';

import { createComponents, createEditorComponents } from '../sdk/components';
import { addChild } from '../sdk/operations/add-child';
import { removeEntity } from '../sdk/operations/remove-entity';
import type { ToolManifest } from './manifest';
import {
  EDITOR_TOOL_API_VERSION,
  isFileAllowed,
  isFileReadable,
  normalizeScenePath,
  validateManifest,
  ToolPermissionError,
} from './manifest';
import { createToolContext } from './context';
import type { ToolDataLayer } from './context';
import {
  clearEditorToolsForTests,
  getEditorTools,
  getEnabledEditorTools,
  registerEditorTool,
} from './registry';
import type { EditorTool } from './types';

const manifest: ToolManifest = {
  id: 'dcl.test-tool',
  name: 'Test tool',
  version: '1.0.0',
  apiVersion: EDITOR_TOOL_API_VERSION,
  permissions: {
    files: ['assets/test/**'],
    components: ['core::Transform', 'core::GltfContainer', 'inspector::Lock'],
  },
};

describe('manifest', () => {
  it('matches files inside the granted folders only', () => {
    expect(isFileAllowed(manifest, 'assets/test/a.bin')).toBe(true);
    expect(isFileAllowed(manifest, 'assets/test/deep/b.glb')).toBe(true);
    expect(isFileAllowed(manifest, './assets/test/c.json')).toBe(true);
    expect(isFileAllowed(manifest, 'assets/other/a.bin')).toBe(false);
    expect(isFileAllowed(manifest, 'assets/test/../../src/index.ts')).toBe(false);
    expect(isFileAllowed(manifest, '/etc/passwd')).toBe(false);
  });

  it('lets a tool read, but not write, the files granted for reading', () => {
    const reader = {
      ...manifest,
      permissions: { ...manifest.permissions, readFiles: ['assets/**/*.png'] },
    };
    expect(isFileReadable(reader, 'assets/images/a.png')).toBe(true);
    expect(isFileReadable(reader, 'assets/test/a.bin')).toBe(true);
    expect(isFileReadable(reader, 'assets/images/a.jpg')).toBe(false);
    expect(isFileAllowed(reader, 'assets/images/a.png')).toBe(false);
    expect(
      validateManifest({ ...reader, permissions: { ...reader.permissions, readFiles: ['**'] } }),
    ).toHaveLength(1);
  });

  it('normalises paths and refuses ones that leave the scene', () => {
    expect(normalizeScenePath('a//b/./c')).toBe('a/b/c');
    expect(normalizeScenePath('a\\b')).toBe('a/b');
    expect(normalizeScenePath('../a')).toBeNull();
    expect(normalizeScenePath('C:/a')).toBeNull();
  });

  it('flags bad ids, other API versions and patterns granting the whole scene', () => {
    expect(validateManifest(manifest)).toEqual([]);
    expect(validateManifest({ ...manifest, id: 'Terrain' })).toHaveLength(1);
    expect(validateManifest({ ...manifest, apiVersion: 99 })).toHaveLength(1);
    expect(
      validateManifest({ ...manifest, permissions: { ...manifest.permissions, files: ['**'] } }),
    ).toHaveLength(1);
  });
});

describe('registry', () => {
  afterEach(() => clearEditorToolsForTests());

  const tool = { manifest } as EditorTool;

  it('registers a tool once and refuses a different one under the same id', () => {
    registerEditorTool(tool);
    registerEditorTool(tool);
    expect(getEditorTools()).toEqual([tool]);
    expect(() => registerEditorTool({ ...tool })).toThrow('already registered');
  });

  it('refuses a tool whose manifest has problems', () => {
    expect(() =>
      registerEditorTool({ manifest: { ...manifest, apiVersion: 2 } } as EditorTool),
    ).toThrow('apiVersion');
  });

  it('lists an experimental tool only once it is turned on', () => {
    const trial = { manifest: { ...manifest, id: 'dcl.trial' }, experimental: true } as EditorTool;
    registerEditorTool(tool);
    registerEditorTool(trial);
    expect(getEnabledEditorTools([])).toEqual([tool]);
    expect(getEnabledEditorTools(['dcl.trial'])).toEqual([tool, trial]);
  });
});

describe('createToolContext', () => {
  let engine: IEngine;
  let dataLayer: { [K in keyof ToolDataLayer]: ReturnType<typeof vi.fn> };
  let dispatch: ReturnType<typeof vi.fn>;
  let core: ReturnType<typeof createComponents>;
  let editor: ReturnType<typeof createEditorComponents>;

  const build = () =>
    createToolContext({
      manifest,
      engine,
      operations: {
        addChild: addChild(engine),
        removeEntity: removeEntity(engine),
        dispatch,
      } as any,
      dataLayer: dataLayer as unknown as ToolDataLayer,
      surface: null,
    });

  beforeEach(() => {
    engine = Engine();
    core = createComponents(engine);
    editor = createEditorComponents(engine);
    editor.Scene.create(engine.RootEntity, {
      layout: { base: { x: 1, y: 2 }, parcels: [{ x: 1, y: 2 }] },
    } as any);
    dispatch = vi.fn(async () => {
      await engine.update(1);
    });
    dataLayer = {
      getFile: vi.fn(async ({ path }) => {
        if (path === 'assets/test/a.bin') return { content: new Uint8Array([1, 2]) };
        throw new Error('ENOENT');
      }),
      getFilesSizes: vi.fn(async () => ({
        files: [
          { path: 'assets/test/a.bin' },
          { path: 'assets/test/b/c.glb' },
          { path: 'assets/testing.txt' },
        ],
      })),
      importAsset: vi.fn(async () => ({})),
      removeFiles: vi.fn(async () => ({})),
      discardFiles: vi.fn(async () => ({})),
      removeTracked: vi.fn(async () => true),
      saveFile: vi.fn(async () => ({})),
    };
  });

  describe('when a tool writes files outside the undo history', () => {
    it('should save them without an undo step', async () => {
      const ctx = build();
      await ctx.files.writeUntracked({ 'assets/test/p.glb': new Uint8Array([7]) });
      expect(dataLayer.saveFile).toHaveBeenCalledWith({
        path: 'assets/test/p.glb',
        content: new Uint8Array([7]),
      });
      expect(dataLayer.importAsset).not.toHaveBeenCalled();
    });

    it('should refuse a path outside the manifest', async () => {
      const ctx = build();
      await expect(
        ctx.files.writeUntracked({ 'assets/other/p.glb': new Uint8Array([7]) }),
      ).rejects.toThrow();
      expect(dataLayer.saveFile).not.toHaveBeenCalled();
    });

    it('should delete its own files on every host and leave others to the housekeeping delete', async () => {
      const ctx = build();
      await ctx.files.writeUntracked({ 'assets/test/p.glb': new Uint8Array([7]) });
      await ctx.files.removeUntracked(['assets/test/p.glb', 'assets/test/old.glb']);
      expect(dataLayer.discardFiles).toHaveBeenCalledWith({ filePaths: ['assets/test/p.glb'] });
      expect(dataLayer.removeFiles).toHaveBeenCalledWith({ filePaths: ['assets/test/old.glb'] });
    });

    it('should not discard a file a commit has since put in the undo history', async () => {
      const ctx = build();
      await ctx.files.writeUntracked({ 'assets/test/p.glb': new Uint8Array([7]) });
      await ctx.commit({ files: { 'assets/test/p.glb': new Uint8Array([7]) } });
      await ctx.files.removeUntracked(['assets/test/p.glb']);
      expect(dataLayer.discardFiles).not.toHaveBeenCalled();
      expect(dataLayer.removeFiles).toHaveBeenCalledWith({ filePaths: ['assets/test/p.glb'] });
    });
  });

  it('reads the layout and files, null for a missing file', async () => {
    const ctx = build();
    expect(await ctx.scene.layout()).toEqual({ base: { x: 1, y: 2 }, parcels: [{ x: 1, y: 2 }] });
    expect(await ctx.files.read('assets/test/a.bin')).toEqual(new Uint8Array([1, 2]));
    expect(await ctx.files.read('assets/test/missing.bin')).toBeNull();
    expect(await ctx.files.list('assets/test')).toEqual([
      'assets/test/a.bin',
      'assets/test/b/c.glb',
    ]);
  });

  describe('when a tool may read further files', () => {
    const reader: ToolManifest = {
      ...manifest,
      permissions: { ...manifest.permissions, readFiles: ['assets/**/*.png'] },
    };
    const buildReader = () =>
      createToolContext({
        manifest: reader,
        engine,
        operations: {
          addChild: addChild(engine),
          removeEntity: removeEntity(engine),
          dispatch,
        } as any,
        dataLayer: dataLayer as unknown as ToolDataLayer,
        surface: null,
      });

    beforeEach(() => {
      dataLayer.getFile.mockImplementation(async ({ path }: { path: string }) => {
        if (path === 'assets/images/a.png') return { content: new Uint8Array([9]) };
        throw new Error('ENOENT');
      });
      dataLayer.getFilesSizes.mockImplementation(async () => ({
        files: [
          { path: 'assets/images/a.png' },
          { path: 'assets/images/secret.json' },
          { path: 'assets/test/a.bin' },
        ],
      }));
    });

    it('should read them', async () => {
      expect(await buildReader().files.read('assets/images/a.png')).toEqual(new Uint8Array([9]));
    });

    it('should list only what it may read', async () => {
      expect(await buildReader().files.list('assets')).toEqual([
        'assets/images/a.png',
        'assets/test/a.bin',
      ]);
    });

    it('should not write them', async () => {
      const ctx = buildReader();
      await expect(
        ctx.commit({ files: { 'assets/images/a.png': new Uint8Array([1]) } }),
      ).rejects.toThrow(ToolPermissionError);
      await expect(
        ctx.files.writeUntracked({ 'assets/images/a.png': new Uint8Array([1]) }),
      ).rejects.toThrow(ToolPermissionError);
    });
  });

  it('reads and writes the scene metadata in the version the host keeps', async () => {
    // Drop the latest version's data so the host's older version is the active one.
    const latest = engine.getComponent(editor.Scene.componentName) as any;
    latest.deleteFrom(engine.RootEntity);
    const v4 = engine.getComponent('inspector::SceneMetadata-v4') as any;
    v4.createOrReplace(engine.RootEntity, {
      name: 's',
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      spawnPoints: [],
    });
    const ctx = createToolContext({
      manifest: {
        ...manifest,
        permissions: { ...manifest.permissions, components: ['inspector::SceneMetadata'] },
      },
      engine,
      operations: { dispatch } as any,
      dataLayer: dataLayer as unknown as ToolDataLayer,
      surface: null,
    });
    const [{ entity: root, value: scene }] = await ctx.scene.query('inspector::SceneMetadata');
    await ctx.commit({
      ecs: [
        {
          op: 'put',
          entity: root,
          component: 'inspector::SceneMetadata',
          value: { ...(scene as object), name: 'renamed' },
        },
      ],
    });
    expect(v4.get(engine.RootEntity).name).toBe('renamed');
  });

  it('refuses files and components outside the manifest', async () => {
    const ctx = build();
    await expect(ctx.files.read('src/index.ts')).rejects.toThrow('may not access the file');
    await expect(ctx.scene.query('core::AudioSource')).rejects.toThrow(
      'may not access the component',
    );
    await expect(ctx.commit({ files: { 'main.crdt': new Uint8Array() } })).rejects.toThrow(
      'may not access',
    );
    expect(dataLayer.importAsset).not.toHaveBeenCalled();
  });

  it('commits files in one import and ECS edits in one dispatch, resolving refs', async () => {
    const ctx = build();
    await ctx.commit({
      files: { 'assets/test/a.bin': new Uint8Array([9]), 'assets/test/b.glb': new Uint8Array([8]) },
      ecs: [
        {
          op: 'createEntity',
          ref: 'root',
          name: 'Root',
          components: { 'inspector::Lock': { value: true } },
        },
        {
          op: 'createEntity',
          ref: 'child',
          name: 'Child',
          parent: { ref: 'root' },
          components: {
            'core::Transform': {
              position: { x: 4, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
            'core::GltfContainer': { src: 'assets/test/b.glb' },
          },
        },
      ],
    });
    expect(dataLayer.importAsset).toHaveBeenCalledTimes(1);
    const [{ content }] = dataLayer.importAsset.mock.calls[0];
    expect([...content.keys()]).toEqual(['assets/test/a.bin', 'assets/test/b.glb']);
    expect(dispatch).toHaveBeenCalledTimes(1);

    const [[child, gltf]] = Array.from(engine.getEntitiesWith(core.GltfContainer));
    expect(gltf.src).toBe('assets/test/b.glb');
    const root = core.Transform.get(child).parent as Entity;
    expect(core.Name.get(root).value).toBe('Root');
    expect(core.Transform.get(child).position.x).toBe(4);
    expect(editor.Lock.get(root).value).toBe(true);
  });

  describe('when a commit stops using model files', () => {
    const model = (src: string) => ({ 'core::GltfContainer': { src } });

    beforeEach(() => {
      const other = addChild(engine)(engine.RootEntity, 'Other');
      core.GltfContainer.create(other, { src: 'assets/other/shared.glb' });
    });

    it('should delete the tool files nothing uses any more inside the same undo step', async () => {
      const ctx = build();
      await ctx.commit({
        ecs: [
          { op: 'createEntity', ref: 'a', name: 'A', components: model('assets/test/a.glb') },
          { op: 'createEntity', ref: 'b', name: 'B', components: model('assets/test/b.glb') },
          { op: 'createEntity', ref: 'c', name: 'C', components: model('assets/test/b.glb') },
        ],
      });
      const [a, b] = Array.from(engine.getEntitiesWith(core.GltfContainer))
        .filter(([, v]) => v.src.startsWith('assets/test/'))
        .map(([e]) => e);
      dispatch.mockClear();
      dispatch.mockImplementation(async () => {
        // The deletion lands before the CRDT changes, inside the host's merge window.
        expect(dataLayer.removeTracked).toHaveBeenCalled();
        await engine.update(1);
      });

      await ctx.commit({
        files: { 'assets/test/a2.glb': new Uint8Array([1]) },
        ecs: [
          {
            op: 'put',
            entity: a,
            component: 'core::GltfContainer',
            value: { src: 'assets/test/a2.glb' },
          },
          {
            op: 'put',
            entity: b,
            component: 'core::GltfContainer',
            value: { src: 'assets/test/a2.glb' },
          },
        ],
      });

      // b.glb is still what C shows, and another tool's file is never the tool's to delete.
      expect(dataLayer.removeTracked).toHaveBeenCalledTimes(1);
      expect(dataLayer.removeTracked).toHaveBeenCalledWith({ filePaths: ['assets/test/a.glb'] });
      expect(dataLayer.removeFiles).not.toHaveBeenCalled();
      expect(dataLayer.discardFiles).not.toHaveBeenCalled();
    });

    it('should delete nothing when every model stays in use', async () => {
      const ctx = build();
      await ctx.commit({
        files: { 'assets/test/a.glb': new Uint8Array([1]) },
        ecs: [{ op: 'createEntity', ref: 'a', name: 'A', components: model('assets/test/a.glb') }],
      });
      expect(dataLayer.removeTracked).not.toHaveBeenCalled();
    });
  });

  it('removes only entities made entirely of its components', async () => {
    const ctx = build();
    await ctx.commit({ ecs: [{ op: 'createEntity', ref: 'mine', name: 'Mine' }] });
    const [[mine]] = Array.from(engine.getEntitiesWith(core.Name));
    const foreign = addChild(engine)(engine.RootEntity, 'Foreign');
    core.AudioSource.create(foreign, { audioClipUrl: 'a.mp3' });

    await expect(ctx.commit({ ecs: [{ op: 'removeEntity', entity: foreign }] })).rejects.toThrow(
      'outside its permissions',
    );
    await ctx.commit({ ecs: [{ op: 'removeEntity', entity: mine }] });
    expect(core.Name.getOrNull(mine)).toBeNull();
  });

  it('tells a watcher about changes to the watched components only', async () => {
    const ctx = build();
    const cb = vi.fn();
    const off = ctx.scene.onChange(['core::GltfContainer'], cb);
    const entity = engine.addEntity();
    core.Transform.create(entity);
    await engine.update(1);
    expect(cb).not.toHaveBeenCalled();
    core.GltfContainer.create(entity, { src: 'a.glb' });
    await engine.update(1);
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    core.GltfContainer.createOrReplace(entity, { src: 'b.glb' });
    await engine.update(1);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
