// The screens that end an entry (explorer-core/features/session/loadingFailure.ts): Session Ended
// only exits; Connection Error exits, or on the web goes back to the lobby with Continue. Connection
// Error stays until its cause ends: a loading that moves forward again, or finishes, closes it.
import { useEffect, useState } from 'react'
import { LOADING_CONNECTION_ERROR, LOADING_TIMEOUT_MS, SESSION_ENDED, loadingFailure } from '@explorer-core/features/session/loadingFailure'
import { isNativeHud } from '@hud-host'
import { exitApplication } from '../gate/exitApplication'
import { returnToLobby } from '../gate/returnToLobby'
import type { ConnectivityState } from '../session/useConnectivity'
import { openErrorPopup } from './ErrorPopup'

/** Each step in `advances` restarts the two-minute timeout. A World password
 *  prompt stops the timer until the player answers or the engine withdraws it. */
export function LoadingFailure({ loading, waitingForPassword, advances, state }: {
  loading: boolean
  waitingForPassword: boolean
  advances: number
  state: ConnectivityState | null
}) {
  // The engine waits for the player's answer. Give the next request its full timeout.
  const timingLoad = loading && !waitingForPassword
  const [timedOut, setTimedOut] = useState(false)
  // Once shown, Session Ended stays for the session: the engine can stop reporting it (a phase
  // without connectivity, a realm change), but the session it ended does not come back.
  const [ended, setEnded] = useState(false)
  if (state?.sessionEnded === true && !ended) setEnded(true)
  useEffect(() => {
    if (!timingLoad) return
    const timer = setTimeout(() => setTimedOut(true), LOADING_TIMEOUT_MS)
    return () => {
      clearTimeout(timer)
      setTimedOut(false)
    }
  }, [timingLoad, advances])
  const failure = loadingFailure({
    sessionEnded: ended,
    loadingTimedOut: timingLoad && timedOut
  })
  useEffect(() => {
    if (failure === 'sessionEnded') return openErrorPopup({ ...SESSION_ENDED, exit: exitApplication, stayOnExit: true })
    if (failure === 'connectionError') {
      return openErrorPopup({
        ...LOADING_CONNECTION_ERROR,
        exit: exitApplication,
        stayOnExit: true,
        // the desktop engine can't return to the lobby once a world is entered
        retry: isNativeHud() ? undefined : { label: 'Continue', run: returnToLobby }
      })
    }
  }, [failure])
  return null
}
