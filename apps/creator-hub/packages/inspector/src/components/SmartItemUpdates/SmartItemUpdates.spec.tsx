import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestSmartItemUpdate } from '../../lib/logic/smart-item-update-requests';
import { SmartItemUpdates } from '.';

const mocks = vi.hoisted(() => ({
  findUpdatableItems: vi.fn(),
  findEditedFiles: vi.fn(),
  findNotices: vi.fn(),
  HalfUpdatedError: class extends Error {},
  updateItems: vi.fn(),
  getDataLayerInterface: vi.fn(),
  getUndoRedoState: vi.fn(),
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
  getDataLayerInterface: mocks.getDataLayerInterface,
  refreshUndoRedoState: () => 'refresh-undo-redo-state',
}));
vi.mock('../../redux/hooks', () => ({ useAppDispatch: () => mocks.dispatch }));
vi.mock('../../lib/sdk/smart-item-updates', () => ({
  countItems: (items: unknown[]) => items.length,
  findUpdatableItems: mocks.findUpdatableItems,
  findEditedFiles: mocks.findEditedFiles,
  groupItems: () => [
    { name: 'Red Button', copies: 2 },
    { name: 'Arrow', copies: 1 },
  ],
  findNotices: mocks.findNotices,
  HalfUpdatedError: mocks.HalfUpdatedError,
  updateItems: mocks.updateItems,
}));

const ITEMS = [{ root: 1 }, { root: 2 }];

describe('SmartItemUpdates', () => {
  const notices = () => mocks.notifySmartItems.mock.calls.map(([notice]) => notice);
  const open = async () => {
    render(<SmartItemUpdates />);
    await waitFor(() => expect(notices()).toHaveLength(1));
  };
  const askForUpdate = async () => {
    await open();
    requestSmartItemUpdate();
    return screen.findByRole('dialog');
  };
  const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Update' }));

  beforeEach(() => {
    mocks.sdk.components.Scene.has.mockReturnValue(true);
    mocks.notifySmartItems.mockResolvedValue(undefined);
    mocks.getDataLayerInterface.mockReturnValue({ getUndoRedoState: mocks.getUndoRedoState });
    mocks.getUndoRedoState.mockResolvedValue({ canUndo: true });
    mocks.findUpdatableItems.mockResolvedValue(ITEMS);
    mocks.updateItems.mockImplementation(async (_sdk, _dataLayer, items) => items);
    mocks.findNotices.mockResolvedValue([]);
    mocks.findEditedFiles.mockResolvedValue([]);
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

  it('should name the items before it changes anything', async () => {
    const dialog = await askForUpdate();

    expect(screen.getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual([
      'Red Button (2 copies)',
      'Arrow',
    ]);
    expect(dialog.textContent).toContain('Your settings and placement stay the same.');
    expect(mocks.updateItems).not.toHaveBeenCalled();
  });

  it('should update on Update', async () => {
    await askForUpdate();
    confirm();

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
    await askForUpdate();
    confirm();

    await waitFor(() =>
      expect(notices().at(-1)).toEqual({ status: 'updated', count: 1, failed: 1 }),
    );
  });

  it('should say that the update failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateItems.mockRejectedValue(new Error('disk full'));
    await askForUpdate();
    confirm();

    await waitFor(() => expect(notices().at(-1)).toMatchObject({ status: 'failed' }));
  });

  it('should say that files were left changed when they could not be put back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateItems.mockRejectedValue(new mocks.HalfUpdatedError());
    await askForUpdate();
    confirm();

    await waitFor(() => expect(notices().at(-1)).toMatchObject({ status: 'half-updated' }));
  });

  it('should offer the undo once the host has it', async () => {
    mocks.getUndoRedoState.mockResolvedValueOnce({ canUndo: false });
    await askForUpdate();
    confirm();

    await waitFor(() => expect(mocks.getUndoRedoState).toHaveBeenCalledTimes(1));
    expect(mocks.dispatch).not.toHaveBeenCalledWith('refresh-undo-redo-state');
    await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith('refresh-undo-redo-state'));
    expect(mocks.getUndoRedoState).toHaveBeenCalledTimes(2);
  });

  it('should say so when no item is outdated anymore', async () => {
    await open();
    mocks.findUpdatableItems.mockResolvedValue([]);
    requestSmartItemUpdate();

    await waitFor(() => expect(notices().at(-1)).toEqual({ status: 'up-to-date', count: 0 }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('should say that the update failed when it can not reach the scene', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await open();
    mocks.getDataLayerInterface.mockReturnValue(null);
    requestSmartItemUpdate();

    await waitFor(() => expect(notices().at(-1)).toMatchObject({ status: 'failed' }));
  });

  it('should leave the scene as it is on Cancel', async () => {
    await askForUpdate();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.updateItems).not.toHaveBeenCalled();
    expect(notices()).toHaveLength(1);
  });

  it('should bring the notice back on Update later, to update from it', async () => {
    await askForUpdate();
    fireEvent.click(screen.getByRole('button', { name: 'Update later' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.updateItems).not.toHaveBeenCalled();
    expect(notices().slice(1)).toEqual([{ status: 'outdated', count: 2 }]);

    requestSmartItemUpdate();
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('should warn that the new versions lack the changes to a file', async () => {
    mocks.findEditedFiles.mockResolvedValue([
      { item: 'Red Button', path: 'assets/asset-packs/red_button/Button.ts' },
    ]);
    const dialog = await askForUpdate();

    expect(dialog.textContent).toMatch(
      /your changes will be lost.*Red Button: assets\/asset-packs\/red_button\/Button\.ts/,
    );
    expect(dialog.textContent).not.toContain('Your settings and placement stay the same.');
  });

  it('should warn about the items that need the multiplayer server where it is off', async () => {
    mocks.findNotices.mockResolvedValue([{ kind: 'multiplayer-server', name: 'Admin Tools' }]);
    const dialog = await askForUpdate();

    expect(dialog.textContent).toMatch(
      /need the multiplayer server, which is off in this scene:Admin Tools.*"authoritativeMultiplayer": true in scene\.json/,
    );
    expect(dialog.textContent).not.toContain('Your settings and placement stay the same.');
  });

  it('should warn about what may have to be set up again', async () => {
    mocks.findNotices.mockResolvedValue([
      { kind: 'admin-tools', entity: 1 },
      { kind: 'lost-action', from: 2, to: 1, action: 'Hide' },
      { kind: 'lost-setting', entity: 1, setting: 'onOpen' },
    ]);
    const dialog = await askForUpdate();

    expect(dialog.textContent).toMatch(/Admin Tools.*configure it again/);
    expect(dialog.textContent).toContain('Item 2 runs "Hide" on Item 1');
    expect(dialog.textContent).toMatch(/You changed these settings.*Item 1: On Open/);
    expect(dialog.textContent).not.toContain('Your settings and placement stay the same.');
  });
});
