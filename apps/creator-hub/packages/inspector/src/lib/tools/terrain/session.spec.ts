import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { vi } from 'vitest';

import type { RendererToolSurface, ToolKeyEvent, ToolPointerEvent } from '../../renderer/types';
import { createComponents, createEditorComponents } from '../../sdk/components';
import { addChild } from '../../sdk/operations/add-child';
import { removeEntity } from '../../sdk/operations/remove-entity';
import { createToolContext } from '../context';
import { notifyHistoryApplied } from '../history';
import type { ToolDataLayer } from '../context';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { ToolManifest } from '../manifest';
import type { ToolCatalog } from '../types';
import {
  CHUNK_DIR,
  DEFAULT_LAYER_EDGE,
  SETTINGS_PATH,
  TERRAIN_DIR,
  TEXTURE_DIR,
  decodeParcelInto,
  decodeScatter,
  decodeSettings,
  encodeScatter,
  scatterPath,
  sourcePath,
} from './codec';
import { TerrainField } from './field';
import { WATER_DEPTH_COLOURS } from './water';
import { writeGlb } from './glb';
import type { Preset } from './generate';
import { parcelsUsingLayer } from './layer-edits';
import {
  GLTF,
  GROUND,
  LOCK,
  MATERIAL,
  MESH_RENDERER,
  SCENE,
  TILE,
  TRANSFORM,
  TWEEN,
  startTerrainSession,
} from './session';

const manifest: ToolManifest = {
  id: 'dcl.terrain',
  name: 'Terrain',
  version: '1.0.0',
  apiVersion: EDITOR_TOOL_API_VERSION,
  permissions: {
    files: [`${TERRAIN_DIR}/**`],
    readFiles: ['assets/**/*.png', 'assets/**/*.jpg', 'assets/**/*.jpeg', 'assets/**/*.glb'],
    components: [TRANSFORM, GLTF, LOCK, GROUND, TILE, SCENE, MESH_RENDERER, MATERIAL, TWEEN],
  },
};

/** A PNG's signature and IHDR chunk: enough for its size to be read. */
const png = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(
    [...'IHDR'].map(c => c.charCodeAt(0)),
    12,
  );
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  bytes[24] = 8; // bit depth
  bytes[25] = 2; // RGB
  return bytes;
};

/** A browser's image decoding and canvas, as far as `fitTexture` uses them. */
const stubCanvas = () => {
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2048, height: 2048, close() {} }));
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return { drawImage() {} };
      }
      async convertToBlob() {
        return new Blob([png(this.width, this.height) as BlobPart]);
      }
    },
  );
};

