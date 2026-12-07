import Toggle from '/@/atoms/Toggle';

/** A switch with its text at the right. A click on the text also flips the switch. */
export function ToggleRow({
  checked,
  label,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Toggle
      className="SettingsToggleRow"
      checked={checked}
      label={label}
      disabled={disabled}
      onChange={onChange}
    />
  );
}
