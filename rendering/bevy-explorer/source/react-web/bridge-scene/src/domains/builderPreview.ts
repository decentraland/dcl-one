// Builder-collection preview: a self-preview session's unpublished wearables and emotes, listed by
// the builder and handed to the engine, which reads their files under a grant it holds itself.
//   from: builder GET /v1/collections/:id/items (signed); SystemApi.getSelfPreviewEventStream (a
//         collection the engine can no longer read); SystemApi.getPreviewThumbnail (draft pictures)
//   to:   SystemApi.setPreviewCollection; ./collections (primed definitions); ./wearables and
//         ./emotes read the drafts; ./selfPreview reports the failures to the page
import { getPlayer } from '@dcl/sdk/players'
import { BevyApi } from '../bevy-api'
import { HttpError, serviceBase, signedBody } from '../http'
import { identity } from '../identity'
import { relay, waitMs } from '../system-helpers'
import { dropDefs, primeDefs, type ItemDef } from './collections'
import type { PreviewItem, PreviewItemKind, SelfPreviewOptions } from '@explorer-core/engine/generated'
import type { SelfPreviewFailure } from '@explorer-core/engine/protocol'

const AUDIO = /\.(mp3|ogg)$/i

const THUMBNAILS_AT_ONCE = 4
const THUMBNAIL_WAIT_MS = 3000

/** A builder item as `/v1/collections/:id/items` lists it; unchecked JSON. */
export type BuilderItem = {
  id?: unknown
  name?: unknown
  description?: unknown
  rarity?: unknown
  type?: unknown
  thumbnail?: unknown
  data?: unknown
  contents?: unknown
}

/** The session's builder collections and whether the engine sends their builder a grant. */
export type BuilderSession = Pick<SelfPreviewOptions, 'builderCollections' | 'builderTrusted'>

/** A draft as the Backpack lists it; a draft with no rarity has none. */
export type Draft = {
  urn: string
  kind: PreviewItemKind
  name: string
  description?: string
  rarity?: string
  category: string
  isSmart: boolean
  def: ItemDef
}

/** A draft before the engine names its urn and tells whether it is smart. */
type Unnamed = Omit<Draft, 'urn' | 'def' | 'isSmart'> & { def: Omit<ItemDef, 'id'> }

type Mapped = { item: PreviewItem; draft: Unnamed; thumbnailHash?: string }

type Kept = { item: PreviewItem; draft: Draft; thumbnailHash?: string }

type Loaded = { id: string; mapped: Kept[] }

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
const record = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** Why a collection's listing failed, from its status (0: no answer) and body. */
export function listingFailure(status: number, body = ''): SelfPreviewFailure['reason'] {
  // the builder refuses a signature stamped too far from its own clock
  if (status === 401 && body.includes('Expired signature')) return 'clock'
  if (status === 401 || status === 403) return 'no-access'
  if (status === 404) return 'not-found'
  return 'unavailable'
}

const statusOf = (e: unknown): number => (e instanceof HttpError ? e.status : 0)

/** An item's metadata in the catalyst's wearable or emote shape, the engine's message for it and
 *  the Backpack's draft; null for an item with no kind or representations. */
export function mapItem(raw: BuilderItem): Mapped | null {
  const id = text(raw.id)
  const kind = raw.type === 'wearable' || raw.type === 'emote' ? raw.type : null
  if (id == null || kind == null) return null
  const contents = Object.fromEntries(
    Object.entries(record(raw.contents)).filter((entry): entry is [string, string] => entry[0] !== '' && typeof entry[1] === 'string')
  )
  const files = Object.entries(contents)
  const data = record(raw.data)
  const reps = Array.isArray(data.representations) ? data.representations.map(record) : []
  if (reps.length === 0) return null

  const name = text(raw.name) ?? ''
  const description = text(raw.description)
  const rarity = text(raw.rarity)
  const thumbnailFile = text(raw.thumbnail)
  const category = text(data.category) ?? 'unknown'
  const common = { name, description: description ?? '', thumbnail: thumbnailFile ?? '', ...(rarity != null ? { rarity } : {}), i18n: [{ code: 'en', text: name }] }

  let metadata: object
  let defData: ItemDef['data']
  if (kind === 'wearable') {
    const representations = reps.map((r) => ({
      ...r,
      bodyShapes: strings(r.bodyShapes),
      mainFile: text(r.mainFile) ?? '',
      contents: strings(r.contents),
      overrideHides: strings(r.overrideHides),
      overrideReplaces: strings(r.overrideReplaces)
    }))
    const wearableData = { ...data, category, tags: strings(data.tags), hides: strings(data.hides), replaces: strings(data.replaces), representations }
    metadata = { ...common, data: wearableData }
    defData = wearableData
  } else {
    // Builder emotes keep only one audio file outside the representations; the engine plays the one a
    // representation lists.
    const audio = Object.keys(contents).find((file) => AUDIO.test(file))
    const representations = reps.map((r) => {
      const repContents = strings(r.contents)
      return {
        bodyShapes: strings(r.bodyShapes),
        mainFile: text(r.mainFile) ?? '',
        contents: audio != null && !repContents.some((f) => AUDIO.test(f)) ? [...repContents, audio] : repContents
      }
    })
    metadata = { ...common, emoteDataADR74: { category, representations, tags: strings(data.tags), loop: data.loop === true } }
    defData = { representations }
  }
  const json = JSON.stringify(metadata)
  return {
    item: { kind, id: id.toLowerCase(), metadata: json, contents: files },
    thumbnailHash: thumbnailFile != null ? contents[thumbnailFile] : undefined,
    draft: {
      kind,
      name,
      description,
      rarity,
      category,
      def: { name, rarity, thumbnail: thumbnailFile, data: { ...defData, category } }
    }
  }
}

