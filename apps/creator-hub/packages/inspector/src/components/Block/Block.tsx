import React from 'react';
import { cx } from '../../lib/utils/cx';
import { findChanges } from '../Levels/changes';
import { useLevels } from '../Levels/context';
import { ResetField } from '../Levels/ResetField';
import { Label } from '../ui';
import { InfoTooltip } from '../ui/InfoTooltip';
import type { Props } from './types';

import './Block.css';

const Block = React.forwardRef<HTMLDivElement, React.PropsWithChildren<Props>>(
  ({ label, info, error, className, children, onClick }, ref) => {
    // The block around the field that was changed is the one that is marked.
    const changes = useLevels() ? findChanges(children, type => type === MemoBlock) : null;
    return (
      <div
        ref={ref}
        className={cx('Block', className, { error, changed: !!changes })}
        onClick={onClick}
      >
        <span className="Block-label-row">
          <Label text={label} />
          {info ? (
            <InfoTooltip
              text={info}
              type="help"
            />
          ) : null}
        </span>
        <div className="content">{children}</div>
        {changes && <ResetField changes={changes} />}
      </div>
    );
  },
);

const MemoBlock = React.memo(Block);

export default MemoBlock;
