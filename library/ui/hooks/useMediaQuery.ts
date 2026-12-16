import { useCallback, useSyncExternalStore } from 'react'

// matchMedia accepts the condition without the CSS at-rule.
const toCondition = (query: string) => query.replace(/^@media\s+/, '')

/**
 * Whether a media query currently matches. `serverValue` is the answer for the server render and
 * hydration, and where matchMedia is unavailable (tests). With `enabled` false it listens to nothing
 * and answers `serverValue`, for a caller that needs the query only in some of its forms.
 */
export function useMediaQuery(query: string, serverValue = false, enabled = true): boolean {
  const condition = toCondition(query)
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!enabled) return () => {}
      const list = window.matchMedia?.(condition)
      list?.addEventListener?.('change', onChange)
      return () => list?.removeEventListener?.('change', onChange)
    },
    [condition, enabled]
  )
  return useSyncExternalStore(
    subscribe,
    () => (enabled ? (window.matchMedia?.(condition).matches ?? serverValue) : serverValue),
    () => serverValue
  )
}
