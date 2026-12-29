import { CharCounter, WebTextarea } from '@dcl/one-ui'
import styles from './NoteField.module.css'

type Props = {
  label: string
  value: string
  onChange: (value: string) => void
  maxLength: number
  placeholder?: string
  disabled?: boolean
  error?: string
  /** For a caller that shows the length itself. */
  hideCount?: boolean
  /** Keeps the box at its height, without the drag handle. */
  fixedSize?: boolean
  testId?: string
}

/** A labelled free-text box with its length counter, for the messages creators and curators send each other. */
export function NoteField({
  label,
  value,
  onChange,
  maxLength,
  placeholder,
  disabled,
  error,
  hideCount,
  fixedSize,
  testId
}: Props) {
  return (
    <div className={styles.field}>
      <WebTextarea
        label={label}
        className={fixedSize ? styles.fixed : undefined}
        rows={3}
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        disabled={disabled}
        error={error}
        data-testid={testId}
        onChange={event => onChange(event.target.value)}
      />
      {!hideCount && <CharCounter className={styles.count} current={value.length} max={maxLength} />}
    </div>
  )
}
