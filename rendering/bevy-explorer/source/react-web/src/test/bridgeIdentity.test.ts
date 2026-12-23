import { describe, it, expect, vi } from 'vitest'
import { createIdentityHub } from '../../bridge-scene/src/identity'

describe('bridge identity hub', () => {
  it('resets per-account state only when a different account appears', () => {
    const hub = createIdentityHub()
    const reset = vi.fn()
    hub.onChange(reset)
    hub.observe(null)
    hub.observe('0xa')
    hub.observe('0xa')
    expect(reset).not.toHaveBeenCalled()
    hub.observe(null) // logged out: nothing to reset yet
    hub.observe('0xb')
    expect(reset).toHaveBeenCalledTimes(1)
    hub.observe('0xb')
    expect(reset).toHaveBeenCalledTimes(1)
  })

  it('tells each sign-in after the resets of an account change', () => {
    const hub = createIdentityHub()
    const order: string[] = []
    hub.onChange(() => order.push('reset'))
    hub.onPlayer(() => order.push('player'))
    hub.observe(null)
    hub.observe('0xa')
    hub.observe('0xa')
    expect(order).toEqual(['player'])
    hub.observe(null)
    hub.observe('0xb')
    expect(order).toEqual(['player', 'reset', 'player'])
  })

  it('tells a sign-in of the same account again with no reset', () => {
    const hub = createIdentityHub()
    const order: string[] = []
    hub.onChange(() => order.push('reset'))
    hub.onPlayer(() => order.push('player'))
    hub.observe('0xa')
    hub.observe(null)
    hub.observe('0xa')
    expect(order).toEqual(['player', 'player'])
  })

  it('one failing reset does not stop the others', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const hub = createIdentityHub()
    const after = vi.fn()
    hub.onChange(() => {
      throw new Error('boom')
    })
    hub.onChange(after)
    hub.observe('0xa')
    hub.observe('0xb')
    expect(after).toHaveBeenCalledTimes(1)
  })
})
