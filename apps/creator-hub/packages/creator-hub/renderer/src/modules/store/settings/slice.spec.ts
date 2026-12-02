import { beforeEach, describe, expect, it, vi } from 'vitest';

import { settings as settingsPreload } from '#preload';
import { createTestStore } from '../../../../tests/utils/testStore';
import { downloadUpdate, installUpdate } from './slice';

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('installUpdate', () => {
  beforeEach(() => {
    vi.mocked(settingsPreload.quitAndInstall).mockReset();
  });

  it('marks the update as installing until main answers, and ignores clicks meanwhile', async () => {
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

  it('allows another attempt once the install fails', async () => {
    const store = createTestStore();
    vi.mocked(settingsPreload.quitAndInstall).mockRejectedValueOnce(new Error('boom'));

    await store.dispatch(installUpdate());

    expect(store.getState().settings.installingUpdate).toBe(false);
    expect(store.getState().snackbar.notifications.map(n => n.id)).toContain(
      'install-update-error',
    );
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

  it('shows the download as started at once and ignores clicks until it ends', async () => {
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

  it('allows another attempt once the download fails', async () => {
    const store = createTestStore();
    vi.mocked(settingsPreload.downloadUpdate).mockRejectedValueOnce(new Error('boom'));

    await store.dispatch(downloadUpdate());

    expect(store.getState().settings.downloadingUpdate.isDownloading).toBe(false);
  });
});
