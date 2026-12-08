import { useEffect } from 'react';

import { useAppDispatch, useAppSelector } from '../redux/hooks';
import { selectInspectorPreferences } from '../redux/app';
import { setInspectorPreferences } from '../redux/data-layer';
import { getSelectedRenderer } from '../lib/renderer/controller';

/**
 * Under Bevy autosave is always on: its toolbar cannot turn it off, so a saved-off preference is switched back on
 * through the preferences call. Babylon keeps its Preferences toggle.
 */
export function useAutosaveAlwaysOn(): void {
  const autosaveEnabled = useAppSelector(selectInspectorPreferences)?.autosaveEnabled;
  const dispatch = useAppDispatch();

  useEffect(() => {
    if (autosaveEnabled !== false || getSelectedRenderer() !== 'bevy') return;
    dispatch(setInspectorPreferences({ autosaveEnabled: true }));
  }, [autosaveEnabled, dispatch]);
}
