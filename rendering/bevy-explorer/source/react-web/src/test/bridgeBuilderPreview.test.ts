import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ctx } from '../../bridge-scene/src/bridge'
import type { PreviewCollection, PreviewCollectionResult, SelfPreviewEvent, SelfPreviewOptions } from '@explorer-core/engine/generated'
import type { PageToScene, SceneToPage } from '@explorer-core/engine/protocol'

const http = vi.hoisted(() => {
  class HttpError extends Error {
    constructor(
      readonly status: number,
      readonly body: string,
      statusText?: string,
      readonly retryAfterMs?: number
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
const clock = vi.hoisted(() => ({ waits: [] as Array<() => void>, deadlines: [] as Array<() => void>, deadlineMs: [] as number[] }))
vi.mock('../../bridge-scene/src/system-helpers', () => ({
  relay: (_name: string, open: () => Promise<AsyncIterable<unknown>>, onItem: (item: unknown) => Promise<void>) => {
    streams.open = open
    streams.onItem = onItem
  },
  throttleByDt: (interval: number, fn: () => void) => {
    let cooldown = 0
    return (dt: number) => {
      cooldown -= dt
      if (cooldown > 0) return
      cooldown = interval
      fn()
    }
  },
  // a wait ends only when a test ends it; a listing's deadline is far longer than the picture wait
  waitMs: async (ms: number) =>
    await new Promise<void>((resolve) => {
      if (ms >= 10_000) clock.deadlineMs.push(ms)
      ;(ms >= 10_000 ? clock.deadlines : clock.waits).push(resolve)
    })
}))
vi.mock('../../bridge-scene/src/domains/marketplace', () => ({ resolveShopUrls: async () => new Map() }))
const look = vi.hoisted(() => ({ unequipped: [] as string[][], order: [] as string[], onUnequip: null as (() => void) | null }))
vi.mock('../../bridge-scene/src/domains/avatarDraft', () => ({
  currentLook: () => null,
  editLook: () => {},
  forceRenderStillWorn: async (forceRender: string[]) => forceRender,
  unequip: async (urns: string[]) => {
    if (urns.length === 0) return
    look.unequipped.push(urns)
    look.order.push('unequip')
    look.onUnequip?.()
  }
}))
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
  streams.onItem = null
  api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
  const held = new Map<string, string[]>()
  const urnOf = (id: string) => `urn:decentraland:off-chain:builder-preview:${id}`
  // as the engine drops a draft: unless another collection holds it
  const drop = (collectionId: string, ids: string[]) => {
    const elsewhere = new Set([...held].filter(([c]) => c !== collectionId).flatMap(([, list]) => list))
    return ids.filter((id) => !elsewhere.has(id)).map(urnOf)
  }
  api.BevyApi.setPreviewCollection = async (collection) => {
    registered.push(collection)
    look.order.push('register')
    const before = held.get(collection.collectionId) ?? []
    const answer = collection.failed ? { status: 'failed' as const, reason: collection.failed } : answers.byCollection.get(collection.collectionId)
    if (answer?.status === 'failed') {
      // and as it reports a failure on its event stream
      const lost = answer.reason === 'no-access' || answer.reason === 'not-found'
      const dropped = lost ? drop(collection.collectionId, before) : []
      if (lost) held.delete(collection.collectionId)
      void streams.onItem?.({ kind: 'failed', collectionId: collection.collectionId, reason: answer.reason, dropped } satisfies SelfPreviewEvent)
      return answer
    }
    if (answer != null) return answer
    // every item kept, by the urn it registered
    const ids = collection.items.map((i) => i.id)
    const dropped = drop(collection.collectionId, before.filter((id) => !ids.includes(id)))
    held.set(collection.collectionId, ids)
    return { status: 'registered', urns: Object.fromEntries(ids.map((id) => [id, urnOf(id)])), smart: [], dropped } satisfies PreviewCollectionResult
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
  look.unequipped.length = 0
  look.order.length = 0
  answers.byCollection.clear()
  clock.waits.length = 0
  clock.deadlines.length = 0
  clock.deadlineMs.length = 0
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
    answers.byCollection.set(C1, { status: 'registered', urns, smart: [ITEM_A], dropped: [] })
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
    answers.byCollection.set(C1, { status: 'registered', urns, smart: [], dropped: [] })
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
  it('leaves out a collection that fails while a later one still loads, and forgets the drafts the engine dropped', async () => {
    const { builder, wearables } = await load(NONE)
    api.BevyApi.getSelfPreviewEventStream = async () => ({ async *[Symbol.asyncIterator]() {} })
    builder.registerBuilderPreview(
      () => {},
      () => {}
    )
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    http.signedBody.mockImplementation(async (url: string) => {
      if (url.endsWith(`/${C1}/items`)) return listing(wearable(ITEM_A, 'Hat'))
      await held
      return listing(wearable(ITEM_B, 'Shirt'))
    })
    const loading = builder.loadBuilderCollections(on(C1, C2))
    await vi.waitFor(() => expect(registered.map((c) => c.collectionId)).toEqual([C1]))
    const urnA = `urn:decentraland:off-chain:builder-preview:${ITEM_A}`
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'no-access', dropped: [urnA] } satisfies SelfPreviewEvent)
    release()
    await loading
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'no-access' }])
    http.getJson.mockResolvedValue({ wearables: [] })
    await wearables.resolveWearables([urnA])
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

  it('takes off a draft the engine drops when a collection it failed as unavailable loads again', async () => {
    const { builder } = await load(NONE)
    builder.registerBuilderPreview(() => {}, () => {})
    builderAnswers({
      [`/v1/collections/${C1}/items`]: [listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`]: [listing(wearable(ITEM_B, 'Shirt', 'upper_body')), listing()]
    })
    await builder.loadBuilderCollections(on(C1, C2))
    // the engine keeps an unavailable collection's drafts
    await streams.onItem?.({ kind: 'failed', collectionId: C2, reason: 'unavailable', dropped: [] } satisfies SelfPreviewEvent)
    await endWaits()
    // the shirt was deleted meanwhile
    expect((await builder.builderDrafts(on(C1, C2), 'wearable')).map((d) => d.name)).toEqual(['Hat'])
    expect(look.unequipped.at(-1)).toEqual([`urn:decentraland:off-chain:builder-preview:${ITEM_B}`])
  })

  it('takes off what the engine dropped for a collection no longer loaded', async () => {
    const { builder } = await load(NONE)
    builder.registerBuilderPreview(() => {}, () => {})
    const urnA = `urn:decentraland:off-chain:builder-preview:${ITEM_A}`
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'no-access', dropped: [urnA] } satisfies SelfPreviewEvent)
    expect(look.unequipped).toEqual([[urnA]])
    expect(builder.builderFailures()).toEqual([])
  })

  it('takes a load answered with something that is not a listing as unavailable, not as no drafts', async () => {
    const { builder } = await load(NONE)
    builderAnswers({ [`/v1/collections/${C1}/items`]: { ok: true } })
    await builder.loadBuilderCollections(on(C1))
    expect(builder.builderFailures()).toEqual([{ collectionId: C1, reason: 'unavailable' }])
    expect(registered).toEqual([])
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
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'clock', dropped: [] } satisfies SelfPreviewEvent)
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

describe('refreshing a collection', () => {
  const URN_A = `urn:decentraland:off-chain:builder-preview:${ITEM_A}`
  const URN_B = `urn:decentraland:off-chain:builder-preview:${ITEM_B}`
  const path = `/v1/collections/${C1}/items`
  let now = 1_000_000

  /** A session with C1 loaded from `first`, its page messages and a way to run the poll. */
  async function session(first: unknown[]) {
    const modules = await load({ ...NONE, builderCollections: [C1] })
    const replies: unknown[] = [listing(...first)]
    http.signedBody.mockImplementation(async (url: string) => {
      if (url.replace(host.builder, '') !== path) throw new http.HttpError(500, '')
      const reply = replies.length > 1 ? replies.shift() : replies[0]
      if (reply instanceof http.HttpError) throw reply
      return reply
    })
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => {
      modules.selfPreview.registerSelfPreview(ctx)
      modules.catalog.registerCatalog(ctx)
      modules.emotes.registerEmotes(ctx)
    })
    await page.ask('hello')
    // the first load's listing deadline, which its answer already beat
    clock.deadlines.length = 0
    clock.deadlineMs.length = 0
    const updates = () => page.sent.filter((m) => m.kind === 'selfPreviewUpdate')
    return {
      ...modules,
      page,
      updates,
      /** What the next listings answer, in turn; the last one stays. */
      answer: (...next: unknown[]) => replies.splice(0, replies.length, ...next),
      poll: async () => {
        now += modules.builder.refreshTiming.intervalMs
        for (const system of page.systems) system(1)
        await vi.waitFor(() => expect(http.signedBody.mock.calls.length).toBeGreaterThan(0))
        await new Promise((resolve) => setTimeout(resolve, 0))
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
  }

  it('tells the page nothing for an unchanged listing, and a metadata change at once', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    expect(registered).toHaveLength(1)
    // the builder's file order is not an edit
    s.answer(listing({ ...wearable(ITEM_A, 'Hat'), contents: { 'thumbnail.png': 'bafythumb', 'model.glb': 'bafymodel' } }))
    await s.poll()
    expect(registered[1]).toEqual(registered[0])
    expect(s.updates()).toEqual([])

    s.answer(listing(wearable(ITEM_A, 'Cap')))
    await s.poll()
    expect(registered).toHaveLength(3)
    expect(JSON.parse(registered[2].items[0].metadata).name).toBe('Cap')
    expect(s.updates()).toEqual([{ kind: 'selfPreviewUpdate', updated: ['Cap'], removed: [] }])
    expect((await s.builder.builderDrafts(on(C1), 'wearable')).map((d) => d.name)).toEqual(['Cap'])
  })

  it('waits for a second identical sighting of a new file on a poll, and restarts on a different one', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    const handed = () => registered.filter((r) => JSON.stringify(r) !== JSON.stringify(registered[0]))
    s.answer(listing(wearable(ITEM_A, 'Hat', 'hat', { 'model.glb': 'bafynew1' })))
    await s.poll()
    expect(handed()).toEqual([])
    s.answer(listing(wearable(ITEM_A, 'Hat', 'hat', { 'model.glb': 'bafynew2' })))
    await s.poll()
    expect(handed()).toEqual([])
    await s.poll()
    expect(handed()).toHaveLength(1)
    expect(handed()[0].items[0].contents).toContainEqual(['model.glb', 'bafynew2'])
  })

  it('applies a held change at once on a nudge, and ignores an id outside the session', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(listing(wearable(ITEM_A, 'Hat', 'hat', { 'model.glb': 'bafynew' })))
    await s.poll()
    expect(registered.at(-1)?.items[0].contents).not.toContainEqual(['model.glb', 'bafynew'])
    const calls = http.signedBody.mock.calls.length
    await s.page.ask('builderCollectionChanged', { collectionId: C2 })
    expect(http.signedBody.mock.calls.length).toBe(calls)
    await s.page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered.at(-1)?.items[0].contents).toContainEqual(['model.glb', 'bafynew']))
  })

  it('takes off the look and forgets a draft the engine dropped', async () => {
    const s = await session([wearable(ITEM_A, 'Hat'), wearable(ITEM_B, 'Shirt', 'upper_body')])
    s.answer(listing(wearable(ITEM_A, 'Hat')))
    look.order.length = 0
    await s.poll()
    expect(look.unequipped).toEqual([[URN_B]])
    expect(look.order).toEqual(['register', 'unequip'])
    expect(registered.at(-1)?.items.map((i) => i.id)).toEqual([ITEM_A])
    expect(s.updates()).toEqual([{ kind: 'selfPreviewUpdate', updated: [], removed: ['Shirt'] }])
    expect((await s.builder.builderDrafts(on(C1), 'wearable')).map((d) => d.urn)).toEqual([URN_A])
  })

  it('takes an answer that is not a listing for a failure, not for every draft deleted', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer({ ok: true })
    await s.poll()
    expect(registered).toHaveLength(1)
    expect(look.unequipped).toEqual([])
  })

  it('drops the whole collection when the account loses access', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(403))
    await s.poll()
    await s.poll()
    await vi.waitFor(() => expect(look.unequipped).toEqual([[URN_A]]))
    expect(registered.at(-1)).toEqual({ collectionId: C1, items: [], failed: 'no-access' })
    expect(s.page.sent.filter((m) => m.kind === 'selfPreview').at(-1)).toEqual({
      kind: 'selfPreview',
      active: true,
      failures: [{ collectionId: C1, reason: 'no-access' }]
    })
    const calls = http.signedBody.mock.calls.length
    await s.poll()
    expect(http.signedBody.mock.calls.length).toBe(calls)
  })

  it('fails the collection on the device clock when the builder refuses the signature as expired', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(new http.HttpError(401, '{"ok":false,"error":"Expired signature"}'))
    await s.poll()
    await s.poll()
    await vi.waitFor(() => expect(registered.at(-1)).toEqual({ collectionId: C1, items: [], failed: 'clock' }))
  })

  it('says once that the builder is unreachable after three failed polls, and when it answers again', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(503))
    for (let n = 0; n < 4; n++) await s.poll()
    expect(s.updates()).toEqual([{ kind: 'selfPreviewUpdate', updated: [], removed: [], error: 'unreachable' }])
    s.answer(listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    expect(s.updates().at(-1)).toEqual({ kind: 'selfPreviewUpdate', updated: [], removed: [] })
    expect(registered.every((r) => JSON.stringify(r) === JSON.stringify(registered[0]))).toBe(true)
  })

  it('takes the notice down when the builder answers again with a change', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(503))
    for (let n = 0; n < 3; n++) await s.poll()
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    await s.poll()
    expect(s.updates().slice(-2)).toEqual([
      { kind: 'selfPreviewUpdate', updated: ['Cap'], removed: [] },
      { kind: 'selfPreviewUpdate', updated: [], removed: [] }
    ])
  })

  it('waits longer after the builder asks it to slow down', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(429), listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    const calls = http.signedBody.mock.calls.length
    await s.poll()
    expect(http.signedBody.mock.calls.length).toBe(calls)
    await s.poll()
    expect(http.signedBody.mock.calls.length).toBe(calls + 1)
  })

  it('waits as long as the builder asks when that is longer', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(new http.HttpError(429, '', undefined, 45_000), listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    const calls = http.signedBody.mock.calls.length
    for (let n = 0; n < 4; n++) await s.poll()
    expect(http.signedBody.mock.calls.length).toBe(calls)
    await s.poll()
    expect(http.signedBody.mock.calls.length).toBe(calls + 1)
  })

  it('drops a refresh the old account started', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    let release: (() => void) | null = null
    http.signedBody.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return listing(wearable(ITEM_A, 'Cap'))
    })
    now += s.builder.refreshTiming.intervalMs
    for (const system of s.page.systems) system(1)
    await vi.waitFor(() => expect(release).not.toBeNull())
    for (const listener of account.listeners) listener()
    release!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(registered).toHaveLength(1)
    expect(s.updates()).toEqual([])
  })

  it('hands an unchanged list to the engine on every refresh, and tells the page nothing', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    // the engine registers again a draft whose files it read before their upload ended
    await s.poll()
    expect(registered).toHaveLength(2)
    expect(registered[1]).toEqual(registered[0])
    await s.page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered).toHaveLength(3))
    // a nudge says an upload ended
    expect(registered[2]).toEqual({ ...registered[0], uploaded: true })
    expect(s.updates()).toEqual([])
  })

  it('polls nothing while no player is signed in', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    const calls = http.signedBody.mock.calls.length
    account.player = null
    now += s.builder.refreshTiming.intervalMs
    for (const system of s.page.systems) system(1)
    await s.page.ask('builderCollectionChanged', { collectionId: C1 })
    expect(http.signedBody.mock.calls.length).toBe(calls)
  })

  it('runs one more refresh for a nudge that comes while one runs', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    let release: (() => void) | null = null
    http.signedBody.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return listing(wearable(ITEM_A, 'Hat'))
    })
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    const calls = http.signedBody.mock.calls.length
    void s.page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(release).not.toBeNull())
    await s.page.ask('builderCollectionChanged', { collectionId: C1 })
    await s.page.ask('builderCollectionChanged', { collectionId: C1 })
    release!()
    // the first nudge hands the unchanged list again; the one more applies the edit
    await vi.waitFor(() => expect(registered).toHaveLength(3))
    expect(registered[1].items).toEqual(registered[0].items)
    expect(JSON.parse(registered[2].items[0].metadata).name).toBe('Cap')
    expect(http.signedBody.mock.calls.length).toBe(calls + 2)
  })

  it('drops the collection when the engine answers a refresh as failed', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    answers.byCollection.set(C1, { status: 'failed', reason: 'not-found' })
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    await s.poll()
    answers.byCollection.clear()
    await vi.waitFor(() => expect(look.unequipped).toEqual([[URN_A]]))
    expect(await s.builder.builderDrafts(on(C1), 'wearable')).toEqual([])
  })

  it('does not count an engine refusal as the builder unreachable', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    const setPreview = api.BevyApi.setPreviewCollection
    api.BevyApi.setPreviewCollection = async () => {
      throw new Error('refused')
    }
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    for (let n = 0; n < 4; n++) await s.poll()
    api.BevyApi.setPreviewCollection = setPreview
    expect(s.updates()).toEqual([])
  })

  it('takes nothing off the look for a refresh whose account changed while the engine answered', async () => {
    const s = await session([wearable(ITEM_A, 'Hat'), wearable(ITEM_B, 'Shirt', 'upper_body')])
    const setPreview = api.BevyApi.setPreviewCollection!
    api.BevyApi.setPreviewCollection = async (collection) => {
      const result = await setPreview(collection)
      account.player = null
      for (const listener of account.listeners) listener()
      return result
    }
    s.answer(listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    api.BevyApi.setPreviewCollection = setPreview
    expect(look.unequipped).toEqual([])
  })

  it('keeps on the look and primed an item moved to another previewed collection', async () => {
    const modules = await load({ ...NONE, builderCollections: [C1, C2] })
    const lists = new Map([
      [`/v1/collections/${C1}/items`, listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`, listing()]
    ])
    http.signedBody.mockImplementation(async (url: string) => lists.get(url.replace(host.builder, '')))
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => modules.selfPreview.registerSelfPreview(ctx))
    await page.ask('hello')
    // the source is listed first, before the destination heard of the move
    lists.set(`/v1/collections/${C1}/items`, listing())
    lists.set(`/v1/collections/${C2}/items`, listing(wearable(ITEM_A, 'Hat')))
    await page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered.at(-1)).toEqual({ collectionId: C1, items: [], uploaded: true }))
    expect(registered.at(-2)?.collectionId).toBe(C2)
    expect(look.unequipped.flat()).toEqual([])
    expect((await modules.builder.builderDrafts(on(C1, C2), 'wearable')).map((d) => d.urn)).toEqual([URN_A])
  })

  it('keeps on the look two items swapped between previewed collections', async () => {
    const modules = await load({ ...NONE, builderCollections: [C1, C2] })
    const lists = new Map([
      [`/v1/collections/${C1}/items`, listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`, listing(wearable(ITEM_B, 'Shirt', 'upper_body'))]
    ])
    http.signedBody.mockImplementation(async (url: string) => lists.get(url.replace(host.builder, '')))
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => modules.selfPreview.registerSelfPreview(ctx))
    await page.ask('hello')
    lists.set(`/v1/collections/${C1}/items`, listing(wearable(ITEM_B, 'Shirt', 'upper_body')))
    lists.set(`/v1/collections/${C2}/items`, listing(wearable(ITEM_A, 'Hat')))
    await page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered.at(-1)).toMatchObject({ collectionId: C1, items: [{ id: ITEM_B }] }))
    expect(look.unequipped.flat()).toEqual([])
    expect((await modules.builder.builderDrafts(on(C1, C2), 'wearable')).map((d) => d.urn).sort()).toEqual([URN_A, URN_B].sort())
  })

  it('keeps on the look an item moved on to a third collection', async () => {
    const C3 = '33333333-3333-4333-8333-333333333333'
    const modules = await load({ ...NONE, builderCollections: [C1, C2, C3] })
    const lists = new Map([
      [`/v1/collections/${C1}/items`, listing(wearable(ITEM_B, 'Shirt', 'upper_body'))],
      [`/v1/collections/${C2}/items`, listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C3}/items`, listing()]
    ])
    http.signedBody.mockImplementation(async (url: string) => lists.get(url.replace(host.builder, '')))
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => modules.selfPreview.registerSelfPreview(ctx))
    await page.ask('hello')
    // C1 drops the shirt while the hat moves from C2 to C3
    lists.set(`/v1/collections/${C1}/items`, listing())
    lists.set(`/v1/collections/${C2}/items`, listing())
    lists.set(`/v1/collections/${C3}/items`, listing(wearable(ITEM_A, 'Hat')))
    await page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered.at(-1)?.collectionId).toBe(C1))
    // the sweep of C2 keeps the hat registered there until C2's own refresh finds C3 holds it
    expect(registered.filter((r) => r.collectionId === C2).at(-1)?.items.map((i) => i.id)).toEqual([ITEM_A])
    expect(look.unequipped.flat()).not.toContain(URN_A)
    expect((await modules.builder.builderDrafts(on(C1, C2, C3), 'wearable')).map((d) => d.urn)).toContain(URN_A)
  })

  it('keeps an item moved with a new file until the other collection takes it over', async () => {
    const modules = await load({ ...NONE, builderCollections: [C1, C2] })
    const lists = new Map([
      [`/v1/collections/${C1}/items`, listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`, listing()]
    ])
    http.signedBody.mockImplementation(async (url: string) => lists.get(url.replace(host.builder, '')))
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => modules.selfPreview.registerSelfPreview(ctx))
    await page.ask('hello')
    lists.set(`/v1/collections/${C1}/items`, listing())
    lists.set(`/v1/collections/${C2}/items`, listing(wearable(ITEM_A, 'Hat', 'hat', { 'model.glb': 'bafymoved' })))
    now += modules.builder.refreshTiming.intervalMs
    modules.builder.pollBuilderCollections()
    await vi.waitFor(() => expect(registered.some((r) => r.collectionId === C1 && r.items.length === 1 && registered.indexOf(r) > 1)).toBe(true))
    expect(registered.at(-1)).toMatchObject({ collectionId: C1, items: [{ id: ITEM_A }] })
    expect(look.unequipped.flat()).toEqual([])
  })

  /** Pictures that never arrive, so every list waits on the clock. */
  const picturesHang = () => {
    api.BevyApi.getPreviewThumbnail = async () => await new Promise<string>(() => {})
  }
  /** Ends the waits in `order` (indexes into the waits so far), each settling before the next. */
  const endWaits = async (...order: number[]) => {
    const waits = clock.waits.splice(0)
    for (const at of order) {
      waits[at]()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  it('answers a Backpack query with the list a refresh made while an older answer waited', async () => {
    const s = await session([wearable(ITEM_A, 'Hat'), wearable(ITEM_B, 'Shirt')])
    picturesHang()
    const query = s.page.ask('catalogQuery', { catalog: 'wearables', page: 0, pageSize: 10, requestId: 7 })
    await vi.waitFor(() => expect(clock.waits).toHaveLength(1))
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    await s.poll()
    await vi.waitFor(() => expect(clock.waits).toHaveLength(2))
    await endWaits(1, 0)
    await query
    await vi.waitFor(() => expect(s.page.sent.filter((m) => m.kind === 'catalogPage').length).toBeGreaterThan(0))
    const last = s.page.sent.filter((m) => m.kind === 'catalogPage').at(-1)
    expect(last).toMatchObject({ requestId: 7, items: [expect.objectContaining({ urn: URN_A, name: 'Cap' })] })
    expect(last?.kind === 'catalogPage' ? last.items.map((w) => w.urn) : null).toEqual([URN_A])
  })

  it('sends the newest emote list when an older one finishes last', async () => {
    const s = await session([emote(ITEM_E)])
    picturesHang()
    const list = s.page.ask('getEmotes')
    await vi.waitFor(() => expect(clock.waits).toHaveLength(1))
    s.answer(listing({ ...emote(ITEM_E), name: 'Bow Draft' }))
    await s.poll()
    await vi.waitFor(() => expect(clock.waits).toHaveLength(2))
    await endWaits(1, 0)
    await list
    const lists = s.page.sent.filter((m) => m.kind === 'emotes')
    const last = lists.at(-1)
    expect(last?.kind === 'emotes' ? last.emotes.at(-1)?.name : null).toBe('Bow Draft')
  })

  it('keeps a picture another list was reading when that list is dropped as older', async () => {
    const s = await session([emote(ITEM_E)])
    let arrive = () => {}
    api.BevyApi.getPreviewThumbnail = async () =>
      await new Promise<string>((resolve) => {
        arrive = () => resolve(PICTURE)
      })
    const list = s.page.ask('getEmotes')
    await vi.waitFor(() => expect(clock.waits).toHaveLength(1))
    s.answer(listing({ ...emote(ITEM_E), name: 'Bow Draft' }))
    await s.poll()
    await vi.waitFor(() => expect(clock.waits).toHaveLength(2))
    arrive()
    await list
    await vi.waitFor(() => {
      const last = s.page.sent.filter((m) => m.kind === 'emotes').at(-1)
      expect(last?.kind === 'emotes' ? last.emotes.at(-1) : null).toMatchObject({ name: 'Bow Draft', thumbnail: PICTURE })
    })
  })

  it('counts a listing that never answers as a miss, so the notice shows and other refreshes go on', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(new Promise(() => {}))
    for (let i = 0; i < s.builder.refreshTiming.unreachableAfter; i++) {
      await s.poll()
      await vi.waitFor(() => expect(clock.deadlines.length).toBeGreaterThan(0))
      for (const end of clock.deadlines.splice(0)) end()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(s.updates().at(-1)).toMatchObject({ error: 'unreachable' })
    s.answer(listing(wearable(ITEM_A, 'Cap')))
    await s.poll()
    await vi.waitFor(() => expect(registered.at(-1)?.items.map((i) => JSON.parse(i.metadata).name)).toEqual(['Cap']))
  })

  it('lists a collection once more after a refusal, and ends it only on a second in a row', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(401), listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    await s.poll()
    expect(registered.some((r) => r.failed != null)).toBe(false)
    s.answer(err(401))
    await s.poll()
    expect(registered.some((r) => r.failed != null)).toBe(false)
    await s.poll()
    await vi.waitFor(() => expect(registered.at(-1)).toEqual({ collectionId: C1, items: [], failed: 'no-access' }))
  })

  it('ends a collection only on refusals at least an interval apart', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(401))
    s.builder.nudgeBuilderCollection(C1)
    s.builder.nudgeBuilderCollection(C1)
    await vi.waitFor(() => expect(http.signedBody.mock.calls.length).toBeGreaterThanOrEqual(3))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(registered.some((r) => r.failed != null)).toBe(false)
    await s.poll()
    await vi.waitFor(() => expect(registered.at(-1)).toEqual({ collectionId: C1, items: [], failed: 'no-access' }))
  })

  it('runs the next refresh as a nudge whose own listing failed', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(503), listing(wearable(ITEM_A, 'Hat')))
    s.builder.nudgeBuilderCollection(C1)
    await vi.waitFor(() => expect(http.signedBody.mock.calls.length).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await s.poll()
    await vi.waitFor(() => expect(registered).toHaveLength(2))
  })

  it('keeps polling after the device clock is set back', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    const calls = http.signedBody.mock.calls.length
    now -= 3_600_000
    for (const system of s.page.systems) system(1)
    await vi.waitFor(() => expect(http.signedBody.mock.calls.length).toBe(calls + 1))
  })

  it('takes the not-updating notice down when an unreachable collection is then refused', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(503))
    for (let n = 0; n < 3; n++) await s.poll()
    s.answer(err(401))
    await s.poll()
    await s.poll()
    await vi.waitFor(() => expect(registered.at(-1)).toMatchObject({ failed: 'no-access' }))
    await vi.waitFor(() =>
      expect(s.updates()).toEqual([
        { kind: 'selfPreviewUpdate', updated: [], removed: [], error: 'unreachable' },
        { kind: 'selfPreviewUpdate', updated: [], removed: [] }
      ])
    )
  })

  it('keeps the not-updating notice up when an unreachable collection then fails on an outage', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(503))
    for (let n = 0; n < 3; n++) await s.poll()
    await streams.onItem?.({ kind: 'failed', collectionId: C1, reason: 'unavailable', dropped: [] } satisfies SelfPreviewEvent)
    await vi.waitFor(() => expect(s.page.sent.filter((m) => m.kind === 'selfPreview').at(-1)).toMatchObject({ failures: [{ collectionId: C1, reason: 'unavailable' }] }))
    expect(s.updates()).toEqual([{ kind: 'selfPreviewUpdate', updated: [], removed: [], error: 'unreachable' }])
  })

  it('gives a builder that answers late a longer deadline each time, up to a bound', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(new Promise(() => {}))
    for (let i = 0; i < 4; i++) {
      await s.poll()
      await vi.waitFor(() => expect(clock.deadlines.length).toBeGreaterThan(0))
      for (const end of clock.deadlines.splice(0)) end()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(clock.deadlineMs).toEqual([10_000, 20_000, 40_000, 60_000])
    // and a shorter one again once it answers in time
    s.answer(listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    await vi.waitFor(() => expect(clock.deadlineMs).toHaveLength(5))
    for (const end of clock.deadlines.splice(0)) end()
    await s.poll()
    await vi.waitFor(() => expect(clock.deadlineMs).toHaveLength(6))
    expect(clock.deadlineMs.slice(4)).toEqual([60_000, 30_000])
  })

  it('holds a nudge that came during a backoff and runs it when the backoff ends', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    s.answer(err(429), listing(wearable(ITEM_A, 'Hat')))
    await s.poll()
    const calls = http.signedBody.mock.calls.length
    s.builder.nudgeBuilderCollection(C1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(http.signedBody.mock.calls.length).toBe(calls)
    await s.poll()
    await s.poll()
    await vi.waitFor(() => expect(registered).toHaveLength(2))
  })

  it('reads a worn draft\'s new picture at once and sends the lists again with it', async () => {
    const s = await session([wearable(ITEM_A, 'Hat')])
    let changes = 0
    s.builder.onDraftsChanged(() => changes++)
    const reads: string[] = []
    api.BevyApi.getPreviewThumbnail = async (itemId) => {
      reads.push(itemId)
      return PICTURE
    }
    s.answer(listing(wearable(ITEM_A, 'Hat', 'hat', { 'thumbnail.png': 'bafynewthumb' })))
    s.builder.nudgeBuilderCollection(C1)
    await vi.waitFor(() => expect(changes).toBe(2))
    expect(reads).toEqual([ITEM_A])
  })

  it('runs a nudge that comes while the first load runs once it ends', async () => {
    const { builder } = await load({ ...NONE, builderCollections: [C1] })
    let release = () => {}
    http.signedBody.mockImplementation(async () => listing(wearable(ITEM_A, 'Hat')))
    http.signedBody.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return listing(wearable(ITEM_A, 'Hat'))
    })
    const loading = builder.loadBuilderCollections(on(C1))
    await vi.waitFor(() => expect(http.signedBody).toHaveBeenCalledTimes(1))
    builder.nudgeBuilderCollection(C1)
    release()
    await loading
    await vi.waitFor(() => expect(registered).toHaveLength(2))
  })

  it('keeps an item that left while another collection cannot be listed, until it can', async () => {
    const modules = await load({ ...NONE, builderCollections: [C1, C2] })
    const lists = new Map<string, unknown>([
      [`/v1/collections/${C1}/items`, listing(wearable(ITEM_A, 'Hat'))],
      [`/v1/collections/${C2}/items`, listing()]
    ])
    http.signedBody.mockImplementation(async (url: string) => {
      const reply = lists.get(url.replace(host.builder, ''))
      if (reply instanceof http.HttpError) throw reply
      return reply
    })
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const page = ctxFor((ctx) => modules.selfPreview.registerSelfPreview(ctx))
    await page.ask('hello')
    lists.set(`/v1/collections/${C1}/items`, listing())
    lists.set(`/v1/collections/${C2}/items`, err(503))
    await page.ask('builderCollectionChanged', { collectionId: C1 })
    await vi.waitFor(() => expect(registered).toHaveLength(3))
    expect(registered.at(-1)?.items.map((i) => i.id)).toEqual([ITEM_A])
    expect(look.unequipped.flat()).toEqual([])
  })

  it('never refreshes before the first load ends', async () => {
    const { builder } = await load({ ...NONE, builderCollections: [C1] })
    builder.pollBuilderCollections()
    builder.nudgeBuilderCollection(C1)
    expect(http.signedBody).not.toHaveBeenCalled()
  })
})
