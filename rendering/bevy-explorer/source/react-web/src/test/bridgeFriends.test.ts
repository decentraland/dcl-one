import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

// The friends domain polls BevyApi.social and pushes a `friends` snapshot. These tests cover the
// blocked-by list: who has blocked the local user, read from the engine's blocking status.
const social = vi.hoisted(() => ({
  getSocialInitialized: vi.fn(async () => true),
  getOnlineFriends: vi.fn(async () => []),
  getReceivedFriendRequests: vi.fn(async () => []),
  getSentFriendRequests: vi.fn(async () => []),
  getBlockedUsers: vi.fn(async () => [] as unknown[]),
  getBlockingStatus: vi.fn(async () => ({ blockedUsers: [] as string[], blockedByUsers: [] as string[] })),
  getFriendshipEventStream: vi.fn(),
  getFriendConnectivityStream: vi.fn(),
  getBlockUpdateStream: vi.fn()
}))
const relays = vi.hoisted(() => new Map<string, () => void>())
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: { social } }))
vi.mock('../../bridge-scene/src/system-helpers', () => ({
  relay: (name: string, _open: unknown, onItem: () => void) => relays.set(name, onItem)
}))
const player = vi.hoisted(() => ({ userId: '0xme', isGuest: false }))
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => player }))
const http = vi.hoisted(() => ({
  serviceBase: vi.fn(async (_name: string) => 'https://social.example'),
  signed: vi.fn(async (_url: string): Promise<unknown> => undefined)
}))
vi.mock('../../bridge-scene/src/http', () => http)

const { registerFriends } = await import('../../bridge-scene/src/domains/friends')
const { identity } = await import('../../bridge-scene/src/identity')

