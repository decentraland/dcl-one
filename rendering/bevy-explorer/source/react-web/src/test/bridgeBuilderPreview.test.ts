import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PreviewCollection, PreviewCollectionResult, SelfPreviewEvent, SelfPreviewOptions } from '@explorer-core/engine/generated'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const http = vi.hoisted(() => {
  class HttpError extends Error {
    constructor(
      readonly status: number,
      readonly body: string,
      statusText?: string
    ) {
      super(`HTTP ${status}: ${statusText ?? body}`)
    }
  }
  return {
    HttpError,
    getJson: vi.fn<(url: string) => Promise<unknown>>(),
    signedBody: vi.fn<(url: string) => Promise<unknown>>()
  }
})
const host = vi.hoisted(() => ({ builder: 'https://builder.example' }))
vi.mock('../../bridge-scene/src/http', () => ({
  HttpError: http.HttpError,
  catalystBase: async () => 'https://catalyst.example',
  serviceBase: async (name: string) => {
    if (name !== 'builderApi') throw new Error(name)
    return host.builder
  },
  getJson: (url: string) => http.getJson(url),
  signedBody: (url: string) => http.signedBody(url)
}))
type Api = {
  getSelfPreview?: () => Promise<SelfPreviewOptions>
  setPreviewCollection?: (collection: PreviewCollection) => Promise<PreviewCollectionResult>
  getPreviewThumbnail?: (itemId: string) => Promise<string | null | undefined>
  getSelfPreviewEventStream?: () => Promise<AsyncIterable<SelfPreviewEvent>>
}
const api = vi.hoisted(() => ({ BevyApi: {} as Api }))
vi.mock('../../bridge-scene/src/bevy-api', () => api)
const streams = vi.hoisted(() => ({ open: null as null | (() => Promise<AsyncIterable<unknown>>), onItem: null as null | ((item: unknown) => Promise<void>) }))
const clock = vi.hoisted(() => ({ waits: [] as Array<() => void>, deadlines: [] as Array<() => void> }))
vi.mock('../../bridge-scene/src/system-helpers', () => ({
  relay: (_name: string, open: () => Promise<AsyncIterable<unknown>>, onItem: (item: unknown) => Promise<void>) => {
    streams.open = open
    streams.onItem = onItem
  },
  // a wait ends only when a test ends it; a listing's deadline, and a retry, are far longer than the
  // picture wait
  waitMs: async (ms: number) => await new Promise<void>((resolve) => (ms >= 10_000 ? clock.deadlines : clock.waits).push(resolve))
}))
vi.mock('../../bridge-scene/src/domains/marketplace', () => ({ resolveShopUrls: async () => new Map() }))
vi.mock('../../bridge-scene/src/domains/avatarDraft', () => ({ currentLook: () => null, editLook: () => {} }))
const account = vi.hoisted(() => ({ listeners: [] as Array<() => void>, arrivals: [] as Array<() => void>, player: '0xme' as string | null }))
vi.mock('../../bridge-scene/src/identity', () => ({
  identity: {
    onChange: (listener: () => void) => {
      account.listeners.push(listener)
    },
    onPlayer: (listener: () => void) => {
      account.arrivals.push(listener)
    }
  }
}))
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({
  getPlayer: () => (account.player == null ? null : { userId: account.player, emotes: [] })
}))
vi.mock('~system/RestrictedActions', () => ({ triggerEmote: async () => {} }))

const NONE: SelfPreviewOptions = { active: false, builderCollections: [], wearables: null, emotes: null, skipped: [], builderTrusted: true }
const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'
const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ITEM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ITEM_E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BUILDER = 'https://builder.example'
const PICTURE = 'data:image/png;base64,iVBORw0KGgo='
const on = (...builderCollections: string[]) => ({ builderCollections, builderTrusted: true })

const wearable = (id: string, name: string, category = 'hat', extra: Record<string, string> = {}) => ({
  id,
  name,
  type: 'wearable',
  rarity: null,
  thumbnail: 'thumbnail.png',
  contents: { 'model.glb': 'bafymodel', 'thumbnail.png': 'bafythumb', ...extra },
  data: { category, representations: [{ bodyShapes: ['urn:decentraland:off-chain:base-avatars:BaseMale'], mainFile: 'model.glb', contents: ['model.glb'] }] }
})
const emote = (id: string) => ({
  id,
  name: 'Wave Draft',
  type: 'emote',
  rarity: 'rare',
  thumbnail: 'thumbnail.png',
  contents: { 'male/anim.glb': 'bafyanim', 'thumbnail.png': 'bafythumb', 'sound.ogg': 'bafysound' },
  data: { category: 'dance', loop: true, tags: ['x'], representations: [{ bodyShapes: ['urn:b'], mainFile: 'male/anim.glb', contents: ['male/anim.glb'] }] }
})

