import { beforeEach, describe, expect, it, test, vi } from 'vitest';
import { autoUpdater } from 'electron-updater';
import type { UpdateInfo, UpdateCheckResult } from 'electron-updater';
import {
  checkForUpdates,
  quitAndInstall,
  setupUpdaterEvents,
  writeInstalledVersion,
  getInstalledVersion,
  deleteVersionFile,
} from '../src/modules/updater';

vi.mock('electron', () => {
  return {
    app: {
      getPath: vi.fn().mockReturnValue('/mock/user/data/path'),
    },
  };
});

vi.mock('electron-log/main', () => {
  return {
    default: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('@sentry/electron/main', () => {
  const mockCaptureException = vi.fn();
  return {
    __esModule: true,
    captureException: mockCaptureException,
    default: { captureException: mockCaptureException },
  };
});

vi.mock('electron-updater', () => {
  const autoUpdater = {
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    on: vi.fn(),
    autoDownload: false,
    autoInstallOnAppQuit: false,
    setFeedURL: vi.fn(),
    currentVersion: { version: '1.0.0' },
  };
  return {
    default: { autoUpdater },
    autoUpdater,
  };
});

vi.mock('/shared/types/storage', () => {
  const fileSystemStorageMocks = {
    set: vi.fn(),
    get: vi.fn(),
    deleteFile: vi.fn(),
  };

  globalThis.__fileSystemStorageMocks__ = fileSystemStorageMocks;

  return {
    FileSystemStorage: {
      getOrCreate: vi.fn().mockResolvedValue({
        set: fileSystemStorageMocks.set,
        get: fileSystemStorageMocks.get,
        deleteFile: fileSystemStorageMocks.deleteFile,
      }),
      deleteFile: fileSystemStorageMocks.deleteFile,
    },
  };
});

describe('Updater Module', () => {
  const mockEvent = {
    sender: {
      send: vi.fn(),
    },
  } as any;

  beforeEach(() => {
    autoUpdater.currentVersion.version = '3.4.0';
    vi.clearAllMocks();
  });

  describe('checkForUpdates', () => {
    test('should return updateAvailable true when a newer version is available', async () => {
      const updateInfo: UpdateInfo = {
        version: '5.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
      };
      const result: UpdateCheckResult = {
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable: true,
      };
      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce(result);

      const response = await checkForUpdates({ autoDownload: false });

      expect(response).toEqual({
        updateAvailable: true,
        version: '5.0.0',
        required: false,
      });
    });

    test('should return updateAvailable false when current version is the same as the latest version', async () => {
      const updateInfo: UpdateInfo = {
        version: '3.4.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
      };
      const result: UpdateCheckResult = {
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable: false,
      };
      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce(result);

      const response = await checkForUpdates({ autoDownload: false });

      expect(response).toEqual({
        updateAvailable: false,
        version: '3.4.0',
        required: false,
      });
    });

    test('should return updateAvailable false when received version is older than current', async () => {
      const updateInfo: UpdateInfo = {
        version: '2.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
      };

      const result: UpdateCheckResult = {
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable: false,
      };

      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce(result);

      const response = await checkForUpdates({ autoDownload: false });

      expect(response).toEqual({
        updateAvailable: false,
        version: '2.0.0',
        required: false,
      });
    });

    test('should return updateAvailable false when electron-updater refuses a newer version', async () => {
      // For example, latest-mac.yml asks for a newer system than this one (scripts/after-pack.js).
      const updateInfo: UpdateInfo = {
        version: '5.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        minimumSystemVersion: '22.0.0',
      };
      const result: UpdateCheckResult = {
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable: false,
      };
      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce(result);

      const response = await checkForUpdates({ autoDownload: false });

      expect(response).toEqual({
        updateAvailable: false,
        version: '5.0.0',
        required: false,
      });
    });

    test('should handle errors and capture exception', async () => {
      const error = new Error('Update check failed');
      vi.mocked(autoUpdater.checkForUpdates).mockRejectedValueOnce(error);

      await expect(checkForUpdates({ autoDownload: false })).rejects.toThrow('Update check failed');
    });

    test('should configure autoDownload to true when passed in config', async () => {
      const updateInfo: UpdateInfo = {
        version: '2.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
      };
      const result: UpdateCheckResult = {
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable: false,
      };

      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce(result);

      await checkForUpdates({ autoDownload: true });

      expect(autoUpdater.autoDownload).toBe(true);
    });

    test('setupUpdaterEvents registers all expected event handlers', () => {
      setupUpdaterEvents(mockEvent);

      const expectedEvents = [
        'checking-for-update',
        'update-available',
        'update-not-available',
        'update-downloaded',
        'download-progress',
        'error',
      ];

      expectedEvents.forEach(event =>
        expect(autoUpdater.on).toHaveBeenCalledWith(event, expect.any(Function)),
      );
    });
  });

  describe("when the feed carries the release's minimumVersion", () => {
    const check = async (minimumVersion: unknown, isUpdateAvailable = true) => {
      const updateInfo = {
        version: '5.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        minimumVersion,
      } as unknown as UpdateInfo;
      vi.mocked(autoUpdater.checkForUpdates).mockResolvedValueOnce({
        updateInfo,
        versionInfo: updateInfo,
        isUpdateAvailable,
      } as UpdateCheckResult);
      return checkForUpdates({ autoDownload: false });
    };

    describe('and the installed version is below it', () => {
      it('should mark the update as required', async () => {
        await expect(check('4.0.0')).resolves.toMatchObject({ required: true });
      });
    });

    describe('and the installed version is exactly it', () => {
      it('should not mark the update as required', async () => {
        await expect(check('3.4.0')).resolves.toMatchObject({ required: false });
      });
    });

    describe('and the installed version is above it', () => {
      it('should not mark the update as required', async () => {
        await expect(check('2.0.0')).resolves.toMatchObject({ required: false });
      });
    });

    describe('and no update is available', () => {
      it('should not mark the update as required', async () => {
        await expect(check('4.0.0', false)).resolves.toMatchObject({ required: false });
      });
    });

    describe('and the value is not a version', () => {
      it('should not mark the update as required', async () => {
        await expect(check('latest')).resolves.toMatchObject({ required: false });
      });
    });

    describe('and the value is not a string', () => {
      it('should not mark the update as required', async () => {
        await expect(check(4)).resolves.toMatchObject({ required: false });
      });
    });

    describe('and the feed carries none', () => {
      it('should not mark the update as required', async () => {
        await expect(check(undefined)).resolves.toMatchObject({ required: false });
      });
    });
  });
});

describe('quitAndInstall', () => {
  let mockBeforeQuitCleanup: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockBeforeQuitCleanup = vi.fn().mockResolvedValue(undefined);
    vi.clearAllMocks();
  });

  test('should run beforeQuitCleanup before launching installer', async () => {
    await quitAndInstall('5.0.0', mockBeforeQuitCleanup);

    expect(mockBeforeQuitCleanup).toHaveBeenCalled();
    expect(autoUpdater.quitAndInstall).toHaveBeenCalled();
  });

  test('joins a second call made while the first is still cleaning up', async () => {
    let finishCleanup!: () => void;
    mockBeforeQuitCleanup.mockReturnValue(new Promise<void>(res => (finishCleanup = res)));

    const first = quitAndInstall('5.0.0', mockBeforeQuitCleanup);
    const second = quitAndInstall('5.0.0', mockBeforeQuitCleanup);
    expect(second).toBe(first);

    await vi.waitFor(() => expect(mockBeforeQuitCleanup).toHaveBeenCalled());
    finishCleanup();
    await Promise.all([first, second]);

    expect(mockBeforeQuitCleanup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('should call beforeQuitCleanup before quitAndInstall', async () => {
    const callOrder: string[] = [];
    mockBeforeQuitCleanup.mockImplementation(() => {
      callOrder.push('beforeQuitCleanup');
      return Promise.resolve();
    });
    vi.mocked(autoUpdater.quitAndInstall).mockImplementation(() => {
      callOrder.push('quitAndInstall');
    });

    await quitAndInstall('5.0.0', mockBeforeQuitCleanup);

    expect(callOrder).toEqual(['beforeQuitCleanup', 'quitAndInstall']);
  });

  test('should write installed version before cleanup', async () => {
    await quitAndInstall('5.0.0', mockBeforeQuitCleanup);

    expect(globalThis.__fileSystemStorageMocks__.set).toHaveBeenCalledWith(
      'installed_version',
      '5.0.0',
    );
  });

  test('should not call quitAndInstall when beforeQuitCleanup rejects', async () => {
    mockBeforeQuitCleanup.mockRejectedValue(new Error('cleanup failed'));

    await expect(quitAndInstall('5.0.0', mockBeforeQuitCleanup)).rejects.toThrow('cleanup failed');
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });
});

describe('Installed Version File', () => {
  test('should write installed version', async () => {
    const version = '5.6.7';
    await writeInstalledVersion(version);
    expect(globalThis.__fileSystemStorageMocks__.set).toHaveBeenCalledWith(
      'installed_version',
      version,
    );
  });

  test('should read installed version', async () => {
    globalThis.__fileSystemStorageMocks__.get.mockResolvedValueOnce('5.6.7');
    const version = await getInstalledVersion();
    expect(version).toBe('5.6.7');
  });

  test('should delete version file', async () => {
    await deleteVersionFile();
    expect(globalThis.__fileSystemStorageMocks__.deleteFile).toHaveBeenCalled();
  });
});
