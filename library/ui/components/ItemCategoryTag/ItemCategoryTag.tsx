import type { ReactNode } from 'react'
import styles from './ItemCategoryTag.module.css'

export type ItemCategoryTagProps = {
  /** The category's name, as it is shown. */
  label: string
  /** The category's glyph, drawn at 16px. */
  icon?: ReactNode
  className?: string
}

/**
 * A wearable category in a dark pill (Figma `item-category-tag`): its glyph and name, as the Explorer Backpack's info
 * panel lists what an item hides.
 */
export function ItemCategoryTag({ label, icon, className }: ItemCategoryTagProps) {
  return (
    <span className={[styles.root, className].filter(Boolean).join(' ')}>
      {icon != null && (
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className={styles.label}>{label}</span>
    </span>
  )
}
