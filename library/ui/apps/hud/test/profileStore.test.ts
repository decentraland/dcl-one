import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  peekProfile,
  profileChanged,
  receiveOwnProfile,
  receiveProfile,
  requestPassport,
  resetProfileStore,
  seedProfiles,
  setOwnProfile,
  setProfileRequester,
  subscribeProfile,
  useProfile
} from '../features/session/profileStore'
import type { Profile, Wearable } from '@explorer-core/engine/protocol'

// STORE: the one address→identity map. Requests go out only for what's shown, once; a list's seed
// never overwrites the engine's copy; the engine's change stream re-reads only what's still shown.
const full = (over: Partial<Profile> = {}): Profile => ({
  address: '0xabc',
  name: 'Alice',
  picture: 'a.png',
  hasClaimedName: true,
  isGuest: false,
  version: 3,
  ...over
})

const request = vi.fn()
beforeEach(() => {
  resetProfileStore()
  request.mockClear()
  setProfileRequester(request)
})

describe('profile store', () => {
  it('asks the engine once for a shown address, however many subscribers arrive', () => {
    const off1 = subscribeProfile('0xabc', vi.fn())
    const off2 = subscribeProfile('0xabc', vi.fn())
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('0xabc', false, expect.any(Number))
    off1()
    off2()
  })

  it('drops a tagged reply when the address has no matching read', () => {
    receiveProfile('0xabc', full(), 1)
    expect(peekProfile('0xabc')).toBeUndefined()
  })

  it('accepts an older bridge’s untagged reply to a tagged read', () => {
    const unsubscribe = subscribeProfile('0xabc', vi.fn())
    expect(request).toHaveBeenCalledWith('0xabc', false, expect.any(Number))
    receiveProfile('0xabc', full())
    expect(peekProfile('0xabc')).toEqual(full())
    unsubscribe()
  })

  it('does not ask for an address it already holds the engine copy of', () => {
    receiveProfile('0xABC', full())
    subscribeProfile('0xabc', vi.fn())
    expect(request).not.toHaveBeenCalled()
    expect(peekProfile('0xAbC')?.name).toBe('Alice')
  })

  it('notifies subscribers when what it holds changes', () => {
    const cb = vi.fn()
    subscribeProfile('0xabc', cb)
    seedProfiles([{ address: '0xabc', name: 'Alice' }])
    expect(cb).toHaveBeenCalledTimes(1)
    seedProfiles([{ address: '0xabc', name: 'Alice' }])
    expect(cb).toHaveBeenCalledTimes(1)
    receiveProfile('0xabc', full())
    expect(cb).toHaveBeenCalledTimes(2)
  })

  it('a list seed never overwrites the engine copy, and keeps a passport\'s extras through a re-read', () => {
    receiveProfile('0xabc', full({ badges: [{ id: 'b', name: 'Badge' }] }))
    seedProfiles([{ address: '0xabc', name: 'Stale' }])
    expect(peekProfile('0xabc')?.name).toBe('Alice')
    receiveProfile('0xabc', full({ name: 'Alicia', version: 4 }))
    expect(peekProfile('0xabc')?.name).toBe('Alicia')
    expect(peekProfile('0xabc')?.badges?.length).toBe(1)
  })

  it("keeps a passport's official mark through replies that do not carry it, until a passport read clears it", () => {
    receiveProfile('0xabc', full({ official: true }))
    receiveOwnProfile(full({ name: 'Alicia', version: 4 }))
    expect(peekProfile('0xabc')).toMatchObject({ name: 'Alicia', official: true })
    receiveProfile('0xabc', full({ version: 4, official: false }))
    expect(peekProfile('0xabc')?.official).toBe(false)
  })

  it('the engine copy replaces a seed only where it says something', () => {
    seedProfiles([{ address: '0xabc', name: 'Alice', picture: 'a.png' }])
    receiveProfile('0xabc', full({ name: 'Alicia', picture: undefined }))
    expect(peekProfile('0xabc')).toMatchObject({ name: 'Alicia', picture: 'a.png', version: 3 })
    receiveProfile('0xabc', full({ name: '0xabc', picture: 'b.png', description: undefined }))
    expect(peekProfile('0xabc')).toMatchObject({ name: 'Alicia', picture: 'b.png' })
    expect(peekProfile('0xabc')?.description).toBeUndefined()
  })

  it('a "no profile" answer stands for a while rather than being re-asked per subscriber', () => {
    subscribeProfile('0xabc', vi.fn())
    receiveProfile('0xabc', null)
    subscribeProfile('0xabc', vi.fn())
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('a passport request always goes out, with extras', () => {
    receiveProfile('0xabc', full())
    requestPassport('0xabc')
    expect(request).toHaveBeenCalledWith('0xabc', true, expect.any(Number))
  })

  it('profileChanged re-reads a shown profile whatever version the engine reports', () => {
    subscribeProfile('0xabc', vi.fn())
    receiveProfile('0xabc', full({ version: 3 }))
    request.mockClear()
    profileChanged('0xabc', 2)
    expect(request).toHaveBeenCalledWith('0xabc', false, expect.any(Number))
    request.mockClear()
    profileChanged('0xabc', 3)
    expect(request).toHaveBeenCalledWith('0xabc', false, expect.any(Number))
    request.mockClear()
    profileChanged('0xabc', 4)
    expect(request).toHaveBeenCalledWith('0xabc', false, expect.any(Number))
    expect(peekProfile('0xabc')?.version).toBe(3)
  })

  it('profileChanged drops a profile nobody is showing, and ignores one never seen', () => {
    receiveProfile('0xabc', full())
    profileChanged('0xabc', 9)
    expect(peekProfile('0xabc')).toBeUndefined()
    profileChanged('0xnew', 1)
    expect(request).not.toHaveBeenCalled()
  })

  it('does not ask the engine about anything but an address', () => {
    subscribeProfile('system', vi.fn())
    subscribeProfile('', vi.fn())
    expect(request).not.toHaveBeenCalled()
  })
})

describe('profile store: untagged profiles after a rejected own edit', () => {
  const hat: Wearable = { urn: 'urn:test:hat', name: 'Hat', rarity: 'base', category: 'hat', equipped: true }
  const cap: Wearable = { urn: 'urn:test:cap', name: 'Cap', rarity: 'base', category: 'hat', equipped: true }
  const mine = (version: number, worn: Wearable): Profile => ({
    address: '0xme',
    name: 'Me#ab12',
    hasClaimedName: false,
    isGuest: false,
    version,
    equippedWearables: [worn]
  })
  beforeEach(() => setOwnProfile('0xme'))

  it('drops a delayed own-profile message for a rejected edit', () => {
    receiveOwnProfile(mine(3, hat))
    const unsubscribe = subscribeProfile('0xme', vi.fn())
    profileChanged('0xme', 4)
    profileChanged('0xme', 3)

    receiveOwnProfile(mine(4, cap))
    expect(peekProfile('0xme')).toMatchObject({ version: 3, equippedWearables: [hat] })
    unsubscribe()
  })

  it('re-reads the lower version, and what the engine put back reaches the passport and profile card', () => {
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      requestPassport('0xme')
      receiveProfile('0xme', mine(3, hat))
    })
    act(() => {
      profileChanged('0xme', 4)
      receiveProfile('0xme', mine(4, cap))
    })
    expect(result.current?.equippedWearables).toEqual([cap])
    request.mockClear()

    act(() => profileChanged('0xme', 3))
    expect(request).toHaveBeenCalledWith('0xme', true, expect.any(Number))
    act(() => receiveProfile('0xme', mine(3, hat)))
    expect(result.current).toMatchObject({ version: 3, equippedWearables: [hat] })
  })

  it('drops a read of the edit that is answered after the engine put the earlier profile back', () => {
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      requestPassport('0xme')
      receiveProfile('0xme', mine(3, hat))
    })
    act(() => {
      profileChanged('0xme', 4)
      profileChanged('0xme', 3)
    })
    act(() => {
      receiveProfile('0xme', mine(3, hat))
      receiveProfile('0xme', mine(4, cap))
    })
    expect(result.current).toMatchObject({ version: 3, equippedWearables: [hat] })
  })

  it('recognises the revert when the edit was announced while nobody showed the profile', () => {
    receiveProfile('0xme', mine(3, hat))
    profileChanged('0xme', 4)
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => requestPassport('0xme'))
    act(() => {
      profileChanged('0xme', 3)
      receiveProfile('0xme', mine(3, hat))
      receiveProfile('0xme', mine(4, cap))
    })
    expect(result.current).toMatchObject({ version: 3, equippedWearables: [hat] })
  })

  it('recognises the revert when the edit was learned from a read, not an announcement', () => {
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      receiveProfile('0xme', mine(4, cap))
      requestPassport('0xme')
    })
    act(() => {
      profileChanged('0xme', 3)
      receiveProfile('0xme', mine(3, hat))
      receiveProfile('0xme', mine(4, cap))
    })
    expect(result.current).toMatchObject({ version: 3, equippedWearables: [hat] })
  })

  it('keeps your own entry, and its revert, through the idle sweep', () => {
    vi.useFakeTimers()
    try {
      const off = subscribeProfile('0xme', vi.fn())
      act(() => {
        receiveProfile('0xme', mine(4, cap))
        profileChanged('0xme', 4)
        profileChanged('0xme', 3)
        receiveProfile('0xme', mine(3, hat))
      })
      off()
      vi.advanceTimersByTime(200_000)
      seedProfiles([])
      receiveProfile('0xme', mine(4, cap))
      expect(peekProfile('0xme')).toMatchObject({ version: 3, equippedWearables: [hat] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the edit again once the engine announces it after a revert', () => {
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      receiveProfile('0xme', mine(3, hat))
      profileChanged('0xme', 4)
      profileChanged('0xme', 3)
      receiveProfile('0xme', mine(3, hat))
    })
    act(() => {
      profileChanged('0xme', 5)
      receiveProfile('0xme', mine(5, cap))
    })
    expect(result.current).toMatchObject({ version: 5, equippedWearables: [cap] })
  })

  it('stays reverted when an older edit lands after a newer one failed', () => {
    const scarf: Wearable = { urn: 'urn:test:scarf', name: 'Scarf', rarity: 'base', category: 'hat', equipped: true }
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      requestPassport('0xme')
      receiveProfile('0xme', mine(5, hat))
    })
    act(() => {
      profileChanged('0xme', 6)
      receiveProfile('0xme', mine(6, cap))
      profileChanged('0xme', 7)
      profileChanged('0xme', 5)
      receiveProfile('0xme', mine(5, hat))
      profileChanged('0xme', 6)
      receiveProfile('0xme', mine(6, cap))
    })
    act(() => receiveProfile('0xme', mine(7, scarf)))
    expect(result.current).toMatchObject({ version: 6, equippedWearables: [cap] })
  })

  it('drops reads from before the retry once the retry is announced', () => {
    const { result } = renderHook(() => useProfile('0xme'))
    act(() => {
      requestPassport('0xme')
      receiveProfile('0xme', mine(3, hat))
    })
    act(() => {
      profileChanged('0xme', 4)
      profileChanged('0xme', 3)
      profileChanged('0xme', 5)
    })
    act(() => {
      receiveProfile('0xme', mine(5, cap))
      receiveProfile('0xme', mine(3, hat))
      receiveProfile('0xme', mine(4, cap))
    })
    expect(result.current).toMatchObject({ version: 5, equippedWearables: [cap] })
  })

  it('takes a copy newer than the announced version when nothing was put back', () => {
    const { result } = renderHook(() => useProfile('0xabc'))
    act(() => {
      profileChanged('0xabc', 3)
      receiveProfile('0xabc', full({ version: 4, name: 'Alicia' }))
    })
    expect(result.current).toMatchObject({ version: 4, name: 'Alicia' })
  })

  it('does not take another player\'s late, lower announcement for a revert', () => {
    const { result } = renderHook(() => useProfile('0xabc'))
    act(() => {
      receiveProfile('0xabc', full({ version: 4 }))
      profileChanged('0xabc', 3)
      requestPassport('0xabc')
      receiveProfile('0xabc', full({ version: 4, badges: [{ id: 'b', name: 'Badge' }] }))
    })
    expect(result.current).toMatchObject({ version: 4, badges: [{ id: 'b', name: 'Badge' }] })
  })

  it('a later reader gets another player\'s copy after their late, lower announcement', () => {
    receiveProfile('0xabc', full({ version: 4 }))
    profileChanged('0xabc', 3)
    const { result } = renderHook(() => useProfile('0xabc'))
    act(() => receiveProfile('0xabc', full({ version: 4 })))
    expect(result.current).toMatchObject({ version: 4 })
  })
})
