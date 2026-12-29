import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { SelfPreviewOptions } from '@explorer-core/engine/generated'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const getJson = vi.fn<(url: string) => Promise<unknown>>()
vi.mock('../../bridge-scene/src/http', () => ({
  catalystBase: async () => 'https://catalyst.example',
  getJson: (url: string) => getJson(url)
}))
const api = vi.hoisted(() => ({ BevyApi: {} as { getSelfPreview?: () => Promise<SelfPreviewOptions> } }))
vi.mock('../../bridge-scene/src/bevy-api', () => api)
vi.mock('../../bridge-scene/src/domains/marketplace', () => ({ resolveShopUrls: async () => new Map() }))
const look = vi.hoisted(() => ({ current: null as { emotes: string[] } | null }))
vi.mock('../../bridge-scene/src/domains/avatarDraft', () => ({ currentLook: () => look.current, editLook: () => {} }))
vi.mock('../../bridge-scene/src/identity', () => ({ identity: { onChange: () => {}, onPlayer: () => {} } }))
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => ({ userId: '0xme', emotes: [] }) }))
vi.mock('~system/RestrictedActions', () => ({ triggerEmote: async () => {} }))

afterEach(() => {
  vi.restoreAllMocks()
  look.current = null
})

const NONE: SelfPreviewOptions = { active: false, builderCollections: [], wearables: null, emotes: null, skipped: [], builderTrusted: false }
const def = (id: string, name: string, category: string) => ({ id, name, rarity: 'epic', data: { category } })
const page = { page: 0, pageSize: 2 }

// Each test loads the domains afresh for the session memo; transforming them once here keeps that
// cost out of the first test's budget.
await Promise.all([
  import('../../bridge-scene/src/domains/wearables'),
  import('../../bridge-scene/src/domains/emotes'),
  import('../../bridge-scene/src/domains/selfPreview')
])

async function load(options: SelfPreviewOptions | undefined) {
  vi.resetModules()
  if (options == null) delete api.BevyApi.getSelfPreview
  else api.BevyApi.getSelfPreview = async () => options
  return {
    wearables: await import('../../bridge-scene/src/domains/wearables'),
    emotes: await import('../../bridge-scene/src/domains/emotes'),
    selfPreview: await import('../../bridge-scene/src/domains/selfPreview')
  }
}

function ctxFor(register: (ctx: Ctx) => void): { sent: SceneToPage[]; ask: (kind: PageToScene['kind']) => Promise<void> } {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Array<(message: PageToScene) => unknown>>()
  register({
    send: (message) => { sent.push(message) },
    on: (kind, handler) => { handlers.set(kind, [...(handlers.get(kind) ?? []), handler as (message: PageToScene) => unknown]) },
    push: () => {}
  })
  return {
    sent,
    ask: async (kind) => { await Promise.all((handlers.get(kind) ?? []).map(async (h) => await h({ kind } as PageToScene))) }
  }
}

