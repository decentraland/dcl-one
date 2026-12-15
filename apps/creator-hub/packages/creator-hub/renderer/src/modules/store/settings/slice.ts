import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { settings as settingsPreload } from '#preload';
import type { IpcRendererEvent } from 'electron';
import { actions as snackbarActions } from '../snackbar/slice';
import { t } from '../translation/utils';
import { createAsyncThunk } from '../thunk';
import type { Status } from '/shared/types/async';
import { SKIP_CLEANUP_REARM_MS, type ReleaseNotes } from '/shared/types/settings';
import { ErrorBase } from '/shared/types/error';

export type UpdateErrorName = 'CHECK_TIMEOUT' | 'CHECK_FAILED';

export class UpdateError extends ErrorBase<UpdateErrorName> {
  constructor(
    public name: UpdateErrorName,
    public error?: Error,
  ) {
    super(name, error?.message || `Update error: ${name}`);
  }
}

export const INSTALL_FALLBACK_MS = SKIP_CLEANUP_REARM_MS + 1000;

export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export const isUpdateError = (
  error: unknown,
  type: UpdateErrorName | UpdateErrorName[] | '*',
): error is UpdateError =>
  error instanceof UpdateError &&
  (Array.isArray(type) ? type.includes(error.name) : type === '*' || error.name === type);

export type UpdateStatus = {
  lastDownloadedVersion: string | null;
  openNewUpdateModal: boolean;
  openAppSettingsModal: boolean;
  /** True from the install click until the app quits, an updater error, or `INSTALL_FALLBACK_MS`. */
  installingUpdate: boolean;
  downloadingUpdate: {
    isDownloading: boolean;
    progress: number;
    finished: boolean;
    version: string | null;
    error: string | null;
  };
  updateInfo: {
    available: boolean;
    version: string | null;
    isDownloaded: boolean;
    /** The release asks every older app to update, so the prompt can't be dismissed. */
    required: boolean;
  };
  checkForUpdates: {
    status: Status;
  };
  releaseNotes: ReleaseNotes | null;
};

const initialState: UpdateStatus = {
  lastDownloadedVersion: null,
  openNewUpdateModal: false,
  openAppSettingsModal: false,
  installingUpdate: false,
  downloadingUpdate: {
    isDownloading: false,
    progress: 0,
    finished: false,
    version: null,
    error: null,
  },
  updateInfo: {
    available: false,
    version: null,
    isDownloaded: false,
    required: false,
  },
  checkForUpdates: {
    status: 'idle',
  },
  releaseNotes: null,
};

const forgetUpdate = (state: UpdateStatus) => {
  state.updateInfo = {
    ...initialState.updateInfo,
    version: state.updateInfo.version,
    required: state.updateInfo.required,
  };
};

const stopDownloading = (state: UpdateStatus) => {
  state.downloadingUpdate.isDownloading = false;
  if (!state.downloadingUpdate.finished) state.downloadingUpdate.progress = 0;
};

