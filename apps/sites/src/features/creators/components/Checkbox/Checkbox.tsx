import type { ReactNode } from 'react'
import { CheckboxLabel } from '@dcl/one-ui'
import styles from './Checkbox.module.css'

type Props = {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  children: ReactNode
  testId: string
}

export function Checkbox({ checked, onChange, disabled, children, testId }: Props) {
  return (
    <div data-testid="checkbox-label">
      <CheckboxLabel
        className={styles.row}
        checked={checked}
        disabled={disabled}
        label={children}
        data-testid={testId}
        onCheckedChange={onChange}
      />
    </div>
  )
}
