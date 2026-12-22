import { Provider } from 'react-redux';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Place } from '/@/lib/places';
import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { createTestStore } from '../../../tests/utils/testStore';
import { UnpublishPlaceModal } from './UnpublishPlaceModal';

const { unpublishWorld, readPlaces } = vi.hoisted(() => ({
  unpublishWorld: vi.fn(),
  readPlaces: vi.fn(),
}));

vi.mock('/@/modules/store/management', async importOriginal => {
  const original = (await importOriginal()) as { actions: object };
  const { createAsyncThunk } = await import('@reduxjs/toolkit');
  return {
    ...original,
    actions: {
      ...original.actions,
      unpublishWorldScene: createAsyncThunk('test/unpublishWorldScene', unpublishWorld),
    },
  };
});

vi.mock('/@/modules/store/places', async importOriginal => {
  const original = (await importOriginal()) as { actions: object };
  const { createAsyncThunk } = await import('@reduxjs/toolkit');
  return {
    ...original,
    actions: { ...original.actions, fetchPlaces: createAsyncThunk('test/fetchPlaces', readPlaces) },
  };
});

const GATE = {
  key: 'world:plaza.dcl.eth@0,0',
  name: 'Gate',
  world: 'plaza.dcl.eth',
  base: { x: 0, y: 0 },
  parcels: ['0,0'],
} as Place;

function renderModal() {
  const onClose = vi.fn();
  render(
    <Provider store={createTestStore() as never}>
      <UnpublishPlaceModal
        place={GATE}
        onClose={onClose}
      />
    </Provider>,
  );
  return onClose;
}

describe('UnpublishPlaceModal', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('when the unpublish is accepted', () => {
    it("should take the World's scene down, read the list again past any read under way, and close", async () => {
      unpublishWorld.mockResolvedValue(undefined);
      const onClose = renderModal();

      fireEvent.click(screen.getByRole('button', { name: 'Unpublish scene' }));

      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(unpublishWorld).toHaveBeenCalledWith(
        { worldName: 'plaza.dcl.eth', sceneCoord: '0,0' },
        expect.anything(),
      );
      expect(readPlaces).toHaveBeenCalledWith({ fresh: true }, expect.anything());
    });
  });

  describe('when the unpublish fails', () => {
    it("should stay open and show the failure's message", async () => {
      unpublishWorld.mockRejectedValue(new Error('Deploy refused'));
      const onClose = renderModal();

      fireEvent.click(screen.getByRole('button', { name: 'Unpublish scene' }));

      expect(await screen.findByText('Deploy refused')).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('while the unpublish runs', () => {
    it('should not close on Cancel', async () => {
      unpublishWorld.mockReturnValue(new Promise(() => {}));
      const onClose = renderModal();

      fireEvent.click(screen.getByRole('button', { name: 'Unpublish scene' }));
      await waitFor(() => expect(unpublishWorld).toHaveBeenCalled());
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
