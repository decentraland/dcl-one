import React, { useState } from 'react';

import { Tooltip } from '../../ui/Tooltip';

import styles from './Overlay.module.css';

type Props = {
  /** What the control does, shown on hover and focus; none shows no hint. */
  label?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: React.ReactNode;
};

/**
 * The terrain panel's hover hint: the inspector's Tooltip, the same everywhere in the panel.
 * Its wrappers take no box, so grids and rows keep their layout; the tip points at the control.
 */
export const Hint: React.FC<Props> = ({ label, side = 'top', children }) => {
  const [control, setControl] = useState<Element | null>(null);
  return (
    <Tooltip
      label={label}
      anchor={control}
      side={side}
      gap={6}
      enterDelay={300}
      maxWidth={260}
      keepInViewport
      className={styles.hint}
      tipClassName={styles.hintTip}
    >
      <span
        className={styles.hint}
        ref={el => setControl(el?.firstElementChild ?? null)}
      >
        {children}
      </span>
    </Tooltip>
  );
};