const slice = createSlice({
  name: 'settings',
  initialState,
  reducers: {
    setlastDownloadedVersion: (state, action: PayloadAction<string | null>) => {
      state.lastDownloadedVersion = action.payload;
    },
    setDownloadingUpdate: (state, action: PayloadAction<UpdateStatus['downloadingUpdate']>) => {
      state.downloadingUpdate = action.payload;
    },
    setUpdateInfo: (state, action: PayloadAction<UpdateStatus['updateInfo']>) => {
      state.updateInfo = action.payload;
    },
    setOpenNewUpdateModal: (state, action: PayloadAction<boolean>) => {
      state.openNewUpdateModal = action.payload;
    },
    setOpenAppSettingsModal: (state, action: PayloadAction<boolean>) => {
      state.openAppSettingsModal = action.payload;
    },
    setReleaseNotes: (state, action: PayloadAction<ReleaseNotes | null>) => {
      state.releaseNotes = action.payload;
    },
    setInstallingUpdate: (state, action: PayloadAction<boolean>) => {
      state.installingUpdate = action.payload;
    },
    stopDownloadingUpdate: stopDownloading,
  },
  extraReducers: builder => {
    builder
      .addCase(checkForUpdates.pending, (state, action) => {
        if (action.meta.arg.silent) return;
        state.checkForUpdates.status = 'loading';
        forgetUpdate(state);
        state.releaseNotes = initialState.releaseNotes;
      })
      .addCase(checkForUpdates.fulfilled, (state, action) => {
        if (action.meta.arg.silent) return;
        state.checkForUpdates.status = 'succeeded';
      })
      .addCase(checkForUpdates.rejected, (state, action) => {
        if (action.meta.arg.silent) return;
        state.checkForUpdates.status = 'failed';
        forgetUpdate(state);
      })
      .addCase(downloadUpdate.pending, state => {
        state.downloadingUpdate.isDownloading = true;
        state.downloadingUpdate.error = null;
      })
      .addCase(downloadUpdate.fulfilled, state => {
        state.downloadingUpdate.isDownloading = false;
      })
      .addCase(downloadUpdate.rejected, stopDownloading)
      .addCase(installUpdate.pending, state => {
        state.installingUpdate = true;
      })
      .addCase(installUpdate.rejected, state => {
        state.installingUpdate = false;
      });
  },
});

export const setupUpdaterEvents = createAsyncThunk('settings/setupUpdaterEvents', async () => {
  settingsPreload.setupUpdaterEvents();
});

export const notifyUpdate = createAsyncThunk(
  'settings/notifyUpdate',
  async (_, { dispatch, getState }) => {
    const newVersion = await settingsPreload.getInstalledVersion();
    const currentVersion = getState().editor.version;
    if (newVersion && currentVersion === newVersion) {
      settingsPreload.deleteVersionFile();
      dispatch(
        snackbarActions.pushSnackbar({
          id: 'version-updated',
          message: `New version ${newVersion} installed`,
          severity: 'success',
          type: 'generic',
        }),
      );
    }
  },
);

/** `silent` is a background check: it tells the user nothing and leaves the Settings status alone. */
export type CheckForUpdatesArg = { autoDownload?: boolean; silent?: boolean };

export const checkForUpdates = createAsyncThunk(
  'settings/checkForUpdates',
  async ({ autoDownload = false, silent = false }: CheckForUpdatesArg, { dispatch, getState }) => {
    const downloadedVersion = getState().settings.lastDownloadedVersion;
    const busy = getState().settings.downloadingUpdate.isDownloading || !!downloadedVersion;
    try {
      const checkPromise = settingsPreload.checkForUpdates({ autoDownload: autoDownload && !busy });
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new UpdateError('CHECK_TIMEOUT')), 5000);
      });

      const result = await Promise.race([checkPromise, timeoutPromise]);

      // if result is null/undefined or version couldn't be determined, treat as failed check
      if (!result || result.version === null) {
        throw new UpdateError('CHECK_FAILED');
      }

      const { updateAvailable, version, required } = result;
      const fetchedVersion = getState().settings.downloadingUpdate.version;
      dispatch(
        actions.setUpdateInfo({
          available: !!updateAvailable,
          version: version ?? null,
          isDownloaded: !!fetchedVersion && fetchedVersion === version,
          required: !!required,
        }),
      );

      if (updateAvailable) {
        if (required && downloadedVersion && version !== downloadedVersion) {
          void dispatch(downloadUpdate());
        }
        if (version) {
          const releaseNotes = await settingsPreload.getReleaseNotes(version);
          if (releaseNotes) {
            dispatch(actions.setReleaseNotes(releaseNotes));
          }
        }
      } else if (!silent) {
        dispatch(
          snackbarActions.pushSnackbar({
            id: 'check-updates-success',
            message: t('modal.app_settings.version.up_to_date'),
            severity: 'success',
            type: 'generic',
          }),
        );
      }
    } catch (error: any) {
      if (silent) throw error;

      const errorMessage = isUpdateError(error, 'CHECK_TIMEOUT')
        ? t('modal.app_settings.update.timeout')
        : t('modal.app_settings.update.error');

      dispatch(
        snackbarActions.pushSnackbar({
          id: 'check-updates-error',
          message: errorMessage,
          severity: 'error',
          type: 'generic',
        }),
      );
      throw error;
    }
  },
);

