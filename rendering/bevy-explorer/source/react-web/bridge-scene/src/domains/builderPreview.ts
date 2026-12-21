// Builder-collection preview: a self-preview session's unpublished wearables and emotes, listed by
// the builder and handed to the engine, which reads their files under a grant it holds itself. Each
// loaded collection is listed again on a timer, and at once when /create says it changed; a change
// is handed to the engine as the complete list again.
//   from: builder GET /v1/collections/:id/items (signed); SystemApi.getSelfPreviewEventStream (a
//         collection the engine can no longer read); SystemApi.getPreviewThumbnail (draft pictures);
//         ./selfPreview (the poll's frames and the page's builderCollectionChanged)
//   to:   SystemApi.setPreviewCollection; ./collections (primed definitions); ./avatarDraft (a
//         removed draft comes off the look); ./wearables and ./emotes read the drafts;
//         ./selfPreview reports the failures and updates to the page
import { getPlayer } from '@dcl/sdk/players'
import { BevyApi } from '../bevy-api'
import { HttpError, serviceBase, signedBody } from '../http'
import { identity } from '../identity'
import { relay, waitMs } from '../system-helpers'
import { unequip } from './avatarDraft'
import { dropDefs, primeDefs, type ItemDef } from './collections'
import type { PreviewItem, PreviewItemKind } from '@explorer-core/engine/generated'
import type { SelfPreviewFailure, SelfPreviewUpdateMessage } from '@explorer-core/engine/protocol'

const AUDIO = /\.(mp3|ogg)$/i

const THUMBNAILS_AT_ONCE = 4
const THUMBNAIL_WAIT_MS = 3000

/** How often a loaded collection is listed again; tests shorten it. */
export const refreshTiming = {
  intervalMs: 10_000,
  /** For a collection listing more items than `largeCollection`. */
  largeIntervalMs: 30_000,
  largeCollection: 100,
  /** The longest wait after the builder asks to slow down. */
  maxBackoffMs: 60_000,
  /** Failed listings in a row before the page is told the preview is not updating. */
  unreachableAfter: 3
}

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

/** A draft as the Backpack lists it. */
export type Draft = {
  urn: string
  kind: PreviewItemKind
  name: string
  description?: string
  rarity: string
  category: string
  isSmart: boolean
  def: ItemDef
}

/** A draft before the engine names its urn. */
type Unnamed = Omit<Draft, 'urn' | 'def'> & { def: Omit<ItemDef, 'id'> }

type Mapped = { item: PreviewItem; draft: Unnamed; thumbnailHash?: string }

type Kept = { item: PreviewItem; draft: Draft; thumbnailHash?: string }

/** `sent`: every item last handed to the engine, kept or not, which a listing is compared with. */
type Loaded = { id: string; mapped: Kept[]; sent: Mapped[] }

type Update = Omit<SelfPreviewUpdateMessage, 'kind'>

