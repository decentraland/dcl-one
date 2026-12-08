
import { useEffect, useState } from 'react'
import type { LoginFlow } from '../session/useEngineSession'
import styles from './BootProgress.module.css'

const STEP_LABEL: Record<string, string> = {
  download: 'Downloading engine',
  compile: 'Compiling',
  init: 'Initializing',
  workers: 'Starting workers',
  gpu: 'Preparing graphics'
}
const AVATAR_HOLD_PCT = 95
const DONE_FLASH_MS = 600

export function BootProgress({ flow }: { flow: LoginFlow }): React.JSX.Element | null {
  const done = flow.engineReady && (flow.avatarLoaded || flow.status === 'sign-in-or-guest')
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    if (!done || hidden) return
    const id = setTimeout(() => setHidden(true), DONE_FLASH_MS)
    return () => clearTimeout(id)
  }, [done, hidden])
  if (hidden || flow.error != null) return null
  const label = done ? 'Ready' : ((flow.loadStep != null ? STEP_LABEL[flow.loadStep] : undefined) ?? 'Starting…')
  const pct = done ? 100 : Math.min(AVATAR_HOLD_PCT, Math.round(flow.loadProgress))
  return (
    <div className={styles.bootBar} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className={styles.bootLabel}>
        {label} · {pct}%
      </div>
      <div className={styles.bootTrack}>
        <div className={styles.bootFill} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}
