import {
  type TypedUseSelectorHook,
  useSelector as formerUseSelector,
  useDispatch as formerUseDispuseDispatch,
} from 'react-redux';
import { configureStore, createDraftSafeSelector } from '@reduxjs/toolkit';
import { captureException } from '@sentry/electron/renderer';

import { createAnalyticsMiddleware } from './analytics/middleware';
import { deploymentLogMiddleware } from './deployment/deploymentLog';
import { deploymentRecordMiddleware } from './workspace/deploymentRecord';
import { logger } from './logger';
import * as ai from './ai';
import * as aiSharing from './aiSharing';
import * as editor from './editor';
import * as snackbar from './snackbar';
import * as translations from './translation';
import * as workspace from './workspace';
import * as deployment from './deployment';
import * as analytics from './analytics';
import * as ens from './ens';
import * as land from './land';
import * as settings from './settings';
import * as defaultEditor from './defaultEditor';
import * as featureFlags from './featureFlags';
import * as management from './management';
import * as placeAnalytics from './placeAnalytics';
import * as profiles from './profiles';
import * as optimizer from './optimizer';
import * as creatorFund from './creatorFund';

export function createRootReducer() {
  return {
    ai: ai.reducer,
    aiSharing: aiSharing.reducer,
    editor: editor.reducer,
    snackbar: snackbar.reducer,
    translation: translations.reducer,
    workspace: workspace.reducer,
    deployment: deployment.reducer,
    analytics: analytics.reducer,
    ens: ens.reducer,
    land: land.reducer,
    settings: settings.reducer,
    defaultEditor: defaultEditor.reducer,
    featureFlags: featureFlags.reducer,
    management: management.reducer,
    placeAnalytics: placeAnalytics.reducer,
    profiles: profiles.reducer,
    optimizer: optimizer.reducer,
    creatorFund: creatorFund.reducer,
  };
}

// check: https://redux.js.org/usage/migrating-to-modern-redux#store-setup-with-configurestore
// for more info in the future...
const store = configureStore({
  reducer: createRootReducer(),
  middleware: getDefaultMiddleware =>
    getDefaultMiddleware()
      .concat(logger)
      .concat(createAnalyticsMiddleware())
      .concat(deploymentRecordMiddleware)
      .concat(deploymentLogMiddleware),
});

const isDevelopment = true; // todo

if (isDevelopment) {
  const _window = window as any;
  _window.getState = store.getState;
}

export type GetState = typeof store.getState;
export type AppState = ReturnType<GetState>;
export type AppDispatch = typeof store.dispatch;
export type ThunkAction = (dispatch: AppDispatch, getState: GetState) => void;
export const useDispatch: () => AppDispatch = formerUseDispuseDispatch;
export const useSelector: TypedUseSelectorHook<AppState> = formerUseSelector;
export const createSelector = createDraftSafeSelector.withTypes<AppState>();

async function start() {
  try {
    await Promise.all([
      store.dispatch(editor.actions.fetchVersion()),
      store.dispatch(analytics.actions.fetchAnonymousId()),
    ]);

    store.dispatch(editor.actions.install());

    store.dispatch(featureFlags.actions.fetchFeatureFlags());

    await Promise.all([
      store.dispatch(editor.actions.startInspector()),
      store.dispatch(workspace.actions.getWorkspace()),
      store.dispatch(settings.actions.subscribeToDownloadingStatus()),
      store.dispatch(settings.actions.setupUpdaterEvents()),
      store.dispatch(settings.actions.checkForUpdates({ autoDownload: true })),
      store.dispatch(settings.actions.notifyUpdate()),
    ]);
  } catch (error: any) {
    console.error(`[Renderer]: Failed to start up error=${error.message}`);
    captureException(error, {
      tags: { source: 'renderer-startup' },
      extra: { context: 'Renderer startup process' },
    });
  }
}

void start();

export { store };
