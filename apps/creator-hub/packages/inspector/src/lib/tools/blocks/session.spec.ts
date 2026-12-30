import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import Module from 'manifold-3d';
import { vi } from 'vitest';

import type { RendererToolSurface, ToolKeyEvent, ToolPointerEvent } from '../../renderer/types';
import type { GroundProvider } from '../../logic/ground';
import { addGround } from '../../logic/ground';
import { createComponents, createEditorComponents } from '../../sdk/components';
import { addChild } from '../../sdk/operations/add-child';
import { duplicateEntity } from '../../sdk/operations/duplicate-entity';
import { removeEntity } from '../../sdk/operations/remove-entity';
import { updateSelectedEntities } from '../../sdk/operations/update-selected-entities';
import type { ToolDataLayer } from '../context';
import { createToolContext } from '../context';
import { blocksTool } from './index';
import { bakeBlock, canonicalBlock, readBlock } from './block';
import { combineShapes } from './combine';
import type { Combiner } from './combine-client';
import type { BlocksMode } from './modes';
import { GLTF, TRANSFORM, startBlocksSession } from './session';
import { boxSolid, volume } from './solid';
import { plainMaterial } from './surface';

const SELECTION = 'inspector::Selection';

const combiner: Combiner = {
  async combine(request) {
    const manifold = await Module();
    manifold.setup();
    return combineShapes(manifold, request);
  },
  dispose() {},
};

/** The start of a 4 by 4 pixel PNG, which is all the tool reads of one. */
const PNG = new Uint8Array(33);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
PNG.set([0, 0, 0, 4, 0, 0, 0, 4, 8, 2], 16);

const until = async (check: () => boolean) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 3000) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 5));
  }
};

