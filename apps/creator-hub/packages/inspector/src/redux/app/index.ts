import type { PayloadAction } from '@reduxjs/toolkit';
import { createSelector, createSlice } from '@reduxjs/toolkit';
import type { RootState } from '../store';
import type { InspectorPreferences } from '../../lib/logic/preferences/types';
import type {
  AssetCatalogResponse,
  GetFilesResponse,
} from '../../lib/data-layer/remote-data-layer';
import type { CustomAsset } from '../../lib/logic/catalog';
import { createUnpublishedTest, getPublishIgnorePatterns } from '../../lib/logic/project-files';

/** Every file of the scene folder the Local Assets panel lists, and the scene's `.dclignore`. */
export interface ProjectFiles {
  /** Relative to the scene folder. */
  paths: string[];
  /** The `.dclignore` contents, or null when the scene has none. */
  dclIgnore: string | null;
}

export interface AppState {
  canSave: boolean;
  preferences: InspectorPreferences | undefined;
  assetsCatalog: AssetCatalogResponse | undefined;
  thumbnails: GetFilesResponse['files'];
  /** True once the thumbnails list has been fetched from the data layer at least once. */
  thumbnailsLoaded: boolean;
  /** Models imported without a picture (scene-relative paths) whose thumbnail is still to be drawn. */
  thumbnailRequests: string[];
  customAssets: CustomAsset[];
  projectFiles: ProjectFiles | undefined;
}

export const initialState: AppState = {
  // dirty engine
  canSave: false,
  preferences: undefined,
  assetsCatalog: undefined,
  thumbnails: [],
  thumbnailsLoaded: false,
  thumbnailRequests: [],
  customAssets: [],
  projectFiles: undefined,
};

export const appState = createSlice({
  name: 'app-state',
  initialState,
  reducers: {
    updateCanSave: (state, { payload }: PayloadAction<{ dirty: boolean }>) => {
      // TODO: this should check for autoSaveEnabled: !sdk?.preferences.data.autosaveEnabled
      const isDirty = !state.preferences?.autosaveEnabled && payload.dirty;
      state.canSave = isDirty;
    },
    updatePreferences: (
      state,
      { payload }: PayloadAction<{ preferences: InspectorPreferences }>,
    ) => {
      state.preferences = payload.preferences;
    },
    updateAssetCatalog: (
      state,
      { payload }: PayloadAction<{ assets: AssetCatalogResponse; customAssets: CustomAsset[] }>,
    ) => {
      state.assetsCatalog = payload.assets;
      state.customAssets = payload.customAssets;
    },
    updateProjectFiles: (state, { payload }: PayloadAction<ProjectFiles>) => {
      state.projectFiles = payload;
    },
    // A saved `.dclignore`, shown at once: the catalog re-read that confirms it takes seconds
    // under the Bevy editor's host.
    updatePublishRules: (state, { payload }: PayloadAction<string>) => {
      if (state.projectFiles) state.projectFiles.dclIgnore = payload;
    },
    updateThumbnails: (state, { payload }: PayloadAction<GetFilesResponse>) => {
      state.thumbnails = payload.files;
      state.thumbnailsLoaded = true;
    },
    upsertThumbnail: (state, { payload }: PayloadAction<GetFilesResponse['files'][number]>) => {
      const index = state.thumbnails.findIndex($ => $.path === payload.path);
      if (index === -1) state.thumbnails.push(payload);
      else state.thumbnails[index] = payload;
    },
    requestThumbnail: (state, { payload }: PayloadAction<string>) => {
      if (!state.thumbnailRequests.includes(payload)) state.thumbnailRequests.push(payload);
    },
    clearThumbnailRequest: (state, { payload }: PayloadAction<string>) => {
      const index = state.thumbnailRequests.indexOf(payload);
      if (index !== -1) state.thumbnailRequests.splice(index, 1);
    },
  },
});

// Actions
export const {
  updateCanSave,
  updatePreferences,
  updateAssetCatalog,
  updateProjectFiles,
  updatePublishRules,
  updateThumbnails,
  upsertThumbnail,
  requestThumbnail,
  clearThumbnailRequest,
} = appState.actions;

// Selectors
export const selectCanSave = (state: RootState): boolean => state.app.canSave;
export const selectInspectorPreferences = (state: RootState): InspectorPreferences | undefined => {
  return state.app.preferences;
};
export const selectAssetCatalog = (state: RootState) => state.app.assetsCatalog;
export const selectThumbnails = (state: RootState) => state.app.thumbnails;
export const selectThumbnailsLoaded = (state: RootState) => state.app.thumbnailsLoaded;
export const selectThumbnailRequests = (state: RootState) => state.app.thumbnailRequests;
export const selectCustomAssets = (state: RootState) => state.app.customAssets;
export const selectProjectFiles = (state: RootState) => state.app.projectFiles;
/** Whether a publish leaves out a path relative to the scene folder (a folder ends in `/`). */
export const selectIsUnpublished = createSelector(
  (state: RootState) => state.app.projectFiles?.dclIgnore,
  dclIgnore => createUnpublishedTest(getPublishIgnorePatterns(dclIgnore ?? null)),
);

// Reducer
export default appState.reducer;