/** The refresh state of a loaded collection. */
type Watch = {
  next: number
  running: boolean
  /** A refresh asked for while one runs: one more runs after it. */
  again: 'poll' | 'nudge' | null
  failures: number
  unreachable: boolean
  backoffMs: number
  /** Items whose listing names a file the engine was not handed yet, by the listing seen: a poll
   *  can list an item between its save and its files' upload, so it waits for a second sighting. */
  held: Map<string, string>
  /** Items a poll applied with new files: an upload slower than two polls was read too early, so
   *  the nudge /create sends after it has the engine read them again. */
  unconfirmed: Set<string>
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
const record = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** Why a collection's listing failed, from its status (0: no answer). */
export function listingFailure(status: number): SelfPreviewFailure['reason'] {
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
  // sorted, so the builder's ordering is not taken for an edit
  const files = Object.entries(contents).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const data = record(raw.data)
  const reps = Array.isArray(data.representations) ? data.representations.map(record) : []
  if (reps.length === 0) return null

  const name = text(raw.name) ?? ''
  const description = text(raw.description)
  const rarity = text(raw.rarity) ?? 'base'
  const thumbnailFile = text(raw.thumbnail)
  const category = text(data.category) ?? 'unknown'
  const common = { name, description: description ?? '', thumbnail: thumbnailFile ?? '', rarity, i18n: [{ code: 'en', text: name }] }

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
  const isSmart = files.some(([file]) => file.toLowerCase() === 'scene.json' || file.toLowerCase().endsWith('/scene.json'))
  return {
    item: { kind, id: id.toLowerCase(), metadata: json, contents: files },
    thumbnailHash: thumbnailFile != null ? contents[thumbnailFile] : undefined,
    draft: {
      kind,
      name,
      description,
      rarity,
      category,
      isSmart,
      def: { name, rarity, thumbnail: thumbnailFile, data: { ...defData, category } }
    }
  }
}

/** Null for an answer that is not a listing. */
async function listItems(builder: string, id: string): Promise<BuilderItem[] | null> {
  const answer = await signedBody<{ data?: unknown }>(`${builder}/v1/collections/${id}/items`)
  return Array.isArray(answer?.data) ? (answer.data as BuilderItem[]) : null
}

let loaded: Loaded[] = []
let failures: SelfPreviewFailure[] = []
let loading: Promise<void> | null = null
// the first load ended for this account: no refresh runs before it
let settled = false
let generation = 0
let changed: (() => void) | null = null
let updated: ((update: Update) => void) | null = null
const watches = new Map<string, Watch>()
// data URLs by item id and thumbnail hash, so an edited thumbnail is read again
const thumbnails = new Map<string, string | null>()
const fetchingThumbnails = new Map<string, Promise<void>>()
const primed = new Set<string>()

identity.onChange(() => {
  generation += 1
  dropDefs('wearables', [...primed])
  dropDefs('emotes', [...primed])
  primed.clear()
  loaded = []
  failures = []
  loading = null
  settled = false
  watches.clear()
  thumbnails.clear()
  fetchingThumbnails.clear()
  changed?.()
})

// the page's hello comes before sign-in on the web; the listing needs the player's signature
identity.onPlayer(() => {
  changed?.()
  draftsChanged()
})

function fail(id: string, reason: SelfPreviewFailure['reason']): void {
  const gone = loaded.find((c) => c.id === id)
  // after an outage the engine keeps the drafts, and whoever wears one still resolves it
  if (gone != null && lostFor(reason)) forget(onlyIn(id, gone.mapped.map((m) => m.draft.urn)))
  loaded = loaded.filter((c) => c.id !== id)
  watches.delete(id)
  failures = [...failures.filter((f) => f.collectionId !== id), { collectionId: id, reason }]
}

function forget(urns: string[]): void {
  dropDefs('wearables', urns)
  dropDefs('emotes', urns)
  for (const urn of urns) primed.delete(urn)
}

const lostFor = (reason: SelfPreviewFailure['reason']): boolean => reason === 'no-access' || reason === 'not-found'

/** `urns` but those another loaded collection holds: an item moved between two previewed
 *  collections keeps its urn. */
function onlyIn(id: string, urns: string[]): string[] {
  const elsewhere = new Set(loaded.filter((c) => c.id !== id).flatMap((c) => c.mapped.map((m) => m.draft.urn)))
  return urns.filter((urn) => !elsewhere.has(urn))
}

/** `id` failed: a collection lost for good takes its drafts off the look first. */
async function drop(id: string, reason: SelfPreviewFailure['reason'], started: number): Promise<void> {
  const current = loaded.find((c) => c.id === id)
  if (current != null && lostFor(reason)) await unequip(onlyIn(id, current.mapped.map((k) => k.draft.urn)))
  if (started !== generation) return
  fail(id, reason)
  changed?.()
  draftsChanged()
}

function draftsChanged(): void {
  for (const listener of draftsChangedListeners) listener()
}

function prime(collection: Loaded): void {
  for (const m of collection.mapped) primed.add(m.draft.urn)
  primeDefs('wearables', collection.mapped.filter((m) => m.draft.kind === 'wearable').map((m) => m.draft.def))
  primeDefs('emotes', collection.mapped.filter((m) => m.draft.kind === 'emote').map((m) => m.draft.def))
}

/** Null when the account changed meanwhile, so nothing of the old account's reaches the engine. */
async function loadOne(builder: string, id: string, started: number): Promise<Loaded | SelfPreviewFailure | null> {
  let listed: BuilderItem[]
  try {
    listed = (await listItems(builder, id)) ?? []
  } catch (e) {
    return { collectionId: id, reason: listingFailure(statusOf(e)) }
  }
  const mapped = listed.flatMap((raw) => mapItem(raw) ?? [])
  if (started !== generation) return null
  let urns: Partial<Record<string, string>>
  try {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: mapped.map((m) => m.item) })
    if (result?.status === 'failed') return { collectionId: id, reason: result.reason }
    urns = result?.urns ?? {}
  } catch (e) {
    console.error('[builderPreview] the engine refused a collection', String(e))
    return { collectionId: id, reason: 'unavailable' }
  }
  const kept = named(mapped, urns)
  const left = listed.length - kept.length
  if (left > 0) console.log(`[builderPreview] ${left} item(s) of a collection can't be previewed`)
  return { id, mapped: kept, sent: mapped }
}