const signIn = (userId: string): void => {
  player.userId = userId
  identity.observe(userId)
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function start(): { sent: SceneToPage[]; poll: () => Promise<void>; ask: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const pushed: Array<(dt: number) => void> = []
  const handlers = new Map<string, (msg: PageToScene) => unknown>()
  const ctx: Ctx = {
    send: (m) => sent.push(m),
    on: (kind, handler) => void handlers.set(kind, handler as (msg: PageToScene) => unknown),
    push: (s) => pushed.push(s)
  }
  registerFriends(ctx)
  return {
    sent,
    ask: async (msg) => {
      await handlers.get(msg.kind)?.(msg)
      await flush()
    },
    poll: async () => {
      pushed.forEach((s) => s(1))
      await flush()
    }
  }
}

const lastFriends = (sent: SceneToPage[]): Extract<SceneToPage, { kind: 'friends' }> | undefined =>
  sent.filter((m): m is Extract<SceneToPage, { kind: 'friends' }> => m.kind === 'friends').at(-1)

beforeEach(() => {
  vi.resetAllMocks()
  relays.clear()
  signIn('0xme')
})

describe('bridge friends: a blocked list that cannot be read', () => {
  const bob = { address: '0x1', name: 'Bob', profilePictureUrl: '', hasClaimedName: false }

  it('keeps the list it has and asks again on the next poll', async () => {
    social.getBlockedUsers.mockResolvedValueOnce([bob])
    const { sent, poll } = start()
    await poll()
    social.getBlockedUsers.mockRejectedValueOnce(new Error('social down'))
    relays.get('blockUpdates')?.()
    await poll()
    expect(lastFriends(sent)?.blocked).toEqual(['0x1'])
    await poll()
    expect(social.getBlockedUsers).toHaveBeenCalledTimes(3)
    expect(lastFriends(sent)?.blocked).toEqual([])
  })

  it("does not keep another account's lists", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    social.getBlockedUsers.mockResolvedValueOnce([bob])
    social.getBlockingStatus.mockResolvedValueOnce({ blockedUsers: ['0x1'], blockedByUsers: ['0x2'] })
    const { sent, poll } = start()
    await poll()
    expect(lastFriends(sent)).toMatchObject({ blocked: ['0x1'], blockedBy: ['0x2'] })
    signIn('0xother')
    social.getBlockedUsers.mockRejectedValueOnce(new Error('social down'))
    social.getBlockingStatus.mockRejectedValueOnce(new Error('social down'))
    await poll()
    expect(lastFriends(sent)).toMatchObject({ blocked: [], blockedUsers: [], blockedBy: [] })
  })

  it.each(['getSocialInitialized', 'getOnlineFriends', 'getBlockedUsers', 'getBlockingStatus'] as const)(
    'sends nothing of a poll whose account changed during %s, and reads the lists of the next one',
    async (read) => {
      const { sent, poll } = start()
      social.getBlockedUsers.mockResolvedValueOnce([bob])
      let answer = (): void => {}
      const reply = await social[read]()
      social[read].mockClear()
      social[read].mockImplementationOnce(() => new Promise<never>((resolve) => (answer = () => resolve(reply as never))))
      await poll()
      expect(social[read]).toHaveBeenCalledTimes(1)
      signIn('0xother')
      answer()
      await flush()
      expect(sent.filter((m) => m.kind === 'friends' && m.available)).toEqual([])
      social.getBlockedUsers.mockReset()
      social.getBlockedUsers.mockResolvedValue([])
      await poll()
      expect(lastFriends(sent)).toMatchObject({ available: true, blocked: [] })
      expect(social.getBlockedUsers).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    ['another account signs in', () => signIn('0xother')],
    ['the account signs out and in again', () => identity.logout()]
  ])('clears the page when %s, and polls without waiting for a read of before', async (_name, change) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sent, poll } = start()
    social.getBlockedUsers.mockResolvedValueOnce([bob])
    social.getBlockingStatus.mockResolvedValueOnce({ blockedUsers: ['0x1'], blockedByUsers: ['0x2'] })
    await poll()
    expect(lastFriends(sent)).toMatchObject({ available: true, blocked: ['0x1'], blockedBy: ['0x2'] })

    let answerOld = (): void => {}
    social.getBlockedUsers.mockImplementationOnce(() => new Promise((resolve) => (answerOld = () => resolve([bob]))))
    relays.get('blockUpdates')?.()
    await poll()
    change()
    expect(lastFriends(sent)).toMatchObject({ available: false, sessionEnded: true, blocked: [], blockedUsers: [], blockedBy: [] })

    // the first read of the new session fails: it shows nothing of the old one
    social.getBlockedUsers.mockRejectedValueOnce(new Error('social down'))
    social.getBlockingStatus.mockRejectedValueOnce(new Error('social down'))
    await poll()
    expect(lastFriends(sent)).toMatchObject({ available: true, blocked: [], blockedUsers: [], blockedBy: [] })

    // the old read answers while the new session has one out: it changes nothing, and starts no second poll
    let answerNew = (): void => {}
    social.getBlockedUsers.mockImplementationOnce(() => new Promise((resolve) => (answerNew = () => resolve([]))))
    await poll()
    social.getSocialInitialized.mockClear()
    answerOld()
    await flush()
    await poll()
    expect(social.getSocialInitialized).not.toHaveBeenCalled()
    expect(lastFriends(sent)?.blocked).toEqual([])
    answerNew()
    await flush()
    await poll()
    expect(social.getSocialInitialized).toHaveBeenCalledTimes(1)
  })

  it('tells the page that the session ended also when its last lists were empty ones of a reconnect', async () => {
    const { sent, poll } = start()
    social.getBlockedUsers.mockResolvedValue([bob])
    await poll()
    social.getSocialInitialized.mockResolvedValue(false)
    await poll()
    expect(lastFriends(sent)).toMatchObject({ available: false, blocked: [] })
    expect(lastFriends(sent)?.sessionEnded).toBeUndefined()
    signIn('0xother')
    expect(lastFriends(sent)).toMatchObject({ available: false, sessionEnded: true, blocked: [] })
    const count = sent.length
    await poll()
    expect(sent).toHaveLength(count)
  })

  it('says nobody came online when the account changes', async () => {
    const friend = (status: string): unknown => ({ address: '0xf', name: 'F', profilePictureUrl: '', status, hasClaimedName: false })
    const { sent, poll } = start()
    social.getOnlineFriends.mockResolvedValue([friend('offline')] as never)
    for (let i = 0; i < 8; i++) await poll()
    signIn('0xother')
    social.getOnlineFriends.mockResolvedValue([friend('online')] as never)
    await poll()
    expect(sent.filter((m) => m.kind === 'friendOnline')).toEqual([])
  })

  it('reads the lists again for the same account after a sign-out during the read', async () => {
    const { sent, poll } = start()
    let answer = (): void => {}
    social.getBlockedUsers.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve([]))))
    await poll()
    identity.logout()
    answer()
    social.getBlockedUsers.mockResolvedValueOnce([bob])
    await poll()
    await poll()
    expect(lastFriends(sent)?.blocked).toEqual(['0x1'])
  })

  it('waits longer after each failure, up to 30 s, and starts over after a success or another account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { poll } = start()
    let second = 0
    let failing = true
    let reads: number[] = []
    const pollUntil = async (end: number): Promise<number[]> => {
      reads = []
      while (second < end) {
        second++
        await poll()
      }
      return reads
    }
    social.getBlockingStatus.mockImplementation(async () => {
      if (failing) throw new Error('social down')
      return { blockedUsers: [], blockedByUsers: [] }
    })
    social.getBlockedUsers.mockImplementation(async () => {
      reads.push(second)
      if (failing) throw new Error('social down')
      return []
    })
    expect(await pollUntil(100)).toEqual([1, 2, 4, 8, 16, 32, 62, 92])
    expect(social.getBlockingStatus).toHaveBeenCalledTimes(8)

    // a change is read at once, and its failure keeps the long wait
    relays.get('blockUpdates')?.()
    expect(await pollUntil(130)).toEqual([101])
    failing = false
    expect(await pollUntil(200)).toEqual([131])

    failing = true
    relays.get('blockUpdates')?.()
    expect(await pollUntil(205)).toEqual([201, 202, 204])
    signIn('0xother')
    expect(await pollUntil(210)).toEqual([206, 207, 209])
  })

  it('reads a block made while a read that then fails is out on the next poll', async () => {
    const { sent, poll } = start()
    social.getBlockedUsers.mockRejectedValue(new Error('social down'))
    for (let i = 0; i < 3; i++) await poll()
    let fail = (_e: Error): void => {}
    social.getBlockedUsers.mockImplementationOnce(async () => await new Promise((_resolve, reject) => (fail = reject)))
    await poll()
    relays.get('blockUpdates')?.()
    fail(new Error('social down'))
    await flush()

    social.getBlockedUsers.mockResolvedValue([{ address: '0xnew', name: 'New', hasClaimedName: false }])
    await poll()
    expect(lastFriends(sent)?.blocked).toEqual(['0xnew'])
  })
})

