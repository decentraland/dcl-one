import { describe, it, expect, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { SceneLoadingOverlay } from '../../features/session/SceneLoadingOverlay'
import { createLoadingProgress, type LoadingInput } from '@explorer-core/features/session/loadingProgress'
import { MAX_REVEAL_MS, REVEAL_DEBOUNCE_MS, TELEPORT_REPLY_TIMEOUT_MS } from '../../features/session/useEngineSession'
import { enterAsGuest, FakeDriver, renderSession } from '../harness'

const scene = (pendingAssets: number | null, visible = true, realmConnected = true) => ({ visible, realmConnected, title: '', pendingAssets })
const input = (over: Partial<LoadingInput>): LoadingInput => ({ scene: scene(null), playerReady: false, revealing: false, travelling: false, ...over })

describe('teleport loading screen', () => {
  it('covers the world as the map closes and stays up between acceptance and scene loading', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.toggle())
    act(() => {
      h.session().map.teleport(5, -3)
      h.session().map.toggle()
    })
    expect(h.session().map.open).toBe(false)
    expect(h.session().phase).toBe('entering')
    expect(h.session().travellingTo).toBeNull()
    const travelId = h.driver.last('teleport')!.travelId!
    h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'sceneLoading', state: scene(12) })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'sceneLoading', state: scene(null, false) })
    expect(h.session().phase).toBe('world')
  })

  it('ignores an older refusal and uncovers the world when the current teleport fails', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.teleport(5, -3))
    act(() => h.session().map.teleport(6, -3))
    const [first, second] = h.driver.sentOf('teleport')
    h.driver.emit({ kind: 'travelResult', travelId: first.travelId!, realm: '', ok: false })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'travelResult', travelId: second.travelId!, realm: '', ok: false })
    expect(h.session().phase).toBe('world')
  })

  it('stays covered when a nearby scene starts and finishes before acceptance', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.teleport(5, -3))
    const travelId = h.driver.last('teleport')!.travelId!
    h.driver.emit({ kind: 'sceneLoading', state: scene(12) })
    h.driver.emit({ kind: 'sceneLoading', state: scene(null, false) })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'sceneLoading', state: scene(4) })
    h.driver.emit({ kind: 'sceneLoading', state: scene(null, false) })
    expect(h.session().phase).toBe('world')
  })

  it('keeps a pending HUD teleport separate from a concurrent /goto reply', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.teleport(5, -3))
    act(() => h.session().chat.send('/goto 10,20'))
    const [hud, chat] = h.driver.sentOf('teleport')
    expect(chat.travelId).not.toBe(hud.travelId)
    h.driver.emit({ kind: 'travelResult', travelId: chat.travelId!, realm: '', ok: false })
    expect(h.session().phase).toBe('entering')
    h.driver.emit({ kind: 'travelResult', travelId: hud.travelId!, realm: '', ok: false })
    expect(h.session().phase).toBe('world')
  })

  it('lets a realm change replace an unanswered menu teleport', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().map.teleport(5, -3))
    expect(h.session().phase).toBe('entering')
    act(() => h.session().map.changeRealm('boedo.dcl.eth'))
    const { travelId, realm } = h.driver.last('changeRealm')!
    h.driver.emit({ kind: 'travelResult', travelId: travelId!, realm, ok: true })
    expect(h.session().phase).toBe('world')
  })

  it('does not carry an unanswered teleport into the next session', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      act(() => h.session().map.teleport(5, -3))
      const travelId = h.driver.last('teleport')!.travelId!
      expect(h.session().phase).toBe('entering')
      act(() => h.session().logout())
      expect(h.session().phase).toBe('login')
      await enterAsGuest(h)
      h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
      expect(h.session().phase).toBe('world')
      act(() => vi.advanceTimersByTime(TELEPORT_REPLY_TIMEOUT_MS))
      expect(h.session().phase).toBe('world')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the scene covered while the renderer is busy and until the reveal delay ends', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const renderBusy = vi.fn(() => true)
    Object.assign(h.driver, { renderBusy })
    vi.useFakeTimers()
    try {
      act(() => h.session().map.teleport(5, -3))
      const travelId = h.driver.last('teleport')!.travelId!
      h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
      h.driver.emit({ kind: 'sceneLoading', state: scene(12) })
      h.driver.emit({ kind: 'sceneLoading', state: scene(null, false) })
      act(() => vi.advanceTimersByTime(REVEAL_DEBOUNCE_MS))
      expect(renderBusy).toHaveBeenCalled()
      expect(h.session().phase).toBe('entering')
      renderBusy.mockReturnValue(false)
      act(() => vi.advanceTimersToNextTimer())
      expect(renderBusy).toHaveLastReturnedWith(false)
      act(() => vi.advanceTimersByTime(REVEAL_DEBOUNCE_MS - 1))
      expect(h.session().phase).toBe('entering')
      act(() => vi.advanceTimersByTime(1))
      expect(h.session().phase).toBe('world')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('bounds a silent teleport when the renderer stays busy: %s', async (stuck) => {
    const h = renderSession()
    await enterAsGuest(h)
    const renderBusy = vi.fn(() => true)
    Object.assign(h.driver, { renderBusy })
    vi.useFakeTimers()
    try {
      act(() => h.session().map.teleport(5, -3))
      const travelId = h.driver.last('teleport')!.travelId!
      h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
      act(() => vi.advanceTimersByTime(REVEAL_DEBOUNCE_MS))
      expect(renderBusy).toHaveBeenCalled()
      expect(h.session().phase).toBe('entering')
      if (stuck) {
        act(() => vi.advanceTimersByTime(MAX_REVEAL_MS - REVEAL_DEBOUNCE_MS - 1))
        expect(h.session().phase).toBe('entering')
        act(() => vi.advanceTimersByTime(1))
      } else {
        renderBusy.mockReturnValue(false)
        act(() => vi.advanceTimersToNextTimer())
      }
      expect(h.session().phase).toBe('world')
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns to the world if the bridge loses the request', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers()
    try {
      act(() => h.session().map.teleport(5, -3))
      expect(h.session().phase).toBe('entering')
      act(() => vi.advanceTimersByTime(TELEPORT_REPLY_TIMEOUT_MS - 1))
      expect(h.session().phase).toBe('entering')
      act(() => vi.advanceTimersByTime(1))
      expect(h.session().phase).toBe('world')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reveals an already loaded parcel even when the loading stream stays silent', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers()
    try {
      act(() => h.session().map.teleport(5, -3))
      act(() => vi.advanceTimersByTime(TELEPORT_REPLY_TIMEOUT_MS - 1))
      const travelId = h.driver.last('teleport')!.travelId!
      h.driver.emit({ kind: 'travelResult', travelId, realm: '', ok: true })
      expect(h.session().phase).toBe('entering')
      act(() => vi.advanceTimersByTime(REVEAL_DEBOUNCE_MS - 1))
      expect(h.session().phase).toBe('entering')
      act(() => vi.advanceTimersByTime(1))
      expect(h.session().phase).toBe('world')
      // After the grace period a late stream still owns the normal loader.
      act(() => vi.advanceTimersByTime(1))
      h.driver.emit({ kind: 'sceneLoading', state: scene(4) })
      expect(h.session().phase).toBe('entering')
      h.driver.emit({ kind: 'sceneLoading', state: scene(null, false) })
      expect(h.session().phase).toBe('world')
    } finally {
      vi.useRealTimers()
    }
  })
})

// Reported: the bar ran 0→99%, dropped back to 0%, finished, then showed LOADING with no number
// while the loader kept going (it also waits for the player spawn and the render settle).
describe('loading progress', () => {
  it('never goes backwards when the scene starts a bigger batch of models', () => {
    const p = createLoadingProgress()
    const seen = [20, 10, 1, 40, 25, 0].map((n) => p.next(input({ scene: scene(n) })))
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1])
    expect(seen[2]).toBeGreaterThan(seen[0])
  })

  it('keeps counting up through the stages after the models finish', () => {
    const p = createLoadingProgress()
    const steps = [
      input({ scene: scene(10) }),
      input({ scene: scene(0) }),
      input({ scene: scene(null) }),
      input({ scene: scene(null, false) }),
      input({ scene: scene(null, false), playerReady: true }),
      input({ scene: scene(null, false), playerReady: true, revealing: true })
    ].map((s) => p.next(s))
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThan(steps[i - 1])
    expect(steps.at(-1)).toBeLessThan(100)
  })

  it('counts each step forward, even while the shown value holds', () => {
    const p = createLoadingProgress()
    p.next(input({ scene: scene(10) }))
    // a bigger batch arrives after half the first: the shown value holds at its highest
    const held = p.next(input({ scene: scene(5) }))
    expect(p.next(input({ scene: scene(40) }))).toBe(held)
    const before = p.advances()
    expect(p.next(input({ scene: scene(30) }))).toBe(held)
    expect(p.advances()).toBe(before + 1)
  })

  // Reported: the bar read 92 % from the first second to the end of the scene load. The player
  // is ready from the lobby, and a reading taken before the scene showed held the bar above the
  // whole model stage.
  it('a player already spawned does not hold the bar above the models', () => {
    const p = createLoadingProgress()
    const before = p.next(input({ scene: scene(null, false), playerReady: true }))
    const models = [20, 15, 10, 5, 0].map((n) => p.next(input({ scene: scene(n), playerReady: true })))
    expect(before).toBeLessThan(10)
    for (let i = 1; i < models.length; i++) expect(models[i]).toBeGreaterThan(models[i - 1])
    expect(models.at(-1)).toBeLessThanOrEqual(80)
    expect(p.next(input({ scene: scene(null, false), playerReady: true }))).toBe(92)
  })

  // A travel to a scene already loaded never shows it: the realm connect and the spawn still move
  // the loading, so its no-progress limit restarts at each, and the bar stays below the models.
  it('a loading whose scene never shows still moves', () => {
    const p = createLoadingProgress()
    const seen = [
      input({ scene: scene(null, false), travelling: true }),
      input({ scene: scene(null, false) }),
      input({ scene: scene(null, false), playerReady: true })
    ].map((s) => {
      const before = p.advances()
      const value = p.next(s)
      return { value, moved: p.advances() > before }
    })
    expect(seen[1].moved && seen[2].moved).toBe(true)
    for (let i = 1; i < seen.length; i++) expect(seen[i].value).toBeGreaterThan(seen[i - 1].value)
    expect(seen.at(-1)!.value).toBeLessThan(10)
  })

  it('starts over when a new travel starts', () => {
    const p = createLoadingProgress()
    p.next(input({ scene: scene(0) }))
    expect(p.next(input({ scene: scene(null, false), playerReady: true }))).toBe(92)
    expect(p.next(input({ scene: scene(null, false), playerReady: true, travelling: true }))).toBeLessThan(10)
    const models = [8, 4, 0].map((n) => p.next(input({ scene: scene(n), playerReady: true })))
    for (let i = 1; i < models.length; i++) expect(models[i]).toBeGreaterThan(models[i - 1])
  })

  it('does not count a loading that is not moving, nor a new batch of models', () => {
    const p = createLoadingProgress()
    p.next(input({ scene: scene(10) }))
    const start = p.advances()
    p.next(input({ scene: scene(10) }))
    p.next(input({ scene: scene(40) }))
    expect(p.advances()).toBe(start)
    p.next(input({ scene: scene(30) }))
    expect(p.advances()).toBe(start + 1)
  })

  it('starts over for the next loader', () => {
    const p = createLoadingProgress()
    p.next(input({ scene: scene(null, false), playerReady: true }))
    p.reset()
    expect(p.next(input({ scene: scene(null, true, false) }))).toBeLessThan(10)
  })

  it('the session reports one progress that only rises while the loader is up', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const values: number[] = []
    for (const n of [30, 5, 60, 0]) {
      act(() => h.driver.emit({ kind: 'sceneLoading', state: scene(n) }))
      values.push(h.session().loadingProgress)
    }
    act(() => h.driver.emit({ kind: 'sceneLoading', state: scene(null) }))
    values.push(h.session().loadingProgress)
    for (let i = 1; i < values.length; i++) expect(values[i]).toBeGreaterThanOrEqual(values[i - 1])
    expect(values.at(-1)).toBeGreaterThanOrEqual(80)
  })

  it('the overlay always shows a number', () => {
    const { rerender } = render(<SceneLoadingOverlay scene={scene(null)} progress={63} />)
    expect(screen.getByRole('status')).toHaveTextContent('LOADING 63%')
    rerender(<SceneLoadingOverlay scene={scene(null, true, false)} progress={63} />)
    expect(screen.getByRole('status')).toHaveTextContent('RECONNECTING…')
  })
})

// An engine that can take commands from the start: the boot bar then waits on the lobby's stage.
class BootedEngine extends FakeDriver {
  engineReady(): boolean {
    return true
  }
}

// Reported: the boot bar stayed up in the world when the lobby was left before its stage reported
// (most often with a stored session, whose stage is only built after its sign-in).
describe('boot bar', () => {
  it('ends when a destination is picked before the lobby stage reported', async () => {
    const h = renderSession(undefined, new BootedEngine())
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
    await waitFor(() => expect(h.session().login.busy).toBe(false))
    // no lobbyStageReady yet: the bar holds short of done
    expect(h.session().login.avatarLoaded).toBe(false)
    act(() => h.session().pickDestination(null))
    await waitFor(() => expect(h.session().login.avatarLoaded).toBe(true))
  })
})
