import { describe, it, expect, vi, beforeEach } from 'vitest'
import { expectConsoleOutput } from '@explorer-core/test/console'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const http = vi.hoisted(() => ({
  catalystBase: vi.fn(async () => 'https://peer.test'),
  getJson: vi.fn(async (_url: string): Promise<unknown> => undefined)
}))
const player = vi.hoisted(() => ({ current: { userId: '0xme' } as { userId: string } | null }))
vi.mock('../../bridge-scene/src/http', () => http)
const look = vi.hoisted(() => ({ current: null as { emotes: string[] } | null }))
vi.mock('../../bridge-scene/src/domains/avatarDraft', () => ({ currentLook: () => look.current, editLook: () => {} }))
vi.mock('../../bridge-scene/src/domains/marketplace', () => ({ resolveShopUrls: async () => new Map() }))
vi.mock('../../bridge-scene/src/identity', () => ({ identity: { onChange: () => {}, onPlayer: () => {} } }))
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => player.current }))

vi.mock('~system/RestrictedActions', () => ({ triggerEmote: async () => ({}) }))

const { registerCatalog } = await import('../../bridge-scene/src/domains/catalog')
const { registerEmotes } = await import('../../bridge-scene/src/domains/emotes')

type Handler = (msg: PageToScene) => Promise<void>

function start(): { sent: SceneToPage[]; ask: (msg: PageToScene) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Handler>()
  const ctx = { send: (m: SceneToPage) => sent.push(m), on: (kind: string, h: Handler) => handlers.set(kind, h), push: () => {} } as unknown as Ctx
  registerCatalog(ctx)
  registerEmotes(ctx)
  return { sent, ask: async (msg) => handlers.get(msg.kind)?.(msg) }
}

const query = { kind: 'catalogQuery', catalog: 'wearables', page: 0, pageSize: 16, requestId: 3 } as const

beforeEach(() => {
  vi.clearAllMocks()
  http.catalystBase.mockImplementation(async () => 'https://peer.test')
  player.current = { userId: '0xme' }
  look.current = null
})

describe('bridge catalog page', () => {
  it('a failed catalyst request answers a failed page, not an empty one', async () => {
    http.getJson.mockRejectedValueOnce(new Error('503'))
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('a catalyst that cannot be reached answers a failed page', async () => {
    http.catalystBase.mockRejectedValueOnce(new Error('no realm'))
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('with no player yet the page is failed: the inventory was never read', async () => {
    player.current = null
    const { sent, ask } = start()
    await ask(query)
    expect(http.getJson).not.toHaveBeenCalled()
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: 3 }])
  })

  it('an empty category that loaded is an empty page that did not fail', async () => {
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { sent, ask } = start()
    await ask(query)
    expect(sent).toEqual([{ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: false, requestId: 3 }])
  })
})

describe('bridge emotes list', () => {
  const OWNED = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000001:0'

  it('a failed catalyst request answers the base emotes marked as failed, and the next one reads again', async () => {
    const down = new Error('503')
    expectConsoleOutput('error', [['[emotes] read failed', down]])
    http.getJson.mockRejectedValueOnce(down).mockResolvedValueOnce({ elements: [{ urn: OWNED, name: 'Bow' }], totalAmount: 1 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    await ask({ kind: 'getEmotes' })
    const answers = sent.flatMap((m) => (m.kind === 'emotes' ? [{ urns: m.emotes.map((e) => e.urn), failed: m.failed }] : []))
    const base = answers[0]!.urns
    expect(base).toHaveLength(10)
    expect(answers).toEqual([{ urns: base, failed: true }, { urns: [...base, OWNED], failed: undefined }])
  })

  it('a slot cleared while the owned emotes are read is empty in the answer', async () => {
    player.current = { userId: '0xslots' }
    const wheel = (first: string): { emotes: string[] } => ({ emotes: [first, 'dance', ...Array<string>(8).fill('')] })
    look.current = wheel('wave')
    let answer = (_page: unknown): void => {}
    http.getJson.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { sent, ask } = start()
    const asked = ask({ kind: 'getEmotes' })
    await vi.waitFor(() => expect(http.getJson).toHaveBeenCalledTimes(1))

    look.current = wheel('')
    answer({ elements: [], totalAmount: 0 })
    await asked
    const slots = sent.flatMap((m) => (m.kind === 'emotes' ? m.emotes.map((e) => e.slot) : []))
    expect(slots.filter((slot) => slot != null && slot >= 0)).toEqual([1])
  })

  it('with no player yet the base emotes are marked as failed: the owned ones were never read', async () => {
    player.current = null
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    expect(http.getJson).not.toHaveBeenCalled()
    expect(sent).toEqual([{ kind: 'emotes', emotes: expect.objectContaining({ length: 10 }), failed: true }])
  })

  it('a player who owns no emotes gets the base ones, not marked as failed', async () => {
    player.current = { userId: '0xnone' }
    http.getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { sent, ask } = start()
    await ask({ kind: 'getEmotes' })
    expect(sent).toEqual([{ kind: 'emotes', emotes: expect.objectContaining({ length: 10 }) }])
  })
})
