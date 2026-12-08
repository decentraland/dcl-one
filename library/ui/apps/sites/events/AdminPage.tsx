import type { ReactNode } from 'react'
import styles from './AdminPage.module.css'

export function AdminPage({ bar, children }: { bar?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.root}>
      {bar}
      <main className={styles.content}>{children}</main>
    </div>
  )
}

export const adminPageStyles = styles