type Reply = unknown | InstanceType<typeof http.HttpError>
function builderAnswers(answers: Record<string, Reply | Reply[]>): void {
  http.signedBody.mockImplementation(async (url: string) => {
    const path = url.replace(host.builder, '')
    const entry = answers[path]
    const answer = Array.isArray(entry) ? entry.shift() : entry
    if (answer instanceof http.HttpError) throw answer
    if (answer === undefined) throw new http.HttpError(500, '')
    return answer
  })
}
const listing = (...items: unknown[]) => ({ ok: true, data: items })
const err = (status: number) => new http.HttpError(status, 'secret body')

const registered: PreviewCollection[] = []
const answers = { byCollection: new Map<string, PreviewCollectionResult>() }

await Promise.all([
  import('../../bridge-scene/src/domains/builderPreview'),
  import('../../bridge-scene/src/domains/wearables'),
  import('../../bridge-scene/src/domains/emotes')
])

async function load(options: SelfPreviewOptions) {
  vi.resetModules()
  account.listeners.length = 0
  account.arrivals.length = 0
  // as the engine answers: any launch list makes the session active
  const active = options.builderCollections.length > 0 || options.wearables != null || options.emotes != null
  api.BevyApi.getSelfPreview = async () => ({ ...options, active })
  api.BevyApi.setPreviewCollection = async (collection) => {
    registered.push(collection)
    // as the engine answers: every item kept, by the urn it registered
    const urns = Object.fromEntries(collection.items.map((i) => [i.id, `urn:decentraland:off-chain:builder-preview:${i.id}`]))
    return answers.byCollection.get(collection.collectionId) ?? { status: 'registered', urns, smart: [] }
  }
  api.BevyApi.getPreviewThumbnail = async () => PICTURE
  return {
    builder: await import('../../bridge-scene/src/domains/builderPreview'),
    wearables: await import('../../bridge-scene/src/domains/wearables'),
    emotes: await import('../../bridge-scene/src/domains/emotes'),
    catalog: await import('../../bridge-scene/src/domains/catalog'),
    selfPreview: await import('../../bridge-scene/src/domains/selfPreview')
  }
}

function ctxFor(register: (ctx: Ctx) => void) {
  const sent: SceneToPage[] = []
  const handlers = new Map<string, Array<(message: PageToScene) => unknown>>()
  const systems: Array<(dt: number) => void> = []
  register({
    send: (message) => {
      sent.push(message)
    },
    on: (kind, handler) => {
      handlers.set(kind, [...(handlers.get(kind) ?? []), handler as (message: PageToScene) => unknown])
    },
    push: (system) => {
      systems.push(system)
    }
  })
  return {
    sent,
    systems,
    ask: async (kind: PageToScene['kind'], message: Partial<PageToScene> = {}) => {
      await Promise.all((handlers.get(kind) ?? []).map(async (h) => await h({ ...message, kind } as PageToScene)))
    }
  }
}

