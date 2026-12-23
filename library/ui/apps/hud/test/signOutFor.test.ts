// How the player signs out, by where they are (features/gate/signOutFor.ts).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineSession } from '../features/session/useEngineSession'
import { fakeSession } from './harness'

const { native } = vi.hoisted(() => ({ native: { value: false } }))
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), isNativeHud: () => native.value }))
const { signOutFor } = await import('../features/gate/signOutFor')
const { signOutOfWorld } = await import('../features/gate/signOutOfWorld')

const at = (phase: EngineSession['phase'], travelledFromLobby = false): EngineSession => {
  const session = fakeSession()
  return { ...session, phase, editor: { ...session.editor, travelledFromLobby } }
}

describe('signOutFor', () => {
  afterEach(() => {
    native.value = false
  })

  it.each(['login', 'welcome', 'lobby', 'picking'] as const)('signs out in place in %s, with no realm loaded', (phase) => {
    const session = at(phase)
    expect(signOutFor(session)).toBe(session.logout)
  })

  it('loads the page again with a realm loaded: in world, on the way in, and in the lobby once Create has travelled', () => {
    for (const session of [at('world'), at('entering'), at('lobby', true)]) expect(signOutFor(session)).toBe(signOutOfWorld)
  })

  it('always signs out in place on the desktop client', () => {
    native.value = true
    const session = at('world')
    expect(signOutFor(session)).toBe(session.logout)
  })
})
