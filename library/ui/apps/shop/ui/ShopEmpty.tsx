// The Shop's empty state (Figma empty-state): an icon in a 96px circle, a title, what to do about it and, optionally,
// one action, centred in the free area a little above its middle.

import { Button } from '@dcl/one-ui'
import styles from './ShopEmpty.module.css'

export interface ShopEmptyProps {
  /** The 48px icon drawn in the circle. */
  icon: React.ReactNode
  title: string
  description: string
  action?: { label: string; onClick: () => void }
}

export function ShopEmpty({ icon, title, description, action }: ShopEmptyProps): React.JSX.Element {
  return (
    <div className={styles.empty}>
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
      <p className={styles.title}>{title}</p>
      <p className={styles.description}>{description}</p>
      {action != null && (
        <Button appearance="hud" className={styles.action} onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}
