// The scene outlives logout, so per-account caches register a reset for when another account logs in.

export type IdentityHub = {
  onChange: (reset: () => void) => void
  /** For what must not outlive a session: also runs when the same account signs out and in again. */
  onSessionEnd: (reset: () => void) => void
  /** A guard for a pending reply. Welcome can acquire its first player after the request starts. */
  session: (readAddress: () => string | null) => () => boolean
  logout: () => void
  /** Feed the current address; resets run when it differs from the last one seen. */
  observe: (address: string | null) => void
}

const runAll = (resets: Set<() => void>): void => {
  for (const reset of resets) {
    try {
      reset()
    } catch (e) {
      console.error('[identity] reset failed', e)
    }
  }
}

export function createIdentityHub(): IdentityHub {
  const resets = new Set<() => void>()
  const sessionEnds = new Set<() => void>()
  let last: string | null | undefined
  let generation = 0
  let active: string | null = null
  const endSession = (next: string | null): void => {
    generation++
    active = next
    runAll(sessionEnds)
  }
  const observeSession = (address: string | null): void => {
    if (active !== null && active !== address) endSession(address)
    else active = address
  }
  return {
    session: (readAddress) => {
      observeSession(readAddress())
      const started = generation
      return () => {
        observeSession(readAddress())
        return started === generation
      }
    },
    logout: () => {
      endSession(null)
    },
    onChange: (reset) => {
      resets.add(reset)
    },
    onSessionEnd: (reset) => {
      sessionEnds.add(reset)
    },
    observe: (address) => {
      observeSession(address)
      if (last === undefined || address === null) {
        if (address !== null) last = address
        return
      }
      if (address === last) return
      last = address
      runAll(resets)
    }
  }
}

export const identity = createIdentityHub()
