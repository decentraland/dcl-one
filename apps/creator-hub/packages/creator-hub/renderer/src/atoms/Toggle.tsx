import { useEffect } from 'react';
import { Switch } from '@dcl/one-ui';

type ToggleProps = {
  checked?: boolean;
  defaultChecked?: boolean;
  onChange?: (checked: boolean) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
  label?: string;
  /** "small" is 34 x 20, for a switch inside a menu row. */
  size?: 'medium' | 'small';
};

export default function Toggle({
  checked,
  defaultChecked,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  disabled,
  id,
  className,
  label,
  size,
}: ToggleProps) {
  useEffect(() => {
    if (import.meta.env?.DEV === true && !label && !ariaLabel && !ariaLabelledBy) {
      console.warn('Toggle requires a label or a labelled element.');
    }
  }, [label, ariaLabel, ariaLabelledBy]);

  return (
    <Switch
      appearance="creator-desktop"
      label={label ?? ariaLabel ?? ''}
      labelHidden={label === undefined}
      labelPosition="end"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-checked={checked}
      checked={checked}
      defaultChecked={checked === undefined ? defaultChecked : undefined}
      disabled={disabled}
      onCheckedChange={onChange}
      id={id}
      size={size === 'small' ? 'sm' : 'md'}
      className={['toggle', className].filter(Boolean).join(' ')}
    />
  );
}