async function listItems(builder: string, id: string): Promise<BuilderItem[]> {
  const answer = await signedBody<{ data?: unknown }>(`${builder}/v1/collections/${id}/items`)
  return Array.isArray(answer?.data) ? (answer.data as BuilderItem[]) : []
}

let loaded: Loaded[] = []
let failures: SelfPreviewFailure[] = []
let loading: Promise<void> | null = null
// the collections of the load under way, which a failure meanwhile leaves out
let landing: { next: Loaded[]; failed: SelfPreviewFailure[] } | null = null
// what the last finished load left, so a run that changes it tells the page; null before the first
let lastOutcome: string | null = null
let generation = 0
let changed: (() => void) | null = null
// data URLs by item id and thumbnail hash, so an edited thumbnail is read again
const thumbnails = new Map<string, string | null>()
const fetchingThumbnails = new Map<string, Promise<void>>()
// failed reads by key: a picture is read again a while later until it has failed this often
const thumbnailFailures = new Map<string, number>()
// pictures to read again, together, when the retry wait ends
const retryingThumbnails = new Map<string, Kept>()
let retryWaiting = false
// the engine signs a refused grant again up to three times, 30 s apart; a picture outlasts that
const THUMBNAIL_TRIES = 4
const THUMBNAIL_RETRY_MS = 30_000
const primed = new Set<string>()
// the scene's fetch has no deadline of its own, and a listing that never answers would hold every
// Backpack and emote query
const LISTING_TIMEOUT_MS = 10_000
// a collection the engine fails as unavailable is loaded again this long after, a few times: each
// load costs grants and probes, and rebuilds whoever wears its drafts
const RELOAD_WAIT_MS = 30_000
const RELOAD_TRIES = 3
const reloads = new Map<string, number>()

// whether the session named builder collections, known before the first player signs in
let asked = false

function reset(): void {
  generation += 1
  dropDefs('wearables', [...primed])
  dropDefs('emotes', [...primed])
  primed.clear()
  loaded = []
  failures = []
  loading = null
  landing = null
  lastOutcome = null
  reloads.clear()
  thumbnails.clear()
  fetchingThumbnails.clear()
  thumbnailFailures.clear()
  retryingThumbnails.clear()
  retryWaiting = false
}

identity.onChange(() => {
  reset()
  changed?.()
})

// The page's hello comes before sign-in on the web, and the engine drops every draft at sign-out,
// so each sign-in loads them again, the same account's too.
identity.onPlayer(() => {
  if (!asked) return
  reset()
  changed?.()
  for (const listener of draftsChangedListeners) listener()
})

/** Forgets a collection's drafts, so an equipped one no longer resolves. */
function drop(collection: Loaded): void {
  const urns = collection.mapped.map((m) => m.draft.urn)
  for (const urn of urns) primed.delete(urn)
  dropDefs('wearables', urns)
  dropDefs('emotes', urns)
}

/** Whether the failure is news: the collection was loaded, or is being loaded. */
function fail(id: string, reason: SelfPreviewFailure['reason']): boolean {
  const failure = { collectionId: id, reason }
  if (landing != null) {
    const inLoad = landing.next.find((c) => c.id === id)
    if (inLoad != null) {
      drop(inLoad)
      landing.next = landing.next.filter((c) => c !== inLoad)
      landing.failed.push(failure)
      return false
    }
  }
  const gone = loaded.find((c) => c.id === id)
  if (gone == null) return false
  drop(gone)
  loaded = loaded.filter((c) => c !== gone)
  failures = [...failures.filter((f) => f.collectionId !== id), failure]
  if (reason === 'unavailable') reloadLater(id)
  return true
}

