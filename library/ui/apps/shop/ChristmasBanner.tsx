import { useEffect, useState } from 'react'
import { Button } from '../../components/Button/Button'
import { CloseButton } from '../../components/CloseButton/CloseButton'
import styles from './ChristmasBanner.module.css'

const DISMISSED_KEY = 'shop:christmas-banner-dismissed'

export function ChristmasBanner() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    try {
      setVisible(window.localStorage.getItem(DISMISSED_KEY) !== '1')
    } catch {
      // Hide when storage is unavailable so a dismissed notice cannot keep returning.
      setVisible(false)
    }
  }, [])

  function dismiss() {
    setVisible(false)
    try {
      window.localStorage.setItem(DISMISSED_KEY, '1')
    } catch {
      // Closing still takes effect if the browser stops allowing storage writes.
    }
  }

  if (!visible) return null

  return (
    <aside className={styles.banner} aria-label="Christmas announcement">
      <svg
        className={styles.tree}
        viewBox="0 0 180 180"
        role="img"
        aria-label="Decorated Christmas tree"
        focusable="false"
      >
        <ellipse cx="90" cy="163" rx="67" ry="9" className={styles.snow} />
        <path d="M82 132h16v30H82z" className={styles.trunk} />
        <path
          d="M90 30 55 80h16l-29 35h19l-28 34h114l-28-34h19l-29-35h16z"
          className={styles.branches}
        />
        <path d="m90 10 5 13 14 1-11 9 4 14-12-8-12 8 4-14-11-9 14-1z" className={styles.gold} />
        <path d="M68 78q22 17 44 0M56 113q34 22 68 0" className={styles.garland} />
        <g className={styles.ornaments}>
          <circle cx="83" cy="65" r="5" />
          <circle cx="103" cy="99" r="5" />
          <circle cx="72" cy="126" r="5" />
          <circle cx="116" cy="136" r="5" />
        </g>
        <g className={styles.gold}>
          <circle cx="76" cy="100" r="4" />
          <circle cx="93" cy="134" r="4" />
          <path d="M26 142h25v22H26zM135 145h24v19h-24z" />
        </g>
        <path d="M38 142v22m109-19v19" className={styles.ribbon} />
      </svg>
      <div className={styles.message}>
        <h2>Christmas is coming!</h2>
        <p>Get into the festive spirit in Genesis City at 0,0.</p>
      </div>
      <Button
        className={styles.action}
        href="/play/?position=0,0"
        variant="primary"
        tone="danger"
        size="md"
      >
        See more
      </Button>
      <CloseButton
        className={styles.close}
        variant="filled"
        aria-label="Dismiss Christmas banner"
        onClick={dismiss}
      />
    </aside>
  )
}
