import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { vi } from 'vitest';

import type { RendererToolSurface, ToolPointerEvent } from '../../renderer/types';
import { createComponents, createEditorComponents } from '../../sdk/components';
import { addChild } from '../../sdk/operations/add-child';
import { removeEntity } from '../../sdk/operations/remove-entity';
import { createToolContext } from '../context';
import type { ToolDataLayer } from '../context';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { ToolManifest } from '../manifest';
import {
  CHUNK_DIR,
  SETTINGS_PATH,
  TERRAIN_DIR,
  TEXTURE_DIR,
  decodeParcelInto,
  decodeSettings,
  sourcePath,
} from './codec';
import { TerrainField } from './field';
import { parcelsUsingLayer } from './layer-edits';
import { GLTF, GROUND, LOCK, TILE, TRANSFORM, startTerrainSession } from './session';

const manifest: ToolManifest = {
  id: 'dcl.terrain',
  name: 'Terrain',
  version: '1.0.0',
  apiVersion: EDITOR_TOOL_API_VERSION,
  permissions: {
    files: [`${TERRAIN_DIR}/**`],
    readFiles: ['assets/**/*.png', 'assets/**/*.jpg', 'assets/**/*.jpeg'],
    components: [TRANSFORM, GLTF, LOCK, GROUND, TILE],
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
  return bytes;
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
  const pointer = (phase: ToolPointerEvent['phase'], x: number, z: number) =>
    listener?.({
      phase,
      ray: { origin: { x, y: 50, z }, direction: { x: 0, y: -1, z: 0 } },
      button: phase === 'move' ? -1 : 0,
      modifiers: { shift: false, ctrl: false, alt: false },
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
      setOverlay: vi.fn(),
      setPreviewMesh: vi.fn(),
      setPreviewModel: vi.fn(),
      setEntitiesHidden: vi.fn(),
    } as any;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const start = async () => {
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
    await session.perform({ type: 'create', replaceGround: false });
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

  it('should keep chunk files that were on disk before, which undo may need', async () => {
    const session = await start();
    const before = chunkFiles();
    pointer('move', 8, 8);
    pointer('down', 8, 8);
    await until(() => surface.setPreviewModel.mock.calls.length > 1);
    pointer('up', 8, 8);
    await until(
      () => surface.setPreviewModel.mock.calls.at(-1)?.[1] === null && !session.getState().saving,
    );

    for (const path of before) expect(files.has(path)).toBe(true);
    session.dispose();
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
  describe('when editing paint layers', () => {
    const settings = () => decodeSettings(files.get(SETTINGS_PATH) ?? null);
    const committed = () =>
      dataLayer.importAsset.mock.calls.map(([{ content }]) => [
        ...(content as Map<string, Uint8Array>).keys(),
      ]);
    /** Paint a patch of the parcel with a layer, as a creator would. */
    const paint = async (session: Awaited<ReturnType<typeof start>>, layer: number) => {
      await session.perform({ type: 'setBrush', brush: { kind: 'paint', layer } });
      const before = dataLayer.importAsset.mock.calls.length;
      pointer('move', 8, 8);
      pointer('down', 8, 8);
      await until(() => surface.setPreviewModel.mock.calls.length > 0);
      pointer('up', 8, 8);
      await until(() => dataLayer.importAsset.mock.calls.length > before);
      await until(() => !session.getState().saving);
    };
    const savedField = () => {
      const field = new TerrainField({ base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] });
      decodeParcelInto(field, { x: 0, y: 0 }, files.get(sourcePath({ x: 0, y: 0 }))!);
      return field;
    };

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

    it('should refuse an image outside the texture rules and say why', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({
        type: 'setLayerTexture',
        index: 0,
        image: { name: 'huge.png', bytes: png(2048, 2048) },
      });
      expect(session.getState().error).toBe(
        'huge.png is 2048 × 2048 pixels; textures can be at most 1024 pixels on a side.',
      );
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

    it('should keep at least one layer and at most four', async () => {
      const session = await start();
      const commits = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'addLayer' });
      expect(dataLayer.importAsset.mock.calls.length).toBe(commits);

      await session.perform({ type: 'removeLayer', index: 3 });
      await session.perform({ type: 'addLayer' });
      const layers = settings().layers;
      expect(layers).toHaveLength(4);
      expect(layers[3]).toMatchObject({ id: 'layer-4', name: 'Layer 4' });
      // It starts with the starter texture no layer showed.
      expect(layers[3].texture).toBe(`${TEXTURE_DIR}/sand.jpg`);
      expect(session.getState().brush.layer).toBe(3);

      for (let i = 0; i < 3; i++) await session.perform({ type: 'removeLayer', index: 0 });
      const before = dataLayer.importAsset.mock.calls.length;
      await session.perform({ type: 'removeLayer', index: 0 });
      expect(dataLayer.importAsset.mock.calls.length).toBe(before);
      expect(settings().layers).toHaveLength(1);
      session.dispose();
    });
  });
});
