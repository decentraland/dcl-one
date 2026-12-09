import type { IpcRendererEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { settings as settingsPreload } from '#preload';
import { SKIP_CLEANUP_REARM_MS } from '/shared/types/settings';
import { createTestStore, type TestStore } from '../../../../tests/utils/testStore';
import {
  INSTALL_FALLBACK_MS,
  downloadUpdate,
  installUpdate,
  subscribeToDownloadingStatus,
} from './slice';

type DownloadProgress = Parameters<Parameters<typeof settingsPreload.downloadingStatus>[0]>[1];

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Subscribes the store to updater events and returns a function that emits one. */
const subscribeToUpdater = async (store: TestStore) => {
  await store.dispatch(subscribeToDownloadingStatus());
  const listener = vi.mocked(settingsPreload.downloadingStatus).mock.calls.at(-1)![0];
  return (progress: Partial<DownloadProgress>) =>
    listener({} as IpcRendererEvent, progress as DownloadProgress);
};

const progressEvent = (percent: number): Partial<DownloadProgress> => ({
  percent,
  finished: false,
  isDownloading: true,
});

describe('installUpdate', () => {
  beforeEach(() => {
    vi.mocked(settingsPreload.quitAndInstall).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('when the user clicks install again while main is still answering', () => {
    it('should mark the update as installing and call main once', async () => {
      const store = createTestStore();
      const install = deferred();
      vi.mocked(settingsPreload.quitAndInstall).mockReturnValue(install.promise as never);

      const first = store.dispatch(installUpdate());
      expect(store.getState().settings.installingUpdate).toBe(true);

      await store.dispatch(installUpdate());
      expect(settingsPreload.quitAndInstall).toHaveBeenCalledTimes(1);

      install.resolve();
      await first;
      expect(store.getState().settings.installingUpdate).toBe(true);
    });
  });

  describe('when main rejects the install', () => {
    it('should show an error and allow another attempt', async () => {
      const store = createTestStore();
      vi.mocked(settingsPreload.quitAndInstall).mockRejectedValueOnce(new Error('boom'));

      await store.dispatch(installUpdate());

      expect(store.getState().settings.installingUpdate).toBe(false);
      expect(store.getState().snackbar.notifications.map(n => n.id)).toContain(
        'install-update-error',
      );
    });
  });

  describe('when the updater reports an error during the install', () => {
    it('should allow another attempt', async () => {
      const store = createTestStore();
      const emit = await subscribeToUpdater(store);
      vi.mocked(settingsPreload.quitAndInstall).mockResolvedValue(undefined as never);
      await store.dispatch(installUpdate());

      emit({ error: 'install failed' });

      expect(store.getState().settings.installingUpdate).toBe(false);
      await store.dispatch(installUpdate());
      expect(settingsPreload.quitAndInstall).toHaveBeenCalledTimes(2);
    });
  });

  describe('when main answers but the app keeps running', () => {
    it('should allow another attempt once the fallback window passes', async () => {
      vi.useFakeTimers();
      const store = createTestStore();
      vi.mocked(settingsPreload.quitAndInstall).mockResolvedValue(undefined as never);

      await store.dispatch(installUpdate());
      expect(INSTALL_FALLBACK_MS).toBeGreaterThan(SKIP_CLEANUP_REARM_MS);

      vi.advanceTimersByTime(SKIP_CLEANUP_REARM_MS);
      expect(store.getState().settings.installingUpdate).toBe(true);

      vi.advanceTimersByTime(INSTALL_FALLBACK_MS - SKIP_CLEANUP_REARM_MS);
      expect(store.getState().settings.installingUpdate).toBe(false);

      await store.dispatch(installUpdate());
      expect(settingsPreload.quitAndInstall).toHaveBeenCalledTimes(2);
    });
  });
});

describe('downloadUpdate', () => {
  beforeEach(() => {
    vi.mocked(settingsPreload.downloadUpdate).mockReset();
    vi.mocked(settingsPreload.checkForUpdates).mockResolvedValue({
      updateAvailable: true,
      version: '1.2.3',
    } as never);
  });

  describe('when the user clicks update again before the download ends', () => {
    it('should show the download as started at once and call main once', async () => {
      const store = createTestStore();
      const download = deferred();
      vi.mocked(settingsPreload.downloadUpdate).mockReturnValue(download.promise as never);

      const first = store.dispatch(downloadUpdate());
      expect(store.getState().settings.downloadingUpdate.isDownloading).toBe(true);

      await store.dispatch(downloadUpdate());
      expect(settingsPreload.downloadUpdate).toHaveBeenCalledTimes(1);

      download.resolve();
      await first;
      expect(store.getState().settings.downloadingUpdate.isDownloading).toBe(false);
    });
  });

  describe('when the download fails after some progress', () => {
    it('should clear the progress and allow another attempt', async () => {
      const store = createTestStore();
      const emit = await subscribeToUpdater(store);
      const download = deferred();
      vi.mocked(settingsPreload.downloadUpdate).mockReturnValueOnce(download.promise as never);

      const first = store.dispatch(downloadUpdate());
      emit(progressEvent(42));
      expect(store.getState().settings.downloadingUpdate.progress).toBe(42);

      download.reject(new Error('network down'));
      await first;

      expect(store.getState().settings.downloadingUpdate).toMatchObject({
        isDownloading: false,
        progress: 0,
        finished: false,
      });
      await store.dispatch(downloadUpdate());
      expect(settingsPreload.downloadUpdate).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the startup download fails with an updater error', () => {
    it('should stop the download and allow another attempt', async () => {
      const store = createTestStore();
      const emit = await subscribeToUpdater(store);

      emit(progressEvent(0));
      expect(store.getState().settings.downloadingUpdate.isDownloading).toBe(true);
      emit({ error: 'network down' });

      expect(store.getState().settings.downloadingUpdate).toMatchObject({
        isDownloading: false,
        progress: 0,
      });
      expect(store.getState().snackbar.notifications.map(n => n.id)).toContain(
        'download-update-error',
      );
      await store.dispatch(downloadUpdate());
      expect(settingsPreload.downloadUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the install fails after the download finished', () => {
    it('should keep the finished download', async () => {
      const store = createTestStore();
      const emit = await subscribeToUpdater(store);

      emit({ percent: 100, finished: true, isDownloading: false, version: '1.2.3' });
      emit({ error: 'install failed' });

      expect(store.getState().settings.downloadingUpdate).toMatchObject({
        progress: 100,
        finished: true,
        version: '1.2.3',
      });
    });
  });
});
