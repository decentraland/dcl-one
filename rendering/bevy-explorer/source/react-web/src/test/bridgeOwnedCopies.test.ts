import { describe, it, expect, vi } from 'vitest'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'
import type { Ctx } from '../../bridge-scene/src/bridge'
import { acquired, ownedCopies } from '../../bridge-scene/src/domains/urns'

const ITEM = 'urn:decentraland:matic:collections-v2:0xa42e166edac870aa5351b098ae6458d39ca0fca6:3'

// A collections-v2 token id: the item id in the top 40 bits, the issue number in the low 216.
const tokenOf = (itemId: bigint, issued: bigint): string => ((itemId << 216n) | issued).toString()

const asked: string[] = []
vi.mock('../../bridge-scene/src/http', () => ({
  serviceBase: async () => 'https://market.test',
  getJson: async (url: string) => {
    asked.push(url)
    if (url.includes('fails')) throw new Error('down')
    return { data: [{ urn: decodeURIComponent(/urn=([^&]+)/.exec(url)![1]!), creator: '0xABCDEF0123456789abcdef0123456789ABCDEF01' }] }
  }
}))

describe('ownedCopies', () => {
  it('reads the amount and the lowest issue number of a Polygon collectible', () => {
    expect(ownedCopies({ urn: ITEM, amount: 3, individualData: [{ tokenId: tokenOf(3n, 80n) }, { tokenId: tokenOf(3n, 35n) }, { tokenId: 'x' }] })).toEqual({ amount: 3, minted: 35 })
  })

  it('gives no issue number for an Ethereum or base item, and drops an unreadable amount', () => {
    expect(ownedCopies({ urn: 'urn:decentraland:ethereum:collections-v1:mf:hat', amount: 2, individualData: [{ tokenId: '7' }] })).toEqual({ amount: 2 })
    expect(ownedCopies({ urn: 'urn:decentraland:off-chain:base-avatars:hat', amount: 'many' })).toEqual({})
  })
})

describe('acquired', () => {
  it('reads when the oldest and the newest copy came, from each copy\'s transferredAt in seconds', () => {
    expect(acquired({ individualData: [{ transferredAt: '1700000500' }, { transferredAt: 1700000000 }, { transferredAt: '1700000200' }] })).toEqual({ firstAcquiredAt: 1700000000, lastAcquiredAt: 1700000500 })
  })

  it('says nothing for copies with no date, a zero, a negative or an unreadable one', () => {
    expect(acquired({ individualData: [{}, { transferredAt: '0' }, { transferredAt: -5 }, { transferredAt: 'soon' }] })).toEqual({})
    expect(acquired({})).toEqual({})
  })
})

describe('the item creator request', () => {
  const connect = async (): Promise<{ ask: (urn: string) => void; sent: SceneToPage[] }> => {
    const { registerItemCreators } = await import('../../bridge-scene/src/domains/marketplace')
    const sent: SceneToPage[] = []
    let handler: ((msg: Extract<PageToScene, { kind: 'getItemCreator' }>) => void) | undefined
    const ctx = { send: (msg: SceneToPage) => sent.push(msg), on: (_kind: string, fn: typeof handler) => (handler = fn) } as unknown as Ctx
    registerItemCreators(ctx)
    return { ask: (urn) => handler!({ kind: 'getItemCreator', urn }), sent }
  }

  it("answers a collectible's creator in lowercase, and asks the catalogue once", async () => {
    const { ask, sent } = await connect()
    ask(ITEM)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    ask(ITEM)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toEqual({ kind: 'itemCreator', urn: ITEM, creator: '0xabcdef0123456789abcdef0123456789abcdef01' })
    expect(asked.filter((url) => url.includes(encodeURIComponent(ITEM)))).toHaveLength(1)
  })

  it('answers no creator for a base item without asking', async () => {
    const { ask, sent } = await connect()
    const before = asked.length
    ask('urn:decentraland:off-chain:base-avatars:hat')
    await vi.waitFor(() => expect(sent).toEqual([{ kind: 'itemCreator', urn: 'urn:decentraland:off-chain:base-avatars:hat', creator: null }]))
    expect(asked).toHaveLength(before)
  })
})
