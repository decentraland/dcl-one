// The launch values the gate no longer asks about (lib/launchAllowed.ts): exact pairs only, added
// only for rows the gate may remember, and forgotten on request.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UntrustedParam } from '../hostContract'
import { allowLaunchValues, allowedLaunchValues, forgetLaunchValues, isLaunchValueAllowed, resetLaunchAllowed, subscribeAllowedLaunchValues } from '../lib/launchAllowed'
import { PREF, getPref, setPref } from '../lib/prefs'

const row = (name: string, value: string, canRemember = true): UntrustedParam => ({ name, value, warning: 'w', canRemember })
const REALM = row('realm', 'https://realm.example.test')

beforeEach(() => {
  localStorage.clear()
  resetLaunchAllowed()
})

describe('the launch values the player always allows', () => {
  it('allows nothing until the player says so', () => {
    expect(isLaunchValueAllowed(REALM)).toBe(false)
    expect(allowedLaunchValues()).toEqual([])
  })

  it('remembers the exact pair and nothing near it', () => {
    allowLaunchValues([REALM])
    expect(isLaunchValueAllowed(REALM)).toBe(true)
    // another value of the same param, the same value under another param, and near spellings
    for (const other of [
      row('realm', 'https://other.example.test'),
      row('catalyst', 'https://realm.example.test'),
      row('realm', 'https://realm.example.test/'),
      row('realm', 'https://REALM.example.test'),
      row('realm', 'https://realm.example.test.evil.example')
    ]) {
      expect(isLaunchValueAllowed(other), `${other.name}=${other.value}`).toBe(false)
    }
  })

  it('keeps the pairs across a reload, in the stored values', () => {
    allowLaunchValues([REALM, row('catalyst', 'https://peer.example.test')])
    expect(JSON.parse(getPref(PREF.launchAllowed) ?? 'null')).toEqual([
      ['realm', 'https://realm.example.test'],
      ['catalyst', 'https://peer.example.test']
    ])
    resetLaunchAllowed()
    expect(isLaunchValueAllowed(REALM)).toBe(true)
  })

  it('never remembers a row the gate may not remember, and never passes one', () => {
    const sceneJs = row('sceneJs', 'on', false)
    allowLaunchValues([sceneJs, { name: 'gateway', value: 'not a url', warning: 'w' }])
    expect(allowedLaunchValues()).toEqual([])
    expect(getPref(PREF.launchAllowed)).toBe(null)
    // even with the pair in the store, by whatever hand
    setPref(PREF.launchAllowed, JSON.stringify([['sceneJs', 'on']]))
    resetLaunchAllowed()
    expect(isLaunchValueAllowed(sceneJs)).toBe(false)
  })

  it('reads anything that is not the list as no list', () => {
    for (const stored of ['', 'nonsense', '{}', '"realm"', 'null', '[["realm"]]', '[["realm", 7]]', '[{"name":"realm","value":"https://realm.example.test"}]']) {
      setPref(PREF.launchAllowed, stored)
      resetLaunchAllowed()
      expect(isLaunchValueAllowed(REALM), stored).toBe(false)
    }
    // a well-formed pair beside malformed ones still counts
    setPref(PREF.launchAllowed, JSON.stringify([null, ['realm', 'https://realm.example.test'], ['x']]))
    resetLaunchAllowed()
    expect(isLaunchValueAllowed(REALM)).toBe(true)
  })

  it('does not list a pair twice, and drops the oldest past its limit', () => {
    allowLaunchValues([REALM])
    allowLaunchValues([REALM])
    expect(allowedLaunchValues()).toHaveLength(1)
    allowLaunchValues(Array.from({ length: 50 }, (_, i) => row('realm', `https://realm-${i}.example.test`)))
    expect(allowedLaunchValues()).toHaveLength(50)
    expect(isLaunchValueAllowed(REALM)).toBe(false)
    expect(isLaunchValueAllowed(row('realm', 'https://realm-49.example.test'))).toBe(true)
  })

  it('forgets every pair, and tells who listens', () => {
    const changed = vi.fn()
    const stop = subscribeAllowedLaunchValues(changed)
    allowLaunchValues([REALM])
    expect(changed).toHaveBeenCalledTimes(1)
    forgetLaunchValues()
    expect(changed).toHaveBeenCalledTimes(2)
    expect(isLaunchValueAllowed(REALM)).toBe(false)
    expect(getPref(PREF.launchAllowed)).toBe('[]')
    // nothing to forget: nobody is told
    forgetLaunchValues()
    expect(changed).toHaveBeenCalledTimes(2)
    stop()
  })
})
