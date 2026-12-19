// IconButtonSplit — Figma's icon `button-split` (orientation, size): two square icon buttons on one 60% black plate,
// a 1px rule between them, as the Explorer Backpack's undo and redo. Not the ButtonSplit of a main action and its menu.
import type { ReactNode } from 'react'
import { Button, type ButtonSquareSize } from '../Button/Button'
import styles from './IconButtonSplit.module.css'

export type IconButtonSplitPart = {
  /** The button's accessible name, also its tooltip. */
  label: string
  icon: ReactNode
  onClick?: () => void
  disabled?: boolean
}

export type IconButtonSplitProps = {
  /** The first button: the left one, or the top one when vertical. */
  start: IconButtonSplitPart
  /** The second button: the right one, or the bottom one when vertical. */
  end: IconButtonSplitPart
  orientation?: 'horizontal' | 'vertical'
  /** The size of each button, as Button's `square`: md 40px by default. */
  size?: ButtonSquareSize
  /** Names the pair for assistive technology, as a group. */
  'aria-label'?: string
  className?: string
}

/**
 * Two square icon buttons side by side on one dark plate (Figma's icon `button-split`): each is a Squared Transparent
 * Light Button of its own, with its own name and state, and a 1px rule between them.
 */
export function IconButtonSplit({
  start,
  end,
  orientation = 'horizontal',
  size = 'md',
  'aria-label': ariaLabel,
  className
}: IconButtonSplitProps) {
  const part = ({ label, icon, onClick, disabled }: IconButtonSplitPart) => (
    <Button iconOnly square={size} variant="transparentLight" aria-label={label} tooltip="top" disabled={disabled} onClick={onClick}>
      {icon}
    </Button>
  )
  return (
    <div
      className={[styles.root, className].filter(Boolean).join(' ')}
      role="group"
      aria-label={ariaLabel}
      data-orientation={orientation}
      data-size={size}
    >
      {part(start)}
      <span className={styles.rule} aria-hidden="true" />
      {part(end)}
    </div>
  )
}
