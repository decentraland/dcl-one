// ShopModal: the design system's Explorer modal as the Shop's dialogs use it: a 600px Brand/Purple Dark card with pink glows, a centred 472px column of sections 32px apart, and its CTA row last. Presentational: the host draws the scrim, places the card and owns focus and Escape.

import styles from './ShopModal.module.css'

export interface ShopModalProps {
  label: string
  children: React.ReactNode
  actions?: React.ReactNode
  busy?: boolean
}

export function ShopModal({ label, children, actions, busy = false }: ShopModalProps): React.JSX.Element {
  return (
    <div className={styles.modal} role="dialog" aria-modal="true" aria-label={label} aria-busy={busy || undefined}>
      <div className={styles.content}>
        {children}
        {actions != null && <div className={styles.actions}>{actions}</div>}
      </div>
    </div>
  )
}

/**
 * A section header: its illustration (if any), its title, and what stands under the title (a balance, a count).
 */
export function ShopModalHeader({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className={styles.header}>{children}</div>
}
