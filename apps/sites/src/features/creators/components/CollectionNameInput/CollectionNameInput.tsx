import { InputWebCreatorTools } from '@dcl/one-ui'
import { InfoOutlinedIcon } from '../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { COLLECTION_NAME_MAX_LENGTH } from '@/data/lib/creators/collections'

type Props = {
  value: string
  onChange: (value: string) => void
  /** Friendly error copy; replaces the uniqueness hint while set. */
  error?: string | null
  disabled?: boolean
  autoFocus?: boolean
  placeholder?: string
  /** Standard collections keep the 32-character cap; linked ones take builder-server's 42. */
  maxLength?: number
  /** Drops the uniqueness hint, which only standard collection names are held to. */
  hideHint?: boolean
  /** Prefix of the `-input` test id. */
  testId: string
}

/** Labeled, length-capped collection name field with the uniqueness hint or an error below it. */
export function CollectionNameInput({
  value,
  onChange,
  error,
  disabled,
  autoFocus,
  placeholder,
  maxLength = COLLECTION_NAME_MAX_LENGTH,
  hideHint = false,
  testId
}: Props) {
  const { t } = useTranslation()
  return (
    <InputWebCreatorTools
      label={t('collection_name_input.label')}
      value={value}
      placeholder={placeholder}
      maxLength={maxLength}
      disabled={disabled}
      autoFocus={autoFocus}
      error={error ?? undefined}
      hint={error || hideHint ? undefined : t('collection_name_input.unique_hint')}
      hintIcon={<InfoOutlinedIcon fontSize="inherit" />}
      counter={t('collection_name_input.char_count', { count: value.length, max: maxLength })}
      data-testid={`${testId}-input`}
      onChange={event => onChange(event.target.value)}
    />
  )
}
