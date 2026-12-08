
import { useState } from 'react'
import { MaskIcon, SearchBar } from '@dcl/one-ui'
import closeIcon from '../assets/backpack/icon-close.webp'
import { isCancelKey, isComposingKey } from '../lib/bindingLabels'

interface SearchFieldProps {
  variant?: 'dark' | 'light'
  size?: 'md' | 'sm'
  value?: string
  defaultValue?: string
  placeholder?: string
  /** The field's accessible name; unset, the placeholder. */
  label?: string
  /** `searchbox`: announce the field as a search field rather than a text box. */
  role?: 'searchbox'
  onChange?: (value: string) => void
  onSubmit?: (value: string) => void
  clearable?: boolean
  onClear?: () => void
  /** The cancel key empties a field with text and takes that press, so the field keeps focus; on an empty field the
   *  press reaches the session, which blurs it. */
  clearOnCancel?: boolean
}

export function SearchField({
  variant = 'dark',
  size = 'md',
  value,
  defaultValue = '',
  placeholder = 'Search',
  label = placeholder,
  role,
  onChange,
  onSubmit,
  clearable = false,
  onClear,
  clearOnCancel = false
}: SearchFieldProps): React.JSX.Element {
  const [internal, setInternal] = useState(defaultValue)
  const isControlled = value !== undefined
  const v = isControlled ? value : internal

  const setValue = (next: string): void => {
    if (!isControlled) setInternal(next)
    onChange?.(next)
  }
  const clears = variant === 'light' || clearable
  return (
    <SearchBar
      appearance="hud"
      variant={variant}
      fieldSize={size}
      label={label}
      role={role}
      placeholder={placeholder}
      autoComplete={undefined}
      value={v}
      onValueChange={setValue}
      onKeyDown={
        onSubmit != null || clearOnCancel
          ? (e) => {
              if (isComposingKey(e.nativeEvent)) return
              // Cancel first: a Cancel rebound to Enter empties the field and never searches for what it cancels.
              if (clearOnCancel && e.currentTarget.value !== '' && isCancelKey(e.nativeEvent)) {
                // Clearing takes this press; the next one is the session's, as the map's search does.
                e.stopPropagation()
                setValue('')
                onClear?.()
                return
              }
              if (onSubmit != null && e.key === 'Enter') onSubmit(e.currentTarget.value)
            }
          : undefined
      }
      leading={
        <svg viewBox="0 0 16 16" width="15" height="15">
          <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      }
      clearIcon={<MaskIcon src={closeIcon} size={10} />}
      onClear={
        clears
          ? () => {
              setValue('')
              onClear?.()
            }
          : undefined
      }
    />
  )
}
