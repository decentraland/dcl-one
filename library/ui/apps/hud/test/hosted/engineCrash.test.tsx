import { describe, expect, it } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import type { EngineCrashHost } from '@explorer-core/engine/engineRpc'
import { renderSession, enterAsGuest } from '../harness'

describe('watchdog crash reporting', () => {
  it.each(['realm', 'launch'] as const)('handles a panic over a %s error', (source) => {
    const url = location.href
    try {
      history.replaceState(null, '', '?simerror=' + source)
      const h = renderSession({ userId: null })
      const previous = h.session().fatalError
      expect(previous?.source).toBe(source)
      const page = window as EngineCrashHost
      act(() => page.__onEngineCrash?.('worker panic', 'panic'))
      expect(h.session().fatalError).toEqual(source === 'launch' ? previous : { message: 'worker panic', source: 'runtime' })
    } finally {
      history.replaceState(null, '', url)
    }
  })

  it.each(['panic', 'gpu'] as const)('shows a %s that supersedes an open stall', async (source) => {
    const h = renderSession({ userId: null })
    await enterAsGuest(h)
    const page = window as EngineCrashHost
    act(() => page.__onEngineCrash?.('engine stalled', 'watchdog'))
    expect(h.session().fatalError?.message).toBe('engine stalled')
    act(() => page.__onEngineCrash?.('worker failed', source))
    expect(h.session().fatalError).toEqual({ message: 'worker failed', source: 'runtime' })
  })

  it('a runtime crash from the watchdog sets a dismissable fatal; dismiss re-arms the watchdog', async () => {
    const h = renderSession({ userId: null })
    await enterAsGuest(h)
    // Same-document engine: boot.js's crash watchdog calls window.__onEngineCrash directly.
    act(() => {
      ;(window as EngineCrashHost).__onEngineCrash?.('engine stalled', 'watchdog')
    })
    await waitFor(() => expect(h.session().fatalError).toEqual({ message: 'engine stalled', source: 'runtime' }))
    // Dismiss must re-arm the watchdog (reset its `shown` flag) + clear the stashed panic,
    // else a second genuine crash is swallowed / a stale panic is re-read.
    act(() => h.session().dismissFatal())
    expect(h.session().fatalError).toBeNull()
    expect(h.driver.calls).toContain('rearmCrashWatchdog')
    expect(h.driver.calls).toContain('clearEnginePanic')
  })
})