/** The items the engine named, each with its urn; one it left out has none. */
function named(mapped: Mapped[], urns: Partial<Record<string, string>>): Kept[] {
  return mapped.flatMap((m): Kept[] => {
    const urn = urns[m.item.id]
    return urn == null ? [] : [{ ...m, draft: { ...m.draft, urn, def: { ...m.draft.def, id: urn } } }]
  })
}

/** Loads the session's builder collections once per account, one after another in launch order;
 *  nothing while no player is signed in. */
export async function loadBuilderCollections(ids: string[]): Promise<void> {
  if (ids.length === 0 || getPlayer()?.userId == null) return
  loading ??= (async () => {
    const started = generation
    // a builder the engine sends no grant to gets no signed listing either: it could replay it
    const trusted = (await BevyApi.getSelfPreview?.().catch(() => null))?.builderTrusted === true
    if (BevyApi.setPreviewCollection == null || !trusted) {
      failures = ids.map((collectionId) => ({ collectionId, reason: 'unavailable' }))
      return
    }
    const builder = await serviceBase('builderApi').catch(() => null)
    const next: Loaded[] = []
    const failed: SelfPreviewFailure[] = []
    for (const id of ids) {
      const result = builder == null ? { collectionId: id, reason: 'unavailable' as const } : await loadOne(builder, id, started)
      if (result == null || started !== generation) return
      if ('reason' in result) failed.push(result)
      else {
        prime(result)
        next.push(result)
      }
    }
    loaded = next
    failures = failed
    settled = true
    const now = Date.now()
    for (const c of next) watches.set(c.id, newWatch(now, c))
  })()
  await loading
}

function newWatch(now: number, c: Loaded): Watch {
  const watch: Watch = {
    next: 0,
    running: false,
    again: null,
    failures: 0,
    unreachable: false,
    backoffMs: 0,
    held: new Map(),
    unconfirmed: new Set()
  }
  watch.next = now + intervalOf(watch, c)
  return watch
}

function intervalOf(watch: Watch, c: Loaded | undefined): number {
  const base = (c?.sent.length ?? 0) > refreshTiming.largeCollection ? refreshTiming.largeIntervalMs : refreshTiming.intervalMs
  return Math.max(base, watch.backoffMs)
}

/** Per frame: lists again the first loaded collection, in launch order, whose interval ran out. On
 *  the wall clock, so the first frame of a tab shown again polls at once. */
export function pollBuilderCollections(): void {
  if (!settled) return
  const now = Date.now()
  const due = loaded.find((c) => {
    const watch = watches.get(c.id)
    return watch != null && !watch.running && now >= watch.next
  })
  if (due != null) void refresh(due.id, 'poll')
}

/** /create saved a change to `id`: lists it again now. An id this session did not load is ignored. */
export function nudgeBuilderCollection(id: string): void {
  const watch = watches.get(id)
  // a builder that asked to slow down is asked again only when the backoff runs out
  if (settled && watch != null && (watch.backoffMs === 0 || Date.now() >= watch.next)) void refresh(id, 'nudge')
}

