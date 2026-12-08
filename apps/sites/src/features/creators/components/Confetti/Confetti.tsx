import { Suspense, lazy, useState } from 'react'
import styles from './Confetti.module.css'

const LottieBurst = lazy(() => import('./LottieBurst'))

export function Confetti() {
  // Decided once at mount: CSS cannot stop a JS-driven animation, so prefers-reduced-motion is checked here.
  const [play] = useState(() => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  if (!play) return null

  return (
    <div className={styles.layer} aria-hidden data-testid="confetti">
      <Suspense fallback={null}>
        <LottieBurst />
      </Suspense>
    </div>
  )
}