beforeEach(() => {
  http.getJson.mockReset()
  http.signedBody.mockReset()
  registered.length = 0
  answers.byCollection.clear()
  clock.waits.length = 0
  clock.deadlines.length = 0
  host.builder = BUILDER
  account.player = '0xme'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

/** Ends the listing deadlines and reload waits so far, and lets what they started run. */
async function endWaits(): Promise<void> {
  for (const end of clock.deadlines.splice(0)) end()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('mapping builder items', () => {
  it('fills the wearable fields the engine requires and lowercases the item id', async () => {
    const { builder } = await load(NONE)
    const mapped = builder.mapItem(wearable(ITEM_A.toUpperCase(), 'Hat'))
    expect(mapped?.item.id).toBe(ITEM_A)
    const metadata = JSON.parse(mapped!.item.metadata)
    expect(metadata.data).toMatchObject({ category: 'hat', tags: [], hides: [], replaces: [] })
    expect(metadata.data.representations[0]).toMatchObject({ overrideHides: [], overrideReplaces: [], contents: ['model.glb'] })
    expect(mapped?.draft.def.thumbnailUrl).toBeUndefined()
  })

  it('wraps emote data as emoteDataADR74 and adds the first audio file to each representation', async () => {
    const { builder } = await load(NONE)
    const metadata = JSON.parse(builder.mapItem(emote(ITEM_E))!.item.metadata)
    expect(metadata.emoteDataADR74).toEqual({
      category: 'dance',
      loop: true,
      tags: ['x'],
      representations: [{ bodyShapes: ['urn:b'], mainFile: 'male/anim.glb', contents: ['male/anim.glb', 'sound.ogg'] }]
    })
    expect(metadata.data).toBeUndefined()
  })

  it('leaves out items with no kind or representations', async () => {
    const { builder } = await load(NONE)
    expect(builder.mapItem({ ...wearable(ITEM_A, 'x'), data: { category: 'hat', representations: [] } })).toBeNull()
    expect(builder.mapItem({ ...wearable(ITEM_A, 'x'), type: 'other' })).toBeNull()
  })

  it('takes which drafts are smart from the engine', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Smart', 'hat', { 'male/scene.json': 'bafyscene' }), wearable(ITEM_B, 'Hat')) })
    const urns = Object.fromEntries([ITEM_A, ITEM_B].map((id) => [id, `urn:decentraland:off-chain:builder-preview:${id}`]))
    answers.byCollection.set(C1, { status: 'registered', urns, smart: [ITEM_A] })
    const drafts = await builder.builderDrafts(on(C1), 'wearable')
    expect(drafts.map((d) => [d.name, d.isSmart])).toEqual([
      ['Smart', true],
      ['Hat', false]
    ])
  })

  it('maps statuses to failures', async () => {
    const { builder } = await load(NONE)
    expect([401, 403, 404, 500, 0].map((status) => builder.listingFailure(status))).toEqual(['no-access', 'no-access', 'not-found', 'unavailable', 'unavailable'])
  })

  it("reports the node's refused signature stamp as the clock, and another 401 as no access", async () => {
    const { builder } = await load(NONE)
    const refused = (message: string) => new http.HttpError(401, JSON.stringify({ ok: false, data: { message }, error: 'Unauthenticated' }))
    builderAnswers({
      [`/v1/collections/${C1}/items`]: refused('Expired signature'),
      [`/v1/collections/${C2}/items`]: refused('Invalid signature')
    })
    await builder.loadBuilderCollections(on(C1, C2))
    expect(builder.builderFailures()).toEqual([
      { collectionId: C1, reason: 'clock' },
      { collectionId: C2, reason: 'no-access' }
    ])
  })

  it('hands the engine every item and lists only those it named', async () => {
    const { builder } = await load({ ...NONE, builderCollections: [C1] })
    const id = (n: number) => `${n.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
    const items = Array.from({ length: 400 }, (_, n) => ({ ...wearable(id(n), 'Hat'), description: 'é'.repeat(600) }))
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(...items) })
    const kept = Array.from({ length: 400 }, (_, n) => id(n)).filter((itemId) => itemId !== id(7))
    const urns = Object.fromEntries(kept.map((itemId) => [itemId, `urn:decentraland:off-chain:builder-preview:${itemId}`]))
    answers.byCollection.set(C1, { status: 'registered', urns, smart: [] })
    const drafts = await builder.builderDrafts(on(C1), 'wearable')
    expect(registered[0].items).toHaveLength(400)
    expect(drafts).toHaveLength(399)
    expect(drafts.some((d) => d.urn.endsWith(id(7)))).toBe(false)
  })
})

describe('loading builder collections', () => {
  it('registers each collection in launch order with its id and items only, and skips one that fails', async () => {
    const { selfPreview } = await load({ ...NONE, builderCollections: [C1, C2] })
    builderAnswers({
      [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')),
      [`/v1/collections/${C2}/items`]: err(403)
    })
    const { sent, ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    expect(registered).toHaveLength(1)
    expect(Object.keys(registered[0]).sort()).toEqual(['collectionId', 'items'])
    expect(registered.map((c) => [c.collectionId, c.items.length])).toEqual([[C1, 1]])
    expect(sent.at(-1)).toEqual({ kind: 'selfPreview', active: true, failures: [{ collectionId: C2, reason: 'no-access' }] })
    expect(http.signedBody).toHaveBeenCalledTimes(2)
  })

  it('sends no signed listing to a builder the engine does not trust', async () => {
    const { builder } = await load({ ...NONE, builderCollections: [C1], builderTrusted: false })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    await builder.loadBuilderCollections({ builderCollections: [C1], builderTrusted: false })
    expect(http.signedBody).not.toHaveBeenCalled()
    expect(registered).toHaveLength(0)
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
  })

  it('reports an unknown collection and the reason the engine gives for another', async () => {
    const { builder } = await load(NONE)
    builderAnswers({
      [`/v1/collections/${C1}/items`]: err(404),
      [`/v1/collections/${C2}/items`]: listing(wearable(ITEM_A, 'Hat'))
    })
    answers.byCollection.set(C2, { status: 'failed', reason: 'wallet-unsupported' })
    await builder.loadBuilderCollections(on(C1, C2))
    expect(builder.builderFailures()).toEqual([
      { collectionId: C1, reason: 'not-found' },
      { collectionId: C2, reason: 'wallet-unsupported' }
    ])
    expect(await builder.builderDrafts(on(C1, C2), 'wearable')).toEqual([])
  })

  it('reports a collection the engine refuses as unavailable', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    api.BevyApi.setPreviewCollection = async () => {
      throw new Error('the session did not launch with this collection')
    }
    await builder.loadBuilderCollections(on(C1))
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
  })

  it('reloads for a new account and drops a load the old account started', async () => {
    const { builder } = await load(NONE)
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    http.signedBody.mockImplementation(async (url: string) => {
      const path = url.replace(host.builder, '')
      if (path === `/v1/collections/${C1}/items`) {
        await held
        return listing(wearable(ITEM_A, 'Old'))
      }
      if (path === `/v1/collections/${C2}/items`) return listing(wearable(ITEM_B, 'New'))
      throw new http.HttpError(500, '')
    })
    const stale = builder.loadBuilderCollections(on(C1))
    for (const listener of account.listeners) listener()
    await builder.loadBuilderCollections(on(C2))
    release()
    await stale
    expect((await builder.builderDrafts(on(C2), 'wearable')).map((d) => d.name)).toEqual(['New'])
    expect(registered.map((c) => c.collectionId)).toEqual([C2])
  })

  it('waits for the player before loading, when the page says hello first', async () => {
    const { selfPreview } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    account.player = null
    const { ask, sent } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    expect(http.signedBody).not.toHaveBeenCalled()
    expect(sent.at(-1)).toEqual({ kind: 'selfPreview', active: true, failures: [] })
    account.player = '0xme'
    for (const arrival of account.arrivals) arrival()
    await vi.waitFor(() => {
      expect(registered.map((c) => c.collectionId)).toEqual([C1])
    })
    expect(sent.at(-1)).toEqual({ kind: 'selfPreview', active: true, failures: [] })
  })

  it('loads the drafts again when the same account signs in again', async () => {
    const { selfPreview } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: [listing(wearable(ITEM_A, 'Hat')), listing(wearable(ITEM_A, 'Hat'))] })
    const { ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    await vi.waitFor(() => {
      expect(registered).toHaveLength(1)
    })
    // sign-out and back in with the same address: the hub runs no reset, only the arrival
    for (const arrival of account.arrivals) arrival()
    await vi.waitFor(() => {
      expect(registered.map((c) => c.collectionId)).toEqual([C1, C1])
    })
  })

  it('tells the page nothing on sign-in outside a builder session', async () => {
    const { selfPreview } = await load({ ...NONE, wearables: ['urn:a'] })
    const { ask, sent } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    const before = sent.length
    for (const arrival of account.arrivals) arrival()
    // a resend awaits the engine before it sends
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toHaveLength(before)
  })

  it('sends nothing to the builder outside a builder session', async () => {
    const { selfPreview } = await load({ ...NONE, wearables: ['urn:a'] })
    const { ask } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    expect(http.signedBody).not.toHaveBeenCalled()
    expect(registered).toEqual([])
  })
})

describe('after registration', () => {
  it('leaves out a collection that fails while a later one still loads, and forgets its drafts', async () => {
    const { builder, wearables } = await load(NONE)
    api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
    builder.registerBuilderPreview(() => {})
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    http.signedBody.mockImplementation(async (url: string) => {
      if (url.endsWith(`/${C1}/items`)) return listing(wearable(ITEM_A, 'Hat'))
      await held
      return listing(wearable(ITEM_B, 'Shirt'))
    })
    const loading = builder.loadBuilderCollections(on(C1, C2))
    await vi.waitFor(() => expect(registered.map((c) => c.collectionId)).toEqual([C1]))
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'unavailable' } satisfies SelfPreviewEvent)
    release()
    await loading
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
    http.getJson.mockResolvedValue({ wearables: [] })
    await wearables.resolveWearables([`urn:decentraland:off-chain:builder-preview:${ITEM_A}`])
    expect(http.getJson).toHaveBeenCalled()
  })

  it('loads an unavailable collection again once its wait ends', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: [err(503), listing(wearable(ITEM_A, 'Hat'))] })
    await builder.loadBuilderCollections(on(C1))
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
    // a query during the wait lists nothing
    expect(await builder.builderDrafts(on(C1), 'wearable')).toEqual([])
    expect(http.signedBody).toHaveBeenCalledTimes(1)
    await endWaits()
    expect((await builder.builderDrafts(on(C1), 'wearable')).map((d) => d.name)).toEqual(['Hat'])
    expect(builder.builderFailures()).toEqual([])
  })

  it('loads again only the collections not loaded, and tells the page when that changes them', async () => {
    const { builder } = await load(NONE)
    let changes = 0
    builder.registerBuilderPreview(() => changes++)
    // C1 answers once: listing it again would fail it
    builderAnswers({
      [`/v1/collections/${C1}/items`]: [listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`]: [err(503), listing(wearable(ITEM_B, 'Shirt'))]
    })
    await builder.loadBuilderCollections(on(C1, C2))
    expect(builder.builderFailures()).toEqual([{ collectionId: C2, reason: 'unavailable' }])
    expect(changes).toBe(0)
    await endWaits()
    expect((await builder.builderDrafts(on(C1, C2), 'wearable')).map((d) => d.name)).toEqual(['Hat', 'Shirt'])
    expect(builder.builderFailures()).toEqual([])
    expect(changes).toBe(1)
  })

  it('loads a collection the engine failed as unavailable again only after a wait, a few times', async () => {
    const { builder } = await load(NONE)
    let changes = 0
    builder.registerBuilderPreview(() => changes++)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    await builder.loadBuilderCollections(on(C1))
    clock.deadlines.length = 0
    const listings = () => http.signedBody.mock.calls.length
    for (let tries = 1; tries <= 3; tries++) {
      await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'unavailable' } satisfies SelfPreviewEvent)
      await builder.builderDrafts(on(C1), 'wearable')
      expect(listings()).toBe(tries)
      expect(clock.deadlines).toHaveLength(1)
      for (const end of clock.deadlines.splice(0)) end()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect((await builder.builderDrafts(on(C1), 'wearable')).map((d) => d.name)).toEqual(['Hat'])
      expect(listings()).toBe(tries + 1)
      // the failure and the recovery each tell the page
      expect(changes).toBe(2 * tries)
      // the listing's own deadline, which it beat
      clock.deadlines.length = 0
    }
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'unavailable' } satisfies SelfPreviewEvent)
    expect(clock.deadlines).toEqual([])
    expect(await builder.builderDrafts(on(C1), 'wearable')).toEqual([])
    expect(listings()).toBe(4)
  })

  it('takes a listing that never answers as unavailable, so the Backpack goes on', async () => {
    const { builder } = await load(NONE)
    http.signedBody.mockImplementation(async () => await new Promise(() => {}))
    const drafts = builder.builderDrafts(on(C1), 'wearable')
    await vi.waitFor(() => expect(clock.deadlines).toHaveLength(1))
    for (const end of clock.deadlines.splice(0)) end()
    expect(await drafts).toEqual([])
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
  })

  it('keeps the reload limit of a collection the engine fails while another is unavailable', async () => {
    const { builder } = await load(NONE)
    builder.registerBuilderPreview(() => {})
    builderAnswers({
      [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')),
      [`/v1/collections/${C2}/items`]: err(503)
    })
    // the engine refuses C1's grants every time
    answers.byCollection.set(C1, { status: 'failed', reason: 'unavailable' })
    const registrations = () => registered.filter((r) => r.collectionId === C1).length
    for (let round = 0; round < 6; round++) {
      await builder.builderDrafts(on(C1, C2), 'wearable')
      await builder.builderDrafts(on(C1, C2), 'wearable')
      await endWaits()
    }
    await builder.builderDrafts(on(C1, C2), 'wearable')
    expect(registrations()).toBe(4)
  })

  it('answers a query while the builder is stalled without waiting for it again', async () => {
    const { builder } = await load(NONE)
    http.signedBody.mockImplementation(async () => await new Promise(() => {}))
    const first = builder.builderDrafts(on(C1, C2), 'wearable')
    // one deadline for each listing, which run together
    await vi.waitFor(() => expect(clock.deadlines).toHaveLength(2))
    for (const end of clock.deadlines.splice(0, 2)) end()
    expect(await first).toEqual([])
    const asked = http.signedBody.mock.calls.length
    expect(await builder.builderDrafts(on(C1, C2), 'wearable')).toEqual([])
    expect(http.signedBody.mock.calls.length).toBe(asked)
  })

  it("holds nothing for a new account from the engine's answer to the old one", async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    let answer: (result: { status: 'failed'; reason: 'unavailable' }) => void = () => {}
    api.BevyApi.setPreviewCollection = async (collection) => {
      registered.push(collection)
      return await new Promise((resolve) => (answer = resolve))
    }
    const stale = builder.loadBuilderCollections(on(C1))
    await vi.waitFor(() => expect(registered).toHaveLength(1))
    for (const listener of account.listeners) listener()
    // the engine answers the old registration as the account changes
    answer({ status: 'failed', reason: 'unavailable' })
    await stale
    api.BevyApi.setPreviewCollection = async (collection) => {
      registered.push(collection)
      return { status: 'registered', urns: { [ITEM_A]: `urn:decentraland:off-chain:builder-preview:${ITEM_A}` }, smart: [] }
    }
    expect((await builder.builderDrafts(on(C1), 'wearable')).map((d) => d.name)).toEqual(['Hat'])
    expect(builder.builderFailures()).toEqual([])
  })

  it('keeps the reason of a collection that fails while a reload is past it', async () => {
    const { builder } = await load(NONE)
    api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
    builder.registerBuilderPreview(() => {})
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let c1Listings = 0
    http.signedBody.mockImplementation(async (url: string) => {
      if (url.endsWith(`/${C2}/items`)) return listing(wearable(ITEM_B, 'Shirt'))
      if (++c1Listings === 1) throw new http.HttpError(503, '')
      await held
      return listing(wearable(ITEM_A, 'Hat'))
    })
    await builder.loadBuilderCollections(on(C1, C2))
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
    for (const end of clock.deadlines.splice(0)) end()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const reload = builder.loadBuilderCollections(on(C1, C2))
    await vi.waitFor(() => expect(c1Listings).toBe(2))
    await streams.onItem?.({ kind: 'failed', collectionId: C2, reason: 'no-access' } satisfies SelfPreviewEvent)
    release()
    await reload
    expect(builder.builderFailures()).toEqual([{ collectionId: C2, reason: 'no-access' }])
  })

  it('skips a malformed listing entry and keeps the rest', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(null, wearable(ITEM_A, 'Hat')) })
    expect((await builder.builderDrafts(on(C1), 'wearable')).map((d) => d.name)).toEqual(['Hat'])
  })

  it('answers the last query again after the drafts change without reading the owned list again', async () => {
    const { selfPreview, catalog } = await load({ ...NONE, builderCollections: [C1] })
    api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    http.getJson.mockResolvedValue({ elements: [], totalAmount: 0 })
    const page = ctxFor((ctx) => {
      selfPreview.registerSelfPreview(ctx)
      catalog.registerCatalog(ctx)
    })
    await page.ask('hello')
    await page.ask('catalogQuery', { catalog: 'wearables', page: 0, pageSize: 10, requestId: 7 })
    const reads = http.getJson.mock.calls.length
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'clock' } satisfies SelfPreviewEvent)
    await vi.waitFor(() => expect(page.sent.filter((m) => m.kind === 'catalogPage')).toHaveLength(2))
    expect(page.sent.filter((m) => m.kind === 'catalogPage').at(-1)).toMatchObject({ requestId: 7, items: [] })
    expect(http.getJson.mock.calls.length).toBe(reads)
  })

  it('keeps a draft emote with no rarity out of the base emotes', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing({ ...emote(ITEM_E), rarity: null }) })
    const [draft] = await builder.builderDrafts(on(C1), 'emote')
    expect(draft.rarity).toBeUndefined()
    expect(JSON.parse(registered[0].items[0].metadata).rarity).toBeUndefined()
  })

  it('drops a collection the engine reports as failed and tells the page', async () => {
    const { selfPreview, builder } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
    const { ask, sent } = ctxFor(selfPreview.registerSelfPreview)
    await ask('hello')
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'clock' } satisfies SelfPreviewEvent)
    await vi.waitFor(() => {
      expect(sent.at(-1)).toEqual({ kind: 'selfPreview', active: true, failures: [{ collectionId: C1, reason: 'clock' }] })
    })
    expect(await builder.builderDrafts(on(C1), 'wearable')).toEqual([])
    expect(http.signedBody).toHaveBeenCalledTimes(1)
  })

  it('takes draft pictures from the engine and keeps them', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), wearable(ITEM_B, 'Shirt')) })
    const asked: string[] = []
    api.BevyApi.getPreviewThumbnail = async (itemId) => {
      asked.push(itemId)
      return itemId === ITEM_A ? PICTURE : null
    }
    const drafts = await builder.builderDrafts(on(C1), 'wearable')
    expect(drafts.map((d) => d.def.thumbnailUrl)).toEqual([PICTURE, undefined])
    await builder.builderDrafts(on(C1), 'wearable')
    expect(asked.sort()).toEqual([ITEM_A, ITEM_B])
  })

  it('reads a picture whose read failed again a while later, a few times, and sends the lists again', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat')) })
    let changes = 0
    builder.onDraftsChanged(() => changes++)
    const answers: Array<() => Promise<string | null>> = [
      async () => await Promise.reject(new Error('engine busy')),
      async () => null,
      async () => PICTURE
    ]
    let reads = 0
    api.BevyApi.getPreviewThumbnail = async () => await answers[reads++]()
    expect((await builder.builderDrafts(on(C1), 'wearable'))[0].def.thumbnailUrl).toBeUndefined()
    // a query during the wait reads nothing
    await builder.builderDrafts(on(C1), 'wearable')
    expect(reads).toBe(1)
    for (let tries = 2; tries <= 3; tries++) {
      await vi.waitFor(() => expect(clock.deadlines.length).toBeGreaterThan(0))
      // the retry wait is as long as a listing deadline
      for (const end of clock.deadlines.splice(0)) end()
      await vi.waitFor(() => expect(reads).toBe(tries))
    }
    await vi.waitFor(() => expect(changes).toBe(1))
    expect((await builder.builderDrafts(on(C1), 'wearable'))[0].def.thumbnailUrl).toBe(PICTURE)
    expect(reads).toBe(3)
  })

  it('gives up on a picture after four failed reads', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_B, 'Shirt')) })
    let reads = 0
    api.BevyApi.getPreviewThumbnail = async () => {
      reads++
      return null
    }
    await builder.builderDrafts(on(C1), 'wearable')
    for (let i = 0; i < 5; i++) {
      for (const end of [...clock.waits.splice(0), ...clock.deadlines.splice(0)]) end()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await builder.builderDrafts(on(C1), 'wearable')
    }
    expect(reads).toBe(4)
  })

  it('reads each picture once for overlapping queries, and the later query waits for it', async () => {
    const { builder } = await load(NONE)
    const ids = Array.from({ length: 6 }, (_, n) => `${n.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(...ids.map((id) => wearable(id, 'Hat'))) })
    const asked: string[] = []
    const pending: Array<() => void> = []
    api.BevyApi.getPreviewThumbnail = async (itemId) => {
      asked.push(itemId)
      return await new Promise<string>((resolve) => pending.push(() => resolve(PICTURE)))
    }
    await builder.loadBuilderCollections(on(C1))
    const first = builder.builderDrafts(on(C1), 'wearable')
    await vi.waitFor(() => expect(asked).toHaveLength(4))
    const second = builder.builderDrafts(on(C1), 'wearable')
    while (asked.length < ids.length || pending.length > 0) {
      for (const resolve of pending.splice(0)) resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    for (const end of clock.waits.splice(0)) end()
    await first
    expect((await second).map((d) => d.def.thumbnailUrl)).toEqual(ids.map(() => PICTURE))
    expect(asked.sort()).toEqual([...ids].sort())
  })

  it("keeps the next account's picture read when the previous one ends", async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: [listing(wearable(ITEM_A, 'Old')), listing(wearable(ITEM_A, 'New'))] })
    const pending: Array<() => void> = []
    let reads = 0
    api.BevyApi.getPreviewThumbnail = async () => {
      reads++
      return await new Promise<string>((resolve) => pending.push(() => resolve(PICTURE)))
    }
    void builder.builderDrafts(on(C1), 'wearable')
    await vi.waitFor(() => expect(reads).toBe(1))
    for (const listener of account.listeners) listener()
    void builder.builderDrafts(on(C1), 'wearable')
    await vi.waitFor(() => expect(reads).toBe(2))
    // the old read ends first; a third query still waits for the new account's read
    pending.shift()?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    void builder.builderDrafts(on(C1), 'wearable')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reads).toBe(2)
  })

  it('reads failed pictures again together and sends the lists again once', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), wearable(ITEM_B, 'Shirt')) })
    let changes = 0
    builder.onDraftsChanged(() => changes++)
    let failing = true
    api.BevyApi.getPreviewThumbnail = async () => (failing ? null : PICTURE)
    await builder.builderDrafts(on(C1), 'wearable')
    failing = false
    // the retry wait is as long as a listing deadline
    for (const end of clock.deadlines.splice(0)) end()
    await vi.waitFor(() => expect(changes).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(changes).toBe(1)
    expect((await builder.builderDrafts(on(C1), 'wearable')).map((d) => d.def.thumbnailUrl)).toEqual([PICTURE, PICTURE])
  })

  it('sends the lists again when a picture arrives after the wait', async () => {
    const { selfPreview, catalog, emotes } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), emote(ITEM_E)) })
    const pending: Array<() => void> = []
    api.BevyApi.getPreviewThumbnail = async () =>
      await new Promise<string>((resolve) => {
        pending.push(() => resolve(PICTURE))
      })
    http.getJson.mockResolvedValue({ elements: [], totalAmount: 0 })
    const page = ctxFor((ctx) => {
      selfPreview.registerSelfPreview(ctx)
      catalog.registerCatalog(ctx)
      emotes.registerEmotes(ctx)
    })
    await page.ask('hello')
    const query = page.ask('catalogQuery', { catalog: 'wearables', page: 0, pageSize: 10, requestId: 7 })
    const list = page.ask('getEmotes')
    await vi.waitFor(() => expect(clock.waits.length).toBeGreaterThanOrEqual(2))
    for (const end of clock.waits.splice(0)) end()
    await Promise.all([query, list])
    expect(page.sent.filter((m) => m.kind === 'catalogPage')[0]).toMatchObject({ items: [expect.objectContaining({ thumbnail: expect.not.stringContaining('data:') })] })
    for (const resolve of pending.splice(0)) resolve()
    await vi.waitFor(() => {
      const pages = page.sent.filter((m) => m.kind === 'catalogPage')
      expect(pages.at(-1)).toMatchObject({ requestId: 7, items: [expect.objectContaining({ thumbnail: PICTURE })] })
      const last = page.sent.filter((m) => m.kind === 'emotes').at(-1)
      expect(last?.kind === 'emotes' ? last.emotes.at(-1)?.thumbnail : null).toBe(PICTURE)
    })
  })

  it('sends no builder file URL to the page', async () => {
    const { selfPreview, catalog, emotes } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), emote(ITEM_E)) })
    http.getJson.mockResolvedValue({ elements: [], totalAmount: 0 })
    const page = ctxFor((ctx) => {
      selfPreview.registerSelfPreview(ctx)
      catalog.registerCatalog(ctx)
      emotes.registerEmotes(ctx)
    })
    await page.ask('hello')
    await page.ask('catalogQuery', { catalog: 'wearables', page: 0, pageSize: 10, requestId: 7 })
    await page.ask('getEmotes')
    expect(page.sent.length).toBeGreaterThan(0)
    expect(JSON.stringify(page.sent)).not.toContain('/v1/storage/')
  })
})

describe('the Backpack in a builder session', () => {
  const owned = (urn: string, category = 'hat') => ({ urn, name: urn, rarity: 'rare', category })

  it('lists drafts first, then every owned page, one entry per urn, paged here', async () => {
    const { wearables } = await load({ ...NONE, builderCollections: [C1, C2] })
    const draftUrn = `urn:decentraland:off-chain:builder-preview:${ITEM_A}`
    builderAnswers({
      [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), emote(ITEM_E)),
      [`/v1/collections/${C2}/items`]: listing(wearable(ITEM_B, 'Shirt', 'upper_body'))
    })
    http.getJson.mockResolvedValueOnce({ elements: [owned('urn:o1'), owned(draftUrn), owned('urn:o2')], totalAmount: 3 })
    const first = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 3 })
    expect(first.items.map((w) => w.urn)).toEqual([draftUrn, `urn:decentraland:off-chain:builder-preview:${ITEM_B}`, 'urn:o1'])
    expect([first.total, first.failed]).toEqual([4, false])
    expect(first.items[0]).toMatchObject({ name: 'Hat', category: 'hat', thumbnail: PICTURE })
    expect(http.getJson.mock.calls[0][0]).toContain('/explorer/0xme/wearables?pageNum=1&pageSize=200')

    const second = await wearables.fetchWearablesPage('0xme', { page: 1, pageSize: 3 })
    expect(second.items.map((w) => w.urn)).toEqual(['urn:o2'])
    expect(http.getJson).toHaveBeenCalledTimes(1)

    http.getJson.mockResolvedValueOnce({ elements: [owned('urn:o1')], totalAmount: 1 })
    const hats = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10, category: 'hat' })
    expect(hats.items.map((w) => w.urn)).toEqual([draftUrn, 'urn:o1'])
  })

  it('shows the drafts when the owned catalog fails, and fails only with nothing to show', async () => {
    const { wearables } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'))})
    http.getJson.mockRejectedValue(new Error('catalyst down'))
    const withDrafts = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10 })
    expect([withDrafts.items.length, withDrafts.failed]).toEqual([1, false])
    const none = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10, category: 'feet' })
    expect(none).toEqual({ items: [], total: 0, failed: true })
  })

  it('keeps the randomizer on the owned and base catalogs, and a draft with no rarity yet is a collectible', async () => {
    const { wearables } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({
      [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), { ...wearable(ITEM_B, 'Rare Hat'), rarity: 'epic' })
    })
    http.getJson.mockResolvedValue({ elements: [owned('urn:o1')], totalAmount: 1 })
    const randomizer = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10, ownedOnly: true, collectionTypes: ['base-wearable'] })
    expect(randomizer.items.map((w) => w.urn)).toEqual(['urn:o1'])
    expect(http.signedBody).not.toHaveBeenCalled()
    const collectibles = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10, collectiblesOnly: true })
    expect(collectibles.items.map((w) => w.urn)).toEqual([
      `urn:decentraland:off-chain:builder-preview:${ITEM_A}`,
      `urn:decentraland:off-chain:builder-preview:${ITEM_B}`,
      'urn:o1'
    ])
  })

  it('lists the drafts before a launch URN list, in place of the owned catalog', async () => {
    const { wearables } = await load({ ...NONE, builderCollections: [C1], wearables: ['urn:decentraland:matic:collections-v2:0xabc:0'] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'))})
    http.getJson.mockResolvedValue({ wearables: [{ id: 'urn:decentraland:matic:collections-v2:0xabc:0', name: 'Chain Hat', rarity: 'rare', data: { category: 'hat' } }] })
    const page = await wearables.fetchWearablesPage('0xme', { page: 0, pageSize: 10 })
    expect(page.items.map((w) => w.urn)).toEqual([`urn:decentraland:off-chain:builder-preview:${ITEM_A}`, 'urn:decentraland:matic:collections-v2:0xabc:0'])
    expect(http.getJson.mock.calls.some(([url]) => url.includes('/explorer/0xme/wearables'))).toBe(false)
  })

  it('resolves an equipped draft from memory until the account changes', async () => {
    const { wearables, builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'))})
    await builder.loadBuilderCollections(on(C1))
    const [resolved] = await wearables.resolveWearables([`urn:decentraland:off-chain:builder-preview:${ITEM_A}`])
    expect(resolved).toMatchObject({ name: 'Hat', category: 'hat' })
    expect(http.getJson).not.toHaveBeenCalled()

    for (const listener of account.listeners) listener()
    http.getJson.mockResolvedValue({ wearables: [] })
    await wearables.resolveWearables([`urn:decentraland:off-chain:builder-preview:${ITEM_A}`])
    expect(http.getJson).toHaveBeenCalled()
  })

  it('lists the base emotes and the drafts, with no owned catalog read', async () => {
    const { emotes } = await load({ ...NONE, builderCollections: [C1] })
    builderAnswers({ [`/v1/collections/${C1}/items`]: listing(wearable(ITEM_A, 'Hat'), emote(ITEM_E))})
    const { sent, ask } = ctxFor(emotes.registerEmotes)
    await ask('getEmotes')
    expect(http.getJson).not.toHaveBeenCalled()
    const message = sent.find((m) => m.kind === 'emotes')
    const list = message?.kind === 'emotes' ? message.emotes : []
    expect(list.at(-1)).toMatchObject({ urn: `urn:decentraland:off-chain:builder-preview:${ITEM_E}`, name: 'Wave Draft', rarity: 'rare' })
    expect(list.slice(0, -1).every((e) => e.rarity === 'base')).toBe(true)
  })
})