/** The builder may answer again: after a wait, and once the load under way ends, the next query
 *  loads `id` again, and the lists are sent again so that one comes. */
function reloadLater(id: string): void {
  const tries = reloads.get(id) ?? 0
  if (tries >= RELOAD_TRIES) return
  reloads.set(id, tries + 1)
  const started = generation
  void waitMs(RELOAD_WAIT_MS).then(async () => {
    await loading
    if (started !== generation || loaded.some((c) => c.id === id)) return
    loading = null
    draftsChanged()
  })
}

const TIMED_OUT = Symbol('timed out')

function prime(collection: Loaded): void {
  for (const m of collection.mapped) primed.add(m.draft.urn)
  primeDefs('wearables', collection.mapped.filter((m) => m.draft.kind === 'wearable').map((m) => m.draft.def))
  primeDefs('emotes', collection.mapped.filter((m) => m.draft.kind === 'emote').map((m) => m.draft.def))
}

/** Null when the account changed meanwhile, so nothing of the old account's reaches the engine. */
async function loadOne(builder: string, id: string, started: number): Promise<Loaded | SelfPreviewFailure | null> {
  let listed: BuilderItem[]
  try {
    const answer = await Promise.race([listItems(builder, id), waitMs(LISTING_TIMEOUT_MS).then((): typeof TIMED_OUT => TIMED_OUT)])
    if (answer === TIMED_OUT) return { collectionId: id, reason: 'unavailable' }
    listed = answer
  } catch (e) {
    return { collectionId: id, reason: listingFailure(statusOf(e), e instanceof HttpError ? e.body : '') }
  }
  const mapped = listed.flatMap((raw) => mapItem(raw) ?? [])
  if (started !== generation) return null
  let urns: Partial<Record<string, string>>
  let smart: Set<string>
  try {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: mapped.map((m) => m.item) })
    if (result?.status === 'failed') return { collectionId: id, reason: result.reason }
    urns = result?.urns ?? {}
    smart = new Set(result?.smart ?? [])
  } catch (e) {
    console.error('[builderPreview] the engine refused a collection', String(e))
    return { collectionId: id, reason: 'unavailable' }
  }
  // the engine names each item it kept; one it left out has no urn
  const kept = mapped.flatMap((m): Kept[] => {
    const urn = urns[m.item.id]
    return urn == null ? [] : [{ ...m, draft: { ...m.draft, urn, isSmart: smart.has(m.item.id), def: { ...m.draft.def, id: urn } } }]
  })
  const left = listed.length - kept.length
  if (left > 0) console.log(`[builderPreview] ${left} item(s) of a collection can't be previewed`)
  return { id, mapped: kept }
}

/** Loads the session's builder collections once per account, one after another in launch order;
 *  nothing while no player is signed in. A load with an unavailable collection runs again on the
 *  next call, for the collections not loaded yet, and tells the page when that changes them. */
export async function loadBuilderCollections(session: BuilderSession): Promise<void> {
  const ids = session.builderCollections
  if (ids.length === 0) return
  asked = true
  if (getPlayer()?.userId == null) return
  loading ??= (async () => {
    const started = generation
    // a builder the engine sends no grant to gets no signed listing either: it could replay it
    if (BevyApi.setPreviewCollection == null || !session.builderTrusted) {
      failures = ids.map((collectionId) => ({ collectionId, reason: 'unavailable' }))
      return
    }
    const builder = await serviceBase('builderApi').catch(() => null)
    const load = { next: [] as Loaded[], failed: [] as SelfPreviewFailure[] }
    landing = load
    for (const id of ids) {
      const kept = loaded.find((c) => c.id === id)
      if (kept != null) {
        load.next.push(kept)
        continue
      }
      const result = builder == null ? { collectionId: id, reason: 'unavailable' as const } : await loadOne(builder, id, started)
      if (result == null || started !== generation) return
      if ('reason' in result) load.failed.push(result)
      else {
        prime(result)
        load.next.push(result)
      }
    }
    if (landing === load) landing = null
    for (const old of loaded) if (!load.next.some((c) => c.id === old.id)) drop(old)
    loaded = load.next
    failures = ids.flatMap((id) => load.failed.find((f) => f.collectionId === id) ?? [])
    if (failures.some((f) => f.reason === 'unavailable')) loading = null
    const outcome = JSON.stringify([loaded.map((c) => c.id), failures])
    const news = lastOutcome != null && outcome !== lastOutcome
    lastOutcome = outcome
    // only on a difference: each listener queries again, which would otherwise loop
    if (news) {
      changed?.()
      draftsChanged()
    }
  })()
  await loading
}

/** The collections that could not be loaded, for the page. */
export function builderFailures(): SelfPreviewFailure[] {
  return failures
}

