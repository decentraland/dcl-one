import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { cx } from '../../lib/utils/cx';
import { useLevelTabs } from './context';

import styles from './LevelPicture.module.css';

type Props = {
  /** The level it is of. */
  id?: string;
  /** The address of a picture, for one that is not made yet. */
  src?: string | null;
  isLoading?: boolean;
  className?: string;
};

/** What a level looks like, or its mark while there is no picture of it. */
export function LevelPicture({ id, src, isLoading = false, className }: Props) {
  const tabs = useLevelTabs();
  const picture = src ?? (id === undefined ? undefined : tabs?.pictures.get(id));
  return (
    <span
      className={cx(styles.picture, className, { [styles.loading]: isLoading })}
      aria-hidden
    >
      {picture ? (
        <img
          src={picture}
          alt=""
          draggable={false}
        />
      ) : (
        <EditorNodeTypePrefab />
      )}
    </span>
  );
}