const until = async (check: () => boolean, timeoutMs = 3000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

/**
 * A viewport that can only draw model files (Bevy) previews a stroke with baked chunks
 * written outside the undo history, then saves the stroke as one undo step and deletes
 * the preview files nothing uses.
 */
describe('the terrain session with model previews', () => {
  let engine: IEngine;
  let files: Map<string, Uint8Array>;
  let dataLayer: ToolDataLayer & { [K in keyof ToolDataLayer]: ReturnType<typeof vi.fn> };
  let listener: ((event: ToolPointerEvent) => void) | null;
  let keyListener: ((event: ToolKeyEvent) => boolean | void) | null;
  let surface: RendererToolSurface & {
    setPreviewModel: ReturnType<typeof vi.fn>;
    setPreviewMesh: ReturnType<typeof vi.fn>;
  };

  const write = (path: string, content: Uint8Array) => {
    files.set(path, content);
    return {};
  };
  const remove = ({ filePaths }: { filePaths: string[] }) => {
    for (const path of filePaths) files.delete(path);
    return {};
  };
  const chunkFiles = () => [...files.keys()].filter(p => p.startsWith(`${CHUNK_DIR}/`));
  const chunkSrcs = () => {
    const Gltf = engine.getComponent(GLTF) as any;
    return new Set(Array.from(engine.getEntitiesWith(Gltf), ([, v]) => (v as any).src as string));
  };
  const pointer = (
    phase: ToolPointerEvent['phase'],
    x: number,
    z: number,
    modifiers = { shift: false, ctrl: false, alt: false },
  ) =>
    listener?.({
      phase,
      ray: { origin: { x, y: 50, z }, direction: { x: 0, y: -1, z: 0 } },
      button: phase === 'move' ? -1 : 0,
      modifiers,
    });

  beforeEach(() => {
    engine = Engine();
    createComponents(engine);
    const editor = createEditorComponents(engine);
    editor.Scene.create(engine.RootEntity, {
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
    } as any);
    files = new Map();
    listener = null;
    keyListener = null;
    // The bundled layer textures a new terrain copies into the scene.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0xff, 0xd8, 0xff]))),
    );
    dataLayer = {
      getFile: vi.fn(async ({ path }) => {
        const content = files.get(path);
        if (!content) throw new Error('ENOENT');
        return { content };
      }),
      getFilesSizes: vi.fn(async () => ({ files: [...files.keys()].map(path => ({ path })) })),
      importAsset: vi.fn(async ({ content }: { content: Map<string, Uint8Array> }) => {
        for (const [path, bytes] of content) write(path, bytes);
        return {};
      }),
      removeReplaced: vi.fn(async req => {
        remove(req);
        return { removed: req.filePaths };
      }),
      removeFiles: vi.fn(async req => remove(req)),
      discardFiles: vi.fn(async req => remove(req)),
      saveFile: vi.fn(async ({ path, content }) => write(path, content)),
    } as any;
    surface = {
      preview: 'model',
      capturePointer: vi.fn(),
      onPointer: cb => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      onKey: (cb: (event: ToolKeyEvent) => boolean | void) => {
        keyListener = cb;
        return () => {
          keyListener = null;
        };
      },
      setOverlay: vi.fn(),
      setPreviewMesh: vi.fn(),
      setPreviewModel: vi.fn(),
      setEntitiesHidden: vi.fn(),
    } as any;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const start = async (preset?: Preset, catalog?: ToolCatalog) => {
    const ctx = createToolContext({
      manifest: catalog
        ? { ...manifest, permissions: { ...manifest.permissions, catalog: true } }
        : manifest,
      catalog,
      engine,
      operations: {
        addChild: addChild(engine),
        removeEntity: removeEntity(engine),
        dispatch: async () => {
          await engine.update(1);
        },
      } as any,
      dataLayer,
      surface,
    });
    const session = await startTerrainSession(ctx);
    await session.perform({ type: 'create', replaceGround: false, preset });
    await until(() => !session.getState().saving).catch(() => {
      throw new Error(JSON.stringify(session.getState()));
    });
    if (session.getState().status !== 'ready') throw new Error(JSON.stringify(session.getState()));
    return session;
  };

  it('should preview a stroke with model files, never with raw meshes', async () => {
    const session = await start();
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await until(() => !session.getState().saving);

    expect(surface.setPreviewMesh).not.toHaveBeenCalledWith(expect.anything(), expect.anything());
    const shown = surface.setPreviewModel.mock.calls.filter(([, path]) => path !== null);
    for (const [entity, path] of shown) {
      expect(typeof entity).toBe('number');
      expect(path).toMatch(new RegExp(`^${CHUNK_DIR}/0_0\\.[0-9a-f]+\\.glb$`));
    }
    // A raised parcel is a new model, written outside the undo history.
    const saved = new Set(dataLayer.saveFile.mock.calls.map(([req]) => req.path));
    expect(shown.some(([, path]) => saved.has(path))).toBe(true);
    session.dispose();
  });

  it('should keep a live preview until the viewport shows the saved model', async () => {
    let show: (result: 'shown') => void = () => {};
    const asked: Array<[number, string]> = [];
    Object.assign(surface, {
      preview: 'mesh',
      modelSwapMs: 5,
      whenModelShown: vi.fn((entity: number, src: string) => {
        asked.push([entity, src]);
        return new Promise(resolve => (show = resolve));
      }),
    });
    const session = await start();
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewMesh.mock.calls.some(([, mesh]) => mesh !== null));
    const hiddenCalls = (surface.setEntitiesHidden as ReturnType<typeof vi.fn>).mock.calls;
    const before = hiddenCalls.length;
    pointer('up', 8, 8);
    await until(() => asked.length > 0);
    // well past the viewport's usual swap time: the saved model is still loading
    await new Promise(r => setTimeout(r, 50));

    const removed = () => surface.setPreviewMesh.mock.calls.some(([, mesh]) => mesh === null);
    const unhidden = () => hiddenCalls.slice(before).some(([, hidden]) => hidden === false);
    expect(removed()).toBe(false);
    expect(unhidden()).toBe(false);
    expect(chunkSrcs()).toContain(asked[0][1]);

    show('shown');
    await until(() => removed() && unhidden());
    expect(session.getState().error).toBeNull();
  });

  it('should save the stroke as one undo step and draw the saved model again', async () => {
    const session = await start();
    const commitsBefore = dataLayer.importAsset.mock.calls.length;
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await until(
      () => surface.setPreviewModel.mock.calls.at(-1)?.[1] === null && !session.getState().saving,
    );

    expect(dataLayer.importAsset.mock.calls.length).toBe(commitsBefore + 1);
    const shown = new Set(surface.setPreviewModel.mock.calls.map(([e]) => e as Entity));
    for (const entity of shown) {
      expect(surface.setPreviewModel).toHaveBeenLastCalledWith(entity, null);
    }
    session.dispose();
  });

  it('should ask the viewport to watch the saved model once a preview gives way to it', async () => {
    const asked: Array<[number, string]> = [];
    Object.assign(surface, {
      whenModelShown: vi.fn((entity: number, src: string) => {
        asked.push([entity, src]);
        return Promise.resolve('shown');
      }),
    });
    const session = await start();
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await until(
      () => surface.setPreviewModel.mock.calls.at(-1)?.[1] === null && !session.getState().saving,
    );

    const cleared = surface.setPreviewModel.mock.calls
      .filter(([, path]) => path === null)
      .map(([e]) => e as Entity);
    for (const entity of cleared) {
      expect(asked.some(([e, src]) => e === entity && [...chunkSrcs()].includes(src))).toBe(true);
    }
    session.dispose();
  });

  it('should delete the preview files the saved scene does not use', async () => {
    const session = await start();
    const before = new Set(chunkFiles());
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 2);
    pointer('up', 8, 8);
    await until(
      () => surface.setPreviewModel.mock.calls.at(-1)?.[1] === null && !session.getState().saving,
    );

    const used = chunkSrcs();
    const left = chunkFiles().filter(p => !before.has(p));
    // Only the newly saved chunk stays: every other preview file is gone.
    expect(left.length).toBeGreaterThan(0);
    for (const path of left) expect(used.has(path)).toBe(true);
    expect(dataLayer.discardFiles).toHaveBeenCalled();
    expect(dataLayer.removeFiles).not.toHaveBeenCalledWith({
      filePaths: expect.arrayContaining([...used]),
    });
    session.dispose();
  });

  describe('when an edit replaces baked files', () => {
    const baked = () => chunkFiles().filter(p => p.endsWith('.glb'));

    it('should keep only the files the scene shows, however many edits', async () => {
      const session = await start();
      for (let i = 0; i < 3; i++) await stroke(session, 8, 8, 150);
      await session.perform({ type: 'fill', height: 2 });

      expect(new Set(baked())).toEqual(chunkSrcs());
      expect(session.getState().error).toBeNull();
      await session.dispose();
    });

    it('should write a file again when an edit brings its shape back', async () => {
      const session = await start();
      await session.perform({ type: 'fill', height: 2 });
      const [at2] = baked();
      await session.perform({ type: 'fill', height: 3 });
      expect(files.has(at2)).toBe(false);
      await session.perform({ type: 'fill', height: 2 });

      expect(baked()).toEqual([at2]);
      await session.dispose();
    });

    it('should keep one that another entity of the scene shows', async () => {
      const session = await start();
      const [src] = baked();
      const copy = addChild(engine)(engine.RootEntity, 'Copy');
      (engine.getComponent(GLTF) as any).create(copy, { src });
      await session.perform({ type: 'fill', height: 2 });

      expect(files.has(src)).toBe(true);
      expect(baked()).toHaveLength(2);
      await session.dispose();
    });

    it('should delete them all with the terrain, and keep what it was made from', async () => {
      const session = await start('valley');
      await session.perform({ type: 'remove' });

      expect(baked()).toEqual([]);
      expect(files.has(sourcePath({ x: 0, y: 0 }))).toBe(true);
      await session.dispose();
    });

    it('should save the edit all the same when they can not be deleted', async () => {
      const session = await start();
      const [src] = baked();
      dataLayer.removeReplaced.mockRejectedValueOnce(new Error('busy'));
      await session.perform({ type: 'fill', height: 2 });

      expect(session.getState().error).toBeNull();
      expect(chunkSrcs().has(src)).toBe(false);
      for (const shown of chunkSrcs()) expect(files.has(shown)).toBe(true);
      await session.dispose();
    });
  });

  it('should sweep unused baked files at each opening, and nothing else', async () => {
    await (await start()).dispose();
    const used = [...chunkSrcs()];
    for (const name of ['0_0.deadbeef.glb', 'water-pond.deadbeef.glb', 'mine.glb']) {
      write(`${CHUNK_DIR}/${name}`, new Uint8Array([1]));
    }
    // The editor skips the sweep while an undo step could need a file.
    dataLayer.removeFiles.mockImplementationOnce(async () => undefined);
    const first = await reopen();
    await first.settled?.();
    expect(files.has(`${CHUNK_DIR}/0_0.deadbeef.glb`)).toBe(true);
    await first.dispose();

    const second = await reopen();
    await second.settled?.();
    expect(chunkFiles().filter(p => p.endsWith('.glb'))).toEqual([
      ...used,
      `${CHUNK_DIR}/mine.glb`,
    ]);
    await second.dispose();
  });

  it('should still save a stroke when the tool closes right after it', async () => {
    const session = await start();
    const commitsBefore = dataLayer.importAsset.mock.calls.length;
    const before = new Set(chunkFiles());
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await session.dispose();

    expect(dataLayer.importAsset.mock.calls.length).toBe(commitsBefore + 1);
    const used = chunkSrcs();
    const left = chunkFiles().filter(p => !before.has(p));
    expect(left.length).toBeGreaterThan(0);
    // Nothing the preview wrote is left for a deploy.
    for (const path of left) expect(used.has(path)).toBe(true);
  });

  it('should save a stroke still held when the tool closes', async () => {
    const session = await start();
    const commitsBefore = dataLayer.importAsset.mock.calls.length;
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    await session.dispose();

    expect(dataLayer.importAsset.mock.calls.length).toBe(commitsBefore + 1);
  });

  it('should say a save failed and save the next edit whole', async () => {
    const session = await start();
    dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await until(() => session.getState().error === 'The disk is full');
    await until(() => !session.getState().saving);

    await stroke(session, 8, 8, 200);
    for (const src of chunkSrcs()) expect(files.has(src)).toBe(true);
    expect(session.getState().error).toBeNull();
    await session.dispose();
  });

  it('should fill without a preview and without leaving files behind', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    expect(surface.setPreviewModel).not.toHaveBeenCalled();
    expect(surface.setPreviewMesh).not.toHaveBeenCalledWith(expect.anything(), expect.anything());
    expect(dataLayer.saveFile).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringMatching(`^${CHUNK_DIR}/`) }),
    );
    session.dispose();
  });

  it('should lift a spawn point the ground buries, in the same undo step', async () => {
    const session = await start();
    const editor = createEditorComponents(engine);
    const coord = (value: number) => ({ $case: 'single', value });
    editor.Scene.createOrReplace(engine.RootEntity, {
      ...(editor.Scene.get(engine.RootEntity) as any),
      spawnPoints: [{ name: 'spawn', position: { x: coord(8), y: coord(0), z: coord(8) } }],
    } as any);
    const commitsBefore = dataLayer.importAsset.mock.calls.length;
    await session.perform({ type: 'fill', height: 3 });
    expect(dataLayer.importAsset.mock.calls.length).toBe(commitsBefore + 1);
    const [spawn] = (editor.Scene.get(engine.RootEntity) as any).spawnPoints;
    expect(spawn.position.y.value).toBeGreaterThanOrEqual(3);
    expect(spawn.position.y.value).toBeLessThan(3.5);
    session.dispose();
  });

  /** Hold the left button at a point for a while, as a creator drags in place. */
  const stroke = async (
    session: Awaited<ReturnType<typeof start>>,
    x: number,
    z: number,
    ms = 300,
    modifiers?: { shift: boolean; ctrl: boolean; alt: boolean },
  ) => {
    const before = dataLayer.importAsset.mock.calls.length;
    pointer('move', x, z, modifiers);
    pointer('down', x, z, modifiers);
    await new Promise(r => setTimeout(r, ms));
    pointer('up', x, z, modifiers);
    await until(() => dataLayer.importAsset.mock.calls.length > before);
    await until(() => !session.getState().saving);
  };
  const srcsMatching = (pattern: RegExp) => [...chunkSrcs()].filter(src => pattern.test(src));

  const settings = () => decodeSettings(files.get(SETTINGS_PATH) ?? null);
  const savedField = () => {
    const field = new TerrainField({ base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] });
    decodeParcelInto(field, { x: 0, y: 0 }, files.get(sourcePath({ x: 0, y: 0 }))!);
    return field;
  };

  /** Open the tool again on the scene as it is, as after a relaunch. */
  const reopen = async () => {
    const ctx = createToolContext({
      manifest,
      engine,
      operations: {
        addChild: addChild(engine),
        removeEntity: removeEntity(engine),
        dispatch: async () => {
          await engine.update(1);
        },
      } as any,
      dataLayer,
      surface,
    });
    const session = await startTerrainSession(ctx);
    await until(() => session.getState().status === 'ready' && !session.getState().saving);
    return session;
  };

  describe('when generating ground', () => {
    it('should make a valley with a pond from its preset, in one undo step', async () => {
      const session = await start('valley');
      expect(dataLayer.importAsset).toHaveBeenCalledTimes(1);
      expect(srcsMatching(/water-pond\.[0-9a-f]{8}\.glb$/)).toHaveLength(1);
      expect(session.getState().water.map(w => w.id)).toEqual(['pond']);
      session.dispose();
    });

    it('should stand an island in a sea that reaches the scene edge, in one undo step', async () => {
      const session = await start('island');
      expect(dataLayer.importAsset).toHaveBeenCalledTimes(1);
      expect(srcsMatching(/water-sea\.[0-9a-f]{8}\.glb$/)).toHaveLength(1);
      const [sea] = session.getState().water;
      expect(sea).toMatchObject({ id: 'sea', style: 'tropical', depthRange: 2 });
      // Coloured by depth: lighter shallows than open sea.
      expect(sea.shallow).toBeDefined();
      expect(sea.deep).toBeDefined();
      expect(decodeSettings(files.get(SETTINGS_PATH)!).water[0].shallow).toEqual(sea.shallow);
      const field = new TerrainField(
        { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
        decodeSettings(files.get(SETTINGS_PATH)!).edges,
        decodeSettings(files.get(SETTINGS_PATH)!).cellSize,
      );
      decodeParcelInto(field, { x: 0, y: 0 }, files.get(sourcePath({ x: 0, y: 0 }))!);
      // The corner is under the sea and the middle stands above it.
      expect(field.sample(0.5, 0.5)).toBeLessThan(sea.level);
      expect(field.sample(8, 8)).toBeGreaterThan(sea.level);
      session.dispose();
    });

    it('should spread the terrain over parcels the scene gained before a preset reshapes it', async () => {
      const first = await start();
      await first.dispose();
      createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, {
        layout: {
          base: { x: 0, y: 0 },
          parcels: [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
          ],
        },
      } as any);
      const session = await reopen();
      expect(session.getState().layoutChanged).toBe(true);

      // A stroke on the new parcel says why it does nothing.
      pointer('move', 24, 8);
      pointer('down', 24, 8);
      pointer('up', 24, 8);
      expect(session.getState().hint).toMatch(/no terrain yet/);
      const commits = dataLayer.importAsset.mock.calls.length;

      await session.perform({
        type: 'previewGenerate',
        recipe: { kind: 'preset', preset: 'island', seed: 1 },
      });
      await session.perform({ type: 'applyGenerate' });
      await until(() => !session.getState().saving);
      // the spread and the preset are one save, so one undo step
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(session.getState().layoutChanged).toBe(false);
      expect(srcsMatching(/chunks\/0_0\./)).toHaveLength(1);
      expect(srcsMatching(/chunks\/1_0\./)).toHaveLength(1);
      session.dispose();
    });

    it('should say why a stroke dragged onto a parcel without terrain does nothing there', async () => {
      const first = await start();
      await first.dispose();
      createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, {
        layout: {
          base: { x: 0, y: 0 },
          parcels: [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
          ],
        },
      } as any);
      const session = await reopen();
      pointer('move', 8, 8);
      pointer('down', 8, 8);
      expect(session.getState().hint).toBeNull();
      pointer('move', 24, 8);
      expect(session.getState().hint).toMatch(/no terrain yet/);
      pointer('up', 24, 8);
      session.dispose();
    });

    it('should leave the terrain of a removed parcel alone when a preview is cancelled', async () => {
      const two = {
        layout: {
          base: { x: 0, y: 0 },
          parcels: [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
          ],
        },
      } as any;
      createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, two);
      const first = await start();
      await first.dispose();
      expect(srcsMatching(/chunks\/1_0\./)).toHaveLength(1);
      createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, {
        layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      } as any);
      const session = await reopen();
      expect(session.getState().layoutChanged).toBe(true);
      const commits = dataLayer.importAsset.mock.calls.length;

      await session.perform({
        type: 'previewGenerate',
        recipe: { kind: 'preset', preset: 'island', seed: 1 },
      });
      await session.perform({ type: 'cancelGenerate' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      expect(srcsMatching(/chunks\/1_0\./)).toHaveLength(1);
      session.dispose();
    });

    it('should preview without saving, then save once on Apply or nothing on Cancel', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      const recipe = {
        kind: 'hills' as const,
        height: 4,
        size: 12,
        roughness: 0.4,
        seed: 3,
        base: 0,
      };
      await session.perform({ type: 'previewGenerate', recipe });
      expect(session.getState().generating).toBe(true);
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      await session.perform({ type: 'cancelGenerate' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      const ground = [...srcsMatching(/0_0\./)];

      await session.perform({ type: 'previewGenerate', recipe });
      await session.perform({ type: 'applyGenerate' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(srcsMatching(/0_0\./)).not.toEqual(ground);
      expect(session.getState().generating).toBe(false);
      session.dispose();
    });

    it('should give a new water style its own depth colours, and remove old ripple entities', async () => {
      const session = await start('valley');
      const Gltf = engine.getComponent(GLTF) as any;
      const Mesh = engine.getComponent(MESH_RENDERER) as any;
      const Transform = engine.getComponent(TRANSFORM) as any;
      expect([...engine.getEntitiesWith(Mesh)]).toEqual([]);

      const read = () => decodeSettings(files.get(SETTINGS_PATH) ?? null).water[0];
      const before = read();
      await session.perform({ type: 'setWater', id: before.id, style: 'swamp' });
      if (before.shallow) {
        expect(read().shallow).toEqual(WATER_DEPTH_COLOURS.swamp.shallow);
        expect(read().deep).toEqual(WATER_DEPTH_COLOURS.swamp.deep);
      }
      session.dispose();

      // An earlier build put a ripple mesh under each body; an old host saved it empty.
      const [pond] = [...engine.getEntitiesWith(Gltf)].find(([, v]: any) => /water-/.test(v.src))!;
      const ripples = engine.addEntity();
      Transform.create(ripples, { parent: pond });
      Mesh.create(ripples, {});
      await engine.update(1);
      const again = await reopen();
      await until(() => [...engine.getEntitiesWith(Mesh)].length === 0);
      again.dispose();
    });

    it('should hide the water while a preview stands and show it again on Cancel or Apply', async () => {
      const session = await start('valley');
      const Gltf = engine.getComponent(GLTF) as any;
      const [pond] = [...engine.getEntitiesWith(Gltf)].find(([, v]: any) => /water-/.test(v.src))!;
      const recipe = {
        kind: 'hills' as const,
        height: 4,
        size: 12,
        roughness: 0.4,
        seed: 3,
        base: 0,
      };
      await session.perform({ type: 'previewGenerate', recipe });
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([pond], true);
      await session.perform({ type: 'cancelGenerate' });
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([pond], false);

      await session.perform({ type: 'previewGenerate', recipe });
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([pond], true);
      await session.perform({ type: 'applyGenerate' });
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([pond], false);
      session.dispose();
    });

    it('should picture the result of a heightmap as it would be applied', async () => {
      const session = await start();
      const image = { width: 2, height: 2, data: new Float32Array([0, 1, 0, 1]) };
      await session.perform({
        type: 'previewGenerate',
        recipe: { kind: 'heightmap', image, low: 0, high: 4, fit: 'stretch', smooth: 0 },
      });
      const picture = session.getState().generatePicture!;
      expect(picture.width).toBe(picture.height);
      const middle = picture.height >> 1;
      const grey = (px: number) => picture.pixels[(middle * picture.width + px) * 4];
      // Black on the west, white on the east, eased to 0 at the locked edges.
      expect(grey(2)).toBeLessThan(grey(picture.width >> 1));
      expect(grey(picture.width - 1)).toBeLessThan(grey(picture.width - 20));
      await session.perform({ type: 'cancelGenerate' });
      expect(session.getState().generatePicture).toBeNull();
      session.dispose();
    });

    it('should raise the base and the scene items with it, in one undo step', async () => {
      const session = await start();
      const Transform = engine.getComponent(TRANSFORM) as any;
      const item = engine.addEntity();
      Transform.create(item, { position: { x: 8, y: 0.5, z: 8 } });
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'raiseBase', amount: 2, moveItems: true });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(Transform.get(item).position.y).toBeCloseTo(2.5);
      session.dispose();
    });
  });

  it('should fill a dug hollow with water where it is clicked', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    await session.perform({ type: 'setMode', mode: 'water' });
    const commits = dataLayer.importAsset.mock.calls.length;
    pointer('move', 8, 8);
    // Before the click: the level it would fill to, and its shoreline drawn around the hollow.
    const hover = session.getState().waterHover;
    expect(hover?.open).toBe(false);
    const shapes = vi.mocked(surface.setOverlay).mock.lastCall![1]!;
    const shore = shapes.find(shape => shape.kind === 'polyline')!;
    expect(shore.kind === 'polyline' && shore.points.length).toBeGreaterThan(8);
    pointer('down', 8, 8);
    pointer('up', 8, 8);
    await until(() => dataLayer.importAsset.mock.calls.length > commits);
    await until(() => !session.getState().saving);
    const [body] = session.getState().water;
    expect(body.id).toBe('pond');
    expect(body.level).toBe(hover?.level);
    expect(body.level).toBeGreaterThan(0.5);
    expect(body.empty).toBe(false);
    expect(srcsMatching(/water-pond\.[0-9a-f]{8}\.glb$/)).toHaveLength(1);
    // Water has no collider, unlike the ground.
    const Gltf = engine.getComponent(GLTF) as any;
    const [, value] = [...engine.getEntitiesWith(Gltf)].find(([, v]: any) => /water-/.test(v.src))!;
    expect((value as any).invisibleMeshesCollisionMask).toBe(0);
    session.dispose();
  });

  it('should draw only the highest of the water stacked in one hollow', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    await placeWater(session, 8, 8);
    const [{ level }] = session.getState().water;
    await session.perform({ type: 'setWater', id: 'pond', level: level - 0.5 });
    const drawn = () =>
      srcsMatching(/water-/).map(src => /water-(.*)\./.exec(src)![1].split('.')[0]);
    expect(drawn()).toEqual(['pond']);
    // The hollow filled higher than the water in it.
    await placeWater(session, 8, 8);
    expect(drawn()).toEqual(['pond-2']);
    expect(session.getState().water).toMatchObject([
      { id: 'pond', empty: true, covered: true },
      { id: 'pond-2', empty: false, covered: false },
    ]);
    // Lowered under the first, it goes and the first is back.
    await session.perform({ type: 'setWater', id: 'pond-2', level: level - 0.7 });
    expect(drawn()).toEqual(['pond']);
    await session.perform({ type: 'setWater', id: 'pond-2', level });
    expect(drawn()).toEqual(['pond-2']);
    await session.perform({ type: 'removeWater', id: 'pond-2' });
    expect(drawn()).toEqual(['pond']);
    expect(session.getState().water).toMatchObject([{ id: 'pond', empty: false, covered: false }]);
    session.dispose();
  });

  it("should count each water model's materials, also those read from the scene", async () => {
    const session = await start();
    const settled = async (s: typeof session) => {
      let last = -1;
      await until(() => {
        const before = last;
        last = s.getState().materials;
        return last > 0 && last === before;
      });
      return last;
    };
    const dry = await settled(session);
    // Open water: the water, its ripples, and the still strip along the border.
    await placeWater(session, 8, 8);
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    await stroke(session, 3, 3, 100);
    await until(() => session.getState().materials === dry + 3);
    session.dispose();
    const again = await start();
    await until(() => again.getState().materials === dry + 3);
    again.dispose();
  });

  it("should count each drawn body's depth image in the texture total", async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    await placeWater(session, 8, 8);
    let plain = 0;
    await until(() => {
      const before = plain;
      plain = session.getState().textures;
      return plain > 0 && plain === before;
    });
    await session.perform({
      type: 'setWater',
      id: 'pond',
      depth: { shallow: [0.4, 0.9, 0.8, 0.1], deep: [0, 0.3, 0.5, 0.7], range: 2 },
    });
    // The totals follow a change to the ground.
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    await stroke(session, 3, 3, 100);
    await until(() => session.getState().textures === plain + 1);
    session.dispose();
  });

  it('should cover open ground with water up to the scene edge', async () => {
    const session = await start();
    await session.perform({ type: 'setMode', mode: 'water' });
    const commits = dataLayer.importAsset.mock.calls.length;
    pointer('move', 8, 8);
    expect(session.getState().waterHover).toEqual({ level: 0.5, open: true });
    // Flat ground has no shoreline: the scene's border is drawn instead.
    const shapes = vi.mocked(surface.setOverlay).mock.lastCall![1]!;
    const border = shapes.filter(s => s.kind === 'polyline' && s.points.length === 2);
    expect(border.length).toBeGreaterThanOrEqual(4);
    pointer('down', 8, 8);
    pointer('up', 8, 8);
    await until(() => dataLayer.importAsset.mock.calls.length > commits);
    await until(() => !session.getState().saving);
    expect(session.getState().hint).toBeNull();
    expect(session.getState().water).toMatchObject([{ id: 'sea', level: 0.5, empty: false }]);
    expect(srcsMatching(/water-sea\.[0-9a-f]{8}\.glb$/)).toHaveLength(1);
    // Another click on it adds no second sheet over the first.
    pointer('down', 4, 4);
    pointer('up', 4, 4);
    expect(session.getState().hint).toMatch(/already here/);
    expect(session.getState().water).toHaveLength(1);
    session.dispose();
  });

  /** Click with Water and wait for the save it makes. */
  const placeWater = async (session: Awaited<ReturnType<typeof start>>, x: number, z: number) => {
    await session.perform({ type: 'setMode', mode: 'water' });
    const commits = dataLayer.importAsset.mock.calls.length;
    pointer('move', x, z);
    pointer('down', x, z);
    pointer('up', x, z);
    await until(() => dataLayer.importAsset.mock.calls.length > commits);
    await until(() => !session.getState().saving);
  };

  it('should keep the sea when an island is raised where it was clicked', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    const [before] = srcsMatching(/water-sea/);
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    await session.perform({ type: 'setBrush', brush: { kind: 'raise', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    const field = savedField();
    expect(field.sample(8, 8)).toBeGreaterThan(0.5);
    // The sea is baked again around the island, and saved with a point that is under water.
    const srcs = srcsMatching(/water-sea/);
    expect(srcs).toHaveLength(1);
    expect(srcs[0]).not.toBe(before);
    const [body] = settings().water;
    expect(body).toMatchObject({ id: 'sea', level: 0.5 });
    expect(field.sample(body.x, body.z)).toBeLessThan(0.5);
    session.dispose();
  });

  it('should add one sea for two clicks while a save runs', async () => {
    const session = await start();
    await session.perform({ type: 'setMode', mode: 'water' });
    pointer('down', 8, 8);
    pointer('up', 8, 8);
    pointer('down', 4, 4);
    pointer('up', 4, 4);
    await until(() => /already here/.test(session.getState().hint ?? ''));
    await until(() => !session.getState().saving);
    expect(settings().water.map(w => w.id)).toEqual(['sea']);
    expect(srcsMatching(/water-/)).toHaveLength(1);
    session.dispose();
  });

  it('should add no second sheet under or over a sea at another level', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    for (const level of [2, 0.2]) {
      await session.perform({ type: 'setWater', id: 'sea', level });
      pointer('move', 4, 4);
      expect(session.getState().waterHover).toBeNull();
      pointer('down', 4, 4);
      pointer('up', 4, 4);
      expect(session.getState().hint).toMatch(/already here/);
      expect(session.getState().water).toHaveLength(1);
    }
    session.dispose();
  });

  it('should put no water on a parcel that has no terrain yet', async () => {
    const first = await start();
    await first.dispose();
    createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, {
      layout: {
        base: { x: 0, y: 0 },
        parcels: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
        ],
      },
    } as any);
    const session = await reopen();
    await session.perform({ type: 'setMode', mode: 'water' });
    pointer('move', 24, 8);
    expect(session.getState().waterHover).toBeNull();
    pointer('down', 24, 8);
    pointer('up', 24, 8);
    expect(session.getState().hint).toMatch(/no terrain yet/);
    expect(session.getState().water).toEqual([]);
    session.dispose();
  });

  const setParcels = (...xs: number[]) =>
    createEditorComponents(engine).Scene.createOrReplace(engine.RootEntity, {
      layout: { base: { x: 0, y: 0 }, parcels: xs.map(x => ({ x, y: 0 })) },
    } as any);

  /** Hold the next save of the scene until `release`, which may refuse it. */
  const holdSave = () => {
    let release: (error?: Error) => void = () => {};
    const gate = new Promise<void>((resolve, reject) => {
      release = error => (error ? reject(error) : resolve());
    });
    dataLayer.importAsset.mockImplementationOnce(
      async ({ content }: { content: Map<string, Uint8Array> }) => {
        await gate;
        for (const [path, bytes] of content) write(path, bytes);
        return {};
      },
    );
    return { release };
  };

  /** Raise an island without waiting for its save. */
  const raiseIsland = async (session: Awaited<ReturnType<typeof start>>, x: number, z: number) => {
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    await session.perform({ type: 'setBrush', brush: { kind: 'raise', radius: 3, strength: 1 } });
    pointer('move', x, z);
    pointer('down', x, z);
    await new Promise(r => setTimeout(r, 400));
    pointer('up', x, z);
  };

  const expectSeaAroundIsland = () => {
    const field = savedField();
    expect(field.sample(8, 8)).toBeGreaterThan(0.5);
    const [body] = settings().water;
    expect(field.sample(body.x, body.z)).toBeLessThan(body.level);
    expect(srcsMatching(/water-sea/)).toHaveLength(1);
  };

  it('should not bring covered water back with a stroke queued behind the water over it', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    await placeWater(session, 8, 8);
    const [{ level }] = session.getState().water;
    await session.perform({ type: 'setWater', id: 'pond', level: level - 0.5 });
    // A save is running: the click that fills the hollow higher waits, then a stroke behind it.
    const held = holdSave();
    const running = session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
    await session.perform({ type: 'setMode', mode: 'water' });
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    pointer('up', 8, 8);
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    pointer('move', 14, 14);
    pointer('down', 14, 14);
    await new Promise(r => setTimeout(r, 100));
    pointer('up', 14, 14);
    held.release();
    await running;
    await session.settled!();
    expect(session.getState().water).toMatchObject([
      { id: 'pond', empty: true, covered: true },
      { id: 'pond-2', empty: false, covered: false },
    ]);
    expect(srcsMatching(/water-/)).toEqual([expect.stringMatching(/water-pond-2\./)]);
    session.dispose();
  });

  /** A pond in a hollow, and the water files of each commit made from then on. */
  const startWithPond = async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: 3 });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 400);
    await placeWater(session, 8, 8);
    const first = dataLayer.importAsset.mock.calls.length;
    const pondFiles = () =>
      dataLayer.importAsset.mock.calls
        .slice(first)
        .map(([{ content }]) => [...content.keys()].filter((p: string) => /water-pond/.test(p)));
    return { session, pondFiles };
  };

  /** Raise a little ground without waiting for its save. */
  const raiseSpot = async (x: number, z: number, ms: number) => {
    pointer('move', x, z);
    pointer('down', x, z);
    await new Promise(r => setTimeout(r, ms));
    pointer('up', x, z);
  };

  it('should save a queued stroke with the water of its own ground, not of the next stroke', async () => {
    const { session, pondFiles } = await startWithPond();
    const [point] = settings().water;
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    const held = holdSave();
    const running = session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
    await session.perform({ type: 'setBrush', brush: { kind: 'raise', radius: 1, strength: 1 } });
    await raiseSpot(14, 14, 100);
    await session.perform({ type: 'setBrush', brush: { kind: 'raise', radius: 2, strength: 1 } });
    await raiseSpot(point.x, point.z, 1000);
    held.release();
    await running;
    await session.settled!();
    // The second stroke moved the pond's point, and only that stroke changed its shape.
    const [moved] = settings().water;
    expect([moved.x, moved.z]).not.toEqual([point.x, point.z]);
    expect(pondFiles().map(paths => paths.length)).toEqual([0, 0, 1]);
    session.dispose();
  });

  it('should keep the water raised with the whole ground when a stroke waited behind it', async () => {
    const { session, pondFiles } = await startWithPond();
    const [{ level }] = settings().water;
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    const held = holdSave();
    const running = session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
    const raised = session.perform({ type: 'raiseBase', amount: 2, moveItems: false });
    await session.perform({ type: 'setBrush', brush: { kind: 'raise', radius: 1, strength: 1 } });
    await raiseSpot(14, 14, 100);
    held.release();
    await Promise.all([running, raised]);
    await session.settled!();
    expect(settings().water[0].level).toBeCloseTo(level + 2);
    // The raise saved the pond; the stroke away from it has nothing to change there.
    expect(pondFiles().map(paths => paths.length)).toEqual([0, 1, 0]);
    session.dispose();
  });

  it('should show the totals of the last count when an earlier one ends after it', async () => {
    const first = await start();
    await until(() => first.getState().materials > 0);
    const dry = first.getState().materials;
    await placeWater(first, 8, 8);
    first.dispose();
    // The count made on opening waits for the water's file while the water is removed.
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    const read = dataLayer.getFile.getMockImplementation()!;
    let reading = false;
    dataLayer.getFile.mockImplementation(async (req: { path: string }) => {
      const file = await read(req);
      if (/water-sea.*\.glb$/.test(req.path)) {
        reading = true;
        await gate;
      }
      return file;
    });
    const session = await reopen();
    await until(() => reading);
    await session.perform({ type: 'removeWater', id: 'sea' });
    await until(() => session.getState().materials === dry);
    release();
    await new Promise(r => setTimeout(r, 50));
    expect(session.getState().materials).toBe(dry);
    session.dispose();
  });

  it('should keep the sea when a layer cover lifts the ground over its point', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    await session.perform({ type: 'setLayerCover', index: 0, preset: 'snow' });
    // 0.4 m of ground is under the sea's 0.5 m, but not with 0.15 m of snow on it.
    await session.perform({ type: 'fill', height: 0.4 });
    expect(srcsMatching(/water-sea/)).toHaveLength(1);
    const [body] = settings().water;
    expect([body.x, body.z]).not.toEqual([8, 8]);
    session.dispose();
  });

  const bush = () =>
    writeGlb([
      {
        name: 'bush',
        mesh: {
          positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]),
          normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
          indices: new Uint32Array([0, 1, 2]),
        },
        material: { name: 'leaf', baseColor: [0.2, 0.6, 0.2, 1], roughness: 1, metallic: 0 },
      },
    ]);

  it('should keep the moved point when a biome was being prepared meanwhile', async () => {
    let bring: () => void = () => {};
    const gate = new Promise<void>(resolve => (bring = resolve));
    const importModel = vi.fn(async (id: string) => {
      await gate;
      const path = `assets/asset-packs/${id}/model.glb`;
      files.set(path, bush());
      return path;
    });
    const session = await start(undefined, {
      models: async () => [{ id: 'm', name: 'Shore Grass', category: 'nature', thumbnail: '' }],
      importModel,
    });
    await placeWater(session, 8, 8);
    const biome = session.perform({ type: 'prepareBiome', biome: 'swamp' });
    await until(() => importModel.mock.calls.length > 0);
    await raiseIsland(session, 8, 8);
    bring();
    await biome;
    await until(() => !session.getState().saving && savedField().sample(8, 8) > 0.5);
    expectSeaAroundIsland();
    // The next save of the ground bakes the sea from its saved point.
    await stroke(session, 3, 3, 100);
    expectSeaAroundIsland();
    session.dispose();
  });

  it('should keep the moved point when the save before it fails', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    const held = holdSave();
    const failing = session.perform({ type: 'setWater', id: 'sea', style: 'swamp' });
    await until(() => session.getState().saving);
    await raiseIsland(session, 8, 8);
    held.release(new Error('The disk is full'));
    await failing;
    await until(() => !session.getState().saving && savedField().sample(8, 8) > 0.5);
    expectSeaAroundIsland();
    session.dispose();
  });

  it('should keep the moved point when the stroke before it fails', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    const held = holdSave();
    await raiseIsland(session, 3, 3);
    await until(() => session.getState().saving);
    await raiseIsland(session, 8, 8);
    held.release(new Error('The disk is full'));
    await until(() => !session.getState().saving && savedField().sample(8, 8) > 0.5);
    expect(savedField().sample(3, 3)).toBe(0);
    expectSeaAroundIsland();
    session.dispose();
  });

  it('should put the sea’s point back when the island that moved it fails to save', async () => {
    const session = await start();
    await placeWater(session, 8, 8);
    const point = settings().water[0];
    const held = holdSave();
    await raiseIsland(session, 8, 8);
    await until(() => session.getState().saving);
    await raiseIsland(session, 3, 3);
    held.release(new Error('The disk is full'));
    await until(() => !session.getState().saving && savedField().sample(3, 3) > 0.5);
    expect(savedField().sample(8, 8)).toBe(0);
    expect(settings().water).toEqual([point]);
    session.dispose();
  });

  it('should add no second sea when the clicked ground rose while the click waited', async () => {
    const session = await start();
    const held = holdSave();
    const waiting = session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
    await session.perform({ type: 'setMode', mode: 'water' });
    for (const at of [3, 8]) {
      pointer('down', at, at);
      pointer('up', at, at);
    }
    await raiseIsland(session, 8, 8);
    held.release();
    await waiting;
    await until(() => !session.getState().saving && savedField().sample(8, 8) > 0.5);
    expect(settings().water.map(w => w.id)).toEqual(['sea']);
    expectSeaAroundIsland();
    session.dispose();
  });

  it('should spread the sea over a parcel the terrain is fitted to', async () => {
    const first = await start();
    await placeWater(first, 8, 8);
    await first.dispose();
    const [before] = srcsMatching(/water-sea/);
    setParcels(0, 1);
    const session = await reopen();
    await session.perform({ type: 'sync' });
    const [after] = srcsMatching(/water-sea/);
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    session.dispose();
  });

  it('should keep the sea when the scene loses the parcel it was clicked on', async () => {
    setParcels(0, 1);
    const first = await start();
    await placeWater(first, 24, 8);
    await first.dispose();
    setParcels(0);
    const session = await reopen();
    await session.perform({ type: 'sync' });
    await stroke(session, 8, 8, 100);
    expect(srcsMatching(/water-sea/)).toHaveLength(1);
    expect(settings().water[0].x).toBeLessThanOrEqual(16);
    session.dispose();
  });

  it('should not move a pond to ground it never covered when the base rises to the limit', async () => {
    const session = await start();
    const top = session.getState().maxHeight;
    await session.perform({ type: 'fill', height: top - 1 });
    await session.perform({ type: 'setMode', mode: 'sculpt' });
    await session.perform({ type: 'setBrush', brush: { kind: 'lower', radius: 3, strength: 1 } });
    await stroke(session, 8, 8, 100);
    await placeWater(session, 8, 8);
    const [pond] = settings().water;
    expect(pond.id).toBe('pond');
    // The hollow and the pond both end up at the limit; the scene's edges stay at 0.
    await session.perform({ type: 'raiseBase', amount: 30, moveItems: false });
    expect(settings().water[0]).toMatchObject({ x: pond.x, z: pond.z, level: top });
    expect(srcsMatching(/water-pond/)).toEqual([]);
    session.dispose();
  });

  it('should say why no water fits on ground at the height limit', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: session.getState().maxHeight });
    await session.perform({ type: 'setMode', mode: 'water' });
    pointer('move', 8, 8);
    expect(session.getState().waterHover).toBeNull();
    pointer('down', 8, 8);
    expect(session.getState().hint).toMatch(/height limit/);
    expect(session.getState().water).toEqual([]);
    session.dispose();
  });

  it('should keep a hint through the panel syncing and drop it at the next action', async () => {
    const session = await start();
    await session.perform({ type: 'fill', height: session.getState().maxHeight });
    await session.perform({ type: 'setMode', mode: 'water' });
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    expect(session.getState().hint).toMatch(/height limit/);
    await session.perform({ type: 'sync' });
    expect(session.getState().hint).toMatch(/height limit/);
    await session.perform({ type: 'setBrush', brush: { radius: 3 } });
    expect(session.getState().hint).toBeNull();
    session.dispose();
  });

  describe('when scattering', () => {
    it('should paint a biome with one stroke: its layer, its models, one undo step', async () => {
      const names = ['Shore Grass', 'Wild Mushroom', 'Moody Dead Tree', 'Big Mossy Rock'];
      const catalog: ToolCatalog = {
        models: vi.fn(async () =>
          names.map((name, i) => ({ id: `m${i}`, name, category: 'nature', thumbnail: '' })),
        ),
        importModel: vi.fn(async (id: string) => {
          const path = `assets/asset-packs/${id}/model.glb`;
          files.set(path, bush());
          return path;
        }),
      };
      const session = await start(undefined, catalog);
      await session.perform({ type: 'setMode', mode: 'biome' });
      const before = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'prepareBiome', biome: 'swamp' });
      await until(() => !session.getState().saving);
      expect(dataLayer.importAsset.mock.calls.length).toBe(before + 1);
      const mud = session.getState().layers.findIndex(l => l.name === 'Mud');
      expect(mud).toBeGreaterThanOrEqual(0);
      // Its texture is not a starter one: it must still be copied into the scene.
      expect(files.has(session.getState().layers[mud].texture)).toBe(true);
      expect(session.getState().scatter.map(m => m.name)).toEqual(names);
      // Picking it again brings in nothing more.
      await session.perform({ type: 'prepareBiome', biome: 'swamp' });
      expect(catalog.importModel).toHaveBeenCalledTimes(names.length);

      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'setBrush', brush: { radius: 4, strength: 1 } });
      await stroke(session, 8, 8, 300);
      await until(() => !session.getState().saving);
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(session.getState().scatter.reduce((n, m) => n + m.copies, 0)).toBeGreaterThan(0);
      const field = new TerrainField({ base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] });
      decodeParcelInto(field, { x: 0, y: 0 }, files.get(sourcePath({ x: 0, y: 0 }))!);
      expect(field.paint).toContain(mud);
      session.dispose();
    });

    it('should place copies as one model file per parcel that follows later sculpting', async () => {
      files.set('assets/models/bush.glb', bush());
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      expect(session.getState().scatter).toMatchObject([{ id: 'bush', triangles: 1 }]);
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await stroke(session, 8, 8, 200);

      const [placed] = srcsMatching(/scatter\/0_0-bush\.[0-9a-f]{8}\.glb$/);
      expect(placed).toBeDefined();
      expect(files.has(`${TERRAIN_DIR}/src/0_0.scatter.bin`)).toBe(true);
      expect(session.getState().scatter[0].copies).toBeGreaterThan(0);
      expect(session.getState().scatterTriangles).toBe(session.getState().scatter[0].copies);

      await session.perform({ type: 'setMode', mode: 'sculpt' });
      await stroke(session, 8, 8, 200);
      const [after] = srcsMatching(/scatter\/0_0-bush\./);
      expect(after).not.toBe(placed);

      // Shift erases.
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await session.perform({ type: 'setBrush', brush: { radius: 16 } });
      await stroke(session, 8, 8, 50, { shift: true, ctrl: false, alt: false });
      expect(srcsMatching(/scatter\//)).toEqual([]);
      session.dispose();
    });

    it('should draw the copies of a stroke live and hand them over once the saved model shows', async () => {
      files.set('assets/models/bush.glb', bush());
      let show: (result: 'shown') => void = () => {};
      const asked: Array<[number, string]> = [];
      Object.assign(surface, {
        instancing: true,
        setInstances: vi.fn(),
        whenModelShown: vi.fn((entity: number, src: string) => {
          // The ground's saved models are watched too.
          if (!src.includes('/scatter/')) return Promise.resolve('shown');
          asked.push([entity, src]);
          return new Promise(resolve => (show = resolve));
        }),
      });
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await stroke(session, 8, 8, 200);
      const calls = () => surface.setInstances.mock.calls as Array<[string, any]>;
      const drawn = calls().filter(([id, set]) => id === 'scatter:0,0:bush' && set);
      expect(drawn.length).toBeGreaterThan(0);
      expect(drawn[0][1].src).toBe('assets/models/bush.glb');
      expect(drawn.at(-1)![1].instances.size).toBe(session.getState().scatter[0].copies);
      // The first stroke made the entity; the next one hides it and waits for its new model.
      await stroke(session, 4, 4, 200);
      await until(() => asked.length > 0);
      expect(calls().at(-1)![1]).not.toBeNull();
      expect(surface.setEntitiesHidden).toHaveBeenCalledWith([asked[0][0]], true);
      show('shown');
      await until(() => calls().at(-1)![1] === null);
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([asked[0][0]], false);
      session.dispose();
    });

    it('should place copies of every model ticked in the brush', async () => {
      files.set('assets/models/bush.glb', bush());
      files.set('assets/models/fern.glb', bush());
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/fern.glb' } });
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await session.perform({ type: 'setBrush', brush: { mix: [0, 1], model: 1, strength: 1 } });
      await stroke(session, 8, 8, 400);
      const copies = session.getState().scatter.map(m => m.copies);
      expect(copies[0] + copies[1]).toBeGreaterThan(0);

      // A model added next is the one the brush then paints with.
      files.set('assets/models/rock.glb', bush());
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/rock.glb' } });
      expect(session.getState().brush).toMatchObject({ model: 2, mix: [] });

      // Removing a model before it keeps the same model in the brush.
      await session.perform({ type: 'removeScatterModel', index: 0 });
      expect(session.getState().scatter.map(m => m.id)).toEqual(['fern', 'rock']);
      expect(session.getState().brush).toMatchObject({ model: 1, mix: [] });
      session.dispose();
    });

    it('should start loading a model as it joins the brush, before any stroke', async () => {
      files.set('assets/models/bush.glb', bush());
      files.set('assets/models/fern.glb', bush());
      Object.assign(surface, { instancing: true, setInstances: vi.fn() });
      const warmed = () =>
        (surface.setInstances.mock.calls as Array<[string, any]>)
          .filter(([id, set]) => id.startsWith('scatter-warm:') && set)
          .map(([id, set]) => [id, set.src]);
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      expect(warmed()).toEqual([['scatter-warm:bush', 'assets/models/bush.glb']]);
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/fern.glb' } });
      await session.perform({ type: 'setBrush', brush: { mix: [0, 1] } });
      expect(warmed()).toContainEqual(['scatter-warm:fern', 'assets/models/fern.glb']);
      session.dispose();

      // The model in the brush loads when the tool opens.
      surface.setInstances.mockClear();
      const again = await reopen();
      await until(() => warmed().length > 0);
      expect(warmed()).toEqual([['scatter-warm:bush', 'assets/models/bush.glb']]);
      again.dispose();
    });

    it('should remove copies that reach outside the scene when the tool opens, in one undo step', async () => {
      files.set('assets/models/bush.glb', bush());
      const first = await start();
      await first.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      await first.perform({ type: 'setMode', mode: 'scatter' });
      await stroke(first, 8, 8, 200);
      // As the editor does, the next session opens once the last one's saves are done.
      await first.dispose();
      // One copy hard against the west edge (the bush reaches 1 m), as an older brush left them.
      const path = `${TERRAIN_DIR}/src/0_0.scatter.bin`;
      files.set(
        path,
        encodeScatter([
          { model: 0, x: 0.2, z: 8, turn: 0, scale: 1 },
          { model: 0, x: 8, z: 8, turn: 0, scale: 1 },
        ]),
      );
      const commits = dataLayer.importAsset.mock.calls.length;

      const session = await reopen();
      await until(() => session.getState().hint !== null);
      expect(session.getState().hint).toMatch(/Removed 1 scattered copy/);
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(session.getState().scatter[0].copies).toBe(1);
      await session.dispose();

      // Opening it again finds nothing more to remove.
      const again = await reopen();
      await new Promise(r => setTimeout(r, 50));
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      again.dispose();
    });

    it('should refuse an animated model and keep the settings as they were', async () => {
      const glb = bush();
      const dv = new DataView(glb.buffer, glb.byteOffset);
      const length = dv.getUint32(12, true);
      const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length)));
      json.animations = [{ channels: [], samplers: [] }];
      // The same GLB with the longer JSON chunk.
      const binStart = 20 + length;
      const bin = glb.subarray(binStart);
      let text = JSON.stringify(json);
      text += ' '.repeat((4 - (text.length % 4)) % 4);
      const animated = new Uint8Array(20 + text.length + bin.length);
      const out = new DataView(animated.buffer);
      animated.set(glb.subarray(0, 12));
      out.setUint32(8, animated.length, true);
      out.setUint32(12, text.length, true);
      out.setUint32(16, 0x4e4f534a, true);
      animated.set(new TextEncoder().encode(text), 20);
      animated.set(bin, 20 + text.length);
      files.set('assets/models/dancer.glb', animated);
      const session = await start();
      await session.perform({
        type: 'addScatterModel',
        source: { src: 'assets/models/dancer.glb' },
      });
      expect(session.getState().error).toMatch(/still/);
      expect(session.getState().scatter).toEqual([]);
      session.dispose();
    });
  });

  it('should change the brush with keys over the viewport', async () => {
    const session = await start();
    const { radius, strength } = session.getState().brush;
    const key = (k: string, shift = false) =>
      keyListener?.({ key: k, modifiers: { shift, ctrl: false, alt: false } });
    expect(key(']')).toBe(true);
    expect(session.getState().brush.radius).toBeGreaterThan(radius);
    key('{', true);
    expect(session.getState().brush.strength).toBeLessThan(strength);
    key('4');
    expect(session.getState().brush.kind).toBe('flatten');
    key('5');
    pointer('move', 4, 4);
    pointer('down', 4, 4);
    expect(session.getState().rampStart).not.toBeNull();
    expect(key('Escape')).toBe(true);
    expect(session.getState().rampStart).toBeNull();
    expect(key('Escape')).toBe(false);
    session.dispose();
  });

  it('should size the brush by holding B and moving the pointer, and strength with Shift+B', async () => {
    const session = await start();
    const key = (k: string, phase: 'down' | 'up', shift = false) =>
      keyListener?.({ key: k, phase, modifiers: { shift, ctrl: false, alt: false } });
    const strokes = dataLayer.importAsset.mock.calls.length;
    pointer('move', 8, 8);
    expect(key('b', 'down')).toBe(true);
    expect(session.getState().adjusting).toBe('size');
    pointer('move', 11, 8);
    expect(session.getState().brush.radius).toBeCloseTo(3);
    pointer('down', 11, 8);
    pointer('up', 11, 8);
    expect(key('b', 'up')).toBe(true);
    expect(session.getState().adjusting).toBeNull();
    expect(dataLayer.importAsset.mock.calls.length).toBe(strokes);

    pointer('move', 8, 8);
    key('B', 'down', true);
    expect(session.getState().adjusting).toBe('strength');
    pointer('move', 9.5, 8);
    expect(session.getState().brush.strength).toBeCloseTo(0.5);
    key('B', 'up', true);
    // Releasing `]` is not a second press.
    const { radius } = session.getState().brush;
    key(']', 'down');
    key(']', 'up');
    expect(session.getState().brush.radius).toBeGreaterThan(radius);
    expect(key(']', 'up')).toBe(false);
    session.dispose();
  });

  describe('when editing paint layers', () => {
    const committed = () =>
      dataLayer.importAsset.mock.calls.map(([{ content }]) => [
        ...(content as Map<string, Uint8Array>).keys(),
      ]);
    /** Paint a patch of the parcel with a layer, as a creator would. */
    const paint = async (session: Awaited<ReturnType<typeof start>>, layer: number) => {
      await session.perform({ type: 'setMode', mode: 'paint' });
      await session.perform({ type: 'setBrush', brush: { layer } });
      const before = dataLayer.importAsset.mock.calls.length;
      pointer('move', 8, 8);
      pointer('down', 8, 8);
      await until(() => surface.setPreviewModel.mock.calls.length > 0);
      pointer('up', 8, 8);
      await until(() => dataLayer.importAsset.mock.calls.length > before);
      await until(() => !session.getState().saving);
    };

    it('should paint a stroke pressed off the ground once it reaches the ground', async () => {
      const session = await start();
      await session.perform({ type: 'setMode', mode: 'paint' });
      await session.perform({ type: 'setBrush', brush: { layer: 1 } });
      const before = dataLayer.importAsset.mock.calls.length;
      // Pressed past the scene's edge, then dragged in.
      pointer('move', -4, 8);
      pointer('down', -4, 8);
      pointer('move', 4, 8);
      pointer('move', 8, 8);
      await until(() => surface.setPreviewModel.mock.calls.length > 0);
      pointer('up', 8, 8);
      await until(() => dataLayer.importAsset.mock.calls.length > before);
      await until(() => !session.getState().saving);

      expect(savedField().paintAt(8, 8)).toBe(1);
    });

    it('should list the scene images a layer can use', async () => {
      files.set('assets/images/stone.png', png(256, 256));
      files.set('assets/images/notes.txt', new Uint8Array([1]));
      const session = await start();
      await session.perform({ type: 'listImages' });
      expect(session.getState().sceneImages).toContain('assets/images/stone.png');
      expect(session.getState().sceneImages).not.toContain('assets/images/notes.txt');
      session.dispose();
    });

    it('should copy a scene image in as the texture and rebake, in one undo step', async () => {
      files.set('assets/images/stone.png', png(256, 256));
      const session = await start();
      const chunkBefore = [...chunkSrcs()][0];
      const commits = dataLayer.importAsset.mock.calls.length;

      await session.perform({
        type: 'setLayerTexture',
        index: 0,
        image: { path: 'assets/images/stone.png' },
      });

      expect(session.getState().error).toBeNull();
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      const texture = settings().layers[0].texture;
      expect(texture).toMatch(new RegExp(`^${TEXTURE_DIR}/grass-[0-9a-f]{8}\\.png$`));
      expect(files.get(texture)).toEqual(png(256, 256));
      expect(committed().at(-1)).toEqual(expect.arrayContaining([texture, SETTINGS_PATH]));
      // Every cell shows the first layer, so its chunk is baked again.
      expect([...chunkSrcs()][0]).not.toBe(chunkBefore);
      expect(files.has('assets/images/stone.png')).toBe(true);
      session.dispose();
    });

    it('should take an imported file the same way', async () => {
      const session = await start();
      await session.perform({
        type: 'setLayerTexture',
        index: 2,
        image: { name: 'Mud.PNG', bytes: png(512, 512) },
      });
      expect(session.getState().error).toBeNull();
      expect(settings().layers[2].texture).toMatch(/\/rock-[0-9a-f]{8}\.png$/);
      session.dispose();
    });

    it('should resize an image outside the texture rules and say so', async () => {
      stubCanvas();
      try {
        const session = await start();
        await session.perform({
          type: 'setLayerTexture',
          index: 0,
          image: { name: 'huge.png', bytes: png(2048, 2048) },
        });
        expect(session.getState().error).toBeNull();
        expect(session.getState().hint).toBe(
          'huge.png was resized from 2048 × 2048 to 1024 × 1024 pixels: textures need each side a power of two, at most 1024.',
        );
        expect(files.get(settings().layers[0].texture)).toEqual(png(1024, 1024));
        session.dispose();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('should refuse a file that is not an image and say why', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({
        type: 'setLayerTexture',
        index: 0,
        image: { name: 'notes.png', bytes: new Uint8Array([1, 2, 3]) },
      });
      expect(session.getState().error).toMatch(/notes\.png could not be read as an image/);
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      expect(session.getState().status).toBe('ready');
      session.dispose();
    });

    it('should not read a scene file outside its read permissions', async () => {
      files.set('assets/scene/main.composite', new Uint8Array([1]));
      const session = await start();
      await session.perform({
        type: 'setLayerTexture',
        index: 0,
        image: { path: 'assets/scene/main.composite' },
      });
      expect(session.getState().error).toMatch(/may not access/);
      session.dispose();
    });

    it('should rename a layer and ignore an empty name', async () => {
      const session = await start();
      await session.perform({ type: 'renameLayer', index: 1, name: ' Wet  mud ' });
      expect(settings().layers[1].name).toBe('Wet mud');
      expect(session.getState().layers[1].name).toBe('Wet mud');
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'renameLayer', index: 1, name: '   ' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      session.dispose();
    });

    it('should show the layers again when an undo changed only terrain.json', async () => {
      const session = await start();
      const before = files.get(SETTINGS_PATH)!;
      await session.perform({ type: 'renameLayer', index: 1, name: 'Wet mud' });
      expect(files.get(SETTINGS_PATH)).not.toEqual(before);

      // What the editor's undo does to the files; no model changes, so no component either.
      files.set(SETTINGS_PATH, before);
      notifyHistoryApplied();

      await until(() => session.getState().layers[1].name === 'Dirt');
      session.dispose();
    });

    it('should remove a layer, show its ground as the first layer and save that paint', async () => {
      const session = await start();
      await paint(session, 1);
      expect(parcelsUsingLayer(savedField(), 1)).toHaveLength(1);
      const chunkBefore = [...chunkSrcs()][0];

      await session.perform({ type: 'removeLayer', index: 1 });

      expect(settings().layers.map(l => l.id)).toEqual(['grass', 'rock', 'sand']);
      expect(session.getState().layers).toHaveLength(3);
      const field = savedField();
      expect(parcelsUsingLayer(field, 1)).toEqual([]);
      expect(field.paint.every(p => p === 0)).toBe(true);
      expect([...chunkSrcs()][0]).not.toBe(chunkBefore);
      session.dispose();
    });

    it('should add a layer with the texture asked for, in one undo step', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'addLayer', texture: { builtin: 'snow' } });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 1);
      expect(settings().layers[4]).toMatchObject({
        name: 'Snow',
        texture: `${TEXTURE_DIR}/snow.jpg`,
      });
      expect(committed().at(-1)).toEqual(
        expect.arrayContaining([`${TEXTURE_DIR}/snow.jpg`, SETTINGS_PATH]),
      );
      expect(session.getState().brush.layer).toBe(4);

      await session.perform({
        type: 'addLayer',
        texture: { name: 'Wet mud.png', bytes: png(256, 256) },
      });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 2);
      const own = settings().layers[5];
      expect(own.name).toBe('Wet mud');
      expect(own.texture).toMatch(new RegExp(`^${TEXTURE_DIR}/layer-6-[0-9a-f]{8}\\.png$`));
      expect(files.get(own.texture)).toEqual(png(256, 256));

      files.set('assets/images/stone.png', png(128, 128));
      await session.perform({ type: 'addLayer', texture: { path: 'assets/images/stone.png' } });
      expect(settings().layers[6].name).toBe('stone');
      session.dispose();
    });

    it('should turn a layer into a cover, change it and take it away, one undo step each', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'setLayerCover', index: 3, preset: 'snow' });
      expect(settings().layers[3]).toMatchObject({
        name: 'Snow',
        texture: `${TEXTURE_DIR}/snow.jpg`,
        cover: { depth: 0.15, maxSlope: 35 },
      });
      await session.perform({ type: 'setLayerCover', index: 3, preset: 'sand' });
      expect(settings().layers[3]).toMatchObject({
        name: 'Sand',
        texture: `${TEXTURE_DIR}/sand.jpg`,
        cover: { depth: 0.05, maxSlope: 20 },
      });
      await session.perform({ type: 'setLayerCover', index: 3, preset: null });
      expect(settings().layers[3].cover).toBeUndefined();
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits + 3);
      session.dispose();
    });

    it('should add no layer when its image is refused', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({
        type: 'addLayer',
        texture: { name: 'notes.png', bytes: new Uint8Array([1, 2, 3]) },
      });
      expect(session.getState().error).toMatch(/could not be read as an image/);
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      expect(settings().layers).toHaveLength(4);
      session.dispose();
    });

    it('should keep at least one layer and at most eight', async () => {
      const session = await start();
      await session.perform({ type: 'removeLayer', index: 3 });
      await session.perform({ type: 'addLayer' });
      let layers = settings().layers;
      expect(layers).toHaveLength(4);
      expect(layers[3]).toMatchObject({ id: 'layer-4', name: 'Layer 4', edge: DEFAULT_LAYER_EDGE });
      // It starts with the starter texture no layer showed.
      expect(layers[3].texture).toBe(`${TEXTURE_DIR}/sand.jpg`);
      expect(session.getState().brush.layer).toBe(3);

      for (let i = 0; i < 4; i++) await session.perform({ type: 'addLayer' });
      expect(settings().layers).toHaveLength(8);
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'addLayer' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);
      layers = settings().layers;
      expect(layers).toHaveLength(8);

      for (let i = 0; i < 7; i++) await session.perform({ type: 'removeLayer', index: 0 });
      const before = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'removeLayer', index: 0 });
      expect(dataLayer.importAsset.mock.calls.length).toBe(before);
      expect(settings().layers).toHaveLength(1);
      session.dispose();
    });
  });

  describe('when a save fails with later edits waiting behind it', () => {
    const parcel = { x: 0, y: 0 };
    const saved = () => {
      const field = new TerrainField({ base: parcel, parcels: [parcel] }, undefined, 0.25);
      const bytes = files.get(sourcePath(parcel));
      if (bytes) decodeParcelInto(field, parcel, bytes);
      return field;
    };
    const savedCopies = () => decodeScatter(files.get(scatterPath(parcel))!);

    /** Make the next save wait; `fail` rejects it. */
    const holdSave = () => {
      let fail = () => {};
      const calls = dataLayer.importAsset.mock.calls.length;
      dataLayer.importAsset.mockImplementationOnce(
        () => new Promise((_, reject) => (fail = () => reject(new Error('The disk is full')))),
      );
      return {
        started: () => until(() => dataLayer.importAsset.mock.calls.length > calls),
        fail: () => fail(),
      };
    };
    const hold = async (x: number, z: number, ms: number) => {
      pointer('move', x, z);
      pointer('down', x, z);
      await new Promise(r => setTimeout(r, ms));
    };
    const press = async (x: number, z: number, ms: number) => {
      await hold(x, z, ms);
      pointer('up', x, z);
    };
    /** Start a layer edit whose save waits, so what comes next is queued behind it. */
    const failingEdit = async (session: Awaited<ReturnType<typeof start>>) => {
      const save = holdSave();
      void session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
      await save.started();
      return save;
    };
    const raise = { kind: 'raise', radius: 3, strength: 1 } as const;

    it('should keep a queued stroke in the ground the next stroke saves', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = await failingEdit(session);
      await press(8, 8, 400);
      save.fail();
      await session.settled!();
      const height = saved().sample(8, 8);
      expect(height).toBeGreaterThan(0.5);

      await stroke(session, 3, 3, 100);
      expect(saved().sample(3, 3)).toBeGreaterThan(0);
      expect(saved().sample(8, 8)).toBeCloseTo(height, 5);
      await session.dispose();
    });

    it('should draw the queued stroke again after the reload took its preview away', async () => {
      Object.assign(surface, { preview: 'mesh' });
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = await failingEdit(session);
      await press(8, 8, 200);
      const meshes = () =>
        surface.setPreviewMesh.mock.calls.filter(([id]) => id === 'terrain:0,0').map(c => c[1]);
      await until(() => meshes().at(-1) != null);
      const second = dataLayer.importAsset.getMockImplementation()!;
      let release = () => {};
      dataLayer.importAsset.mockImplementationOnce(async (req: unknown) => {
        await new Promise<void>(resolve => (release = resolve));
        return second(req);
      });
      const calls = dataLayer.importAsset.mock.calls.length;
      save.fail();
      await until(() => dataLayer.importAsset.mock.calls.length > calls);
      await until(() => meshes().at(-1) != null);
      expect(meshes()).toContain(null);
      release();
      await session.dispose();
    });

    it('should keep only the queued stroke when it lies over the one that failed', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = holdSave();
      await press(8, 8, 500);
      await save.started();
      await press(9, 8, 200);
      save.fail();
      await session.settled!();
      // The failed stroke's far side is gone, and no step is left where the two met.
      const ground = saved();
      expect(ground.sample(5.5, 8)).toBe(0);
      expect(ground.sample(9, 8)).toBeGreaterThan(0.1);
      const alone = ground.sample(9, 8);

      await stroke(session, 3, 3, 50);
      expect(saved().sample(9, 8)).toBeCloseTo(alone, 5);
      await session.dispose();
    });

    it('should not add a queued stroke twice when an earlier save already wrote it', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      // Waits, then succeeds: the stroke is released before the layer edit after it runs.
      let release = () => {};
      const write = dataLayer.importAsset.getMockImplementation()!;
      dataLayer.importAsset.mockImplementationOnce(async (req: unknown) => {
        await new Promise<void>(resolve => (release = resolve));
        return write(req);
      });
      const calls = dataLayer.importAsset.mock.calls.length;
      void session.perform({ type: 'setLayerEdge', index: 0, edge: 1 });
      await until(() => dataLayer.importAsset.mock.calls.length > calls);
      void session.perform({ type: 'setLayerEdge', index: 0, edge: 0.5 });
      void session.perform({ type: 'setLayerEdge', index: 0, edge: 0.8 });
      await press(8, 8, 300);
      let written = 0;
      dataLayer.importAsset.mockImplementationOnce(async (req: unknown) => {
        const result = await write(req);
        written = saved().sample(8, 8);
        return result;
      });
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      release();
      await session.settled!();
      expect(written).toBeGreaterThan(0.1);
      expect(saved().sample(8, 8)).toBeCloseTo(written, 5);
      await session.dispose();
    });

    it('should make a queued stroke once on ground read again after a save that worked', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = await failingEdit(session);
      void session.perform({ type: 'sync' });
      await session.perform({ type: 'setView', showReadout: true });
      await press(8, 8, 300);
      pointer('move', 8, 8);
      const drawn = session.getState().readout!.height;
      expect(drawn).toBeGreaterThan(0.1);
      save.fail();
      await session.settled!();
      const height = saved().sample(8, 8);
      expect(height).toBeCloseTo(drawn, 1);

      await stroke(session, 3, 3, 50);
      expect(saved().sample(8, 8)).toBeCloseTo(height, 5);
      await session.dispose();
    });

    it('should keep a stroke still held while the scene is read again', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = await failingEdit(session);
      await hold(8, 8, 400);
      pointer('move', 3, 3);
      await new Promise(r => setTimeout(r, 100));
      save.fail();
      await until(() => session.getState().error === 'The disk is full');
      await new Promise(r => setTimeout(r, 100));
      pointer('up', 3, 3);
      await session.settled!();
      expect(saved().sample(8, 8)).toBeGreaterThan(0.5);
      expect(saved().sample(3, 3)).toBeGreaterThan(0.1);
      await session.dispose();
    });

    /** Make the next save wait, then succeed. */
    const slowSave = () => {
      let release = () => {};
      const write = dataLayer.importAsset.getMockImplementation()!;
      const calls = dataLayer.importAsset.mock.calls.length;
      dataLayer.importAsset.mockImplementationOnce(async (req: unknown) => {
        await new Promise<void>(resolve => (release = resolve));
        return write(req);
      });
      return {
        started: () => until(() => dataLayer.importAsset.mock.calls.length > calls),
        release: () => release(),
      };
    };
    const edge = (session: Awaited<ReturnType<typeof start>>, value: number) =>
      void session.perform({ type: 'setLayerEdge', index: 0, edge: value });
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

    it('should keep the end of a stroke released while a save holds only its start', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const first = slowSave();
      edge(session, 1);
      await first.started();
      edge(session, 0.5);
      edge(session, 0.8);
      await hold(8, 8, 200);
      const second = slowSave();
      first.release();
      await second.started();
      pointer('move', 3, 3);
      await wait(300);
      pointer('up', 3, 3);
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      second.release();
      await session.settled!();
      expect(saved().sample(3, 3)).toBeGreaterThan(0.3);
      expect(saved().sample(8, 8)).toBeGreaterThan(0.3);
      await session.dispose();
    });

    it.each([
      ['', false],
      [' after the edges changed', true],
    ])(
      'should keep the start of a held stroke that an older stroke saved over%s',
      async (_, edges) => {
        // Where model files preview a stroke, the older stroke's save waits for this one's release.
        surface = { ...surface, preview: 'mesh' } as any;
        const session = await start();
        await session.perform({ type: 'setBrush', brush: raise });
        const first = slowSave();
        edge(session, 1);
        await first.started();
        edge(session, 0.5);
        if (edges) void session.perform({ type: 'setEdges', edges: { lock: true, falloff: 1 } });
        await press(13, 13, 100);
        edge(session, 0.8);
        // The second layer edit saves this stroke's start; the older stroke then saves without it.
        await hold(8, 8, 300);
        const write = dataLayer.importAsset.getMockImplementation()!;
        for (let saves = edges ? 3 : 2; saves > 0; saves--)
          dataLayer.importAsset.mockImplementationOnce(write);
        dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
        first.release();
        pointer('move', 3, 3);
        await until(() => session.getState().error === 'The disk is full');
        await wait(100);
        pointer('up', 3, 3);
        await session.settled!();
        expect(saved().sample(8, 8)).toBeGreaterThan(0.5);
        expect(saved().sample(13, 13)).toBeGreaterThan(0.1);
        await session.dispose();
      },
    );

    it('should leave other paint alone when a layer removal fails under a held stroke', async () => {
      const session = await start();
      await session.perform({ type: 'setMode', mode: 'paint' });
      await session.perform({ type: 'setBrush', brush: { radius: 2, layer: 2 } });
      await stroke(session, 3, 3, 60);
      await session.perform({ type: 'setMode', mode: 'sculpt' });
      await session.perform({ type: 'setBrush', brush: raise });
      const first = slowSave();
      edge(session, 1);
      await first.started();
      void session.perform({ type: 'removeLayer', index: 1 });
      await hold(12, 12, 200);
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      first.release();
      await until(() => session.getState().error === 'The disk is full');
      await wait(100);
      pointer('up', 12, 12);
      await session.settled!();
      expect(saved().paintAt(3, 3)).toBe(2);
      expect(saved().sample(12, 12)).toBeGreaterThan(0.3);
      await session.dispose();
    });

    it('should drop a failed paint from an image under a held stroke', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const first = slowSave();
      edge(session, 1);
      await first.started();
      const image = { width: 1, height: 1, data: new Float32Array([1]) } as any;
      void session.perform({
        type: 'paintLayerFromImage',
        index: 2,
        image,
        fit: 'stretch',
        threshold: 0.5,
      } as any);
      await hold(12, 12, 200);
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      first.release();
      await until(() => session.getState().error === 'The disk is full');
      await wait(100);
      pointer('up', 12, 12);
      await session.settled!();
      expect(saved().paintAt(3, 3)).toBe(0);
      expect(saved().sample(12, 12)).toBeGreaterThan(0.3);
      await session.dispose();
    });

    it('should not save a parcel flat when its file fails to read after a failed save', async () => {
      const session = await start();
      await session.perform({ type: 'fill', height: 3 });
      await session.perform({ type: 'setBrush', brush: raise });
      const read = dataLayer.getFile.getMockImplementation()!;
      const save = await failingEdit(session);
      await press(12, 12, 200);
      dataLayer.getFile.mockImplementation(async (req: { path: string }) => {
        if (req.path === sourcePath(parcel)) throw new Error('EBUSY');
        return read(req);
      });
      save.fail();
      await session.settled!();
      dataLayer.getFile.mockImplementation(read);
      expect(session.getState().status).toBe('error');
      expect(saved().sample(3, 3)).toBeCloseTo(3, 2);

      await session.perform({ type: 'reload' });
      expect(session.getState().status).toBe('ready');
      await stroke(session, 12, 12, 100);
      expect(saved().sample(3, 3)).toBeCloseTo(3, 2);
      await session.dispose();
    });

    /** Make every read of a file fail; the function given back ends that. */
    const failReads = (path: string) => {
      const read = dataLayer.getFile.getMockImplementation()!;
      dataLayer.getFile.mockImplementation(async (req: { path: string }) => {
        if (req.path === path) throw new Error('EBUSY');
        return read(req);
      });
      return () => void dataLayer.getFile.mockImplementation(read);
    };

    it.each(['up', 'leave'] as const)(
      'should end a held stroke on pointer %s while the ground could not be read',
      async phase => {
        const session = await start();
        await session.perform({ type: 'fill', height: 3 });
        await session.perform({ type: 'setBrush', brush: raise });
        const save = await failingEdit(session);
        await hold(4, 4, 100);
        const readAgain = failReads(sourcePath(parcel));
        save.fail();
        await until(() => session.getState().status === 'error');
        await session.settled!();
        pointer(phase, 4, 4);
        readAgain();
        await session.perform({ type: 'reload' });
        const writes = dataLayer.importAsset.mock.calls.length;
        pointer('move', 12, 12);
        await wait(200);
        pointer('up', 12, 12);
        await session.settled!();
        expect(saved().sample(12, 12)).toBeCloseTo(3, 2);
        expect(dataLayer.importAsset.mock.calls.length).toBe(writes);
        await session.dispose();
      },
    );

    it.each([
      ['settings', [SETTINGS_PATH]],
      ['settings and ground', [SETTINGS_PATH, sourcePath({ x: 0, y: 0 })]],
      ['ground', [sourcePath({ x: 0, y: 0 })]],
    ])('should keep the saved settings when the %s fail to read', async (_, paths) => {
      const session = await start();
      await session.perform({ type: 'removeLayer', index: 1 });
      const layers = () => decodeSettings(files.get(SETTINGS_PATH)!).layers.map(l => l.id);
      const before = layers();
      await session.perform({ type: 'setBrush', brush: raise });
      const save = await failingEdit(session);
      await press(8, 8, 200);
      void session.perform({ type: 'setEdges', edges: { lock: false, falloff: 1 } });
      const text = new TextDecoder().decode(files.get(SETTINGS_PATH)!);
      const again = paths.map(failReads);
      save.fail();
      await session.settled!();
      again.reverse().forEach(readAgain => readAgain());
      expect(session.getState().status).toBe('error');
      expect(session.getState().error).toBe('The disk is full');
      expect(new TextDecoder().decode(files.get(SETTINGS_PATH)!)).toBe(text);

      await session.perform({ type: 'reload' });
      expect(session.getState().layers.map(l => l.id)).toEqual(before);
      await stroke(session, 8, 8, 100);
      expect(layers()).toEqual(before);
      await session.dispose();
    });

    it('should not save from a job still running when the terrain is loaded again', async () => {
      const bushPath = 'assets/models/bush.glb';
      files.set(bushPath, bush());
      const session = await start();
      const text = () => new TextDecoder().decode(files.get(SETTINGS_PATH)!);
      const first = slowSave();
      edge(session, 1);
      await first.started();
      void session.perform({ type: 'removeLayer', index: 1 });
      void session.perform({ type: 'addScatterModel', source: { src: bushPath } });
      // The removal's save fails and so does reading the settings: memory lacks the layer.
      const read = dataLayer.getFile.getMockImplementation()!;
      let importing = false;
      let imported = () => {};
      let broken = true;
      dataLayer.getFile.mockImplementation(async (req: { path: string }) => {
        if (req.path === SETTINGS_PATH && broken) throw new Error('EBUSY');
        if (req.path === bushPath && !importing) {
          importing = true;
          await new Promise<void>(resolve => (imported = resolve));
        }
        return read(req);
      });
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      first.release();
      await until(() => importing);
      expect(session.getState().status).toBe('error');
      const before = text();

      broken = false;
      const reloaded = session.perform({ type: 'reload' });
      imported();
      await reloaded;
      expect(session.getState().status).toBe('ready');
      expect(text()).toBe(before);
      expect(session.getState().layers).toHaveLength(decodeSettings(null).layers.length);
      await session.dispose();
    });

    it('should leave the ground alone under a stroke held while it could not be read', async () => {
      const session = await start();
      await session.perform({ type: 'fill', height: 3 });
      await session.perform({ type: 'setBrush', brush: raise });
      const first = slowSave();
      edge(session, 1);
      await first.started();
      await press(4, 4, 200);
      await hold(12, 12, 100);
      // The save of the stroke at 4,4 fails, and so does reading the ground after it.
      const read = dataLayer.getFile.getMockImplementation()!;
      dataLayer.getFile.mockImplementation(async (req: { path: string }) => {
        if (req.path === sourcePath(parcel)) throw new Error('EBUSY');
        return read(req);
      });
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      first.release();
      await until(() => session.getState().status === 'error');
      dataLayer.getFile.mockImplementation(read);
      await session.perform({ type: 'reload' });
      expect(session.getState().status).toBe('ready');

      await wait(100);
      dataLayer.importAsset.mockRejectedValueOnce(new Error('No connection'));
      edge(session, 0.5);
      await until(() => session.getState().error === 'No connection');
      await wait(100);
      pointer('up', 12, 12);
      await session.settled!();
      expect(saved().sample(4, 4)).toBeCloseTo(3, 2);
      expect(saved().sample(12, 12)).toBeGreaterThan(3.1);
      await session.dispose();
    });

    it.each([
      ['fill', { type: 'fill', height: 5 }],
      ['raise', { type: 'raiseBase', amount: 5, moveItems: false }],
    ] as const)(
      'should drop a failed %s of all the ground under a held stroke',
      async (_, action) => {
        const session = await start();
        await session.perform({ type: 'setBrush', brush: raise });
        const first = slowSave();
        edge(session, 1);
        await first.started();
        void session.perform(action);
        await hold(8, 8, 200);
        dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
        first.release();
        await until(() => session.getState().error === 'The disk is full');
        await wait(200);
        pointer('up', 8, 8);
        await session.settled!();
        expect(saved().sample(14, 14)).toBe(0);
        expect(saved().sample(8, 8)).toBeGreaterThan(0.3);
        expect(saved().sample(8, 8)).toBeLessThan(5);
        await session.dispose();
      },
    );

    it('should not add a queued stroke twice when the failed save had written its files', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      const first = slowSave();
      edge(session, 1);
      await first.started();
      edge(session, 0.5);
      await press(8, 8, 300);
      const write = dataLayer.importAsset.getMockImplementation()!;
      let written = 0;
      dataLayer.importAsset.mockImplementationOnce(async (req: unknown) => {
        await write(req);
        written = saved().sample(8, 8);
        throw new Error('The connection closed');
      });
      first.release();
      await session.settled!();
      expect(written).toBeGreaterThan(0.1);
      expect(saved().sample(8, 8)).toBeCloseTo(written, 5);
      await session.dispose();
    });

    it('should keep the slope mask of a held stroke as the stroke found the ground', async () => {
      const session = await start();
      await session.perform({ type: 'setBrush', brush: raise });
      await session.perform({ type: 'setMask', tab: 'sculpt', mask: { slopeMax: 10 } });
      const save = await failingEdit(session);
      await hold(8, 8, 300);
      save.fail();
      await until(() => session.getState().error === 'The disk is full');
      await session.perform({ type: 'setView', showReadout: true });
      // The slope of what the stroke raised so far is far over the mask's: it still rises.
      pointer('move', 9, 8);
      const height = () => {
        pointer('move', 9, 8);
        return session.getState().readout!.height;
      };
      await wait(50);
      const before = height();
      await wait(200);
      expect(height()).toBeGreaterThan(before + 0.2);
      pointer('up', 9, 8);
      await session.dispose();
    });

    it('should keep a parcel whose file fails to read when the terrain is fitted', async () => {
      const session = await start();
      await session.perform({ type: 'fill', height: 3 });
      const read = dataLayer.getFile.getMockImplementation()!;
      dataLayer.getFile.mockImplementationOnce(async (req: { path: string }) => {
        if (req.path === sourcePath(parcel)) throw new Error('EBUSY');
        return read(req);
      });
      await session.perform({ type: 'sync' });
      expect(saved().sample(8, 8)).toBeCloseTo(3, 2);
      await session.dispose();
    });

    it('should keep a queued ramp', async () => {
      const session = await start();
      await session.perform({ type: 'fill', height: 2 });
      await session.perform({ type: 'setBrush', brush: raise });
      await stroke(session, 12, 8, 400);
      await session.perform({ type: 'setBrush', brush: { kind: 'ramp', radius: 1 } });
      const save = await failingEdit(session);
      const before = saved().sample(8, 8);
      for (const x of [4, 12]) {
        pointer('move', x, 8);
        pointer('down', x, 8);
        pointer('up', x, 8);
      }
      save.fail();
      await session.settled!();
      expect(saved().sample(8, 8)).toBeGreaterThan(before + 0.1);
      await session.dispose();
    });

    it('should keep queued paint, on the layer it was painted with', async () => {
      const session = await start();
      const layers = session.getState().layers.length;
      const save = holdSave();
      void session.perform({ type: 'removeLayer', index: 1 });
      await save.started();
      await session.perform({ type: 'setMode', mode: 'paint' });
      // The third layer is the second one while the removal is being saved.
      await session.perform({ type: 'setBrush', brush: { radius: 2, layer: 1 } });
      await press(8, 8, 60);
      save.fail();
      await session.settled!();
      expect(session.getState().layers).toHaveLength(layers);
      expect(saved().paintAt(8, 8)).toBe(2);

      await stroke(session, 3, 3, 60);
      expect(saved().paintAt(8, 8)).toBe(2);
      await session.dispose();
    });

    it('should keep queued copies once, and what a queued stroke erased gone', async () => {
      files.set('assets/models/bush.glb', bush());
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await session.perform({ type: 'setBrush', brush: { radius: 2, strength: 1 } });
      await stroke(session, 4, 4, 150);
      const first = savedCopies();
      expect(first.length).toBeGreaterThan(0);

      let save = await failingEdit(session);
      await press(12, 12, 150);
      const placed = [...session.getState().scatter].length;
      expect(placed).toBe(1);
      save.fail();
      await session.settled!();
      const both = savedCopies();
      expect(both.length).toBeGreaterThan(first.length);
      expect(new Set(both.map(c => `${c.x},${c.z}`)).size).toBe(both.length);
      expect(session.getState().scatter[0].copies).toBe(both.length);
      expect(srcsMatching(/scatter\/0_0-bush\./)).toHaveLength(1);

      save = await failingEdit(session);
      const shift = { shift: true, ctrl: false, alt: false };
      pointer('move', 4, 4, shift);
      pointer('down', 4, 4, shift);
      await new Promise(r => setTimeout(r, 80));
      pointer('up', 4, 4, shift);
      save.fail();
      await session.settled!();
      expect(savedCopies()).toHaveLength(both.length - first.length);
      expect(session.getState().scatter[0].copies).toBe(both.length - first.length);
      await session.dispose();
    });

    it('should keep the models of copies when removing one fails under a held stroke', async () => {
      files.set('assets/models/bush.glb', bush());
      files.set('assets/models/fern.glb', bush());
      const session = await start();
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/bush.glb' } });
      await session.perform({ type: 'addScatterModel', source: { src: 'assets/models/fern.glb' } });
      await session.perform({ type: 'setMode', mode: 'scatter' });
      await session.perform({ type: 'setBrush', brush: { radius: 2, strength: 1, model: 1 } });
      await stroke(session, 4, 4, 150);
      const before = savedCopies().length;
      expect(before).toBeGreaterThan(0);

      const first = slowSave();
      edge(session, 1);
      await first.started();
      void session.perform({ type: 'removeScatterModel', index: 0 });
      await hold(12, 12, 200);
      dataLayer.importAsset.mockRejectedValueOnce(new Error('The disk is full'));
      first.release();
      await until(() => session.getState().error === 'The disk is full');
      pointer('up', 12, 12);
      await session.settled!();
      expect(session.getState().scatter.map(m => m.id)).toEqual(['bush', 'fern']);
      expect(savedCopies().length).toBeGreaterThan(before);
      expect(new Set(savedCopies().map(c => c.model))).toEqual(new Set([1]));
      await session.dispose();
    });

    it('should stop showing the preview model of a stroke whose save failed', async () => {
      const session = await start();
      const save = holdSave();
      pointer('move', 8, 8);
      pointer('down', 8, 8);
      await until(() => surface.setPreviewModel.mock.calls.length > 0);
      pointer('up', 8, 8);
      await save.started();
      save.fail();
      await session.settled!();
      expect(surface.setPreviewModel.mock.calls.at(-1)![1]).toBeNull();
      await session.dispose();
    });
  });
});
