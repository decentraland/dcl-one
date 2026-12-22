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
  let shown: Array<() => void>;
  let surface: { [K in keyof RendererToolSurface]: any };
  let session: Awaited<ReturnType<typeof startLevelSession>>;

  const gltf = () => engine.getComponent(GLTF) as any;
  const models = () =>
    Array.from(engine.getEntitiesWith(gltf()), ([entity, value]) => ({
      entity,
      src: (value as any).src as string,
    }));
  const volumeOf = (src: string) => volume(readBlock(files.get(src)!)!.solid);

  /** Aim from `from` at `to`. */
  const send = (phase: ToolPointerEvent['phase'], from: number[], to: number[]) => {
    const [x, y, z] = to.map((n, i) => n - from[i]);
    pointer!({
      phase,
      ray: { origin: { x: from[0], y: from[1], z: from[2] }, direction: { x, y, z } },
      button: phase === 'move' ? -1 : 0,
      modifiers: { shift: false, ctrl: false, alt: false },
    });
  };
  const EYE = [5, 10, -10];

  const drawBox = async () => {
    send('down', EYE, [4, 0, 4]);
    send('move', EYE, [6.1, 0, 5]);
    send('up', EYE, [6.1, 0, 5]);
    send('move', EYE, [6, 2, 5]);
    send('down', EYE, [6, 2, 5]);
    send('up', EYE, [6, 2, 5]);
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
    createEditorComponents(engine);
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
    session = await startLevelSession(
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
        } as unknown as ToolDataLayer,
        surface: surface as any,
      }),
    );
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
});
