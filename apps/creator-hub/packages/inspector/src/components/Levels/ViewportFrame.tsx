import React from 'react';
import { useDragLayer } from 'react-dnd';

import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { useLevels } from './context';

import styles from './ViewportFrame.module.css';

/** Frames the viewport while it shows a level, or while a card can be dropped on it. */
export function ViewportFrame() {
  const levels = useLevels();
  const isDropTarget = useDragLayer(
    monitor => monitor.isDragging() && monitor.getItemType() === DropTypesEnum.Level,
  );
  if (!levels) return null;
  const isDocument = (levels.tabs?.active ?? null) !== null;
  return (
    <div
      className={cx(styles.frame, {
        [styles.shown]: isDocument || isDropTarget,
        [styles.dropTarget]: isDropTarget,
      })}
      aria-hidden
    />
  );
}
