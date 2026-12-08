import type { ReactNode } from 'react'
import { AnimatedBackground } from '../../../components/AnimatedBackground/AnimatedBackground'
import styles from './JumpPage.module.css'

type JumpPageProps = {
  children: ReactNode
  invalid?: boolean
}

/** The /jump backdrop: a centred card or notice over the animated brand background. */
function JumpPage({ children, invalid = false }: JumpPageProps) {
  return (
    <main className={invalid ? `${styles.root} ${styles.invalid}` : styles.root}>
      <div className={styles.backdrop}>
        <AnimatedBackground />
      </div>
      <div className={styles.content}>{children}</div>
    </main>
  )
}

export { JumpPage }
export type { JumpPageProps }
