import { useEffect } from 'react'
import { prefetchPlaces } from '@explorer-core/features/places/placesApi'
import type { LoginFlow } from '../session/useEngineSession'
import logo from '../../assets/loading/logo-icon.webp'
import avatars from '../../assets/startup/avatars.webp'
import styles from './GuestOrSignUp.module.css'
import { Button } from '@dcl/one-ui'

export function pendingLabel(flow: LoginFlow): string {
  if (flow.loadStep === 'download') return `DOWNLOADING… ${Math.round(flow.loadProgress)}%`
  return 'STARTING…'
}

export function GuestOrSignUp({
  flow,
  onGuest,
  onLogInOrSignUp
}: {
  flow: LoginFlow
  onGuest: () => void
  onLogInOrSignUp: () => void
}): React.JSX.Element {
  useEffect(() => {
    prefetchPlaces()
  }, [])

  // the click is taken: the engine's boot progress shows on the button until it runs
  const queued = flow.acceptQueued
  const locked = flow.busy || queued

  return (
    <div className={styles.canvas}>
      <img className={styles.logo} src={logo} alt="Decentraland" />
      <h1 className={styles.title}>Welcome to Decentraland!</h1>
      <p className={styles.description}>Discover a world shaped by its community!</p>
      <Button appearance="hud" size="start" className={styles.playAsGuest} disabled={locked} onClick={onGuest}>
        {queued && !flow.engineReady ? pendingLabel(flow) : 'Play as guest'}
      </Button>
      <Button appearance="hud" size="start" variant="darkOutline" className={styles.logInOrSignUp} disabled={locked} onClick={onLogInOrSignUp}>
        Login or signup
      </Button>
      <img className={styles.avatars} src={avatars} alt="" draggable={false} />
    </div>
  )
}
