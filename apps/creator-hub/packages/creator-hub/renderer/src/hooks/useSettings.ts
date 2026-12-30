import { useCallback } from 'react';

import { actions as workspaceActions } from '/@/modules/store/workspace';
import { useDispatch, useSelector } from '#store';

import { deepEqual } from '/shared/deep-equal';
import { type AppSettings } from '/shared/types/settings';

/** What `next` changes. A key it leaves out is `undefined` here, which removes it when saved. */
function changes(current: AppSettings, next: AppSettings): Partial<AppSettings> {
  const keys = Object.keys({ ...current, ...next }) as (keyof AppSettings)[];
  return Object.fromEntries(
    keys.filter(key => !deepEqual(current[key], next[key])).map(key => [key, next[key]]),
  );
}

export const useSettings = () => {
  const dispatch = useDispatch();
  const { settings } = useSelector(state => state.workspace);

  // Until the workspace has loaded, `settings` holds defaults: saving them whole would replace what
  // is stored.
  const updateAppSettings = useCallback(
    (next: AppSettings) => {
      dispatch(workspaceActions.updateSettings(changes(settings, next)));
    },
    [dispatch, settings],
  );

  return {
    settings,
    updateAppSettings,
  };
};
