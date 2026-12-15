import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestSmartItemUpdate } from '../../lib/logic/smart-item-update-requests';
import { SmartItemUpdates } from '.';

const mocks = vi.hoisted(() => ({
  findUpdatableItems: vi.fn(),
  planUpdate: vi.fn(),
  updateItems: vi.fn(),
  notifySmartItems: vi.fn(),
  dispatch: vi.fn(),
  sdk: {
    engine: {},
    components: {
      Name: { getOrNull: (entity: number) => ({ value: `Item ${entity}` }) },
      Scene: { componentId: 1, has: vi.fn<() => boolean>() },
    },
    events: { on: vi.fn(), off: vi.fn() },
  },
}));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../lib/logic/catalog', () => ({ fetchLatestCatalog: async () => [] }));
vi.mock('../../lib/rpc/scene', () => ({
  getSceneClient: () => ({ notifySmartItems: mocks.notifySmartItems }),
}));
vi.mock('../../redux/data-layer', () => ({
  getAssetCatalog: () => 'get-asset-catalog',
  getDataLayerInterface: () => ({}),
}));
vi.mock('../../redux/hooks', () => ({ useAppDispatch: () => mocks.dispatch }));
vi.mock('../../lib/sdk/smart-item-updates', () => ({
  countItems: (items: unknown[]) => items.length,
  findUpdatableItems: mocks.findUpdatableItems,
  planUpdate: mocks.planUpdate,
  updateItems: mocks.updateItems,
}));

const ITEMS = [{ root: 1 }, { root: 2 }];

describe('SmartItemUpdates', () => {
  const notices = () => mocks.notifySmartItems.mock.calls.map(([notice]) => notice);
  const open = async () => {
    render(<SmartItemUpdates />);
    await waitFor(() => expect(notices()).toHaveLength(1));
  };

  beforeEach(() => {
    mocks.sdk.components.Scene.has.mockReturnValue(true);
    mocks.notifySmartItems.mockResolvedValue(undefined);
    mocks.findUpdatableItems.mockResolvedValue(ITEMS);
    mocks.updateItems.mockImplementation(async (_sdk, _dataLayer, items) => items);
    mocks.planUpdate.mockReturnValue([{ notices: [] }]);
  });

  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  it('should tell the host how many items are outdated when the scene opens', async () => {
    await open();

    expect(notices()).toEqual([{ status: 'outdated', count: 2 }]);
    expect(mocks.updateItems).not.toHaveBeenCalled();
  });

  it('should wait for the scene to arrive before it looks', async () => {
    const { Scene } = mocks.sdk.components;
    Scene.has.mockReturnValue(false);
    render(<SmartItemUpdates />);
    expect(mocks.findUpdatableItems).not.toHaveBeenCalled();

    Scene.has.mockReturnValue(true);
    act(() => {
      for (const [, onChange] of mocks.sdk.events.on.mock.calls) {
        onChange({ entity: 0, component: Scene });
      }
    });

    await waitFor(() => expect(notices()).toEqual([{ status: 'outdated', count: 2 }]));
  });

  it('should update right away when nothing has to be set up again', async () => {
    await open();
    requestSmartItemUpdate();

    await waitFor(() =>
      expect(notices().slice(1)).toEqual([
        { status: 'updating', count: 2 },
        { status: 'updated', count: 2, failed: 0 },
      ]),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledWith('get-asset-catalog');
  });

  it('should tell how many items were left as they were', async () => {
    mocks.updateItems.mockResolvedValue([ITEMS[0]]);
    await open();
    requestSmartItemUpdate();

    await waitFor(() =>
      expect(notices().at(-1)).toEqual({ status: 'updated', count: 1, failed: 1 }),
    );
  });

  it('should say that the update failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateItems.mockRejectedValue(new Error('disk full'));
    await open();
    requestSmartItemUpdate();

    await waitFor(() => expect(notices().at(-1)).toMatchObject({ status: 'failed' }));
  });

  describe('when Admin Tools may have to be configured again', () => {
    beforeEach(async () => {
      mocks.planUpdate.mockReturnValue([
        {
          notices: [
            { kind: 'admin-tools', entity: 1 },
            { kind: 'lost-action', from: 2, to: 1, action: 'Hide' },
          ],
        },
      ]);
      await open();
      requestSmartItemUpdate();
      await screen.findByRole('dialog');
    });

    it('should warn before it changes anything', () => {
      expect(screen.getByRole('dialog').textContent).toMatch(/Admin Tools.*configure it again/);
      expect(screen.getByRole('listitem').textContent).toBe('Item 2 runs "Hide" on Item 1');
      expect(mocks.updateItems).not.toHaveBeenCalled();
    });

    it('should update on Update', async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Update' }));

      await waitFor(() => expect(notices().at(-1)).toMatchObject({ status: 'updated' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('should leave the scene as it is on Cancel', () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(mocks.updateItems).not.toHaveBeenCalled();
    });
  });
});