describe('the Blocks session', () => {
  let engine: IEngine;
  let files: Map<string, Uint8Array>;
  let pointer: ((event: ToolPointerEvent) => void) | null;
  let key: ((event: ToolKeyEvent) => boolean | void) | null;
  let importAsset: ReturnType<typeof vi.fn>;
  let removeFiles: ReturnType<typeof vi.fn>;
  let open: () => ReturnType<typeof startBlocksSession>;
  let shown: Array<() => void>;
  let surface: { [K in keyof RendererToolSurface]: any };
  let session: Awaited<ReturnType<typeof startBlocksSession>>;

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

  const draw = async ([x0, z0]: number[], [x1, z1]: number[], height: number) => {
    send('down', EYE, [x0, 0, z0]);
    send('move', EYE, [x1 + 0.1, 0, z1]);
    send('up', EYE, [x1 + 0.1, 0, z1]);
    send('move', EYE, [x1, height, z1]);
    send('down', EYE, [x1, height, z1]);
    send('up', EYE, [x1, height, z1]);
    await session.settled!();
  };
  const drawBox = (dx = 0) => draw([4 + dx, 4], [6 + dx, 5], 2);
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
      setCursor: vi.fn(),
      setEntitiesHidden: vi.fn(),
      whenModelShown: vi.fn(
        () => new Promise(resolve => shown.push(() => resolve('shown' as const))),
      ),
    } as any;
    removeFiles = vi.fn(async ({ filePaths }: { filePaths: string[] }) => {
      for (const path of filePaths) files.delete(path);
    });
    open = () =>
      startBlocksSession(
        createToolContext({
          manifest: blocksTool.manifest,
          engine,
          operations: {
            addChild: addChild(engine),
            removeEntity: removeEntity(engine),
            updateSelectedEntities: updateSelectedEntities(engine),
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
        combiner,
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

  it('should say why a shape can’t start on the side of a block', async () => {
    await drawBox();
    send('down', EYE, [5, 1, 4]);
    expect(session.getState()).toMatchObject({
      drawing: null,
      notice: expect.stringMatching(/not on a side/),
    });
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
        ([id, mesh]: any[]) => id.startsWith('blocks:block') && mesh === null,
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

  it('should go on from a save that worked after one that failed', async () => {
    await drawBox();
    await session.perform({ type: 'mode', mode: 'push' });
    importAsset.mockRejectedValueOnce(new Error('disk full'));
    const first = drag([5, 2, 4.5], [5, 3, 4.5]);
    await Promise.all([first, drag([5, 3, 4.5], [5, 4, 4.5])]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(8);
    await drag([5, 4, 4.5], [5, 4.5, 4.5]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(9);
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

  it('should draw anywhere in a blueprint, which has no parcels and no budget of its own', async () => {
    for (const component of engine.componentsIter()) {
      if (component.componentName.startsWith('inspector::SceneMetadata')) {
        (component as any).deleteFrom(engine.RootEntity);
      }
    }
    await session.dispose();
    session = await open();
    await drawBox(20);
    expect(models()).toHaveLength(1);
    expect(session.getState()).toMatchObject({ notice: null, budget: null });
  });

  it('should edit a block placed from a custom item, saving outside the item', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    const inItem = src.replace('assets/blocks', 'custom/my_item');
    files.set(inItem, files.get(src)!);
    gltf().getMutable(entity).src = inItem;
    await engine.update(1);
    await session.settled!();
    await session.perform({ type: 'mode', mode: 'push' });
    await drag([5, 2, 4.5], [5, 3, 4.5]);
    expect(models()[0].src).toMatch(/^assets\/blocks\/block-/);
    expect(volumeOf(models()[0].src)).toBeCloseTo(6);
    expect(volumeOf(inItem)).toBeCloseTo(4);
  });

  it('should show and offer a texture from the folder its model is in', async () => {
    await drawBox();
    const [{ entity, src }] = models();
    const name = 'rock-00000000000000aa.jpg';
    const { shapes } = readBlock(files.get(src)!)!;
    const inItem = src.replace('assets/blocks', 'assets/custom/my_item');
    const materials = { rock: plainMaterial('#ffffff', name) };
    const solid = {
      ...shapes[0].solid,
      faces: shapes[0].solid.faces.map(face => ({ ...face, material: 'rock' })),
    };
    files.set(inItem, bakeBlock(canonicalBlock({ shapes: [{ ...shapes[0], solid }], materials })));
    files.set(`assets/custom/my_item/${name}`, new Uint8Array([1]));
    gltf().getMutable(entity).src = inItem;
    await engine.update(1);
    await session.settled!();
    await session.perform({ type: 'listImages' });
    expect(state().sceneImages).toContain(`assets/custom/my_item/${name}`);

    await pushMode();
    send('down', EYE, [5, 2, 4.5]);
    send('move', EYE, [5, 3, 4.5]);
    const preview = surface.setPreviewMesh.mock.calls
      .filter(([id]: any[]) => id.startsWith('blocks:block'))
      .at(-1);
    expect(preview[1].parts[0].texturePath).toBe(`assets/custom/my_item/${name}`);
    send('up', EYE, [5, 3, 4.5]);
    await session.settled!();
    expect(files.has(`assets/blocks/${name}`)).toBe(true);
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

  describe('and another block is clicked before a new look is saved', () => {
    let first: number;
    let second: number;
    beforeEach(async () => {
      await drawBox();
      await drawBox(4);
      await session.perform({ type: 'mode', mode: 'paint' });
      [first, second] = models().map(m => m.entity);
      click([5, 2, 4.5]);
    });
    const looks = (entity: number) =>
      Object.values(readBlock(files.get(gltf().get(entity).src)!)!.materials);

    it('should put a texture on the face it was chosen for', async () => {
      const painted = session.perform({
        type: 'texture',
        texture: { name: 'mine.png', bytes: PNG },
        whole: false,
      });
      click([9, 2, 4.5]);
      await painted;
      await session.settled!();
      expect(state().error).toBeNull();
      expect(looks(first).some(m => m.texture)).toBe(true);
      expect(looks(second).some(m => m.texture)).toBe(false);
    });

    it('should put a colour on the face it was picked for, as one save', async () => {
      const saves = importAsset.mock.calls.length;
      for (const color of ['#aa0000', '#bb0000', '#cc0000']) {
        await session.perform({ type: 'color', color, whole: true, resting: true });
      }
      expect(state().selected?.material.color).toBe('#cc0000');
      click([9, 2, 4.5]);
      expect(state().selected?.material.color).not.toBe('#cc0000');
      await until(() => importAsset.mock.calls.length > saves);
      await session.settled!();
      expect(looks(first).map(m => m.color)).toEqual(['#cc0000']);
      expect(looks(second).map(m => m.color)).not.toContain('#cc0000');
      expect(importAsset).toHaveBeenCalledTimes(saves + 1);
    });

    it('should save a colour still changing when the tool closes', async () => {
      await session.perform({ type: 'color', color: '#cc0000', whole: true, resting: true });
      await session.dispose();
      expect(looks(first).map(m => m.color)).toEqual(['#cc0000']);
    });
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

  it('should delete what was selected when asked, while a save is under way', async () => {
    await drawBox();
    await drawBox(4);
    await pushMode();
    const [first, second] = models();
    send('down', EYE, [5, 2, 4.5]);
    send('move', EYE, [5, 3, 4.5]);
    send('up', EYE, [5, 3, 4.5]);
    const removed = session.perform({ type: 'delete' });
    click([9, 2, 4.5]);
    await removed;
    await session.settled!();
    expect(models().map(m => m.entity)).toEqual([second.entity]);
    expect(models().map(m => m.entity)).not.toContain(first.entity);
  });

  it('should duplicate once for two clicks in a row', async () => {
    await drawBox();
    const duplicate = () => session.perform({ type: 'duplicate' });
    await Promise.all([duplicate(), duplicate()]);
    expect(models()).toHaveLength(2);
    expect(state().busy).toBe(false);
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

  it('should merge once for two clicks in a row', async () => {
    await drawBox();
    await drawBox(4);
    await pushMode();
    click([5, 2, 4.5]);
    click([9, 2, 4.5], true);
    const merge = () => session.perform({ type: 'merge' });
    await Promise.all([merge(), merge()]);
    expect(readBlock(files.get(models()[0].src)!)!.shapes).toHaveLength(2);
    expect(state().busy).toBe(false);
  });

  it('should not merge a block that would be too small to edit in the other', async () => {
    await drawBox();
    await draw([9, 4], [9.5, 4.5], 0.5);
    const [{ entity }] = models();
    const transform = (engine.getComponent(TRANSFORM) as any).getMutable(entity);
    const box = boxSolid({ x: 0.02, y: 0.02, z: 0.01 }, 'm');
    const materials = { m: plainMaterial('#c4c4c4') };
    // Large enough to edit at its own scale.
    const solid = { ...box, vertices: box.vertices.map(v => v.map(n => n * 1.5) as any) };
    const src = 'assets/blocks/block-00000000000000aa.glb';
    files.set(src, bakeBlock(canonicalBlock({ shapes: [{ solid }], materials })));
    transform.scale = { x: 100, y: 100, z: 100 };
    gltf().getMutable(entity).src = src;
    await engine.update(1);
    await session.settled!();
    await session.perform({ type: 'select', entity });
    click([9.25, 0.5, 4.25], true);
    expect(state().selected?.others).toBe(1);
    await session.perform({ type: 'merge' });
    expect(state()).toMatchObject({ busy: false, notice: expect.stringMatching(/smallest/) });
    expect(models()).toHaveLength(2);
  });

  it('should open on the block an entity shows', async () => {
    await drawBox();
    await session.perform({ type: 'select', entity: models()[0].entity });
    expect(state()).toMatchObject({ mode: 'push', selected: { faces: 6 } });
  });

  const solidOf = (index = 0) => readBlock(files.get(models()[index].src)!)!.shapes[0].solid;
  const click = (at: number[], shift = false) => {
    send('down', EYE, at, shift);
    send('up', EYE, at, shift);
  };

  it('should move an edge along the axis the pointer follows, landing on the grid', async () => {
    await drawBox();
    await session.perform({ type: 'mode', mode: 'edge' });
    // The front top edge, up.
    await drag([5, 2, 4], [5, 3.05, 4]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(5);
    // Then south, at its new height, seen from the side.
    const east = [15, 9, 0];
    send('down', east, [5, 3, 4]);
    send('move', east, [5, 3, 3]);
    send('up', east, [5, 3, 3]);
    await session.settled!();
    expect(volumeOf(models()[0].src)).toBeCloseTo(7);
    expect(state().selected).toMatchObject({ faces: 6 });
  });

  it('should move several corners picked with shift together', async () => {
    await drawBox();
    await session.perform({ type: 'mode', mode: 'corner' });
    click([4, 2, 4]);
    send('down', EYE, [6, 2, 4], true);
    send('up', EYE, [6, 2, 4], true);
    await drag([4, 2, 4], [4, 3, 4]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(5);
    expect(solidOf().faces).toHaveLength(6);
  });

  it('should refuse to pull a corner through the block, and say why', async () => {
    await drawBox();
    const before = models()[0].src;
    await session.perform({ type: 'mode', mode: 'edge' });
    send('down', EYE, [5, 2, 4]);
    send('move', EYE, [5, -1, 4]);
    expect(state().notice).toBeTruthy();
    send('up', EYE, [5, -1, 4]);
    await session.settled!();
    const after = models()[0].src;
    if (after !== before) expect(volumeOf(after)).toBeGreaterThan(1.9);
  });

  it('should drop a drag on Esc', async () => {
    await drawBox();
    const before = models()[0].src;
    await session.perform({ type: 'mode', mode: 'corner' });
    send('down', EYE, [6, 2, 4]);
    send('move', EYE, [6, 3, 4]);
    key!({ key: 'Escape', modifiers: { shift: false, ctrl: false, alt: false } });
    send('up', EYE, [6, 3, 4]);
    await session.settled!();
    expect(models()[0].src).toBe(before);
  });

  it('should frame a smaller face inside one, then push it in', async () => {
    await drawBox();
    await session.perform({ type: 'mode', mode: 'inset' });
    await drag([5, 2, 4.5], [5.25, 2, 4.5]);
    expect(state().selected).toMatchObject({ faces: 10 });
    await pushMode();
    await drag([5, 2, 4.5], [5, 1, 4.5]);
    expect(volumeOf(models()[0].src)).toBeCloseTo(4 - 1.5 * 0.5);
  });

  it('should show a cut all the way around, and make it on a click', async () => {
    await drawBox();
    await session.perform({ type: 'mode', mode: 'cut' });
    // Beside the front left upright edge, half way up.
    send('move', EYE, [4.1, 1.05, 4]);
    expect(state().readout).toBe('1 + 1 m');
    expect(surface.setPreviewMesh.mock.calls.at(-1)).toEqual(['blocks:cut', expect.anything()]);
    click([4.1, 1.05, 4]);
    await session.settled!();
    expect(solidOf().faces).toHaveLength(10);
    expect(volumeOf(models()[0].src)).toBeCloseTo(4);
  });

  it('should cut a door out of a block with another, as one entity and one undo step', async () => {
    await drawBox();
    await draw([4.5, 3], [5.5, 6], 1);
    await pushMode();
    click([4.25, 2, 4.5]);
    click([5, 0.5, 3], true);
    expect(state().selected?.others).toBe(1);
    const saves = importAsset.mock.calls.length;
    await session.perform({ type: 'combine', kind: 'subtract' });
    expect(state()).toMatchObject({ error: null, notice: null, busy: false });
    expect(models()).toHaveLength(1);
    expect(importAsset).toHaveBeenCalledTimes(saves + 1);
    expect(volumeOf(models()[0].src)).toBeCloseTo(3);
  });

  it('should not combine blocks when one was reshaped meanwhile', async () => {
    await drawBox();
    await draw([4.5, 3], [5.5, 6], 1);
    await pushMode();
    click([4.25, 2, 4.5]);
    click([5, 0.5, 3], true);
    const [, { entity }] = models();
    const other = bakeBlock(
      canonicalBlock({
        shapes: [{ solid: boxSolid({ x: 1, y: 1.5, z: 3 }, 'm') }],
        materials: { m: plainMaterial('#c4c4c4') },
      }),
    );
    const src = 'assets/blocks/block-00000000000000ab.glb';
    files.set(src, other);
    const original = combiner.combine;
    const combine = vi.spyOn(combiner, 'combine').mockImplementation(async request => {
      gltf().getMutable(entity).src = src;
      await engine.update(1);
      await session.settled!();
      return original(request);
    });
    await session.perform({ type: 'combine', kind: 'subtract' });
    combine.mockRestore();
    expect(state()).toMatchObject({ busy: false, notice: expect.stringMatching(/changed/) });
    expect(models()).toHaveLength(2);
  });

  it('should leave blocks that do not overlap alone, and say why', async () => {
    await drawBox();
    await drawBox(4);
    await pushMode();
    click([5, 2, 4.5]);
    click([9, 2, 4.5], true);
    await session.perform({ type: 'combine', kind: 'subtract' });
    expect(state().notice).toMatch(/don’t overlap/);
    expect(models()).toHaveLength(2);
  });

  it('should shade a cylinder smooth, and one of its faces flat', async () => {
    await session.perform({ type: 'mode', mode: 'cylinder' });
    await drawBox();
    const smooth = () => solidOf().faces.filter(f => f.smooth).length;
    expect(smooth()).toBe(24);
    await session.perform({ type: 'mode', mode: 'push' });
    click([5, 1, 4.01]);
    await session.settled!();
    expect(state().selected?.smooth).toBe(40);
    await session.perform({ type: 'smooth', degrees: null, whole: false });
    expect(smooth()).toBe(23);
  });

  describe('and the pointer is over the viewport', () => {
    const cursor = () => surface.setCursor.mock.calls.at(-1)?.[0] ?? null;
    const hover = () =>
      surface.setPreviewMesh.mock.calls
        .filter(([id]: [string]) => id === 'blocks:hover')
        .at(-1)?.[1];
    const mode = (next: BlocksMode) => session.perform({ type: 'mode', mode: next });
    const aimAt = (to: number[], shift = false) => {
      send('move', EYE, to, shift);
      return cursor();
    };
    const press = (name: string, phase: ToolKeyEvent['phase'] = 'down') =>
      key!({ key: name, phase, modifiers: { shift: false, ctrl: false, alt: false } });
    const TOP = [5, 2, 4.5];
    const FRONT = [5, 1, 4];

    it('should say where a shape can start', async () => {
      expect(aimAt([4, 0, 4])).toBe('crosshair');
      expect(aimAt([-3, 0, 4])).toBe('not-allowed');
      send('down', EYE, [-3, 0, 4]);
      expect(session.getState()).toMatchObject({
        drawing: null,
        notice: expect.stringMatching(/outside the scene/),
      });
      expect(aimAt([5, 20, 40])).toBe('not-allowed');
      await drawBox();
      expect(aimAt(TOP)).toBe('crosshair');
      expect(aimAt(FRONT)).toBe('not-allowed');
    });

    it('should follow a shape through its footprint, its height and a refused size', () => {
      send('down', EYE, [4, 0, 4]);
      expect(aimAt([6, 0, 6])).toBe('crosshair');
      expect(aimAt([20, 0, 6])).toBe('not-allowed');
      expect(aimAt([6, 0, 6])).toBe('crosshair');
      send('up', EYE, [6, 0, 6]);
      expect(aimAt([6, 1, 6])).toBe('ns-resize');
      press('Escape');
      expect(cursor()).toBe('crosshair');
    });

    it('should show a face ready to drag, dragged, refused and let go', async () => {
      await drawBox();
      await mode('push');
      expect(aimAt(FRONT)).toBe('grab');
      expect(hover()).not.toBeNull();
      expect(aimAt([1, 0, 1])).toBeNull();
      expect(hover()).toBeNull();
      send('down', EYE, FRONT);
      expect(aimAt([5, 1, 3])).toBe('grabbing');
      expect(aimAt([5, 1, -6])).toBe('not-allowed');
      press('Escape');
      expect(cursor()).not.toBe('grabbing');
      expect(session.getState().notice).toBeNull();
    });

    it('should tell edges and corners to drag from a block to pick', async () => {
      await drawBox();
      await mode('edge');
      expect(aimAt([5, 2, 4])).toBe('grab');
      expect(aimAt([5.1, 2, 4], true)).toBe('copy');
      expect(aimAt([5, 1, 4])).toBe('pointer');
      await mode('corner');
      expect(aimAt([4, 2, 4])).toBe('grab');
    });

    it('should show which way a cut goes, and where none fits', async () => {
      await drawBox();
      await mode('cut');
      expect(aimAt([5, 1.98, 4])).toBe('col-resize');
      expect(aimAt([4.02, 1, 4])).toBe('row-resize');
      expect(aimAt([1, 0, 1])).toBeNull();
    });

    it('should pick a face to paint without moving it', async () => {
      await drawBox();
      await mode('paint');
      expect(aimAt(FRONT)).toBe('pointer');
      await drag(FRONT, [5, 1, 2]);
      expect(importAsset).toHaveBeenCalledTimes(1);
      expect(session.getState().selected).toMatchObject({ others: 0 });
    });

    it('should pick blocks to combine click by click, without Shift', async () => {
      await drawBox();
      await drawBox(4);
      await mode('combine');
      expect(aimAt(FRONT)).toBe('copy');
      send('down', EYE, FRONT);
      send('up', EYE, FRONT);
      expect(session.getState().selected?.others).toBe(1);
      expect(cursor()).toBe('pointer');
      send('down', EYE, FRONT);
      expect(session.getState().selected?.others).toBe(0);
    });

    it('should change with Shift while the pointer rests', async () => {
      await drawBox();
      await drawBox(4);
      await mode('push');
      expect(aimAt(FRONT)).toBe('grab');
      press('Shift');
      expect(cursor()).toBe('copy');
      press('Shift', 'up');
      expect(cursor()).toBe('grab');
    });

    it('should show that it is saving', async () => {
      await drawBox();
      await mode('push');
      aimAt(FRONT);
      const saving = session.perform({
        type: 'texture',
        texture: { name: 'mine.png', bytes: new Uint8Array([1, 2, 3]) },
        whole: false,
      });
      expect(cursor()).toBe('progress');
      await saving;
      await session.settled!();
      expect(cursor()).toBe('grab');
    });

    it('should give the viewport its own cursor back', async () => {
      aimAt([4, 0, 4]);
      send('leave', EYE, [4, 0, 4]);
      expect(cursor()).toBeNull();
      aimAt([4, 0, 4]);
      await mode('push');
      expect(cursor()).toBeNull();
      await mode('box');
      expect(cursor()).toBe('crosshair');
      session.dispose();
      expect(cursor()).toBeNull();
    });

    it('should pick modes and the grid with the keyboard', async () => {
      press('3');
      expect(session.getState().mode).toBe('stairs');
      await mode('push');
      press('6');
      expect(session.getState().mode).toBe('cut');
      press(']');
      expect(session.getState()).toMatchObject({ grid: 0.5, snapping: true });
      press('g');
      expect(session.getState().snapping).toBe(false);
      press('[');
      expect(session.getState()).toMatchObject({ grid: 0.25, snapping: true });
    });
  });

  describe('and the scene has a terrain', () => {
    /** Height `rise * x` over the parcel, with a hole in the parcel's far corner. */
    const terrain = (rise: number, base = 0): GroundProvider => {
      const on = (x: number, z: number) => x >= 0 && z >= 0 && x <= 16 && z <= 16;
      const hole = (x: number, z: number) => on(x, z) && x > 10 && z > 10;
      return {
        heightAt: (x, z) => (on(x, z) && !hole(x, z) ? base + rise * x : null),
        hasHole: hole,
        raycast: ({ origin, direction: d }) => {
          const t = (base + rise * origin.x - origin.y) / (d.y - rise * d.x);
          const [x, z] = [origin.x + d.x * t, origin.z + d.z * t];
          return t > 0 && on(x, z) && !hole(x, z) ? { x, y: base + rise * x, z } : null;
        },
      };
    };
    let remove: () => void;
    const use = (ground: GroundProvider) => {
      remove?.();
      remove = addGround(ground);
    };
    const placeOf = (entity: Entity) =>
      (engine.getComponent(TRANSFORM) as any).get(entity).position as Record<string, number>;
    const spanOf = (entity: Entity, src: string) => {
      const ys = readBlock(files.get(src)!)!.shapes.flatMap(s => s.solid.vertices.map(v => v[1]));
      return [Math.min(...ys), Math.max(...ys)].map(y => y + placeOf(entity).y);
    };

    afterEach(() => remove());

    it('should draw a box on a slope, level on top and with no gap below', async () => {
      use(terrain(0.5));
      send('down', EYE, [4, 2, 4]);
      send('move', EYE, [6, 3, 5]);
      expect(session.getState().readout).toBe('2 × 1 m, 1.25 m into the ground');
      send('up', EYE, [6, 3, 5]);
      send('move', EYE, [6, 5, 5]);
      send('down', EYE, [6, 5, 5]);
      await session.settled!();

      const [{ entity, src }] = models();
      expect(placeOf(entity)).toMatchObject({ x: 5, y: 3, z: 4.5 });
      expect(spanOf(entity, src)).toEqual([1.75, 5]);
    });

    it('should start stairs at the ground of their foot', async () => {
      use(terrain(0.25));
      await session.perform({ type: 'mode', mode: 'stairs' });
      send('down', EYE, [4, 1, 4]);
      send('move', EYE, [8, 2, 5]);
      send('up', EYE, [8, 2, 5]);
      send('move', EYE, [8, 3, 5]);
      send('down', EYE, [8, 3, 5]);
      await session.settled!();

      const [{ entity, src }] = models();
      expect(placeOf(entity).y).toBe(1);
      expect(spanOf(entity, src)[1]).toBe(3);
    });

    it('should not pick a block behind a hill', async () => {
      const above = [5, 20, 1];
      await drawBox();
      await session.perform({ type: 'mode', mode: 'push' });
      send('down', above, [5, 2, 4.5]);
      send('up', above, [5, 2, 4.5]);
      expect(session.getState().selected).not.toBeNull();
      use(terrain(0, 6));
      send('down', above, [5, 2, 4.5]);
      send('up', above, [5, 2, 4.5]);
      expect(session.getState().selected).toBeNull();
    });

    it('should draw on the floor of a hole, and not under the ground beside it', async () => {
      use(terrain(0, 3));
      const above = [13, 12, 12];
      send('down', above, [11, 0, 11]);
      send('move', above, [13, 0, 13]);
      send('up', above, [13, 0, 13]);
      send('move', above, [13, 2, 13]);
      send('down', above, [13, 2, 13]);
      await session.settled!();
      const [{ entity, src }] = models();
      expect(spanOf(entity, src)).toEqual([0, 2]);

      await session.perform({ type: 'mode', mode: 'push' });
      await session.perform({ type: 'mode', mode: 'box' });
      const slanted = [11, 6, 15];
      send('down', slanted, [11, 0, 5.5]);
      expect(session.getState().notice).toMatch(/under the ground/);
      expect(session.getState().drawing).toBeNull();
    });

    it('should stand a shape on the dark floor drawn in a hole', async () => {
      const floor = 1.53;
      use({
        ...terrain(0, 3),
        holeFloorAt: (x, z) => (x > 10 && z > 10 ? floor : null),
        raycastHole: ({ origin, direction: d }) => {
          const t = (floor - origin.y) / d.y;
          const [x, z] = [origin.x + d.x * t, origin.z + d.z * t];
          return x > 10 && z > 10 ? { x, y: floor, z } : null;
        },
      });
      const above = [13, 12, 12];
      send('down', above, [11, floor, 11]);
      send('move', above, [13, floor, 13]);
      send('up', above, [13, floor, 13]);
      send('move', above, [13, floor + 1, 13]);
      send('down', above, [13, floor + 1, 13]);
      await session.settled!();
      const [{ entity, src }] = models();
      expect(spanOf(entity, src)).toEqual([1.5, 2.5]);
    });

    it('should reach the scene floor under a block across the edge of the terrain', async () => {
      const whole = terrain(0, 2);
      use({
        ...whole,
        heightAt: (x, z) => (x < 8 ? whole.heightAt(x, z) : null),
        raycast: ray => {
          const hit = whole.raycast(ray);
          return hit && hit.x < 8 ? hit : null;
        },
      });
      send('down', EYE, [6, 2, 4]);
      send('move', EYE, [10, 0, 6]);
      send('up', EYE, [10, 0, 6]);
      send('move', EYE, [10, 1, 6]);
      send('down', EYE, [10, 1, 6]);
      await session.settled!();
      const [{ entity, src }] = models();
      const [low, high] = spanOf(entity, src);
      expect(low).toBeLessThan(0);
      expect(high).toBeCloseTo(3);
    });

    it('should keep a duplicate as high over the slope as the block', async () => {
      use(terrain(0.5));
      send('down', EYE, [4, 2, 4]);
      send('move', EYE, [6, 3, 5]);
      send('up', EYE, [6, 3, 5]);
      send('down', EYE, [6, 3, 5]);
      await session.settled!();
      await session.perform({ type: 'duplicate' });
      const [first, second] = models().map(m => placeOf(m.entity));
      expect(second.x - first.x).toBe(2);
      expect(second.y - first.y).toBe(1);
    });

    it('should put a duplicate where it shows no gap, sinking it if every side does', async () => {
      // Level under the block, then falling away on every side.
      const hill = (x: number, z: number) =>
        8 - Math.max(0, Math.abs(x - 7) - 1, Math.abs(z - 7) - 1);
      use({ heightAt: hill, raycast: () => ({ x: 6, y: 8, z: 6 }) });
      send('down', EYE, [6, 8, 6]);
      use({ heightAt: hill, raycast: () => ({ x: 8, y: 8, z: 8 }) });
      send('move', EYE, [8, 8, 8]);
      send('up', EYE, [8, 8, 8]);
      send('down', EYE, [8, 8, 8]);
      await session.settled!();
      await session.perform({ type: 'duplicate' });
      const copy = models()[1];
      expect(spanOf(copy.entity, copy.src)[0]).toBeLessThanOrEqual(6.01);
    });

    it('should leave blocks where they are when the ground changes', async () => {
      use(terrain(0, 1));
      send('down', EYE, [4, 1, 4]);
      send('move', EYE, [6, 1, 5]);
      send('up', EYE, [6, 1, 5]);
      send('down', EYE, [6, 1, 5]);
      await session.settled!();
      const before = { ...placeOf(models()[0].entity) };
      use(terrain(0, 4));
      await session.dispose();
      session = await open();
      expect(placeOf(models()[0].entity)).toMatchObject(before);
    });
  });

  describe('when bevelling', () => {
    it('should cut off the dragged edge, or every edge of a dragged face', async () => {
      await drawBox();
      await session.perform({ type: 'mode', mode: 'bevel' });
      await drag([5, 2, 4], [5, 2.3, 4]);
      const [{ src }] = models();
      expect(readBlock(files.get(src)!)!.shapes[0].solid.faces).toHaveLength(7);
      expect(volumeOf(src)).toBeLessThan(4);

      await session.perform({ type: 'options', options: { round: true } });
      await drag([5, 1, 4], [5, 1.15, 4]);
      const [{ src: rounded }] = models();
      expect(
        readBlock(files.get(rounded)!)!.shapes[0].solid.faces.filter(f => f.smooth).length,
      ).toBeGreaterThan(12);
    });

    it('should stop where nothing more can be cut off and say so', async () => {
      await drawBox();
      await session.perform({ type: 'mode', mode: 'bevel' });
      send('down', EYE, [5, 2, 4]);
      send('move', EYE, [5, 9, 4]);
      expect(surface.setCursor).toHaveBeenLastCalledWith('not-allowed');
      expect(session.getState().notice).toBeTruthy();
      send('up', EYE, [5, 9, 4]);
      await session.settled!();
      expect(volumeOf(models()[0].src)).toBeGreaterThan(0);
    });
  });

  describe('when copying', () => {
    it('should add a row of copies that share the model, as one step', async () => {
      await drawBox();
      await session.perform({ type: 'mode', mode: 'repeat' });
      await session.perform({ type: 'options', options: { gap: 0.5 } });
      const before = importAsset.mock.calls.length;
      send('down', EYE, [5, 1, 4]);
      send('move', EYE, [10, 1, 4]);
      expect(session.getState().readout).toBe('2 copies, X +5 m');
      send('up', EYE, [10, 1, 4]);
      await session.settled!();
      expect(new Set(models().map(m => m.src)).size).toBe(1);
      const places = models().map(m => (engine.getComponent(TRANSFORM) as any).get(m.entity));
      expect(places.map(t => t.position.x).sort((a, b) => a - b)).toEqual([5, 7.5, 10]);
      expect(importAsset.mock.calls.length - before).toBeLessThanOrEqual(1);
    });

    it('should stop at the edge of the scene', async () => {
      await drawBox();
      await session.perform({ type: 'mode', mode: 'repeat' });
      send('down', EYE, [5, 1, 4]);
      send('move', EYE, [25, 1, 4]);
      expect(session.getState().readout).toBe('5 copies, X +10 m');
      expect(session.getState().notice).toMatch(/outside/);
      expect(surface.setCursor).toHaveBeenLastCalledWith('not-allowed');
      key!({
        phase: 'down',
        key: 'Escape',
        modifiers: { shift: false, ctrl: false, alt: false },
      } as ToolKeyEvent);
      send('up', EYE, [25, 1, 4]);
      await session.settled!();
      expect(models()).toHaveLength(1);
    });

    it('should mirror a block against the side that is clicked', async () => {
      await draw([4, 4], [8, 5], 2);
      await session.perform({ type: 'mode', mode: 'bevel' });
      await drag([6, 2, 4], [6, 2.3, 4]);
      await session.perform({ type: 'mode', mode: 'mirror' });
      const above = [6, 20, 4.6];
      send('move', above, [6, 2, 4.8]);
      expect(surface.setCursor).toHaveBeenLastCalledWith('copy');
      send('down', above, [6, 2, 4.8]);
      send('up', above, [6, 2, 4.8]);
      await session.settled!();
      const [one, two] = models();
      expect(two.src).not.toBe(one.src);
      expect(volumeOf(two.src)).toBeCloseTo(volumeOf(one.src));
      expect((engine.getComponent(TRANSFORM) as any).get(two.entity).position.y).toBeCloseTo(4);
    });
  });

  describe('when adding a trim or a railing', () => {
    it('should run a trim around the block as one of its own', async () => {
      await drawBox();
      await session.perform({ type: 'mode', mode: 'trim' });
      send('move', EYE, [5, 0.1, 4]);
      expect(surface.setCursor).toHaveBeenLastCalledWith('crosshair');
      send('down', EYE, [5, 0.05, 4]);
      send('move', EYE, [5, 0.3, 4]);
      expect(session.getState().readout).toBe('0.3 m high, 6 m long');
      send('up', EYE, [5, 0.3, 4]);
      await session.settled!();
      expect(models()).toHaveLength(2);
      expect(volumeOf(models()[1].src)).toBeCloseTo((2.2 * 1.2 - 2) * 0.3);
    });

    it('should put a railing up between two spots', async () => {
      await session.perform({ type: 'mode', mode: 'railing' });
      send('down', EYE, [4, 0, 4]);
      send('move', EYE, [8, 0, 4]);
      expect(session.getState().readout).toBe('4 m');
      send('up', EYE, [8, 0, 4]);
      await session.settled!();
      expect(readBlock(files.get(models()[0].src)!)!.shapes).toHaveLength(7);
    });

    it('should lead a railing up onto a block', async () => {
      await draw([6, 4], [10, 6], 1);
      await session.perform({ type: 'mode', mode: 'railing' });
      send('down', EYE, [4, 0, 5]);
      send('move', EYE, [8, 1, 5]);
      expect(session.getState().readout).toBe('4.12 m, 14°');
    });
  });

  describe('when a railing repeats an item', () => {
    const transforms = () => engine.getComponent(TRANSFORM) as any;
    let fence: Entity;

    beforeEach(async () => {
      surface.instancing = true;
      surface.setInstances = vi.fn();
      // 2 m long, 1 m high.
      const model = {
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        accessors: [{ min: [-1, 0, -0.1], max: [1, 1, 0.1] }],
      };
      files.set('assets/fence/fence_01.gltf', new TextEncoder().encode(JSON.stringify(model)));
      fence = addChild(engine)(engine.RootEntity, 'Fence');
      transforms().getMutable(fence).position = { x: 12, y: 0, z: 12 };
      gltf().create(fence, { src: 'assets/fence/fence_01.gltf', invisibleMeshesCollisionMask: 2 });
      await engine.update(1);
      await session.settled!();
      await session.perform({ type: 'mode', mode: 'railing' });
      await session.perform({ type: 'options', options: { railingOf: 'item' } });
    });

    const pickFence = async () => {
      await session.perform({ type: 'pickItem', on: true });
      updateSelectedEntities(engine)([fence], 'replace');
      await engine.update(1);
      await until(() => session.getState().aside === null);
    };

    it('should ask for the item first, and take the one the editor selects', async () => {
      send('down', EYE, [4, 0, 4]);
      expect(session.getState().notice).toMatch(/Pick the item/);
      await session.perform({ type: 'pickItem', on: true });
      expect(surface.capturePointer).toHaveBeenLastCalledWith(false);
      updateSelectedEntities(engine)([fence], 'replace');
      await engine.update(1);
      await until(() => session.getState().aside === null);
      expect(session.getState()).toMatchObject({ item: 'Fence', options: { itemEvery: 2 } });
      expect(surface.capturePointer).toHaveBeenLastCalledWith(true);
      const selected = Array.from(engine.getEntitiesWith(engine.getComponent(SELECTION)));
      expect(selected.map(([entity]) => entity)).toEqual([engine.RootEntity]);
    });

    it('should go on waiting when what was picked has no model', async () => {
      await session.perform({ type: 'pickItem', on: true });
      const empty = addChild(engine)(engine.RootEntity, 'Empty');
      updateSelectedEntities(engine)([empty], 'replace');
      await engine.update(1);
      await until(() => session.getState().notice !== null);
      expect(session.getState()).toMatchObject({
        aside: 'item',
        notice: expect.stringMatching(/no model/),
      });
    });

    it('should put copies up between two spots under one entity', async () => {
      await pickFence();
      send('down', EYE, [4, 0, 4]);
      send('move', EYE, [10, 0, 4]);
      expect(session.getState().readout).toBe('3 copies, 6 m');
      const [id, set] = surface.setInstances.mock.calls.at(-1);
      expect([id, set.src, set.instances.size]).toEqual([
        'blocks:row',
        'assets/fence/fence_01.gltf',
        3,
      ]);
      send('up', EYE, [10, 0, 4]);
      await session.settled!();
      const copies = models().filter(m => m.entity !== fence);
      expect(copies).toHaveLength(3);
      const parents = new Set(copies.map(m => transforms().get(m.entity).parent));
      expect(parents.size).toBe(1);
      expect(transforms().get([...parents][0]).position).toMatchObject({ x: 4, y: 0, z: 4 });
      expect(copies.map(m => Math.round(transforms().get(m.entity).position.x))).toEqual([1, 3, 5]);
      expect(gltf().get(copies[0].entity).invisibleMeshesCollisionMask).toBe(2);
    });

    it('should not put copies up outside the scene', async () => {
      await pickFence();
      send('down', EYE, [12, 0, 4]);
      send('move', EYE, [20, 0, 4]);
      send('up', EYE, [20, 0, 4]);
      await session.settled!();
      expect(session.getState().notice).toMatch(/outside/);
      expect(models()).toHaveLength(1);
    });
  });

  describe('when the editor’s own gizmos take over', () => {
    const chosen = () =>
      Array.from(engine.getEntitiesWith(engine.getComponent(SELECTION)), ([entity]) => entity);

    it('should hand over the picked blocks, stop taking input and pick them again after', async () => {
      await drawBox();
      await drawBox(4);
      const [one, two] = models().map(m => m.entity);
      await session.perform({ type: 'mode', mode: 'combine' });
      send('down', EYE, [5, 0, 9]);
      for (const x of [5, 9]) send('down', EYE, [x, 2, 4.5]);
      expect(session.getState().selected?.others).toBe(1);
      await session.perform({ type: 'arrange' });
      expect(session.getState()).toMatchObject({ aside: 'arrange', selected: null });
      expect(surface.capturePointer).toHaveBeenLastCalledWith(false);
      expect(chosen()).toEqual([one, two]);
      send('down', EYE, [5, 2, 4.5]);
      expect(session.getState().selected).toBeNull();
      expect(key!({ key: 'g', modifiers: { shift: false, ctrl: false, alt: false } } as any)).toBe(
        false,
      );

      await session.perform({ type: 'mode', mode: 'combine' });
      expect(session.getState()).toMatchObject({ aside: null, selected: { others: 1 } });
      expect(surface.capturePointer).toHaveBeenLastCalledWith(true);
      expect(chosen()).toEqual([engine.RootEntity]);
    });

    it('should hand over a block just drawn once it is in the scene', async () => {
      await drawBox();
      send('down', EYE, [8, 0, 4]);
      send('move', EYE, [10.1, 0, 5]);
      send('up', EYE, [10.1, 0, 5]);
      send('move', EYE, [10, 2, 5]);
      send('down', EYE, [10, 2, 5]);
      await session.perform({ type: 'arrange' });
      expect(chosen()).toEqual([models()[1].entity]);
    });
  });

  describe('when choosing what a cut-out keeps', () => {
    beforeEach(async () => {
      await drawBox();
      await draw([4.5, 3], [5.5, 6], 1);
      for (const show of shown.splice(0)) show();
      await new Promise(r => setTimeout(r, 0));
      await session.perform({ type: 'mode', mode: 'combine' });
      send('down', EYE, [5, 0, 9]);
      send('down', EYE, [4.25, 2, 4.5]);
      send('down', EYE, [5, 0.5, 3]);
      expect(session.getState().selected?.others).toBe(1);
    });

    it('should keep the other block after a swap', async () => {
      const [, small] = models();
      await session.perform({ type: 'swap' });
      await session.perform({ type: 'combine', kind: 'subtract' });
      expect(models().map(m => m.entity)).toEqual([small.entity]);
      expect(volumeOf(models()[0].src)).toBeCloseTo(2);
    });

    it('should show the result in place of the blocks while it is pointed at', async () => {
      const entities = models().map(m => m.entity);
      await session.perform({ type: 'try', kind: 'subtract' });
      expect(surface.setPreviewMesh).toHaveBeenCalledWith(
        'blocks:try',
        expect.objectContaining({ shading: 'lit' }),
      );
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith(entities, true);
      await session.perform({ type: 'try', kind: null });
      expect(surface.setPreviewMesh).toHaveBeenLastCalledWith('blocks:try', null);
      expect(surface.setEntitiesHidden).toHaveBeenLastCalledWith(entities, false);
      expect(models()).toHaveLength(2);
    });

    it('should show nothing when the pointer left before the result was ready', async () => {
      const first = session.perform({ type: 'try', kind: 'subtract' });
      await session.perform({ type: 'try', kind: null });
      surface.setEntitiesHidden.mockClear();
      await first;
      expect(surface.setEntitiesHidden).not.toHaveBeenCalled();
    });
  });
});
