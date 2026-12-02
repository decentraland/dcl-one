import React, { useId } from 'react';
import { cx } from '../../../lib/utils/cx';

import styles from './SwitchField.module.css';

type Props = {
  label: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  className?: string;
  onChange: (checked: boolean) => void;
};

/**
 * An on/off setting with its label (Figma `switch`, size sm): a 28 × 18 track, the primary colour
 * when on and White 10 when off, with a Snow knob.
 */
export function SwitchField({ label, checked, disabled, className, onChange }: Props) {
  const id = useId();
  return (
    <div className={cx(styles.root, className, { [styles.disabled]: disabled })}>
      <input
        id={id}
        type="checkbox"
        role="switch"
        className={styles.input}
        checked={checked}
        disabled={disabled}
        aria-checked={checked}
        onChange={event => onChange(event.target.checked)}
      />
      <label
        htmlFor={id}
        className={styles.label}
      >
        {label}
      </label>
    </div>
  );
}

export default React.memo(SwitchField);
