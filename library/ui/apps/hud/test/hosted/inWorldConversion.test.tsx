
import { describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { sessionId } from '@explorer-core/lib/analytics'
import { postToShell } from '@explorer-core/lib/shell'
import { enterAsGuest, renderSession } from '../harness'
import { setAskBeforeLeaving } from '../../features/settings/askBeforeLeaving'

vi.mock('@explorer-core/lib/shell', () => ({ inShell: true, postToShell: vi.fn(), shellRequest: vi.fn(async () => null), onShellMessage: vi.fn(() => () => {}) }))

const inWorldPosts = (): unknown[] => vi.mocked(postToShell).mock.calls.map(([m]) => m).filter((m) => m.type === 'bevy-shell:in-world')
const sessionPosts = (): unknown[] => vi.mocked(postToShell).mock.calls.map(([m]) => m).filter((m) => m.type === 'bevy-shell:session')

describe('the session word to the shell', () => {
  it('says no session while the player has not turned the question on, and one as soon as they do', async () => {
    setAskBeforeLeaving(false)
    vi.mocked(postToShell).mockClear()
    const h = renderSession({ userId: null })
    await enterAsGuest(h)
    expect(sessionPosts().at(-1)).toEqual({ type: 'bevy-shell:session', live: false })
    act(() => setAskBeforeLeaving(true))
    await waitFor(() => expect(sessionPosts().at(-1)).toEqual({ type: 'bevy-shell:session', live: true }))
    act(() => h.session().logout())
  })

  it('says no session on the start screen, one from the sign-in on, and none again after the sign-out', async () => {
    setAskBeforeLeaving(true)
    vi.mocked(postToShell).mockClear()
    const h = renderSession({ userId: null })
    await waitFor(() => expect(sessionPosts()).toEqual([{ type: 'bevy-shell:session', live: false }]))
    await enterAsGuest(h)
    expect(sessionPosts().at(-1)).toEqual({ type: 'bevy-shell:session', live: true })
    act(() => h.session().logout())
    await waitFor(() => expect(sessionPosts().at(-1)).toEqual({ type: 'bevy-shell:session', live: false }))
    expect(sessionPosts()).toHaveLength(3)
  })
})

describe('in-world conversion', () => {
  it('posts bevy-shell:in-world on the first move, once per page load, with the login type and the session', async () => {
    const h = renderSession({ userId: null })
    await enterAsGuest(h)
    h.driver.emit({ kind: 'analytics', event: 'Explorer Move To Parcel', properties: { position: '1,1' } })
    expect(inWorldPosts()).toEqual([])

    h.driver.emit({ kind: 'analytics', event: 'First Move In World', properties: {} })
    expect(inWorldPosts()).toEqual([{ type: 'bevy-shell:in-world', login_type: 'guest', session_id: sessionId() }])

    h.driver.emit({ kind: 'analytics', event: 'First Move In World', properties: {} })
    expect(inWorldPosts()).toHaveLength(1)
  })

  it('does not post without the terms accepted', async () => {
    vi.mocked(postToShell).mockClear()
    window.history.replaceState(null, '', '/?guest=1&position=10,20')
    const h = renderSession({ userId: null })
    await waitFor(() => expect(h.driver.calls).toContain('loginGuest'))
    h.driver.emit({ kind: 'event', name: 'playerReady' })
    h.driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
    await waitFor(() => expect(h.session().phase).toBe('world'))
    h.driver.emit({ kind: 'analytics', event: 'First Move In World', properties: {} })
    expect(inWorldPosts()).toEqual([])
    window.history.replaceState(null, '', '/')
  })
})
