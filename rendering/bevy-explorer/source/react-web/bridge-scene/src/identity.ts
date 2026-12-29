// The scene outlives logout, so per-account caches register a reset for when another account logs in.

export type IdentityHub = {
  onChange: (reset: () => void) => void
  /** Runs `listener` each time a player appears where there was none, after any resets. */
  onPlayer: (listener: () => void) => void
  /** A guard for a pending reply. Welcome can acquire its first player after the request starts. */
  session: (readAddress: () => string | null) => () => boolean
  logout: () => void
  /** Feed the current address; resets run when it differs from the last one seen. */
  observe: (address: string | null) => void
}

export function createIdentityHub(): IdentityHub {
  const resets = new Set<() => void>()
  const arrivals = new Set<() => void>()
  let present = false
  let last: string | null | undefined
  let generation = 0
  let active: string | null = null
  const observeSession = (address: string | null): void => {
    if (active !== null && active !== address) generation++
    active = address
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
      generation++
      active = null
    },
    onChange: (reset) => {
      resets.add(reset)
    },
    onPlayer: (listener) => {
      arrivals.add(listener)
    },
    observe: (address) => {
      observeSession(address)
      const arrived = address !== null && !present
      present = address !== null
      if (last !== undefined && address !== null && address !== last) runAll(resets)
      if (address !== null) last = address
      if (arrived) runAll(arrivals)
    }
  }
}

function runAll(listeners: Set<() => void>): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (e) {
      console.error('[identity] listener failed', e)
    }
  }
}

export const identity = createIdentityHub()