async function refresh(id: string, why: 'poll' | 'nudge'): Promise<void> {
  const watch = watches.get(id)
  if (watch == null) return
  if (watch.running) {
    if (why === 'nudge' || watch.again == null) watch.again = why
    return
  }
  watch.running = true
  const started = generation
  try {
    await refreshOnce(id, why, watch, started)
  } catch (e) {
    console.error('[builderPreview] refreshing a collection failed', String(e))
  } finally {
    watch.running = false
    watch.next = Date.now() + intervalOf(watch, loaded.find((c) => c.id === id))
    const again = watch.again
    watch.again = null
    if (again != null && started === generation && watches.get(id) === watch) void refresh(id, again)
  }
}

const sighting = (m: Mapped): string => JSON.stringify([m.item, m.thumbnailHash ?? null])

async function refreshOnce(id: string, why: 'poll' | 'nudge', watch: Watch, started: number): Promise<void> {
  const builder = await serviceBase('builderApi').catch(() => null)
  if (builder == null) return missed(watch)
  let listed: BuilderItem[] | null
  try {
    listed = await listItems(builder, id)
  } catch (e) {
    if (started !== generation) return
    const status = statusOf(e)
    const reason = listingFailure(status)
    if (lostFor(reason)) return await lose(id, reason, started)
    if (status === 429) {
      const base = intervalOf(watch, loaded.find((c) => c.id === id))
      watch.backoffMs = Math.min(refreshTiming.maxBackoffMs, base * 2)
    }
    return missed(watch)
  }
  // an answer that is not a listing would read as every draft deleted
  if (listed == null) return missed(watch)
  const current = loaded.find((c) => c.id === id)
  if (started !== generation || current == null) return
  const mapped = listed.flatMap((raw) => mapItem(raw) ?? [])
  const before = new Map(current.sent.map((m) => [m.item.id, m]))
  const knownFiles = new Set(current.sent.flatMap((m) => m.item.contents.map(([, hash]) => hash)))
  const send: Mapped[] = []
  const applied: Mapped[] = []
  const withNewFiles = new Set<string>()
  const held = new Map<string, string>()
  for (const m of mapped) {
    const previous = before.get(m.item.id)
    const seen = sighting(m)
    if (previous != null && sighting(previous) === seen) {
      send.push(previous)
      continue
    }
    const newFile = m.item.contents.some(([, hash]) => !knownFiles.has(hash))
    if (why === 'poll' && newFile && watch.held.get(m.item.id) !== seen) {
      held.set(m.item.id, seen)
      if (previous != null) send.push(previous)
      continue
    }
    send.push(m)
    applied.push(m)
    if (newFile) withNewFiles.add(m.item.id)
  }
  watch.held = held
  const listedIds = new Set(mapped.map((m) => m.item.id))
  const removed = current.mapped.filter((k) => !listedIds.has(k.item.id))
  const unsent = current.sent.some((m) => !listedIds.has(m.item.id))
  const reread = why === 'nudge' && watch.unconfirmed.size > 0
  if (applied.length === 0 && !unsent && !reread) return reached(watch, false)

  if (removed.length > 0) await unequip(onlyIn(id, removed.map((k) => k.draft.urn)))
  if (started !== generation) return
  let urns: Partial<Record<string, string>>
  try {
    const items = send.map((m) => m.item)
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items, ...(reread ? { reread } : {}) })
    if (started !== generation) return
    if (result?.status === 'failed') return await drop(id, result.reason, started)
    urns = result?.urns ?? {}
  } catch (e) {
    // the builder answered; the next poll tries again
    console.error('[builderPreview] the engine refused a refresh', String(e))
    return
  }
  if (why === 'nudge') watch.unconfirmed.clear()
  else for (const itemId of withNewFiles) watch.unconfirmed.add(itemId)
  if (started !== generation || !loaded.includes(current)) return
  const kept = named(send, urns)
  const keptUrns = new Set(kept.map((k) => k.draft.urn))
  forget(onlyIn(id, current.mapped.map((k) => k.draft.urn).filter((urn) => !keptUrns.has(urn))))
  const next: Loaded = { id, mapped: kept, sent: send }
  loaded = loaded.map((c) => (c === current ? next : c))
  prime(next)
  const appliedIds = new Set(applied.map((m) => m.item.id))
  for (const key of thumbnails.keys()) {
    const itemId = key.slice(0, key.indexOf(':'))
    if (appliedIds.has(itemId) || removed.some((k) => k.item.id === itemId)) thumbnails.delete(key)
  }
  draftsChanged()
  const update: Update = {
    updated: applied.filter((m) => urns[m.item.id] != null).map((m) => m.draft.name),
    removed: removed.map((k) => k.draft.name)
  }
  const told = update.updated.length > 0 || update.removed.length > 0
  if (told) updated?.(update)
  reached(watch, told)
}

