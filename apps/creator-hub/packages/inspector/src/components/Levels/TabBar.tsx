import React, { useCallback, useEffect, useRef } from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';
import { VscClose as CloseIcon } from 'react-icons/vsc';

import { useSceneName } from './useSceneName';
import { t } from '../../lib/i18n';
import { cx } from '../../lib/utils/cx';
import { useLevels } from './context';

import styles from './TabBar.module.css';

const MIDDLE_BUTTON = 1;

/** The scene and the levels that are open next to it. Only shown in a scene that has any. */
export function TabBar() {
  const levels = useLevels();
  const tabs = levels?.tabs;
  const sceneName = useSceneName();
  const listRef = useRef<HTMLDivElement>(null);

  const active = tabs?.active ?? null;
  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    const target = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    items[(target + items.length) % items.length].focus();
  }, []);

  if (!tabs || (tabs.tabs.length === 0 && levels.state.levels.size === 0)) return null;

  return (
    <div
      className={styles.bar}
      ref={listRef}
      role="tablist"
      aria-label={t('Open in the editor')}
      onKeyDown={handleKeyDown}
    >
      <div
        className={cx(styles.tab, { [styles.active]: active === null })}
        role="presentation"
      >
        <button
          type="button"
          role="tab"
          className={styles.label}
          aria-selected={active === null}
          tabIndex={active === null ? 0 : -1}
          onClick={() => tabs.show(null)}
        >
          <span className={styles.name}>{sceneName}</span>
        </button>
      </div>
      {tabs.tabs.map(({ id, name, isDirty }) => (
        <div
          key={id}
          className={cx(styles.tab, styles.level, { [styles.active]: active === id })}
          role="presentation"
          onMouseDown={event => {
            // It would start to scroll the page.
            if (event.button === MIDDLE_BUTTON) event.preventDefault();
          }}
          onAuxClick={event => {
            if (event.button === MIDDLE_BUTTON) tabs.close(id);
          }}
        >
          <button
            type="button"
            role="tab"
            className={styles.label}
            aria-selected={active === id}
            tabIndex={active === id ? 0 : -1}
            title={name}
            onClick={() => tabs.show(id)}
          >
            <EditorNodeTypePrefab
              size={16}
              aria-hidden
            />
            <span className={styles.name}>{name}</span>
          </button>
          <button
            type="button"
            className={cx(styles.close, { [styles.dirty]: isDirty })}
            aria-label={
              isDirty ? t('Close {name}, not saved', { name }) : t('Close {name}', { name })
            }
            title={isDirty ? t('Not saved') : t('Close')}
            onClick={() => tabs.close(id)}
          >
            <CloseIcon aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}
