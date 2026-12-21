export interface PropTypes {
  /** The input's id, for a label that names it. */
  id?: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange?: (value: string) => void;
  onCancel?: () => void;
  onSubmit?: (newValue: string) => void;
  onBlur?: (event: FocusEvent) => void;
}