/** The builder answered. A page told the preview is not updating is told it is again, unless an
 *  update just said so. */
function reached(watch: Watch, told: boolean): void {
  watch.failures = 0
  watch.backoffMs = 0
  if (!watch.unreachable) return
  watch.unreachable = false
  // the page has one notice for every collection
  if (!told && ![...watches.values()].some((w) => w.unreachable)) updated?.({ updated: [], removed: [] })
}

function missed(watch: Watch): void {
  watch.failures += 1
  if (watch.failures < refreshTiming.unreachableAfter || watch.unreachable) return
  watch.unreachable = true
  updated?.({ updated: [], removed: [], error: 'unreachable' })
}

/** The account can no longer read `id`, or it is gone: its drafts come off the look and out of the
 *  engine, and it is no longer listed. */
async function lose(id: string, reason: SelfPreviewFailure['reason'], started: number): Promise<void> {
  if (!loaded.some((c) => c.id === id)) return
  await drop(id, reason, started)
  if (started !== generation) return
  // with no item listed the engine renews no grant for it
  await BevyApi.setPreviewCollection?.({ collectionId: id, items: [] }).catch((e: unknown) => {
    console.error('[builderPreview] the engine refused to drop a collection', String(e))
  })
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

/** Asks the engine for the pictures `mapped` lacks, a few at a time; a late one sends the lists
 *  again. */
async function fetchThumbnails(mapped: Kept[]): Promise<void> {
  const read = BevyApi.getPreviewThumbnail
  if (read == null) return
  const started = generation
  const missing = mapped.filter((m) => m.thumbnailHash != null && !thumbnails.has(thumbnailKey(m)) && !fetchingThumbnails.has(thumbnailKey(m)))
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < missing.length) {
      const m = missing[next++]
      const key = thumbnailKey(m)
      const fetching = read(m.item.id)
        .then((url) => {
          if (started === generation) thumbnails.set(key, typeof url === 'string' && url.startsWith('data:image/') ? url : null)
        })
        .catch(() => {
          if (started === generation) thumbnails.set(key, null)
        })
        .finally(() => fetchingThumbnails.delete(key))
      fetchingThumbnails.set(key, fetching)
      await fetching
    }
  }
  await Promise.all(Array.from({ length: Math.min(THUMBNAILS_AT_ONCE, missing.length) }, worker))
}

/** The drafts of `kind`, collections in launch order and items in the builder's order. Pictures not
 *  read within a short wait come later, through onDraftsChanged. */
export async function builderDrafts(ids: string[], kind: PreviewItemKind): Promise<Draft[]> {
  await loadBuilderCollections(ids)
  const mapped = loaded.flatMap((c) => c.mapped.filter((m) => m.draft.kind === kind))
  const started = generation
  let waited = false
  const all = fetchThumbnails(mapped).then(() => {
    if (waited && started === generation) for (const listener of draftsChangedListeners) listener()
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

/** `onChange` runs when the failures change after the first load, or the account changes;
 *  `onUpdate` when a refresh applied a change, or the builder stopped or started answering again. */
export function registerBuilderPreview(onChange: () => void, onUpdate: (update: Update) => void): void {
  changed = onChange
  updated = onUpdate
  if (BevyApi.getSelfPreviewEventStream != null) {
    const open = BevyApi.getSelfPreviewEventStream
    relay(
      'selfPreviewEvents',
      async () => await open(),
      async (event) => {
        if (event.kind !== 'failed' || !loaded.some((c) => c.id === event.collectionId)) return
        // the engine took the drafts out already
        await drop(event.collectionId, event.reason ?? 'unavailable', generation)
      }
    )
  }
}
