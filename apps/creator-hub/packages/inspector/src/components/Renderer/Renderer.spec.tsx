import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { analytics, Event } from '../../lib/logic/analytics';
import type { Asset } from '../../lib/logic/catalog';
import Renderer from './Renderer';

type DropSpec = { drop: (item: unknown, monitor: unknown) => void };

const mocks = vi.hoisted(() => ({
  dropSpec: { current: undefined as unknown },
  importAsset: vi.fn(),
  pushNotification: vi.fn(),
  placeLevel: vi.fn(),
  placeMyLevel: vi.fn(),
  getEntityAnimations: vi.fn(async () => [] as { name: string }[]),
  operations: {
    addAsset: vi.fn(() => 512),
    setGround: vi.fn(),
    setQuickItemSource: vi.fn(),
    dispatch: vi.fn(async () => undefined),
  },
}));

vi.mock('react-dnd', () => ({
  useDrop: (spec: () => unknown) => {
    mocks.dropSpec.current = spec();
    return [{ isDragActive: false }, () => undefined];
  },
  useDragLayer: () => false,
}));
vi.mock('../../hooks/sdk/useRenderer', () => ({ useRenderer: () => undefined }));
vi.mock('../../hooks/sdk/useSdk', () => {
  const sdk = {
    engine: {},
    components: { GltfContainer: { has: () => true }, Animator: { has: () => false } },
    enumEntity: {},
    operations: mocks.operations,
    renderer: {
      gizmos: { setEnabled: () => undefined },
      setGridVisible: () => undefined,
      getPointerWorldPoint: async () => ({ x: 8, y: 0, z: 8 }),
      getEntityAnimations: mocks.getEntityAnimations,
    },
  };
  return { useSdk: () => sdk };
});
vi.mock('../../redux/hooks', () => ({
  useAppDispatch: () => () => undefined,
  useAppSelector: (selector: (state: unknown) => unknown) => selector({ ui: {} }),
}));
vi.mock('../../redux/ui', async importOriginal => ({
  ...(await importOriginal<object>()),
  areGizmosDisabled: () => false,
  getHiddenPanels: () => ({}),
  isAssetExplorerActive: () => false,
  isGroundGridDisabled: () => false,
}));
vi.mock('../../redux/data-layer', async importOriginal => ({
  ...(await importOriginal<object>()),
  getDataLayerInterface: () => ({ importAsset: mocks.importAsset }),
  getAssetCatalog: () => ({ type: 'getAssetCatalog' }),
  saveThumbnail: () => ({ type: 'saveThumbnail' }),
  saveAnimatedThumbnail: () => ({ type: 'saveAnimatedThumbnail' }),
}));
vi.mock('../../hooks/useSnackbar', () => ({
  useSnackbar: () => ({ pushNotification: mocks.pushNotification }),
}));
vi.mock('../../hooks/useUnpublishedAssetNotice', () => ({
  useUnpublishedAssetNotice: () => () => undefined,
}));
vi.mock('../../lib/logic/catalog', async importOriginal => ({
  ...(await importOriginal<object>()),
  getAssetById: (id: string) => ({ ...chair, id, name: 'Image' }),
}));
vi.mock('../../lib/sdk/operations/add-asset/scene-sdk', () => ({
  canUpdateSceneSdk: () => false,
  getSdkRequirement: async () => undefined,
  updateSceneSdk: () => undefined,
}));
vi.mock('../../lib/sdk/operations/add-asset/compatibility', () => ({
  checkAssetCompatibility: () => ({ compatible: true }),
}));
vi.mock('../IncompatibleAssetModal', () => ({ IncompatibleAssetModal: () => null }));
vi.mock('../Warnings', () => ({ Warnings: () => null }));
vi.mock('../Loading', () => ({ Loading: () => null }));
vi.mock('../EditorTools', () => ({ EditorToolOverlay: () => null }));
vi.mock('../Levels', () => ({
  DocumentBar: () => null,
  SelectionBar: () => null,
  ViewportFrame: () => null,
  useLevels: () => ({ actions: { place: mocks.placeLevel } }),
  useMyLevels: () => ({ place: mocks.placeMyLevel }),
}));
vi.mock('./CameraSpeed', () => ({ CameraSpeed: () => null }));
vi.mock('./Shortcuts', () => ({ Shortcuts: () => null }));
vi.mock('./TransformInput', () => ({ TransformInput: () => null }));
vi.mock('./Metrics', () => ({ Metrics: () => null }));
vi.mock('./SceneMinimap', () => ({ SceneMinimap: () => null }));
vi.mock('./PreviewStatus', () => ({ PreviewStatus: () => null }));

