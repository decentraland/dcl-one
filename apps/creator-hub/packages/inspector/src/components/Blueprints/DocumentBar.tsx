import React, { useCallback, useEffect } from 'react';
import { VscArrowLeft as BackIcon } from 'react-icons/vsc';

import { ENTER, useHotkey } from '../../hooks/useHotkey';
import { useSdk } from '../../hooks/sdk/useSdk';
import { getSelectedCopy } from '../../lib/sdk/blueprints';
import { isTransformInputArmed } from '../../lib/logic/transform-input';
import { useAppSelector } from '../../redux/hooks';
import { getHiddenPanels, isAssetExplorerActive } from '../../redux/ui';
import { PanelName } from '../../redux/ui/types';
import { Button } from '../Button';
import { useBlueprintTabs } from './context';
import { useOpenCopies } from './useOpenCopies';
import { useSceneName } from './useSceneName';

import styles from './DocumentBar.module.css';

/** Where Enter does something of its own. */
const USES_ENTER = 'button, a, input, textarea, select, [role="tab"], [role="menuitem"], .Modal';

/** The way back and the save button, over the viewport while a blueprint is open. */
export function DocumentBar() {
  const tabs = useBlueprintTabs();
  const sdk = useSdk();
  const sceneName = useSceneName();
  useOpenCopies(tabs);
  const isUIDesigner = !useAppSelector(getHiddenPanels)[PanelName.UI_DESIGNER];
  const isExplorerActive = useAppSelector(isAssetExplorerActive);
  const active = tabs?.tabs.find(({ id }) => id === tabs.active);
  const origin = tabs?.tabs.find(({ id }) => id === active?.from)?.name ?? sceneName;

  const closeActive = useCallback(() => {
    if (active) tabs?.close(active.id);
  }, [tabs, active]);

  const openSelected = useCallback(
    (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(USES_ENTER)) return;
      if (!sdk || !tabs || isTransformInputArmed()) return;
      const copy = getSelectedCopy(sdk);
      if (copy) tabs.open(copy.link.blueprint, copy.top);
    },
    [sdk, tabs],
  );

  // These two also work while a field has the focus, which the hotkeys of the editor don't.
  const isDocument = !!active && !isUIDesigner;
  useEffect(() => {
    if (!isDocument) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 's' && key !== 'w') return;
      event.preventDefault();
      const target = event.target;
      if (event.repeat || (target instanceof Element && target.closest('.Modal'))) return;
      // A field hands over what was typed in it when it loses the focus.
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.blur();
      }
      if (key === 's') tabs?.save();
      else closeActive();
    };
    document.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => document.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [isDocument, tabs, closeActive]);
  useHotkey([ENTER], openSelected, undefined, {
    enabled: !!tabs && !isUIDesigner && !isExplorerActive,
  });

  if (!active) return null;
  return (
    <div className={styles.bar}>
      <Button
        variant="secondary"
        size="sm"
        className={styles.button}
        onClick={closeActive}
      >
        <BackIcon aria-hidden />
        Back to {origin}
      </Button>
      <Button
        variant="primary"
        size="sm"
        className={styles.button}
        disabled={!active.isDirty}
        title="Updates every copy in the scene"
        onClick={tabs?.save}
      >
        Save
      </Button>
    </div>
  );
}