describe('bridge friends: blocked-by', () => {
  it('sends who blocked the local user, lowercased', async () => {
    social.getBlockingStatus.mockResolvedValueOnce({ blockedUsers: [], blockedByUsers: ['0xABC'] })
    const { sent, poll } = start()
    await poll()
    expect(lastFriends(sent)?.blockedBy).toEqual(['0xabc'])
  })

  it('refreshes it when the block update stream fires', async () => {
    const { sent, poll } = start()
    await poll()
    expect(lastFriends(sent)?.blockedBy).toEqual([])
    social.getBlockingStatus.mockResolvedValueOnce({ blockedUsers: [], blockedByUsers: ['0xdef'] })
    relays.get('blockUpdates')?.()
    await poll()
    expect(lastFriends(sent)?.blockedBy).toEqual(['0xdef'])
  })

  it('keeps the blocked list when the blocking status fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    social.getBlockedUsers.mockResolvedValueOnce([{ address: '0x1', name: 'Bob', profilePictureUrl: '', hasClaimedName: false }])
    social.getBlockingStatus.mockRejectedValueOnce(new Error('social down'))
    const { sent, poll } = start()
    await poll()
    expect(lastFriends(sent)?.blocked).toEqual(['0x1'])
    expect(lastFriends(sent)?.blockedBy).toEqual([])
    // The next poll retries the blocking status alone; the blocked list isn't fetched again.
    social.getBlockingStatus.mockResolvedValueOnce({ blockedUsers: [], blockedByUsers: ['0x2'] })
    await poll()
    expect(lastFriends(sent)?.blockedBy).toEqual(['0x2'])
    expect(social.getBlockedUsers).toHaveBeenCalledTimes(1)
  })
})

describe('bridge friends: friend count', () => {
  const ADDRESS = '0xAbC0000000000000000000000000000000000001'
  const counts = (sent: SceneToPage[]): SceneToPage[] => sent.filter((m) => m.kind === 'friendCount')

  it("asks the social service's friend-count route for the player and sends the total", async () => {
    http.signed.mockResolvedValueOnce({ total: 34 })
    const { sent, ask } = start()
    await ask({ kind: 'getFriendCount', address: ADDRESS })
    expect(http.serviceBase).toHaveBeenCalledWith('socialApi')
    expect(http.signed).toHaveBeenCalledWith(`https://social.example/v1/users/${ADDRESS}/friend-count`)
    expect(counts(sent)).toEqual([{ kind: 'friendCount', address: ADDRESS, total: 34 }])
  })

  it('sends a count of zero', async () => {
    http.signed.mockResolvedValueOnce({ total: 0 })
    const { sent, ask } = start()
    await ask({ kind: 'getFriendCount', address: ADDRESS })
    expect(counts(sent)).toEqual([{ kind: 'friendCount', address: ADDRESS, total: 0 }])
  })

  it('escapes the address in the path', async () => {
    http.signed.mockResolvedValueOnce({ total: 1 })
    const { ask } = start()
    await ask({ kind: 'getFriendCount', address: '0x1/../../v2/friends?x=' })
    expect(http.signed).toHaveBeenCalledWith('https://social.example/v1/users/0x1%2F..%2F..%2Fv2%2Ffriends%3Fx%3D/friend-count')
  })

  it.each([
    ['a service without the route', async () => Promise.reject(new Error('HTTP 404: Not found'))],
    ['an empty answer', async () => undefined],
    ['an answer without a total', async () => ({})],
    ['a total that is not a number', async () => ({ total: '34' })],
    ['a negative total', async () => ({ total: -1 })],
    ['a total that is not whole', async () => ({ total: 1.5 })]
  ])('sends nothing for %s', async (_name, answer) => {
    http.signed.mockImplementationOnce(answer)
    const { sent, ask } = start()
    await ask({ kind: 'getFriendCount', address: ADDRESS })
    expect(counts(sent)).toEqual([])
  })

  it('sends nothing when the engine reports no social service', async () => {
    http.serviceBase.mockRejectedValueOnce(new Error("the engine reports no 'socialApi' service"))
    const { sent, ask } = start()
    await ask({ kind: 'getFriendCount', address: ADDRESS })
    expect(http.signed).not.toHaveBeenCalled()
    expect(counts(sent)).toEqual([])
  })
})
