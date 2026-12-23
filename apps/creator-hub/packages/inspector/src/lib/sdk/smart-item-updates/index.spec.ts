import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEmitter } from '../../utils/emitter';
import type { SdkContextEvents, SdkContextValue } from '../context';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { ROOT } from '../tree';
import {
  countItems,
  findNotices,
  findUpdatableItems,
  groupItems,
  HalfUpdatedError,
  updateItems,
} from './index';
import {
  childOf,
  createScene,
  NEW_ARROW,
  NEW_BUTTON,
  NEW_SIGN,
  OLD_ARROW,
  OLD_BUTTON,
  OLD_SIGN,
  script,
  toCatalog,
} from './test-utils';

const host = vi.hoisted(() => ({ getSdkVersion: vi.fn() }));
vi.mock('../../rpc/scene', () => ({ getSceneClient: () => host }));
vi.mock('../../logic/config', () => ({
  getConfig: () => ({ contentUrl: 'https://content.example' }),
}));

const BUTTON_COMPOSITE = 'assets/asset-packs/big_button/composite.json';

type ImportRequest = { content: Map<string, Uint8Array>; basePath: string };

describe('smart item updates', () => {
  let scene: ReturnType<typeof createScene>;
  let importAsset: ReturnType<typeof vi.fn<(request: ImportRequest) => Promise<object>>>;
  let dispatch: ReturnType<typeof vi.fn<() => Promise<void>>>;
  const removeAsset = vi.fn<(request: { path: string }) => Promise<object>>();
  // What the host has on disk: only the composite of the button before the update.
  const disk = new Map<string, Uint8Array>();
  const getFilesList = async ({ paths }: { paths: string[] }) => ({
    files: paths.map(path => ({
      path,
      success: disk.has(path),
      content: disk.get(path) ?? new Uint8Array(),
    })),
  });
  const write = async ({ basePath, content }: ImportRequest) => {
    for (const [path, file] of content) disk.set(basePath ? `${basePath}/${path}` : path, file);
    return {};
  };
  const dataLayer = () => ({ importAsset, removeAsset, getFilesList });
  const fetchMock = vi.fn<(url: string) => Promise<Response>>();
  let events = createEmitter<SdkContextEvents>();

  const sdk = () =>
    ({ engine: scene.engine, events, operations: { dispatch } }) as unknown as SdkContextValue;
  const respond = (ok: boolean) =>
    ({ ok, status: ok ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(1) }) as Response;

  beforeEach(() => {
    scene = createScene();
    events = createEmitter<SdkContextEvents>();
    disk.clear();
    disk.set(BUTTON_COMPOSITE, new Uint8Array([7]));
    importAsset = vi.fn<(request: ImportRequest) => Promise<object>>().mockImplementation(write);
    removeAsset.mockImplementation(async ({ path }) => {
      disk.delete(path);
      return {};
    });
    dispatch = vi.fn<() => Promise<void>>().mockResolvedValue();
    fetchMock.mockResolvedValue(respond(true));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
    removeAsset.mockReset();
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
    await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON, NEW_SIGN));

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
    const updated = await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON));

    expect(updated).toEqual([]);
    expect(importAsset).not.toHaveBeenCalled();
    expect(scene.get(button, EditorComponentNames.Script)).toBeNull();
  });

  it('should let go of the response of a file that fails to download', async () => {
    const cancel = vi.fn<() => Promise<void>>().mockResolvedValue();
    fetchMock.mockResolvedValue({ ok: false, status: 500, body: { cancel } } as never);
    scene.place(NEW_SIGN, OLD_SIGN);
    await updateItems(sdk(), dataLayer(), await scene.find(NEW_SIGN));

    expect(cancel).toHaveBeenCalledTimes(Object.keys(NEW_SIGN.contents).length);
  });

  it.each(['../evil.ts', 'a/../../evil.ts', '/evil.ts', '\\evil.ts', 'a\\..\\evil.ts'])(
    'should leave an item as it is when it has a file outside its folder: %s',
    async path => {
      const sign = { ...NEW_SIGN, contents: { ...NEW_SIGN.contents, [path]: 'hash' } };
      scene.place(sign, OLD_SIGN);

      expect(await updateItems(sdk(), dataLayer(), await scene.find(sign))).toEqual([]);
      expect(importAsset).not.toHaveBeenCalled();
    },
  );

  describe('when a newer copy left its composite beside the older one', () => {
    const VERSIONED = 'assets/asset-packs/big_button/composite.v2.json';
    const LATER = 'assets/asset-packs/big_button/composite.v3.json';

    beforeEach(() => {
      scene.place(NEW_BUTTON, OLD_BUTTON);
      disk.set(VERSIONED, new Uint8Array([2]));
      disk.set(LATER, new Uint8Array([3]));
    });

    it('should remove it, but not that of a version the catalog does not have', async () => {
      await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON));

      expect(removeAsset.mock.calls).toEqual([[{ path: VERSIONED }]]);
      expect(disk.has(LATER)).toBe(true);
    });

    it('should put it back when the update fails', async () => {
      dispatch.mockRejectedValueOnce(new Error('offline'));
      const items = await scene.find(NEW_BUTTON);

      await expect(updateItems(sdk(), dataLayer(), items)).rejects.toThrow('offline');
      expect(disk.get(VERSIONED)).toEqual(new Uint8Array([2]));
      expect(disk.get(BUTTON_COMPOSITE)).toEqual(new Uint8Array([7]));
    });
  });

  describe('when the scene changes while the files are written', () => {
    const changeDuringWrite = (change: () => void) =>
      importAsset.mockImplementationOnce(async request => {
        change();
        events.emit('change', {} as never);
        return write(request);
      });

    it('should keep the edit', async () => {
      const root = scene.place(NEW_SIGN, OLD_SIGN);
      const text = childOf(scene.engine, root);
      changeDuringWrite(() =>
        scene.set(text, 'core::TextShape', { text: 'Edited meanwhile', fontSize: 2 }),
      );
      await updateItems(sdk(), dataLayer(), await scene.find(NEW_SIGN));

      expect(scene.get(text, 'core::TextShape')).toMatchObject({
        text: 'Edited meanwhile',
        fontSize: 3,
      });
    });

    it('should not bring back an item that was deleted', async () => {
      const deleted = scene.place(NEW_BUTTON, OLD_BUTTON);
      const kept = scene.place(NEW_SIGN, OLD_SIGN);
      changeDuringWrite(() => scene.engine.removeEntity(deleted));
      const updated = await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON, NEW_SIGN));

      expect(updated.map(({ root }) => root)).toEqual([kept]);
      expect(scene.get(deleted, EditorComponentNames.SmartItem)).toBeNull();
      expect(scene.get(deleted, EditorComponentNames.Script)).toBeNull();
    });

    it('should put the files back when no item is left', async () => {
      const deleted = scene.place(NEW_BUTTON, OLD_BUTTON);
      disk.set('assets/asset-packs/big_button/composite.v2.json', new Uint8Array([2]));
      const diskBefore = new Map(disk);
      changeDuringWrite(() => scene.engine.removeEntity(deleted));

      expect(await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON))).toEqual([]);
      expect(disk).toEqual(diskBefore);
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  it('should put the files back before the scene, so that one undo step has both', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    const steps: string[] = [];
    importAsset.mockImplementation(async request => {
      steps.push('files');
      return write(request);
    });
    dispatch.mockImplementation(async () => {
      steps.push('scene');
      if (steps.length === 2) throw new Error('no host');
    });

    await expect(updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON))).rejects.toThrow(
      'no host',
    );
    expect(steps).toEqual(['files', 'scene', 'files', 'scene']);
  });

  it('should have nothing to do the second time', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    await updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON));

    expect(await scene.find(NEW_BUTTON)).toEqual([]);
  });

  const failPartway = async ({ basePath, content }: ImportRequest) => {
    await write({ basePath, content: new Map([...content].slice(0, 1)) });
    throw new Error('disk full');
  };

  it.each([
    ['one of the files', () => importAsset.mockImplementationOnce(failPartway)],
    ['the scene', () => dispatch.mockRejectedValueOnce(new Error('no host'))],
  ])('should leave everything as it was when %s can not be written', async (_name, fail) => {
    const button = scene.place(NEW_BUTTON, OLD_BUTTON);
    const before = structuredClone(scene.get(button, EditorComponentNames.Triggers));
    const diskBefore = new Map(disk);
    fail();

    await expect(
      updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON)),
    ).rejects.not.toBeInstanceOf(HalfUpdatedError);
    expect(disk).toEqual(diskBefore);
    expect(scene.get(button, EditorComponentNames.Triggers)).toEqual(before);
    expect(scene.get(button, EditorComponentNames.Script)).toBeNull();
    expect(scene.get(button, EditorComponentNames.SmartItem)).toBeNull();
  });

  it('should not write the files that did not change when it puts the others back', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    importAsset.mockRejectedValue(new Error('locked'));

    await expect(
      updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON)),
    ).rejects.not.toBeInstanceOf(HalfUpdatedError);
    expect(importAsset).toHaveBeenCalledTimes(1);
  });

  it('should say so when the files can not be put back either', async () => {
    scene.place(NEW_BUTTON, OLD_BUTTON);
    dispatch.mockRejectedValue(new Error('no host'));
    importAsset.mockImplementationOnce(write).mockRejectedValue(new Error('disk full'));

    await expect(
      updateItems(sdk(), dataLayer(), await scene.find(NEW_BUTTON)),
    ).rejects.toBeInstanceOf(HalfUpdatedError);
  });

  describe('when the new version needs the multiplayer server', () => {
    const button = { ...NEW_BUTTON, needsMultiplayerServer: true };
    const noticesWith = async (multiplayerServer: boolean) => {
      scene.place(button, OLD_BUTTON);
      const Scene = scene.engine.getComponent(
        EditorComponentNames.Scene,
      ) as EditorComponents['Scene'];
      Scene.createOrReplace(ROOT, {
        layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
        multiplayerServer,
      });
      const notices = await findNotices(scene.engine, await scene.find(button));
      return notices.filter(({ kind }) => kind === 'multiplayer-server');
    };

    it('should tell so in a scene that has it off', async () => {
      expect(await noticesWith(false)).toEqual([{ kind: 'multiplayer-server', name: button.name }]);
    });

    it('should say nothing in a scene that has it on', async () => {
      expect(await noticesWith(true)).toEqual([]);
    });
  });

  describe('when the new script still has a method that is no action anymore', () => {
    const arrow = {
      ...NEW_ARROW,
      contents: { ...NEW_ARROW.contents, 'Showable.ts': 'hash-script' },
      composite: {
        ...NEW_ARROW.composite,
        components: [
          ...NEW_ARROW.composite.components,
          { name: EditorComponentNames.Script, data: { 0: { json: script('Showable.ts', {}) } } },
        ],
      },
    } as typeof NEW_ARROW;
    const runHide = async (source: string) => {
      const root = scene.place(arrow, OLD_ARROW);
      const actions = scene.get<{ id: number }>(root, EditorComponentNames.Actions)!;
      scene.set(scene.engine.addEntity(), EditorComponentNames.Triggers, {
        value: [{ type: 'on_spawn', actions: [{ id: actions.id, name: 'Hide' }] }],
      });
      fetchMock.mockResolvedValue({
        ok: true,
        arrayBuffer: async () => new TextEncoder().encode(source).buffer,
      } as Response);
      const items = await scene.find(arrow);
      const notices = await findNotices(scene.engine, items);
      await updateItems(sdk(), dataLayer(), items);
      return {
        notices,
        actions: scene.get<{ value: object[] }>(root, EditorComponentNames.Actions),
      };
    };

    it('should keep the action that calls it', async () => {
      const { notices, actions } = await runHide('export class Showable { public hide() {} }');

      expect(notices).toEqual([]);
      expect(actions?.value).toMatchObject([{ name: 'Hide' }]);
    });

    it('should tell about the action when the method is gone', async () => {
      const { notices, actions } = await runHide('export class Showable { private hide() {} }');

      expect(notices).toMatchObject([{ kind: 'lost-action', action: 'Hide' }]);
      expect(actions).toBeNull();
    });
  });
});
