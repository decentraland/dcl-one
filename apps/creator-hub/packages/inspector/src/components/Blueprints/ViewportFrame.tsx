import React from 'react';
import { useDragLayer } from 'react-dnd';

import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { useBlueprints } from './context';

import styles from './ViewportFrame.module.css';

/** Frames the viewport while it shows a blueprint, or while a card can be dropped on it. */
export function ViewportFrame() {
  const blueprints = useBlueprints();
  const isDropTarget = useDragLayer(
    monitor => monitor.isDragging() && monitor.getItemType() === DropTypesEnum.Blueprint,
  );
  if (!blueprints) return null;
  const isDocument = (blueprints.tabs?.active ?? null) !== null;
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
