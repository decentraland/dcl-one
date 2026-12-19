// ShootButton — camera mode's main action (Figma shoot-button): the shared primary Button at 220x46, the camera glyph
// and label over its shortcut. Unavailable while a photo can't be taken (one in flight, the capture effect playing):
// it stays focusable and named, marked `aria-disabled`, and its press does nothing. A pointer press keeps no focus,
// also while unavailable, so the next Space or Enter is the game's and does not press it again.

import { Button, GeneralCamera } from '@dcl/one-ui'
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
    <Button
      variant="primary"
      size="md"
      className={className ? `${styles.root} ${className}` : styles.root}
      aria-label={label}
      aria-disabled={disabled || undefined}
      // Only a pointer lifts: the focus its press gave is dropped, also while the Button holds the click back.
      onPointerUp={(event) => event.currentTarget.blur()}
      onClick={(event) => onClick?.(event)}
    >
      <span className={styles.stack}>
        <span className={styles.label}>
          <GeneralCamera size={20} aria-hidden="true" />
          SHOOT
        </span>
        {shortcut != null && <span className={styles.shortcut}>[{shortcut}]</span>}
      </span>
    </Button>
  )
}
