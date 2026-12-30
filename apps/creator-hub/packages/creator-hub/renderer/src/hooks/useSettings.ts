import { useCallback } from 'react';

import { actions as workspaceActions } from '/@/modules/store/workspace';
import { useDispatch, useSelector } from '#store';

import { type AppSettings } from '/shared/types/settings';

export const useSettings = () => {
  const dispatch = useDispatch();
  const { settings } = useSelector(state => state.workspace);

  /**
   * Saves the settings in `changes`. Pass only what the user changed: until the workspace has
   * loaded, `settings` holds defaults, which would replace what is stored.
   */
  const updateAppSettings = useCallback(
    (changes: Partial<AppSettings>) => {
      dispatch(workspaceActions.updateSettings(changes));
    },
    [dispatch],
  );

  return {
    settings,
    updateAppSettings,
  };
};