describe('self-preview wearables', () => {
  beforeEach(() => {
    getJson.mockReset()
  })

  it('lists only the launch urns, in launch order, filtered and paged here', async () => {
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:c', 'urn:a', 'urn:b'] })
    getJson.mockResolvedValueOnce({ wearables: [def('urn:a', 'Red Hat', 'hat'), def('urn:b', 'Blue Hat', 'hat'), def('urn:c', 'Shirt', 'upper_body')] })
    const first = await wearables.fetchWearablesPage('0xme', page)
    expect(getJson).toHaveBeenCalledTimes(1)
    expect(getJson.mock.calls[0][0]).toContain('/lambdas/collections/wearables?wearableId=urn%3Ac&wearableId=urn%3Aa&wearableId=urn%3Ab')
    expect(first.items.map((w) => w.urn)).toEqual(['urn:c', 'urn:a'])
    expect([first.total, first.failed]).toEqual([3, false])

    const second = await wearables.fetchWearablesPage('0xme', { ...page, page: 1 })
    expect(second.items.map((w) => w.urn)).toEqual(['urn:b'])

    const hats = await wearables.fetchWearablesPage('0xme', { ...page, category: 'hat', search: 'blue' })
    expect(hats.items.map((w) => w.name)).toEqual(['Blue Hat'])
    expect(hats.total).toBe(1)
    // the definitions are cached: no owned catalog read, no second lookup
    expect(getJson).toHaveBeenCalledTimes(1)
  })

  it('lists an item the catalyst spells with capitals', async () => {
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:base-avatars:thunder_earring'] })
    getJson.mockResolvedValueOnce({ wearables: [def('urn:base-avatars:Thunder_earring', 'Thunder', 'earring')] })
    const result = await wearables.fetchWearablesPage('0xme', page)
    expect(result.items.map((w) => w.urn)).toEqual(['urn:base-avatars:thunder_earring'])
  })

  it('encodes each urn in the lookup query', async () => {
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:a&wearableId=urn:b#x'] })
    getJson.mockResolvedValueOnce({ wearables: [] })
    await wearables.fetchWearablesPage('0xme', page)
    expect(getJson.mock.calls[0][0]).toMatch(/\?wearableId=urn%3Aa%26wearableId%3Durn%3Ab%23x$/)
  })

  it('leaves out base items when only collectibles are asked for', async () => {
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:a', 'urn:b'] })
    getJson.mockResolvedValueOnce({ wearables: [def('urn:a', 'Red Hat', 'hat'), { ...def('urn:b', 'Cap', 'hat'), rarity: undefined }] })
    const result = await wearables.fetchWearablesPage('0xme', { ...page, collectiblesOnly: true })
    expect(result.items.map((w) => w.urn)).toEqual(['urn:a'])
  })

  it('keeps an owned-only read on the owned and base catalogs', async () => {
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:a'] })
    getJson.mockResolvedValue({ elements: [], totalAmount: 0 })
    await wearables.fetchWearablesPage('0xme', { ...page, ownedOnly: true, collectionTypes: ['base-wearable'] })
    await wearables.fetchWearablesPage('0xme', { ...page, category: 'hat', ownedOnly: true, collectionTypes: ['on-chain', 'third-party'], includeEntities: false })
    const urls = getJson.mock.calls.map(([url]) => url)
    expect(urls).toHaveLength(2)
    expect(urls.every((url) => url.includes('/explorer/0xme/wearables?'))).toBe(true)
  })

  it('says the page failed when no urn could be looked up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:a'] })
    getJson.mockRejectedValueOnce(new Error('lambdas down'))
    const result = await wearables.fetchWearablesPage('0xme', page)
    expect(result).toEqual({ items: [], total: 0, failed: true })
  })

  it('says the page failed when only some urns could be looked up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wearables } = await load({ ...NONE, active: true, wearables: ['urn:a', 'urn:b'] })
    getJson.mockResolvedValueOnce({ wearables: [def('urn:a', 'Red Hat', 'hat')] })
    await wearables.resolveWearables(['urn:a'])
    getJson.mockRejectedValueOnce(new Error('lambdas down'))
    expect((await wearables.fetchWearablesPage('0xme', page)).failed).toBe(true)
    getJson.mockResolvedValueOnce({ wearables: [def('urn:b', 'Blue Hat', 'hat')] })
    expect(await wearables.fetchWearablesPage('0xme', page)).toMatchObject({ total: 2, failed: false })
  })

  it('lists no owned item for a list whose values were all invalid', async () => {
    const { wearables, emotes } = await load({ ...NONE, active: true, wearables: [], emotes: [], skipped: ['x'] })
    expect(await wearables.fetchWearablesPage('0xme', page)).toEqual({ items: [], total: 0, failed: false })
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    await ask('getEmotes')
    expect(sent.flatMap((m) => (m.kind === 'emotes' ? m.emotes : [])).every((e) => e.rarity === 'base')).toBe(true)
    expect(getJson).not.toHaveBeenCalled()
  })

  it('keeps the owned items of a list the launch did not name, whatever was skipped elsewhere', async () => {
    const { emotes } = await load({ ...NONE, active: true, wearables: ['urn:a'], skipped: ['not-a-uuid'] })
    getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    await ctxFor(emotes.registerEmotes).ask('getEmotes')
    expect(getJson.mock.calls[0][0]).toContain('/explorer/0xme/emotes?')
  })

  it('keeps the owned wearables in a session that names emotes alone', async () => {
    const { wearables } = await load({ ...NONE, active: true, emotes: ['urn:emote:x'] })
    getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    await wearables.fetchWearablesPage('0xme', page)
    expect(getJson.mock.calls[0][0]).toContain('/explorer/0xme/wearables?')
  })

  it('reads no catalog while the engine cannot say whether this is a preview', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wearables, emotes } = await load(NONE)
    api.BevyApi.getSelfPreview = async () => { throw new Error('engine busy') }
    await expect(wearables.fetchWearablesPage('0xme', page)).rejects.toThrow('engine busy')
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    // the base emotes show, and the rejection lets the page ask again
    await expect(ask('getEmotes')).rejects.toThrow('engine busy')
    const message = sent.find((m) => m.kind === 'emotes')
    expect(message?.kind === 'emotes' && message.emotes.length > 0 && message.emotes.every((e) => e.rarity === 'base')).toBe(true)
    expect(getJson).not.toHaveBeenCalled()
  })

  it('reads the owned catalog outside a self-preview session', async () => {
    for (const options of [NONE, undefined]) {
      getJson.mockReset()
      const { wearables } = await load(options)
      getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
      await wearables.fetchWearablesPage('0xme', page)
      expect(getJson.mock.calls[0][0]).toContain('/explorer/0xme/wearables?')
    }
  })
})

