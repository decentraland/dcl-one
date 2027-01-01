import { EntityType } from '@dcl/schemas';
import type { Entity } from '@dcl/ecs';
import { vi } from 'vitest';

import { initTestEngine } from '../../../test/data-layer/utils';
import type { DataLayerRpcClient } from '../data-layer/types';
import { dataLayerFor } from './active';
import { createToolContext } from './context';
import { EDITOR_TOOL_API_VERSION } from './manifest';

const host = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../redux/data-layer', async original => ({
  ...(await original<object>()),
  getActiveDataLayer: () => host.current,
}));

const GLTF = 'core::GltfContainer';
const fileOf = (name: string) => `assets/test/${name}.glb`;

/** A host published before `editFollows`: it ignores the field and waits 100 ms for the edit. */
const withoutEditFollows = (dataLayer: DataLayerRpcClient) => ({
  ...dataLayer,
  importAsset: (req: Parameters<DataLayerRpcClient['importAsset']>[0]) =>
    dataLayer.importAsset({ ...req, editFollows: undefined }),
  removeAssets: (req: Parameters<DataLayerRpcClient['removeAssets']>[0]) =>
    dataLayer.removeAssets({ ...req, editFollows: undefined }),
});

describe.each([
  { name: 'this host', hostOf: (dataLayer: DataLayerRpcClient) => dataLayer },
  { name: 'a host without editFollows', hostOf: withoutEditFollows },
])("when a tool's commit deletes the files it replaces, on $name", ({ hostOf }) => {
  const context = initTestEngine({
    baseUrl: '/',
    entity: {
      content: [],
      metadata: {},
      version: 'v3',
      type: EntityType.SCENE,
      timestamp: 1,
      pointers: ['0, 0'],
    },
    id: '123',
  });

  const build = () => {
    host.current = hostOf(context.dataLayer);
    return createToolContext({
      manifest: {
        id: 'test.tool',
        name: 'Test',
        version: '1.0.0',
        apiVersion: EDITOR_TOOL_API_VERSION,
        permissions: { files: ['assets/test/**'], components: ['core::Transform', GLTF] },
      },
      engine: context.inspectorEngine,
      operations: context.inspectorOperations,
      dataLayer: dataLayerFor(),
      surface: null,
    });
  };
  const disk = async () => {
    const { files } = await context.dataLayer.getFilesSizes({ path: 'assets/test', ignore: [] });
    return files.map(({ path }) => path).sort();
  };
  const shown = () => {
    const Gltf = context.dataLayerEngine.getComponent(GLTF) as any;
    return Array.from(context.dataLayerEngine.getEntitiesWith(Gltf), ([, v]: any) => v.src)
      .filter((src: string) => src.startsWith('assets/test/'))
      .sort();
  };

  it('should bring them back with one undo and delete them again with one redo', async () => {
    const { dataLayer, dataLayerEngine, tick } = context;
    await dataLayerEngine.update(1);
    await tick();
    const ctx = build();
    // More than one batch of deletions.
    const names = Array.from({ length: 70 }, (_, i) => `${i}`);
    const filesNamed = (version: string) =>
      Object.fromEntries(names.map(n => [fileOf(`${n}-${version}`), new Uint8Array([1])]));
    await ctx.commit({
      files: filesNamed('old'),
      ecs: names.map(n => ({
        op: 'createEntity' as const,
        ref: n,
        name: n,
        components: { [GLTF]: { src: fileOf(`${n}-old`) } },
      })),
    });
    await tick();
    const oldFiles = Object.keys(filesNamed('old')).sort();
    const newFiles = Object.keys(filesNamed('new')).sort();
    expect(await disk()).toEqual(oldFiles);

    const entities = await ctx.scene.query<{ src: string }>(GLTF);
    const { removed } = await ctx.commit({
      files: filesNamed('new'),
      ecs: entities
        .filter(({ value }) => value.src.endsWith('-old.glb'))
        .map(({ entity, value }) => ({
          op: 'put' as const,
          entity: entity as Entity,
          component: GLTF,
          value: { ...value, src: value.src.replace('-old', '-new') },
        })),
      remove: oldFiles,
    });
    await tick();
    expect(removed.sort()).toEqual(oldFiles);
    expect(await disk()).toEqual(newFiles);
    expect(shown()).toEqual(newFiles);

    await dataLayer.undo({});
    await tick();
    expect(await disk()).toEqual(oldFiles);
    expect(shown()).toEqual(oldFiles);

    await dataLayer.redo({});
    await tick();
    expect(await disk()).toEqual(newFiles);
    expect(shown()).toEqual(newFiles);
  });
});
