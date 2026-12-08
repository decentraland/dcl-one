// The shell's side of the chords the browser keeps (shell/keyGuard.ts): the question armed while the app says a
// bound modifier is held.

import { describe, expect, it } from 'vitest'
import { createShellKeyGuard } from '../shell/keyGuard'

function rig() {
  return { guard: createShellKeyGuard() }
}

describe('the question before the page goes', () => {
  it('is armed while the app says a bound modifier is held, and not after', () => {
    const { guard } = rig()
    expect(guard.armed()).toBe(false)
    guard.modifier(true)
    expect(guard.armed()).toBe(true)
    guard.modifier(false)
    expect(guard.armed()).toBe(false)
  })

  it('takes nothing but true as held', () => {
    const { guard } = rig()
    guard.modifier('yes')
    expect(guard.armed()).toBe(false)
  })
})
