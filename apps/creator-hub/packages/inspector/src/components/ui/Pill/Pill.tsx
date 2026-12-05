import React from 'react';
import { RemovableChip } from '@dcl/one-ui';
import { IoIosClose as CloseIcon } from 'react-icons/io';
import { cx } from '../../../lib/utils/cx';

import type { Props } from './types';

import './Pill.css';

const Pill: React.FC<Props> = ({ className, content, removeLabel, onRemove }) => {
  return (
    <RemovableChip
      label={content}
      removeLabel={removeLabel}
      onRemove={onRemove}
      removeIcon={<CloseIcon aria-hidden="true" />}
      className={cx('Pill', className)}
      labelClassName="Content"
      removeButtonClassName="RemoveButton"
    />
  );
};

export default React.memo(Pill);
