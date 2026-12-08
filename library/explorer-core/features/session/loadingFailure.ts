// The screens that end an entry: Session Ended (another sign-in took the session) and Connection Error (loading stopped moving forward).

/** How long loading may stop moving forward before Connection Error. */
export const LOADING_TIMEOUT_MS = 120_000

export type LoadingFailure = 'sessionEnded' | 'connectionError'

/** Whether the loading screen shows: the entering phase, unless the scene editor or Create covers it. */
export function loadingScreenShown(input: { phase: string; editorMode: string; createOpen: boolean }): boolean {
  return input.phase === 'entering' && input.editorMode === 'off' && !input.createOpen
}

export const SESSION_ENDED = {
  title: 'Session Ended',
  description: 'Your Session was ended because your account logged from another location.'
}

export const LOADING_CONNECTION_ERROR = {
  title: 'Connection Error',
  description: 'We were unable to connect to Decentraland. Please verify your connection and retry.'
}

export function loadingFailure(input: { sessionEnded: boolean; loadingTimedOut: boolean }): LoadingFailure | null {
  if (input.sessionEnded) return 'sessionEnded'
  if (input.loadingTimedOut) return 'connectionError'
  return null
}
