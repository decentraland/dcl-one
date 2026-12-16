import type { Entity } from '@dcl/ecs';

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
  let loadAsset: ReturnType<typeof vi.fn>;
  let stopped: boolean;

  const component = (name: string) => context.getForwardableComponent(name) as any;
  const setModel = (entity: Entity, src: string) =>
    component('core::GltfContainer').createOrReplace(entity, { src });
  const create = (loadTimeoutMs?: number) =>
    createEntityHulls({
      context,
      loadAsset: loadAsset as any,
      isStopped: () => stopped,
      loadTimeoutMs,
    });

  beforeEach(() => {
    context = new BevySceneContext();
    files = { 'a.gltf': model(1), 'b.gltf': model(3) };
    loadAsset = vi.fn(async (src: string) => files[src] ?? null);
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
    expect(loadAsset).toHaveBeenCalledTimes(1);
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

  it('should not wait forever for a model that never loads', async () => {
    loadAsset.mockReturnValue(new Promise(() => {}));
    setModel(item, 'a.gltf');
    expect(height((await create(1).read()).get(item))).toEqual([[-0.25, 0.25]]);
  });

  it('should leave out items that draw nothing, and reserved entities', async () => {
    context.Transform.create(item);
    component('core::AvatarShape').create(context.engine.PlayerEntity, { id: 'me' });
    expect((await create().read()).size).toBe(0);
  });

  it('should leave out items attached to an avatar', async () => {
    setModel(item, 'a.gltf');
    component('core::AvatarAttach').create(item, { anchorPointId: 0 });
    expect((await create().read()).has(item)).toBe(false);
  });

  it('should cover primitives and NPCs', async () => {
    component('core::MeshRenderer').setBox(item);
    component('core::AvatarShape').create(other, { id: 'npc' });
    const items = await create().read();
    expect(height(items.get(item))).toEqual([[-0.5, 0.5]]);
    expect(height(items.get(other))).toEqual([[0, 1.9]]);
  });
});
