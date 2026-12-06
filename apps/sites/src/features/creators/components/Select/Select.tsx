import { Dropdown, type CreatorDropdownOption } from '@dcl/one-ui'

export type SelectOption<T extends string> = CreatorDropdownOption<T>

type Props<T extends string> = {
  value: T | null
  options: SelectOption<T>[]
  onChange: (value: T) => void
  placeholder?: string
  /** `glyph` is a compact trigger showing only the selected option's icon, for a select sitting inside another field; `compact` is a short uppercase trigger for toolbars. */
  variant?: 'default' | 'glyph' | 'compact'
  /** `dark` sits the select on the editor's dark surfaces instead of the violet ones. */
  tone?: 'default' | 'dark'
  /** A label drawn inside the field, left of the value (the value then aligns right). */
  inlineLabel?: string
  disabled?: boolean
  ariaLabel?: string
  testId?: string
}


export function Select<T extends string>({ testId = 'select', ...props }: Props<T>) {
  return <Dropdown {...props} appearance="creators" testId={testId} />
}