describe('self-preview emotes', () => {
  beforeEach(() => {
    getJson.mockReset()
  })

  it('lists the base emotes and the launch urns, with no owned catalog read', async () => {
    const { emotes } = await load({ ...NONE, active: true, emotes: ['urn:emote:x', 'urn:decentraland:off-chain:base-emotes:wave'] })
    getJson.mockResolvedValueOnce({ emotes: [{ id: 'urn:emote:x', name: 'Dance', rarity: 'rare' }] })
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    await ask('getEmotes')
    // one lookup, without the base emote the list already holds
    expect(getJson).toHaveBeenCalledTimes(1)
    expect(getJson.mock.calls[0][0]).toMatch(/\/lambdas\/collections\/emotes\?emoteId=urn%3Aemote%3Ax$/)
    const message = sent.find((m) => m.kind === 'emotes')
    expect(message?.kind === 'emotes' && message.emotes.at(-1)).toMatchObject({ urn: 'urn:emote:x', name: 'Dance', rarity: 'rare' })
    expect(message?.kind === 'emotes' && message.emotes.slice(0, -1).every((e) => e.rarity === 'base')).toBe(true)
  })

  it("keeps the player's own emote in its slot", async () => {
    look.current = { emotes: ['urn:emote:owned'] }
    const { emotes } = await load({ ...NONE, active: true, emotes: ['urn:emote:x'] })
    getJson.mockResolvedValueOnce({ emotes: [{ id: 'urn:emote:x', name: 'Dance', rarity: 'rare' }, { id: 'urn:emote:owned', name: 'Mine', rarity: 'epic' }] })
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    await ask('getEmotes')
    const message = sent.find((m) => m.kind === 'emotes')
    expect(message?.kind === 'emotes' && message.emotes.find((e) => e.urn === 'urn:emote:owned')).toMatchObject({ name: 'Mine', slot: 0 })
  })

  it('fails the request when an emote could not be looked up, and lists it on the next one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { emotes } = await load({ ...NONE, active: true, emotes: ['urn:emote:x'] })
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    getJson.mockRejectedValueOnce(new Error('lambdas down'))
    await expect(ask('getEmotes')).rejects.toThrow('no answer for 1 preview emotes')
    // a resend that only logs the throw still tells the page the list is short
    expect(sent.at(-1)).toMatchObject({ kind: 'emotes', failed: true })
    getJson.mockResolvedValueOnce({ emotes: [{ id: 'urn:emote:x', name: 'Dance', rarity: 'rare' }] })
    await ask('getEmotes')
    const message = sent.at(-1)
    expect(message?.kind === 'emotes' && message.emotes.at(-1)?.urn).toBe('urn:emote:x')
    expect(message?.kind === 'emotes' && message.failed).toBeFalsy()
  })

  it('reads the owned catalog outside a self-preview session', async () => {
    const { emotes } = await load(NONE)
    getJson.mockResolvedValueOnce({ elements: [], totalAmount: 0 })
    const { ask } = ctxFor(emotes.registerEmotes)
    await ask('getEmotes')
    expect(getJson.mock.calls[0][0]).toContain('/explorer/0xme/emotes?')
  })
})

describe('self-preview session message', () => {
  it('tells the page on hello and on request whether the session is active', async () => {
    const { selfPreview } = await load({ ...NONE, active: true, emotes: ['urn:emote:x'] })
    const { sent, ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    await ask('getSelfPreview')
    expect(sent).toEqual([
      { kind: 'selfPreview', active: true, failures: [] },
      { kind: 'selfPreview', active: true, failures: [] }
    ])
  })

  it("forwards the engine's word when every launch value was invalid", async () => {
    const { selfPreview } = await load({ ...NONE, active: true, skipped: ['x', 'urn:decentraland:nowhere'] })
    const { sent, ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    expect(sent).toEqual([{ kind: 'selfPreview', active: true, failures: [] }])
  })

  it('asks again after a failed read instead of keeping the session inactive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { selfPreview } = await load(NONE)
    let calls = 0
    api.BevyApi.getSelfPreview = async () => {
      calls += 1
      if (calls === 1) throw new Error('engine busy')
      return { ...NONE, active: true }
    }
    const { sent, ask } = ctxFor(selfPreview.registerSelfPreview)
    await expect(ask('getSelfPreview')).rejects.toThrow('engine busy')
    expect(sent).toEqual([])
    await ask('getSelfPreview')
    expect(sent).toEqual([{ kind: 'selfPreview', active: true, failures: [] }])
    expect(calls).toBe(2)
  })

  it('is inactive on an engine without the call', async () => {
    const { selfPreview } = await load(undefined)
    const { sent, ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    expect(sent).toEqual([{ kind: 'selfPreview', active: false, failures: [] }])
  })
})
