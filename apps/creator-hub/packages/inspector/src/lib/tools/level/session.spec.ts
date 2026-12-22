import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { vi } from 'vitest';

import type { RendererToolSurface, ToolKeyEvent, ToolPointerEvent } from '../../renderer/types';
import { createComponents, createEditorComponents } from '../../sdk/components';
import { addChild } from '../../sdk/operations/add-child';
import { duplicateEntity } from '../../sdk/operations/duplicate-entity';
import { removeEntity } from '../../sdk/operations/remove-entity';
import type { ToolDataLayer } from '../context';
import { createToolContext } from '../context';
import { levelTool } from './index';
import { readBlock } from './block';
import { GLTF, TRANSFORM, startLevelSession } from './session';
import { volume } from './solid';

const until = async (check: () => boolean) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 3000) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 5));
  }
};

describe('the level editor session', () => {
  let engine: IEngine;
  let files: Map<string, Uint8Array>;
  let pointer: ((event: ToolPointerEvent) => void) | null;
  let key: ((event: ToolKeyEvent) => boolean | void) | null;
  let importAsset: ReturnType<typeof vi.fn>;
  let removeFiles: ReturnType<typeof vi.fn>;
  let open: () => ReturnType<typeof startLevelSession>;
  let shown: Array<() => void>;
  let surface: { [K in keyof RendererToolSurface]: any };
  let session: Awaited<ReturnType<typeof startLevelSession>>;

  const gltf = () => engine.getComponent(GLTF) as any;
  const models = () =>
    Array.from(engine.getEntitiesWith(gltf()), ([entity, value]) => ({
      entity,
      src: (value as any).src as string,
    }));
  const volumeOf = (src: string) =>
    readBlock(files.get(src)!)!.shapes.reduce((sum, { solid }) => sum + volume(solid), 0);

  /** Aim from `from` at `to`. */
  const send = (phase: ToolPointerEvent['phase'], from: number[], to: number[], shift = false) => {
    const [x, y, z] = to.map((n, i) => n - from[i]);
    pointer!({
      phase,
      ray: { origin: { x: from[0], y: from[1], z: from[2] }, direction: { x, y, z } },
      button: phase === 'move' ? -1 : 0,
      modifiers: { shift, ctrl: false, alt: false },
    });
  };
  const EYE = [5, 10, -10];

  const drawBox = async (dx = 0) => {
    const at = (x: number, y: number, z: number) => [x + dx, y, z];
    send('down', EYE, at(4, 0, 4));
    send('move', EYE, at(6.1, 0, 5));
    send('up', EYE, at(6.1, 0, 5));
    send('move', EYE, at(6, 2, 5));
    send('down', EYE, at(6, 2, 5));
    send('up', EYE, at(6, 2, 5));
    await session.settled!();
  };
  /** Drag the face at `at` until the pointer aims at `to`. */
  const drag = async (at: number[], to: number[]) => {
    send('down', EYE, at);
    send('move', EYE, to);
    send('up', EYE, to);
    await session.settled!();
  };

  beforeEach(async () => {
    engine = Engine();
    createComponents(engine);
    const editor = createEditorComponents(engine);
    editor.Scene.create(engine.RootEntity, {
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
    } as any);
    files = new Map();
    shown = [];
    importAsset = vi.fn(async ({ content }: { content: Map<string, Uint8Array> }) => {
      for (const [path, bytes] of content) files.set(path, bytes);
    });
    surface = {
      preview: 'mesh',
      capturePointer: vi.fn(),
      onPointer: (cb: any) => {
        pointer = cb;
        return () => (pointer = null);
      },
      onKey: (cb: any) => {
        key = cb;
        return () => (key = null);
      },
      setOverlay: vi.fn(),
      setPreviewMesh: vi.fn(),
      setEntitiesHidden: vi.fn(),
      whenModelShown: vi.fn(
        () => new Promise(resolve => shown.push(() => resolve('shown' as const))),
      ),
    } as any;
    removeFiles = vi.fn(async ({ filePaths }: { filePaths: string[] }) => {
      for (const path of filePaths) files.delete(path);
    });
    open = () =>
      startLevelSession(
        createToolContext({
          manifest: levelTool.manifest,
          engine,
          operations: {
            addChild: addChild(engine),
            removeEntity: removeEntity(engine),
            dispatch: async () => void (await engine.update(1)),
          } as any,
          dataLayer: {
            getFile: async ({ path }: { path: string }) => {
              const content = files.get(path);
              if (!content) throw new Error('ENOENT');
              return { content };
            },
            importAsset,
            getFilesSizes: async ({ path, ignore: _ }: { path: string; ignore: string[] }) => ({
              files: [...files]
                .filter(([p]) => p.startsWith(path))
                .map(([p, bytes]) => ({ path: p, size: bytes.length })),
            }),
            removeFiles,
          } as unknown as ToolDataLayer,
          surface: surface as any,
        }),
      );
    session = await open();
  });

  it('should save a drawn box as one model with a collider the player meets', async () => {
    await drawBox();

    expect(importAsset).toHaveBeenCalledTimes(1);
    const [{ entity, src }] = models();
    expect(gltf().get(entity)).toMatchObject({
      visibleMeshesCollisionMask: 0,
      invisibleMeshesCollisionMask: 3,
    });
    expect((engine.getComponent(TRANSFORM) as any).get(entity).position).toMatchObject({
      x: 5,
      y: 0,
      z: 4.5,
    });
    expect(volumeOf(src)).toBeCloseTo(4);
  });

  it('should make nothing from a click, or after Esc', async () => {
    send('down', EYE, [4, 0, 4]);
    send('up', EYE, [4, 0, 4]);
    send('down', EYE, [4, 0, 4]);
    send('move', EYE, [6, 0, 6]);
    const esc = { key: 'Escape', modifiers: { shift: false, ctrl: false, alt: false } };
    expect(key!(esc)).toBe(true);
    send('up', EYE, [6, 0, 6]);
    await session.settled!();
    expect(models()).toHaveLength(0);
    expect(key!(esc)).toBe(false);
  });

  it('should keep the preview until the viewport shows the saved model', async () => {
    await drawBox();
    const [{ entity }] = models();
    const removed = () =>
      surface.setPreviewMesh.mock.calls.some(
        ([id, mesh]: any[]) => id.startsWith('level:block') && mesh === null,
      );
    expect(removed()).toBe(false);
    shown[0]();
    await until(removed);
    expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith([entity], false);
  });

  it('should pull a face with one save, keeping the old model file for undo', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    await session.perform({ type: 'mode', mode: 'push' });
    await drag([5, 2, 4.5], [5, 3, 4.5]);

    expect(importAsset).toHaveBeenCalledTimes(2);
    const [after] = models();
    expect(after.entity).toBe(entity);
    expect(after.src).not.toBe(src);
    expect(files.has(src)).toBe(true);
    expect(volumeOf(after.src)).toBeCloseTo(6);
    expect(session.getState().selected).toMatchObject({ faces: 6, edges: 12 });
  });

  it('should pull from the restored shape after an undo', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    await session.perform({ type: 'mode', mode: 'push' });
    await drag([5, 2, 4.5], [5, 3, 4.5]);
    gltf().getMutable(entity).src = src;
    await engine.update(1);
    await session.settled!();
    await drag([5, 2, 4.5], [5, 2.5, 4.5]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(5);
  });

  it('should edit a block placed from a custom item, saving outside the item', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    const inItem = src.replace('assets/level', 'custom/my_item');
    files.set(inItem, files.get(src)!);
    gltf().getMutable(entity).src = inItem;
    await engine.update(1);
    await session.settled!();
    await session.perform({ type: 'mode', mode: 'push' });
    await drag([5, 2, 4.5], [5, 3, 4.5]);
    expect(models()[0].src).toMatch(/^assets\/level\/block-/);
    expect(volumeOf(models()[0].src)).toBeCloseTo(6);
    expect(volumeOf(inItem)).toBeCloseTo(4);
  });

  it('should edit a copy, moved, without changing the original', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    const copy = duplicateEntity(engine)(entity) as Entity;
    (engine.getComponent(TRANSFORM) as any).getMutable(copy).position.x += 4;
    await engine.update(1);
    await session.settled!();
    expect(session.getState().blocks).toBe(2);

    await session.perform({ type: 'mode', mode: 'extrude' });
    await drag([9, 2, 4.5], [9, 3, 4.5]);
    expect(gltf().get(entity).src).toBe(src);
    expect(volumeOf(gltf().get(copy).src)).toBeCloseTo(6);
    expect(session.getState().selected).toMatchObject({ faces: 10 });
  });

  const state = () => session.getState();
  const pushMode = () => session.perform({ type: 'mode', mode: 'push' });

  it('should draw a ramp and stairs that rise the way they were drawn', async () => {
    await session.perform({ type: 'mode', mode: 'ramp' });
    await drawBox();
    const [ramp] = models();
    // Half of the box of the same size.
    expect(volumeOf(ramp.src)).toBeCloseTo(2);
    await session.perform({ type: 'mode', mode: 'stairs' });
    await drawBox(4);
    const stairs = models().find(m => m.src !== ramp.src)!;
    expect(readBlock(files.get(stairs.src)!)!.shapes[0].stairs).toBe('x+');
  });

  it('should land faces on the grid, or on centimetres without snapping', async () => {
    await drawBox();
    await pushMode();
    await session.perform({ type: 'grid', grid: 1 });
    await drag([5, 2, 4.5], [5, 3.3, 4.5]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(6);
    await session.perform({ type: 'snapping', on: false });
    await drag([5, 3, 4.5], [5, 3.33, 4.5]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(6.66, 1);
  });

  it('should keep a block inside the parcels and say why it stops', async () => {
    await drawBox();
    await pushMode();
    send('down', EYE, [5, 1, 4]);
    send('move', EYE, [5, 1, -6]);
    expect(state().notice).toMatch(/outside the scene/);
    send('up', EYE, [5, 1, -6]);
    await session.settled!();
    // The south side stops at the edge of the parcel.
    expect(volumeOf(models()[0].src)).toBeCloseTo(20);
  });

  it('should paint one face or the whole block, and keep a texture where it is', async () => {
    await drawBox();
    await pushMode();
    await drag([5, 2, 4.5], [5, 2, 4.5]);
    await session.perform({ type: 'color', color: '#ff0000', whole: false });
    const block = () => readBlock(files.get(models()[0].src)!)!;
    expect(Object.keys(block().materials).sort()).toEqual(['#c4c4c4', '#ff0000']);
    await session.perform({ type: 'uv', uv: { scale: [1, 1] }, whole: false });
    await drag([5, 2, 4.5], [5, 3, 4.5]);
    expect(block().shapes[0].solid.faces.filter(f => f.uv)).toHaveLength(1);
    await session.perform({ type: 'color', color: '#00ff00', whole: true });
    expect(Object.keys(block().materials)).toEqual(['#00ff00']);
  });

  it('should turn collision off and on without a new file', async () => {
    await drawBox();
    const saves = importAsset.mock.calls.length;
    await session.perform({ type: 'collision', on: false });
    const [{ entity }] = models();
    expect(gltf().get(entity).invisibleMeshesCollisionMask).toBe(0);
    expect(state().selected?.collides).toBe(false);
    await session.perform({ type: 'collision', on: true });
    expect(gltf().get(entity).invisibleMeshesCollisionMask).toBe(3);
    expect(importAsset).toHaveBeenCalledTimes(saves);
  });

  it('should duplicate a block beside it with the same file, and delete it', async () => {
    await drawBox();
    await session.perform({ type: 'duplicate' });
    const both = models();
    expect(both).toHaveLength(2);
    expect(new Set(both.map(m => m.src)).size).toBe(1);
    expect(importAsset).toHaveBeenCalledTimes(1);
    expect(state().usage.files).toBe(1);
    expect((engine.getComponent(TRANSFORM) as any).get(both[1].entity).position.x).toBeCloseTo(7);
    await session.perform({ type: 'delete' });
    expect(models()).toHaveLength(1);
  });

  it('should merge blocks picked with shift into one entity', async () => {
    await drawBox();
    await drawBox(4);
    await pushMode();
    send('down', EYE, [5, 2, 4.5]);
    send('up', EYE, [5, 2, 4.5]);
    send('down', EYE, [9, 2, 4.5], true);
    expect(state().selected?.others).toBe(1);
    await session.perform({ type: 'merge' });
    expect(models()).toHaveLength(1);
    const { shapes } = readBlock(files.get(models()[0].src)!)!;
    expect(shapes).toHaveLength(2);
    expect(volumeOf(models()[0].src)).toBeCloseTo(8);
    expect(state().usage.bodies).toBe(2);
  });

  it('should open on the block an entity shows', async () => {
    await drawBox();
    await session.perform({ type: 'select', entity: models()[0].entity });
    expect(state()).toMatchObject({ mode: 'push', selected: { faces: 6 } });
  });
});
