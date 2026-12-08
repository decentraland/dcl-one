import React from 'react';
import { cx } from '../../../lib/utils/cx';

import { withSdk } from '../../../hoc/withSdk';
import { useTransformInput } from '../../../hooks/editor/useTransformInput';

import './TransformInput.css';

const TransformInput = withSdk(({ sdk }) => {
  const { entry, hint, result } = useTransformInput(sdk);

  const isEditing = entry !== null;
  if (!isEditing && result === null) return null;

  return (
    <div className={cx('TransformInput', { 'is-editing': isEditing })}>
      <span className="Entry">{isEditing ? entry : result}</span>
      {isEditing && <span className="Caret" />}
      {isEditing && hint && <span className="Hint">{hint}</span>}
    </div>
  );
});

export default React.memo(TransformInput);
