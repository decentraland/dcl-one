import React, { useCallback, useEffect } from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';
import { VscArrowLeft as BackIcon } from 'react-icons/vsc';

import { t } from '../../lib/i18n';
import { ENTER, useHotkey } from '../../hooks/useHotkey';
import { useSdk } from '../../hooks/sdk/useSdk';
import { countCopies, getSelectedCopy } from '../../lib/sdk/levels';
import { isTransformInputArmed } from '../../lib/logic/transform-input';
import { cx } from '../../lib/utils/cx';
import { useAppSelector } from '../../redux/hooks';
import { getHiddenPanels, isAssetExplorerActive } from '../../redux/ui';
import { PanelName } from '../../redux/ui/types';
import type { LevelTabs } from './context';
import { useLevelTabs } from './context';

import { SmallButton } from './SmallButton';
import { useOpenCopies } from './useOpenCopies';
import { useSceneOverview } from './useOverview';
import { useSceneName } from './useSceneName';

import styles from './DocumentBar.module.css';

/** Where Enter does something of its own. */
const USES_ENTER = 'button, a, input, textarea, select, [role="tab"], [role="menuitem"], .Modal';

const SAVE_KEY = /Mac|iPhone|iPod|iPad/.test(navigator.userAgent) ? '⌘S' : 'Ctrl+S';

type Tab = LevelTabs['tabs'][number];

/** The tabs that lead to this one, from the first that was opened. The scene is before them. */
function getPath(tabs: readonly Tab[], active: Tab): Tab[] {
  const path: Tab[] = [];
  let tab: Tab | undefined = active;
  while (tab && !path.includes(tab)) {
    path.unshift(tab);
    const { from }: Tab = tab;
    tab = tabs.find(({ id }) => id === from);
  }
  return path;
}

/** Where the open level is, whether it is saved, and what to do with it, over the viewport. */
export function DocumentBar() {
  const tabs = useLevelTabs();
  const sdk = useSdk();
  const sceneName = useSceneName();
  useOpenCopies(tabs);
  const isUIDesigner = !useAppSelector(getHiddenPanels)[PanelName.UI_DESIGNER];
  const isExplorerActive = useAppSelector(isAssetExplorerActive);
  const active = tabs?.tabs.find(({ id }) => id === tabs.active);
  const overview = useSceneOverview();

  const closeActive = useCallback(() => {
    if (active) tabs?.close(active.id);
  }, [tabs, active]);

  const openSelected = useCallback(
    (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(USES_ENTER)) return;
      if (!sdk || !tabs || isTransformInputArmed()) return;
      const copy = getSelectedCopy(sdk);
      if (copy) tabs.open(copy.link.level, copy.top);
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

  if (!tabs || !active) return null;
  const path = getPath(tabs.tabs, active);
  const origin = path[path.length - 2];
  const count = countCopies(overview, active.id);
  const goTo = (tab: Tab | null) =>
    tab === (origin ?? null) ? closeActive() : tabs.show(tab?.id ?? null);

  return (
    <div
      className={styles.bar}
      role="toolbar"
      aria-label={t('Open level')}
    >
      <nav
        className={styles.path}
        aria-label={t('Where this level was opened from')}
      >
        <button
          type="button"
          className={styles.step}
          aria-label={t('Back to {name}', { name: origin?.name ?? sceneName })}
          title={t('Back to {name}', { name: origin?.name ?? sceneName })}
          onClick={closeActive}
        >
          <BackIcon aria-hidden />
        </button>
        {[null, ...path.slice(0, -1)].map(tab => (
          <React.Fragment key={tab?.id ?? ''}>
            <button
              type="button"
              className={styles.step}
              onClick={() => goTo(tab)}
            >
              <span className={styles.ellipsis}>{tab?.name ?? sceneName}</span>
            </button>
            <span
              className={styles.separator}
              aria-hidden
            >
              ›
            </span>
          </React.Fragment>
        ))}
        <strong
          className={styles.current}
          aria-current="page"
        >
          <EditorNodeTypePrefab
            size={16}
            aria-hidden
          />
          <span className={styles.ellipsis}>{active.name}</span>
        </strong>
      </nav>
      <span
        className={cx(styles.message, { [styles.dirty]: active.isDirty })}
        role="status"
      >
        {active.isDirty
          ? count
            ? t('Not saved. Saving updates {count, plural, one {# copy} other {# copies}}', {
                count,
              })
            : t('Not saved. It has no copies yet')
          : count
            ? t('You’re editing the original of {count, plural, one {# copy} other {# copies}}', {
                count,
              })
            : t('You’re editing the original. It has no copies yet')}
      </span>
      {active.isDirty && (
        <SmallButton
          title={t('Go back to what was last saved')}
          onClick={tabs.discard}
        >
          {t('Discard')}
        </SmallButton>
      )}
      <SmallButton
        variant="primary"
        disabled={!active.isDirty}
        title={t('Updates every copy in the scene')}
        onClick={tabs.save}
      >
        {t('Save')}
        <kbd
          className={styles.key}
          aria-hidden
        >
          {SAVE_KEY}
        </kbd>
      </SmallButton>
    </div>
  );
}
