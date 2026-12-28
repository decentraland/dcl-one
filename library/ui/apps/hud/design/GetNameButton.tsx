// GetNameButton — the "Get a NAME" call to action (the design system's button-get-name): the shared primary Button
// on the brand's flare gradient, the outlined seal before its label. It mirrors the primary button's sizes and
// states; hover lightens the gradient and a press darkens it.

import { Button, GeneralVerifiedOutline } from '@dcl/one-ui'
import styles from './GetNameButton.module.css'

export interface GetNameButtonProps {
  /** `md` is 40px high, `lg` 48px. */
  size?: 'md' | 'lg'
  /** What a press does. */
  onClick?: () => void
  className?: string
}

export function GetNameButton({ size = 'md', onClick, className }: GetNameButtonProps): React.JSX.Element {
  return (
    <Button variant="primary" size={size} className={className ? `${styles.root} ${className}` : styles.root} startIcon={<GeneralVerifiedOutline />} onClick={onClick}>
      Get a NAME
    </Button>
  )
}
