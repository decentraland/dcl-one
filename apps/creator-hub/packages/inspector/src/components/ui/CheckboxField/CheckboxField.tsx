import React, { useId } from 'react';
import { CheckboxInput } from '@dcl/one-ui';
import { cx } from '../../../lib/utils/cx';
import { Message, MessageType } from '../Message';
import { Label } from '../Label';
import { isMixedValue } from '../utils';
import { type Props } from './types';

import './CheckboxField.css';

const CheckboxField = React.forwardRef<HTMLInputElement, Props>((props, forwardedRef) => {
  const {
    className,
    checked,
    label,
    error,
    disabled,
    onChange,
    color = 'primary',
    value,
    id: idProp,
    ...rest
  } = props;
  const generatedId = useId();
  const id = idProp ?? generatedId;

  const isIndeterminate = isMixedValue(value);

  return (
    <div className={cx('Checkbox Field', className, { disabled }, color !== 'primary' && color)}>
      <div
        className={cx('InputContainer', {
          disabled: disabled,
          error: !!error,
          indeterminate: isIndeterminate,
        })}
      >
        <CheckboxInput
          id={id}
          ref={forwardedRef}
          indeterminate={isIndeterminate}
          checked={isIndeterminate ? false : !!checked}
          onChange={onChange}
          disabled={disabled}
          {...rest}
        />
        <Label
          text={label}
          htmlFor={id}
        />
      </div>
      <Message
        text={error}
        type={MessageType.ERROR}
      />
    </div>
  );
});

export default React.memo(CheckboxField);
