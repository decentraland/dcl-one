// GetNameButton — the "Get a NAME" call to action (the design system's button-get-name): the shared primary Button
// on the brand's flare gradient, the outlined seal before its label. It mirrors the primary button's sizes and
// states; hover lightens the gradient and a press darkens it.

import { Button, GeneralVerifiedOutline } from '@dcl/one-ui'
import styles from './GetNameButton.module.css'

export interface GetNameButtonProps {
  /** `md` is 40px high, `lg` 48px. */
  size?: 'md' | 'lg'
  /** What a press does. With `href` instead, the button is a link that opens in a new tab. */
  onClick?: () => void
  href?: string
  className?: string
}

export function GetNameButton({ size = 'md', onClick, href, className }: GetNameButtonProps): React.JSX.Element {
  const classes = className ? `${styles.root} ${className}` : styles.root
  const seal = <GeneralVerifiedOutline />
  if (href != null) {
    return (
      <Button variant="primary" size={size} className={classes} startIcon={seal} href={href} target="_blank" rel="noopener noreferrer" onClick={onClick}>
        Get a NAME
      </Button>
    )
  }
  return (
    <Button variant="primary" size={size} className={classes} startIcon={seal} onClick={onClick}>
      Get a NAME
    </Button>
  )
}
