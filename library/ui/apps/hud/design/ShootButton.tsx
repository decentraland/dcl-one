// ShootButton — camera mode's main action (Figma shoot-button): the camera glyph and label over its shortcut, on the
// primary fill. Unavailable while a photo can't be taken (one in flight, the capture effect playing): it stays
// focusable and named, marked `aria-disabled`, and its press does nothing. A pointer press keeps no focus, so the
// next Space or Enter is the game's and does not press it again.

import { GeneralCamera } from '@dcl/one-ui'
import { releasePointerFocus } from '../lib/pressedWith'
import styles from './ShootButton.module.css'

export interface ShootButtonProps {
  /** The key that shoots, shown under the label (`SPACE BAR`). */
  shortcut?: string
  disabled?: boolean
  /** Not called while disabled. */
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
  /** The accessible name; the visible label and shortcut are left to it. */
  'aria-label'?: string
  className?: string
}

export function ShootButton({ shortcut, disabled = false, onClick, 'aria-label': label = 'Shoot', className }: ShootButtonProps): React.JSX.Element {
  return (
    <button
      type="button"
      className={className ? `${styles.root} ${className}` : styles.root}
      aria-label={label}
      aria-disabled={disabled || undefined}
      onClick={(event) => {
        releasePointerFocus(event)
        if (!disabled) onClick?.(event)
      }}
    >
      <span className={styles.label}>
        <GeneralCamera size={20} aria-hidden="true" />
        SHOOT
      </span>
      {shortcut != null && <span className={styles.shortcut}>[{shortcut}]</span>}
    </button>
  )
}
