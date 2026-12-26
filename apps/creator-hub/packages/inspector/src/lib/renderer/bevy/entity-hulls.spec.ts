import type { Entity } from '@dcl/ecs';

import type { Stage } from '../types';
import { BevySceneContext } from './BevySceneContext';
import { createEntityHulls } from './entity-hulls';
import type { Hull } from './gltf-hulls';

vi.mock('../../../redux/store', () => ({ store: { dispatch: vi.fn(), getState: vi.fn() } }));

const model = (size: number) =>
  new TextEncoder().encode(
    JSON.stringify({
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, min: [0, 0, 0], max: [size, size, size] }],
    }),
  );

const height = (hulls: Hull[] | undefined) =>
  hulls?.map(hull => [Math.min(...hull.map(p => p.y)), Math.max(...hull.map(p => p.y))]);

describe('createEntityHulls', () => {
  const item = 600 as Entity;
  const other = 601 as Entity;
  let context: BevySceneContext;
  let files: Record<string, Uint8Array>;
  let readAsset: ReturnType<typeof vi.fn>;
  let stopped: boolean;

  const component = (name: string) => context.getForwardableComponent(name) as any;
  const setModel = (entity: Entity, src: string) =>
    component('core::GltfContainer').createOrReplace(entity, { src });
  const create = (loadTimeoutMs?: number) =>
    createEntityHulls({
      context,
      openAsset: src => (offset, length) => readAsset(src, offset, length) as any,
      isStopped: () => stopped,
      loadTimeoutMs,
    });

  beforeEach(() => {
    context = new BevySceneContext();
    files = { 'a.gltf': model(1), 'b.gltf': model(3) };
    readAsset = vi.fn(
      async (src: string, offset: number, length: number) =>
        files[src]?.slice(offset, offset + length) ?? Promise.reject(new Error('missing')),
    );
    stopped = true;
  });

  it('should place a model by the transforms of the whole parent chain', async () => {
    context.Transform.create(other, {
      position: { x: 0, y: 10, z: 0 },
      scale: { x: 2, y: 2, z: 2 },
    } as any);
    context.Transform.create(item, { position: { x: 0, y: 1, z: 0 }, parent: other } as any);
    setModel(item, 'a.gltf');
    expect(height((await create().read()).get(item))).toEqual([[12, 14]]);
  });

  it('should use the placeholder model only while the scene is stopped', async () => {
    setModel(item, 'a.gltf');
    context.editorComponents.Placeholder.create(item, { src: 'b.gltf' });
    const hulls = create();
    expect(height((await hulls.read()).get(item))).toEqual([[0, 3]]);
    stopped = false;
    expect(height((await hulls.read()).get(item))).toEqual([[0, 1]]);
  });

  it('should load a model shared by several items once, until cleared', async () => {
    setModel(item, 'a.gltf');
    setModel(other, 'a.gltf');
    const hulls = create();
    hulls.preload();
    await hulls.read();
    await hulls.read();
    expect(readAsset).toHaveBeenCalledTimes(1);
    files['a.gltf'] = model(5);
    hulls.clear();
    expect(height((await hulls.read()).get(item))).toEqual([[0, 5]]);
  });

  it('should fall back to a small box for a missing model and try it again later', async () => {
    setModel(item, 'missing.gltf');
    const hulls = create();
    expect(height((await hulls.read()).get(item))).toEqual([[-0.25, 0.25]]);
    files['missing.gltf'] = model(2);
    expect(height((await hulls.read()).get(item))).toEqual([[0, 2]]);
  });

  describe('when some models never load', () => {
    const stuck = [610, 611, 612, 613] as Entity[];

    beforeEach(() => {
      const answer = readAsset.getMockImplementation()!;
      readAsset.mockImplementation((src: string, ...range: unknown[]) =>
        src.startsWith('stuck') ? new Promise(() => {}) : answer(src, ...range),
      );
      for (const entity of stuck) setModel(entity, `stuck${entity}.glb`);
      setModel(item, 'a.gltf');
    });

    it('should stop waiting, and leave out the items whose size is unknown', async () => {
      const items = await create(1).read();
      for (const entity of stuck) expect(items.has(entity)).toBe(false);
    });

    it('should free their places for the models behind them', async () => {
      const hulls = create(5);
      await hulls.read();
      expect(height((await hulls.read()).get(item))).toEqual([[0, 1]]);
    });

    it('should load at most four at a time, and start over when cleared', async () => {
      const hulls = create(1000);
      hulls.preload();
      expect(readAsset).toHaveBeenCalledTimes(4);
      for (const entity of stuck) component('core::GltfContainer').deleteFrom(entity);
      const read = hulls.read();
      hulls.clear();
      expect(height((await read).get(item))).toEqual([[0, 1]]);
    });
  });

  it('should leave out what an open blueprint takes the place of', async () => {
    context.Transform.create(item);
    setModel(item, 'a.gltf');
    expect((await create().read()).size).toBe(1);
    context.setStage({ root: other } as Stage);
    expect((await create().read()).size).toBe(0);
    // A question about certain items is not about what is in view.
    expect((await create().read(new Set([item]))).size).toBe(1);
  });

  it('should leave out items that draw nothing, and reserved entities', async () => {
    context.Transform.create(item);
    component('core::AvatarShape').create(context.engine.PlayerEntity, { id: 'me' });
    expect((await create().read()).size).toBe(0);
  });

  it('should leave out items that follow an avatar or the camera, and what they hold', async () => {
    const [worn, inHand, onCamera] = [602, 603, 604] as Entity[];
    setModel(item, 'a.gltf');
    for (const entity of [worn, inHand, onCamera]) setModel(entity, 'a.gltf');
    component('core::AvatarAttach').create(worn, { anchorPointId: 0 });
    context.Transform.create(inHand, { parent: worn } as any);
    context.Transform.create(onCamera, { parent: context.engine.CameraEntity } as any);
    expect(Array.from((await create().read()).keys())).toEqual([item]);
  });

  it('should cover primitives and NPCs', async () => {
    component('core::MeshRenderer').setBox(item);
    component('core::AvatarShape').create(other, { id: 'npc' });
    const items = await create().read();
    expect(height(items.get(item))).toEqual([[-0.5, 0.5]]);
    expect(height(items.get(other))).toEqual([[0, 1.9]]);
  });
});