let updateCheckInterval: ReturnType<typeof setInterval> | undefined;

/** Checks for updates every `UPDATE_CHECK_INTERVAL_MS` for as long as the app is open. */
export const startUpdateChecks = createAsyncThunk(
  'settings/startUpdateChecks',
  async (_, { dispatch }) => {
    clearInterval(updateCheckInterval);
    updateCheckInterval = setInterval(() => {
      void dispatch(checkForUpdates({ autoDownload: true, silent: true }));
    }, UPDATE_CHECK_INTERVAL_MS);
  },
);

export const subscribeToDownloadingStatus = createAsyncThunk(
  'settings/subscribeToDownloadingStatus',
  async (_, { dispatch, getState }) => {
    settingsPreload.downloadingStatus(
      (
        _event: IpcRendererEvent,
        progress: {
          percent: number;
          finished: boolean;
          version: string | null;
          isDownloading: boolean;
          error?: string;
        },
      ) => {
        if (progress.error) {
          dispatch(actions.setInstallingUpdate(false));
          dispatch(actions.stopDownloadingUpdate());
          return dispatch(
            snackbarActions.pushSnackbar({
              id: 'download-update-error',
              message: t('install.errors.installFailed'),
              severity: 'error',
              type: 'generic',
            }),
          );
        }

        if (progress.finished && progress.percent === 100) {
          const { openAppSettingsModal, updateInfo } = getState().settings;
          if (!openAppSettingsModal || updateInfo.required) {
            dispatch(actions.setOpenNewUpdateModal(true));
          }
          dispatch(actions.setlastDownloadedVersion(progress.version));
        }

        dispatch(
          actions.setDownloadingUpdate({
            isDownloading: progress.isDownloading,
            progress: progress.percent,
            finished: progress.finished,
            version: progress.version,
            error: progress.error ?? null,
          }),
        );
      },
    );
  },
);

export const downloadUpdate = createAsyncThunk(
  'settings/downloadUpdate',
  async (_, { dispatch }) => {
    try {
      await settingsPreload.downloadUpdate();
      dispatch(checkForUpdates({ autoDownload: false }));
    } catch (error) {
      dispatch(
        snackbarActions.pushSnackbar({
          id: 'download-update-error',
          message: t('install.errors.downloadFailed'),
          severity: 'error',
          type: 'generic',
        }),
      );
      throw error;
    }
  },
  { condition: (_, { getState }) => !getState().settings.downloadingUpdate.isDownloading },
);

let installFallback: ReturnType<typeof setTimeout> | undefined;

export const installUpdate = createAsyncThunk(
  'settings/installUpdate',
  async (_, { dispatch, getState }) => {
    clearTimeout(installFallback);
    try {
      await settingsPreload.quitAndInstall(getState().settings.downloadingUpdate.version ?? '');
      installFallback = setTimeout(
        () => dispatch(actions.setInstallingUpdate(false)),
        INSTALL_FALLBACK_MS,
      );
    } catch (error) {
      dispatch(
        snackbarActions.pushSnackbar({
          id: 'install-update-error',
          message: t('install.errors.installFailed'),
          severity: 'error',
          type: 'generic',
        }),
      );
      throw error;
    }
  },
  { condition: (_, { getState }) => !getState().settings.installingUpdate },
);

// exports
export const actions = {
  ...slice.actions,
  checkForUpdates,
  startUpdateChecks,
  installUpdate,
  subscribeToDownloadingStatus,
  setupUpdaterEvents,
  notifyUpdate,
};

export const reducer = slice.reducer;
export const selectors = { ...slice.selectors };
