import { describe, it, expect, afterEach } from 'vitest'
import { cancelKeyCodes, isCancelKey, setBindingsSnapshot } from '../lib/bindingLabels'

const key = (init: { key?: string; code?: string }): Pick<KeyboardEvent, 'key' | 'code'> => ({
  key: init.key ?? '',
  code: init.code ?? ''
})

afterEach(() => setBindingsSnapshot([]))

describe('cancelKeyCodes', () => {
  it('falls back to Escape only while no table has arrived', () => {
    expect(cancelKeyCodes()).toEqual(['Escape'])
    expect(isCancelKey(key({ key: 'Escape', code: 'Escape' }))).toBe(true)
  })

  it('never treats a key of an IME composition as cancel', () => {
    expect(isCancelKey({ key: 'Escape', code: 'Escape', isComposing: true })).toBe(false)
    expect(isCancelKey({ key: 'Escape', code: 'Escape', keyCode: 229 })).toBe(false)
  })

  it('follows a rebound Cancel: the new key cancels, Escape no longer does', () => {
    setBindingsSnapshot([[{ System: 'Cancel' }, ['KeyR']]])
    expect(cancelKeyCodes()).toEqual(['KeyR'])
    expect(isCancelKey(key({ key: 'r', code: 'KeyR' }))).toBe(true)
    expect(isCancelKey(key({ key: 'Escape', code: 'Escape' }))).toBe(false)
  })

  it('an unbound Cancel means NO key cancels (chat blur, panel close all stand down)', () => {
    setBindingsSnapshot([
      [{ System: 'Cancel' }, []],
      [{ System: 'Map' }, ['KeyM']]
    ])
    expect(cancelKeyCodes()).toEqual([])
    expect(isCancelKey(key({ key: 'Escape', code: 'Escape' }))).toBe(false)
  })

  it('non-key Cancel bindings (gamepad) are not cancel KEYS', () => {
    setBindingsSnapshot([[{ System: 'Cancel' }, ['Gamepad Select']]])
    expect(cancelKeyCodes()).toEqual([])
    expect(isCancelKey(key({ key: 'Escape', code: 'Escape' }))).toBe(false)
  })
})
