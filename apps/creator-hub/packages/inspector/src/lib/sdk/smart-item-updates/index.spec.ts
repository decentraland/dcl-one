import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SdkContextValue } from '../context';
import { EditorComponentNames } from '../components';
import { countItems, findUpdatableItems, groupItems, updateItems } from './index';
import { createScene, NEW_BUTTON, NEW_SIGN, OLD_BUTTON, OLD_SIGN, toCatalog } from './test-utils';

const host = vi.hoisted(() => ({ getSdkVersion: vi.fn() }));
vi.mock('../../rpc/scene', () => ({ getSceneClient: () => host }));
vi.mock('../../logic/config', () => ({
  getConfig: () => ({ contentUrl: 'https://content.example' }),
}));

type ImportRequest = { content: Map<string, Uint8Array>; basePath: string };

describe('smart item updates', () => {
  let scene: ReturnType<typeof createScene>;
  let importAsset: ReturnType<typeof vi.fn<(request: ImportRequest) => Promise<object>>>;
  let dispatch: ReturnType<typeof vi.fn<() => Promise<void>>>;
  const fetchMock = vi.fn<(url: string) => Promise<Response>>();

  const sdk = () =>
    ({ engine: scene.engine, operations: { dispatch } }) as unknown as SdkContextValue;
  const respond = (ok: boolean) =>
    ({ ok, status: ok ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(1) }) as Response;

  beforeEach(() => {
    scene = createScene();
    importAsset = vi.fn<(request: ImportRequest) => Promise<object>>().mockResolvedValue({});
    dispatch = vi.fn<() => Promise<void>>().mockResolvedValue();
    fetchMock.mockResolvedValue(respond(true));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
    host.getSdkVersion.mockReset();
  });

  it('should count the different items, not their copies', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.place(NEW_SIGN, OLD_SIGN);
    const items = await scene.find(NEW_BUTTON, NEW_SIGN);

    expect(items).toHaveLength(3);
    expect(countItems(items)).toBe(2);
    expect(groupItems(items)).toEqual([
      { name: 'Big Button', copies: 2 },
      { name: 'Road Sign', copies: 1 },
    ]);
  });

  it('should leave out an item that needs a newer SDK than the scene has', async () => {
    host.getSdkVersion.mockResolvedValue({ version: '7.30.0' });
    scene.place(NEW_BUTTON, OLD_BUTTON);
    const catalog = toCatalog([{ ...NEW_BUTTON, minSdkVersion: '7.35.1' }]);

    expect(await findUpdatableItems(sdk(), scene.dataLayer, catalog)).toEqual([]);
  });

  it('should write the files of every item in one request and update the items', async () => {
    const button = scene.place(NEW_BUTTON, OLD_BUTTON);
    scene.place(NEW_SIGN, OLD_SIGN);
    await updateItems(sdk(), { importAsset }, await scene.find(NEW_BUTTON, NEW_SIGN));

    expect(importAsset).toHaveBeenCalledTimes(1);
    const { basePath, content } = importAsset.mock.calls[0][0];
    expect(basePath).toBe('assets/asset-packs');
    expect([...content.keys()].sort()).toEqual([
      'big_button/composite.json',
      'big_button/model.glb',
      'road_sign/composite.json',
      'road_sign/model.glb',
    ]);
    expect(scene.get(button, EditorComponentNames.SmartItem)).toMatchObject({ version: 2 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('should leave an item as it is when one of its files fails to download', async () => {
    const button = scene.place(NEW_BUTTON, OLD_BUTTON);
    fetchMock.mockImplementation(async url => respond(!url.includes('hash-model')));
    const updated = await updateItems(sdk(), { importAsset }, await scene.find(NEW_BUTTON));

    expect(updated).toEqual([]);
    expect(importAsset).not.toHaveBeenCalled();
    expect(scene.get(button, EditorComponentNames.Script)).toBeNull();
  });
});
