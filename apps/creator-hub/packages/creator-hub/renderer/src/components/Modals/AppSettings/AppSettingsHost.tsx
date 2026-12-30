import { useCallback } from 'react';
import { useLocation } from 'react-router';

import { useDispatch, useSelector } from '#store';
import { actions } from '/@/modules/store/settings';

import { AppSettings, SettingsTab } from './component';

/** The pages without the navbar, which opens the settings. */
const PAGES_WITHOUT_SETTINGS = ['/editor', '/sign-in'];

/**
 * The settings of the main window. They live outside the pages, which mount again when the language
 * changes, so the dialog and its focus stay in place.
 */
export function AppSettingsHost() {
  const dispatch = useDispatch();
  const { pathname } = useLocation();
  const open = useSelector(state => state.settings.openAppSettingsModal);
  const checkForUpdates = useSelector(state => state.settings.checkForUpdatesOnOpen);

  const handleClose = useCallback(() => {
    dispatch(actions.setOpenAppSettingsModal(false));
  }, [dispatch]);

  return (
    <AppSettings
      open={open && !PAGES_WITHOUT_SETTINGS.includes(pathname)}
      initialTab={checkForUpdates ? SettingsTab.ABOUT : SettingsTab.GENERAL}
      autoCheckForUpdates={checkForUpdates}
      onClose={handleClose}
    />
  );
}
