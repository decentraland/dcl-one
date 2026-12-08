
import type { ReactNode } from 'react'

import styles from './ShopFlowBanner.module.css'

export type FlowTone = 'info' | 'warning' | 'error' | 'outage' | 'success'

export function ShopFlowBanner({
  tone = 'info',
  title,
  children,
  action
}: {
  tone?: FlowTone
  title?: ReactNode
  children?: ReactNode
  action?: ReactNode
}) {
  const alert = tone === 'error' || tone === 'outage'
  return (
    <div className={styles.root} data-tone={tone} role={alert ? 'alert' : 'status'}>
      <div className={styles.body}>
        {title ? <p className={styles.title}>{title}</p> : null}
        {children ? <div className={styles.text}>{children}</div> : null}
      </div>
      {action ? <div className={styles.action}>{action}</div> : null}
    </div>
  )
}
