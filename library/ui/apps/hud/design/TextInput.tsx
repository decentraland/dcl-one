
import { useState } from 'react'
import { Icon, type IconName } from './icons'
import { InputExplorerNames } from '@dcl/one-ui'

export interface TextInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'size'> {
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  variant?: 'dark' | 'light'
  size?: 'md' | 'lg'
  invalid?: boolean
  action?: { icon: IconName; label: string; onClick: () => void; disabled?: boolean; size?: number }
}

export function TextInput({
  value,
  defaultValue = '',
  onChange,
  variant = 'dark',
  size = 'md',
  invalid = false,
  action,
  className,
  ...rest
}: TextInputProps): React.JSX.Element {
  const [internal, setInternal] = useState(defaultValue)
  const isControlled = value !== undefined
  const v = isControlled ? value : internal

  return (
    <InputExplorerNames
      appearance="hud"
      {...rest}
      className={className}
      variant={variant}
      fieldSize={size}
      invalid={invalid}
      fieldAction={
        action && {
          icon: <Icon name={action.icon} size={action.size ?? 18} />,
          label: action.label,
          onClick: action.onClick,
          disabled: action.disabled,
          size: action.size
        }
      }
      value={v}
      onChange={(e) => {
        if (!isControlled) setInternal(e.target.value)
        onChange?.(e.target.value)
      }}
    />
  )
}