const chair = {
  id: 'chair',
  name: 'Chair',
  category: 'furniture',
  tags: [],
  contents: { 'chair.glb': 'hash-glb' },
  composite: { version: 1, components: [{ name: 'core::GltfContainer', data: {} }] },
} as unknown as Asset;

const dropItem = async (type: DropTypesEnum, item: object) => {
  await act(async () => {
    (mocks.dropSpec.current as DropSpec).drop(item, {
      didDrop: () => false,
      getClientOffset: () => null,
      getItemType: () => type,
    });
  });
};
const dropCatalogItem = (value: Asset) => dropItem(DropTypesEnum.CatalogAsset, { value });

describe('Renderer item analytics', () => {
  let track: ReturnType<typeof vi.spyOn>;
  const events = () => track.mock.calls.map(([event]: unknown[]) => event);

  beforeEach(() => {
    track = vi.spyOn(analytics, 'track').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ arrayBuffer: async () => new Uint8Array([1]).buffer })),
    );
    render(<Renderer />);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    mocks.pushNotification.mockClear();
  });

  it('should report a placed catalog item once', async () => {
    await dropCatalogItem(chair);

    await waitFor(() => expect(events()).toContain(Event.ADD_ITEM));
    await waitFor(() => expect(mocks.operations.addAsset).toHaveBeenCalled());
    await act(async () => undefined);
    expect(track.mock.calls).toEqual([
      [Event.ADD_ITEM, expect.objectContaining({ itemId: 'chair', itemPath: 'chair.glb' })],
    ]);
  });

  it('should place an item whose animations fail to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.getEntityAnimations.mockRejectedValueOnce(new Error('no model'));
    await dropCatalogItem(chair);

    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(events()).toEqual([Event.ADD_ITEM]);
  });

  it('should report each placement of the same item', async () => {
    await dropCatalogItem(chair);
    await waitFor(() => expect(events()).toHaveLength(1));
    await dropCatalogItem(chair);

    await waitFor(() => expect(events()).toHaveLength(2));
    await act(async () => undefined);
    expect(events()).toEqual([Event.ADD_ITEM, Event.ADD_ITEM]);
  });

  it('should report a dropped image once', async () => {
    const node = {
      type: 'asset',
      name: 'photo.png',
      parent: null,
      asset: { type: 'image', src: 'assets/photo.png' },
    };
    await dropItem(DropTypesEnum.LocalAsset, {
      value: 'photo',
      context: { tree: new Map([['photo', node]]) },
    });

    await waitFor(() => expect(mocks.operations.setQuickItemSource).toHaveBeenCalled());
    await act(async () => undefined);
    expect(track.mock.calls).toEqual([
      [Event.ADD_ITEM, expect.objectContaining({ itemPath: 'assets/photo.png' })],
    ]);
  });

  it('should report an item that is only copied to the scene files once', async () => {
    await dropCatalogItem({ ...chair, composite: undefined } as unknown as Asset);

    await waitFor(() => expect(mocks.pushNotification).toHaveBeenCalled());
    expect(events()).toEqual([Event.ADD_ITEM]);
  });

  it('should report a ground fill as one item and one ground change', async () => {
    await dropCatalogItem({ ...chair, category: 'ground' } as unknown as Asset);

    await waitFor(() => expect(events()).toContain(Event.SET_GROUND));
    expect(events()).toEqual([Event.ADD_ITEM, Event.SET_GROUND]);
  });
});

describe('when a level is dropped into the scene', () => {
  beforeEach(() => {
    render(<Renderer />);
  });

  afterEach(() => {
    cleanup();
    mocks.placeLevel.mockClear();
    mocks.placeMyLevel.mockClear();
  });

  it('should place a level of the scene', async () => {
    await dropItem(DropTypesEnum.Level, { value: 'gate', context: { isShared: false } });

    await waitFor(() => expect(mocks.placeLevel).toHaveBeenCalledWith('gate', expect.anything()));
    expect(mocks.placeMyLevel).not.toHaveBeenCalled();
  });

  it('should bring a level of My levels', async () => {
    await dropItem(DropTypesEnum.Level, { value: 'gate', context: { isShared: true } });

    await waitFor(() => expect(mocks.placeMyLevel).toHaveBeenCalledWith('gate', expect.anything()));
    expect(mocks.placeLevel).not.toHaveBeenCalled();
  });
});
