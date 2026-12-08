import type { ReactNode } from 'react'
import styles from './HelpSection.module.css'

type HelpSectionProps = {
  title: string
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
}

function HelpSection({ title, description, children, footer }: HelpSectionProps) {
  return (
    <section className={styles.root}>
      <div className={styles.texts}>
        <h2 className={styles.title}>{title}</h2>
        {description ? <p className={styles.description}>{description}</p> : null}
      </div>
      <div className={styles.scroller}>{children}</div>
      {footer ? <p className={[styles.description, styles.footer].join(' ')}>{footer}</p> : null}
    </section>
  )
}

export { HelpSection }
export type { HelpSectionProps }
