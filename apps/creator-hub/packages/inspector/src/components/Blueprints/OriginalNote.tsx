import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { useBlueprintTabs } from './context';

import styles from './Blueprints.module.css';

/** What the right panel says while nothing in an open blueprint is selected. */
export function OriginalNote() {
  const tabs = useBlueprintTabs();
  const name = tabs?.tabs.find(({ id }) => id === tabs.active)?.name;
  return (
    <section
      className={styles.original}
      aria-label="Blueprint"
    >
      <h2 className={styles.originalName}>
        <EditorNodeTypePrefab
          size={20}
          aria-hidden
        />
        {name}
      </h2>
      <p>You’re editing the original. Saving updates every copy.</p>
      <p>Each copy keeps its own place and direction, and what was changed on it.</p>
    </section>
  );
}
