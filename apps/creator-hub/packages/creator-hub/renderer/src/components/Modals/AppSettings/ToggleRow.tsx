import { useId } from 'react';
import Text from '/@/atoms/Text';
import Toggle from '/@/atoms/Toggle';

/**
 * A switch with its text at the right. A click on the text also flips the switch. An `option` row is
 * one choice of a titled group, so its text is the size of the checkboxes beside it.
 */
export function ToggleRow({
  checked,
  label,
  onChange,
  disabled = false,
  option = false,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  option?: boolean;
}) {
  const labelId = useId();
  return (
    <label className={option ? 'SettingsToggleRow is-option' : 'SettingsToggleRow'}>
      <Toggle
        checked={checked}
        ariaLabelledBy={labelId}
        disabled={disabled}
        onChange={onChange}
      />
      <Text
        as="span"
        variant="body1"
        id={labelId}
        className="SettingsToggleLabel"
      >
        {label}
      </Text>
    </label>
  );
}
