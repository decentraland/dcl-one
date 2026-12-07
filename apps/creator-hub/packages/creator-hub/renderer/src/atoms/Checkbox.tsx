import type { ChangeEvent, ReactNode } from 'react';
import { useId } from 'react';
import { Checkbox as SharedCheckbox } from '@dcl/one-ui';
import styles from './Checkbox.module.css';

export type CheckboxProps = {
  checked?: boolean;
  defaultChecked?: boolean;
  onChange?: (checked: boolean, event: ChangeEvent<HTMLInputElement>) => void;
  children?: ReactNode;
  disabled?: boolean;
  indeterminate?: boolean;
  size?: 'sm';
  // Replace the drawn box. `checkedIcon` falls back to `icon`.
  icon?: ReactNode;
  checkedIcon?: ReactNode;
  id?: string;
  name?: string;
  value?: string;
  ariaLabel?: string;
  className?: string;
};

export default function Checkbox({
  children,
  ariaLabel,
  className,
  onChange,
  size,
  disabled = false,
  ...input
}: CheckboxProps) {
  const labelId = useId();
  const name = ariaLabel ? { 'aria-label': ariaLabel } : { 'aria-labelledby': labelId };
  return (
    <label
      className={['checkbox', styles.root, className].filter(Boolean).join(' ')}
      data-disabled={disabled || undefined}
      data-size={size}
    >
      <SharedCheckbox
        {...input}
        {...name}
        size={size}
        disabled={disabled}
        appearance="creator-desktop"
        onChange={onChange ? event => onChange(event.target.checked, event) : undefined}
      />
      <span
        id={labelId}
        data-checkbox-label
      >
        {children}
      </span>
    </label>
  );
}
