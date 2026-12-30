import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { cx } from '../../lib/utils/cx';
import { useBlueprintTabs } from './context';

import styles from './BlueprintPicture.module.css';

type Props = {
  /** The blueprint it is of. */
  id?: string;
  /** The address of a picture, for one that is not made yet. */
  src?: string | null;
  isLoading?: boolean;
  className?: string;
};

/** What a blueprint looks like, or its mark while there is no picture of it. */
export function BlueprintPicture({ id, src, isLoading = false, className }: Props) {
  const tabs = useBlueprintTabs();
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
