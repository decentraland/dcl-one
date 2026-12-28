import React, { useId, useState } from 'react';
import { TbChevronRight } from 'react-icons/tb';

import styles from './TerrainPanel.module.css';

/**
 * A group of a tool's settings that opens and closes in place: a quiet row over plain settings,
 * so it reads as part of the panel rather than a card of its own.
 */
export const Section: React.FC<{
  label: string;
  initialOpen?: boolean;
  children: React.ReactNode;
}> = ({ label, initialOpen = false, children }) => {
  const [open, setOpen] = useState(initialOpen);
  const id = useId();
  return (
    <div className={styles.section}>
      <button
        type="button"
        className={styles.sectionRow}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        onKeyDown={e => {
          // An editor hotkey on the page cancels Space before a button sees it.
          if (e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) setOpen(!open);
        }}
      >
        <TbChevronRight
          className={styles.sectionChevron}
          aria-hidden="true"
        />
        <span>{label}</span>
      </button>
      {open && (
        <div
          id={id}
          className={styles.sectionBody}
        >
          {children}
        </div>
      )}
    </div>
  );
};
