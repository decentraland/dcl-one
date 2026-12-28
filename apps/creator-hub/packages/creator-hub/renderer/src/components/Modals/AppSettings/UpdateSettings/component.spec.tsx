import { Provider } from 'react-redux';
import type { IpcRendererEvent } from 'electron';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { settings as settingsPreload } from '#preload';
import { subscribeToDownloadingStatus } from '/@/modules/store/settings/slice';
import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import { TestProviders } from '../../../../../tests/utils/TestProviders';
import { createTestStore, type TestStore } from '../../../../../tests/utils/testStore';
import { UpdateSettings } from './component';

type DownloadProgress = Parameters<Parameters<typeof settingsPreload.downloadingStatus>[0]>[1];

const renderWithUpdater = async () => {
  const store: TestStore = createTestStore();
  await store.dispatch(subscribeToDownloadingStatus());
  const listener = vi.mocked(settingsPreload.downloadingStatus).mock.calls.at(-1)![0];
  const emit = (progress: Partial<DownloadProgress>) =>
    act(() => {
      listener({} as IpcRendererEvent, progress as DownloadProgress);
    });
  render(
    <Provider store={store as never}>
      <TestProviders>
        <UpdateSettings />
      </TestProviders>
    </Provider>,
  );
  return { emit };
};

const downloadProgress = () =>
  screen.getByRole('progressbar', { name: en.modal.app_settings.update.downloading_title });

const progressEvent = (percent: number): Partial<DownloadProgress> => ({
  percent,
  finished: false,
  isDownloading: true,
});

describe('UpdateSettings', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  beforeEach(() => {
    vi.mocked(settingsPreload.downloadUpdate).mockReset();
    vi.mocked(settingsPreload.checkForUpdates).mockResolvedValue({
      updateAvailable: true,
      version: '1.2.3',
    } as never);
  });

  describe('when the download fails after some progress', () => {
    it('should offer the update button again', async () => {
      const { emit } = await renderWithUpdater();
      fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
      const updateNow = await screen.findByRole('button', { name: 'Update now' });

      let failDownload!: (error: Error) => void;
      vi.mocked(settingsPreload.downloadUpdate).mockReturnValueOnce(
        new Promise((_, reject) => (failDownload = reject)) as never,
      );
      fireEvent.click(updateNow);
      expect(downloadProgress().getAttribute('aria-valuenow')).toBe('0');
      expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();

      emit(progressEvent(42));
      expect(downloadProgress().getAttribute('aria-valuenow')).toBe('42');
      expect(screen.getByText('42%')).toBeTruthy();

      await act(async () => failDownload(new Error('network down')));

      expect(await screen.findByRole('button', { name: 'Update now' })).toHaveProperty(
        'disabled',
        false,
      );
      expect(screen.queryByText(en.modal.app_settings.update.dont_close)).toBeNull();
    });
  });

  describe('when the check is running', () => {
    it('should keep the button named while it shows only a spinner', async () => {
      let finishCheck!: (result: unknown) => void;
      vi.mocked(settingsPreload.checkForUpdates).mockReturnValueOnce(
        new Promise(resolve => (finishCheck = resolve)) as never,
      );
      await renderWithUpdater();
      fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));

      expect(
        screen.getByRole('button', { name: en.modal.app_settings.update.checking }),
      ).toHaveProperty('disabled', true);

      await act(async () => finishCheck({ updateAvailable: false }));
    });
  });

  describe('when the startup download fails with an updater error', () => {
    it('should make the button clickable again', async () => {
      const { emit } = await renderWithUpdater();

      emit(progressEvent(0));
      expect(downloadProgress().getAttribute('aria-valuenow')).toBe('0');

      emit({ error: 'network down' });

      expect(screen.getByRole('button', { name: 'Check for updates' })).toHaveProperty(
        'disabled',
        false,
      );
    });
  });
});
