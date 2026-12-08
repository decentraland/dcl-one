import React, { useCallback, useRef, useState } from 'react';
import { cx } from '../../../lib/utils/cx';

import { TextField } from '../TextField';
import { ColorPanelPopover, normalizeHex } from '../ColorPanel';

import { type Props } from './types';

import './ColorPicker.css';

const ColorPicker: React.FC<Props> = ({
  className,
  label,
  disabled,
  value = '#FFFFFF',
  error,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  // Shows the colour being picked while open, so a lagging engine round-trip cannot snap it back mid-drag.
  const [picked, setPicked] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  // Mixed (`--`) or empty colours show as they are; the panel starts from white without writing.
  const color = (open && picked) || normalizeHex(value.toString());

  const handlePick = useCallback(
    (hex: string) => {
      setPicked(hex);
      if (!onChange) return;
      const target = { value: hex } as HTMLInputElement;
      onChange({ target, currentTarget: target } as React.ChangeEvent<HTMLInputElement>);
    },
    [onChange],
  );

  const close = useCallback(() => {
    setOpen(false);
    setPicked(null);
  }, []);

  return (
    <div
      ref={anchorRef}
      className={cx('ColorPickerContainer', className, { error, disabled })}
    >
      <TextField
        className="ColorPickerTextField"
        label={label}
        placeholder="Pick a colour"
        onClick={() => !disabled && setOpen(o => !o)}
        value={color ? color.slice(1) : value.toString()}
        error={error}
        disabled={disabled}
        leftContent={
          <span
            className="ColorPreview"
            data-unset={!color || undefined}
            style={color ? { backgroundColor: color } : undefined}
          />
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        readOnly
      />
      <ColorPanelPopover
        anchorRef={anchorRef}
        open={open}
        onClose={close}
        value={color ?? '#FFFFFF'}
        onChange={handlePick}
      />
    </div>
  );
};

export default React.memo(ColorPicker);
