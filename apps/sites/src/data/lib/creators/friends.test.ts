// @vitest-environment jsdom
import './test/setup'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generatePrivateKey } from 'viem/accounts'
import { createIdentityFromPrivateKey } from '../auth/identity'
import { clearIdentity, setIdentity } from '../auth/session'
import { fetchFriends } from './friends'

type Profile = { name: string; hasClaimedName?: boolean; face256?: string }

const wallet = (i: number) => `0x${i.toString(16).padStart(40, '0')}`

let address: string
/** What the node holds: the creator's friends, newest first, and the profiles of the wallets that have one. */
let friends: string[]
let profiles: Record<string, Profile>
let friendsStatus: number

const requests = vi.fn<(method: string, url: URL, init: RequestInit | undefined, ids?: string[]) => void>()
const callsTo = (path: string) => requests.mock.calls.filter(([, url]) => url.pathname === path)

/** The node's two reads, with its page limit: a limit over 100 is answered with 100. */
async function node(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), window.location.origin)
  if (url.pathname === '/v2/friends') {
    requests(init?.method ?? 'GET', url, init)
    if (friendsStatus !== 200) return Response.json({ error: 'offline' }, { status: friendsStatus })
    const limit = Math.min(Number(url.searchParams.get('limit')), 100)
    const offset = Number(url.searchParams.get('offset'))
    const results = friends.slice(offset, offset + limit).map(friend => ({ address: friend }))
    return Response.json({ data: { results, total: friends.length, page: 1, pages: 1, limit } })
  }
  if (url.pathname === '/shop-api/v1/profiles/faces') {
    const { ids } = JSON.parse(String(init?.body)) as { ids: string[] }
    requests(init?.method ?? 'GET', url, init, ids)
    return Response.json(
      ids.flatMap(id => {
        const profile = profiles[id]
        if (!profile) return []
        const { face256, ...avatar } = profile
        return [{ avatars: [{ ethAddress: id, ...avatar, avatar: { snapshots: { face256 } } }] }]
      })
    )
  }
  throw new Error(`Unexpected request: ${url}`)
}

beforeAll(async () => {
  const identity = await createIdentityFromPrivateKey(generatePrivateKey())
  setIdentity(identity)
  address = identity.signer
})

beforeEach(() => {
  friends = []
  profiles = {}
  friendsStatus = 200
  vi.stubGlobal('fetch', vi.fn(node))
})

afterEach(() => {
  vi.unstubAllGlobals()
  requests.mockReset()
})

afterAll(() => clearIdentity())

describe('fetchFriends', () => {
  it('reads every page of friends, signed, and sorts them by name', async () => {
    friends = Array.from({ length: 201 }, (_, i) => wallet(i + 1))
    profiles = Object.fromEntries(friends.map((friend, i) => [friend, { name: `Zed${String(i).padStart(3, '0')}` }]))
    profiles[wallet(201)] = { name: 'Amy', hasClaimedName: true, face256: 'bafyamy' }

    const read = await fetchFriends(address)

    expect(callsTo('/v2/friends').map(([, url]) => url.search)).toEqual([
      '?limit=100&offset=0',
      '?limit=100&offset=100',
      '?limit=100&offset=200'
    ])
    for (const [, , init] of callsTo('/v2/friends')) {
      const link = JSON.parse(new Headers(init?.headers).get('x-identity-auth-chain-0') ?? '{}') as { payload?: string }
      expect(link.payload?.toLowerCase()).toBe(address.toLowerCase())
    }
    expect(callsTo('/shop-api/v1/profiles/faces').map(([, , , ids]) => ids?.length)).toEqual([100, 100, 1])
    expect(read).toHaveLength(201)
    expect(read[0]).toEqual({
      address: wallet(201),
      name: 'Amy',
      hasClaimedName: true,
      avatarUrl: '/content/contents/bafyamy'
    })
    expect(read[1]).toEqual({ address: wallet(1), name: 'Zed000', hasClaimedName: false, avatarUrl: '' })
  })

  it('stops at the total when the last page is full', async () => {
    friends = Array.from({ length: 100 }, (_, i) => wallet(i + 1))
    await fetchFriends(address)
    expect(callsTo('/v2/friends')).toHaveLength(1)
  })

  it('leaves out a friend without a profile', async () => {
    friends = [wallet(1), wallet(2)]
    profiles = { [wallet(2)]: { name: 'Ana' } }
    expect((await fetchFriends(address)).map(friend => friend.address)).toEqual([wallet(2)])
  })

  it('reads no profiles for a creator without friends', async () => {
    await expect(fetchFriends(address)).resolves.toEqual([])
    expect(requests).toHaveBeenCalledTimes(1)
  })

  it('fails when the friends cannot be read', async () => {
    friendsStatus = 503
    await expect(fetchFriends(address)).rejects.toThrow()
  })

  it('refuses to read the friends of an account that is not signed in', async () => {
    await expect(fetchFriends('0x0000000000000000000000000000000000000000')).rejects.toThrow('Not signed in')
    expect(requests).not.toHaveBeenCalled()
  })
})
