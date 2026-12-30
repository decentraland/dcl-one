import type React from 'react';

export type Props = {
  value: string;
  onChange: (value: string) => void;
  /** Also the field's accessible name, unless `inputProps` gives one. */
  placeholder?: string;
  autoFocus?: boolean;
  className?: string;
  /** Extra attributes for the input, such as combobox semantics. */
  inputProps?: Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'type' | 'size'
  >;
  onClick?: React.MouseEventHandler<HTMLDivElement>;
};
