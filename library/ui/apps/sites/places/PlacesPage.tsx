import type { ReactNode } from 'react'
import styles from './PlacesPage.module.css'

type PlacesPageProps = {
  title: string
  live?: ReactNode
  children: ReactNode
  status?: string
}

function PlacesPage({ title, live, children, status = '' }: PlacesPageProps) {
  return (
    <main className={styles.page}>
      <h1 className={styles.visuallyHidden}>{title}</h1>
      {live ? <div className={styles.top}>{live}</div> : null}
      {children}
      <p role="status" className={styles.visuallyHidden}>
        {status}
      </p>
    </main>
  )
}

export { PlacesPage }
export type { PlacesPageProps }