const thumbnailKey = (m: Kept): string => `${m.item.id}:${m.thumbnailHash ?? ''}`

function withThumbnail(m: Kept): Draft {
  const url = thumbnails.get(thumbnailKey(m))
  m.draft.def.thumbnailUrl = url ?? undefined
  return m.draft
}

function draftsChanged(): void {
  for (const listener of draftsChangedListeners) listener()
}

/** Reads the failed pictures again after a wait, all at once; the lists are sent again once if any
 *  arrived. */
function retryThumbnail(key: string, m: Kept, started: number): void {
  retryingThumbnails.set(key, m)
  if (retryWaiting) return
  retryWaiting = true
  void waitMs(THUMBNAIL_RETRY_MS).then(async () => {
    if (started !== generation) return
    retryWaiting = false
    const due = [...retryingThumbnails.values()]
    retryingThumbnails.clear()
    await fetchThumbnails(due)
    if (started === generation && due.some((d) => thumbnails.get(thumbnailKey(d)) != null)) draftsChanged()
  })
}

/** Asks the engine for the pictures `mapped` lacks, a few at a time, and waits for those another
 *  query is already reading. */
async function fetchThumbnails(mapped: Kept[]): Promise<void> {
  const read = BevyApi.getPreviewThumbnail
  if (read == null) return
  const started = generation
  const reading: Array<Promise<void>> = []
  // every key is marked before the first read, so a query meanwhile waits for it instead
  const missing: Array<{ m: Kept; key: string; settle: () => void; marker: Promise<void> }> = []
  for (const m of mapped) {
    const key = thumbnailKey(m)
    const inFlight = fetchingThumbnails.get(key)
    if (inFlight != null) reading.push(inFlight)
    if (m.thumbnailHash == null || thumbnails.has(key) || inFlight != null || retryingThumbnails.has(key)) continue
    let settle = (): void => {}
    const marker = new Promise<void>((resolve) => (settle = resolve))
    fetchingThumbnails.set(key, marker)
    missing.push({ m, key, settle, marker })
  }
  const failed = (key: string, m: Kept): void => {
    // another read may have got it meanwhile
    if (thumbnails.get(key) != null) return
    const failures = (thumbnailFailures.get(key) ?? 0) + 1
    thumbnailFailures.set(key, failures)
    if (failures >= THUMBNAIL_TRIES) thumbnails.set(key, null)
    else retryThumbnail(key, m, started)
  }
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < missing.length) {
      const { m, key, settle, marker } = missing[next++]
      if (started === generation) {
        try {
          // the engine answers null when it could not read the picture, so it counts as a failure
          const url = await read(m.item.id)
          if (started === generation) {
            if (typeof url === 'string' && url.startsWith('data:image/')) thumbnails.set(key, url)
            else failed(key, m)
          }
        } catch {
          if (started === generation) failed(key, m)
        }
      }
      // a reset meanwhile may have marked this key for the next account
      if (fetchingThumbnails.get(key) === marker) fetchingThumbnails.delete(key)
      settle()
    }
  }
  await Promise.all([...reading, ...Array.from({ length: Math.min(THUMBNAILS_AT_ONCE, missing.length) }, worker)])
}

/** The drafts of `kind`, collections in launch order and items in the builder's order. Pictures not
 *  read within a short wait come later, through onDraftsChanged. */
export async function builderDrafts(session: BuilderSession, kind: PreviewItemKind): Promise<Draft[]> {
  await loadBuilderCollections(session)
  const mapped = loaded.flatMap((c) => c.mapped.filter((m) => m.draft.kind === kind))
  const started = generation
  let waited = false
  const all = fetchThumbnails(mapped).then(() => {
    if (waited && started === generation) draftsChanged()
  })
  await Promise.race([all, waitMs(THUMBNAIL_WAIT_MS)])
  waited = true
  return mapped.map(withThumbnail)
}

const draftsChangedListeners: Array<() => void> = []

/** Runs `listener` when drafts already sent changed: their pictures arrived late, or a collection
 *  failed. */
export function onDraftsChanged(listener: () => void): void {
  draftsChangedListeners.push(listener)
}

/** `onChange` runs when the failures change after the first load, or the account changes. */
export function registerBuilderPreview(onChange: () => void): void {
  changed = onChange
  if (BevyApi.getSelfPreviewEventStream != null) {
    const open = BevyApi.getSelfPreviewEventStream
    relay(
      'selfPreviewEvents',
      async () => await open(),
      (event) => {
        if (event.kind !== 'failed' || !fail(event.collectionId, event.reason ?? 'unavailable')) return
        changed?.()
        draftsChanged()
      }
    )
  }
}
