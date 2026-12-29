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
import type { PreviewItem, PreviewItemKind, SelfPreviewOptions } from '@explorer-core/engine/generated'
import type { SelfPreviewFailure, SelfPreviewUpdateMessage } from '@explorer-core/engine/protocol'

const AUDIO = /\.(mp3|ogg)$/i

const THUMBNAILS_AT_ONCE = 4
const THUMBNAIL_WAIT_MS = 3000

/** How often a loaded collection is listed again. */
export const refreshTiming = {
  intervalMs: 10_000,
  /** For a collection listing more items than `largeCollection`. */
  largeIntervalMs: 30_000,
  largeCollection: 100,
  /** The longest wait after the builder asks to slow down. */
  maxBackoffMs: 60_000,
  /** Failed listings in a row before the page is told the preview is not updating. */
  unreachableAfter: 3,
  /** The longest a refresh waits for a listing: the scene's fetch has no deadline of its own, and
   *  one that never answers would hold every collection's refresh. */
  listingTimeoutMs: 10_000,
  /** The longest a slow builder's listing deadline grows to, doubling after each timeout. */
  maxListingTimeoutMs: 60_000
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
  /** A nudge not carried out yet (it came during a 429 backoff, or its listing failed): the next
   *  refresh runs as that nudge. */
  nudged: boolean
  /** When the first of a run of refusals came: a 401 can also come from a clock step or a node
   *  outage, so the preview ends only on another one at least an interval later. */
  refusedAt: number | null
  /** This collection's listing deadline. */
  deadlineMs: number
  /** Items whose listing names a file the engine was not handed yet, by the listing seen: a poll
   *  can list an item between its save and its files' upload, so it waits for a second sighting. */
  held: Map<string, string>
}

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
  // sorted, so the builder's ordering is not taken for an edit
  const files = Object.entries(contents).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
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
// the collections of the load under way, which a failure meanwhile leaves out
let landing: { next: Loaded[]; failed: SelfPreviewFailure[] } | null = null
// what the last finished load left, so a run that changes it tells the page; null before the first
let lastOutcome: string | null = null
let generation = 0
let changed: (() => void) | null = null
let updated: ((update: Update) => void) | null = null
const watches = new Map<string, Watch>()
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
const TIMED_OUT = Symbol('timed out')
// an unavailable collection is loaded again this long after; one the engine failed, a few times
// only: each load costs grants and probes, and rebuilds whoever wears its drafts
const RELOAD_WAIT_MS = 30_000
const RELOAD_TRIES = 3
const reloads = new Map<string, number>()
// unavailable collections no load lists until their wait ends, with the failure they keep meanwhile
const holding = new Map<string, SelfPreviewFailure>()

// whether the session named builder collections, known before the first player signs in
let asked = false
// a collection failed while the page was told the preview is not updating: it still isn't
let failedUnreachable = false
// nudges that came before the first load ended, run once it has
const earlyNudges = new Set<string>()

function reset(): void {
  generation += 1
  dropDefs('wearables', [...primed])
  dropDefs('emotes', [...primed])
  primed.clear()
  loaded = []
  failures = []
  loading = null
  settled = false
  landing = null
  const wasUnreachable = failedUnreachable || [...watches.values()].some((w) => w.unreachable)
  watches.clear()
  earlyNudges.clear()
  failedUnreachable = false
  lastOutcome = null
  if (wasUnreachable) updated?.({ updated: [], removed: [] })
  reloads.clear()
  holding.clear()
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
  draftsChanged()
})

/** `id` is no longer refreshed; the `dropped` urns the engine took out are forgotten. After an
 *  outage the engine keeps the drafts, and whoever wears one still resolves it. Whether the
 *  failure is news: the collection was loaded; one still loading is left out of its load. */
function fail(id: string, reason: SelfPreviewFailure['reason'], dropped: string[], watch = watches.get(id)): boolean {
  forget(dropped)
  const failure = { collectionId: id, reason }
  const inLoad = landing?.next.find((c) => c.id === id)
  if (landing != null && inLoad != null) {
    landing.next = landing.next.filter((c) => c !== inLoad)
    landing.failed.push(failure)
    if (reason === 'unavailable') hold(failure, true)
    return false
  }
  if (!loaded.some((c) => c.id === id)) return false
  loaded = loaded.filter((c) => c.id !== id)
  watches.delete(id)
  failures = [...failures.filter((f) => f.collectionId !== id), failure]
  // the reload that brings it back then differs, and tells the page
  lastOutcome = JSON.stringify([loaded.map((c) => c.id), failures])
  if (reason === 'unavailable') hold(failure, true)
  if (watch?.unreachable !== true) return true
  // a refusal is an answer, so the builder is reachable; after an outage it still isn't
  if (reason === 'unavailable') failedUnreachable = true
  else cleared()
  return true
}

function forget(urns: string[]): void {
  dropDefs('wearables', urns)
  dropDefs('emotes', urns)
  for (const urn of urns) primed.delete(urn)
}

/** The engine failed `id`; the `dropped` urns it took out come off the look too. */
async function drop(id: string, reason: SelfPreviewFailure['reason'], dropped: string[], started: number): Promise<void> {
  // stopped first: a poll while the unequip waits on its lookup would sign for it again
  const watch = watches.get(id)
  watches.delete(id)
  await unequip(dropped)
  if (started !== generation || !fail(id, reason, dropped, watch)) return
  changed?.()
  draftsChanged()
}

/** The builder may answer again: `failure`'s collection is left out of every load for a while,
 *  then the lists are sent again so that a query loads it. One the engine failed comes back only a
 *  few times; a listing that failed always does. */
function hold(failure: SelfPreviewFailure, engine: boolean): void {
  const id = failure.collectionId
  if (holding.has(id)) return
  holding.set(id, failure)
  const tries = reloads.get(id) ?? 0
  if (engine) {
    if (tries >= RELOAD_TRIES) return
    reloads.set(id, tries + 1)
  }
  const started = generation
  void waitMs(RELOAD_WAIT_MS).then(async () => {
    await loading
    if (started !== generation) return
    holding.delete(id)
    loading = null
    draftsChanged()
  })
}

type Listing = { items: BuilderItem[] | null } | { error: unknown } | typeof TIMED_OUT

/** `id`'s listing within the deadline, settled either way so it can wait for its turn. */
async function listWithin(builder: string, id: string): Promise<Listing> {
  return await Promise.race([
    listItems(builder, id).then(
      (items) => ({ items }),
      (error: unknown) => ({ error })
    ),
    waitMs(LISTING_TIMEOUT_MS).then((): typeof TIMED_OUT => TIMED_OUT)
  ])
}

function prime(collection: Loaded): void {
  for (const m of collection.mapped) primed.add(m.draft.urn)
  primeDefs('wearables', collection.mapped.filter((m) => m.draft.kind === 'wearable').map((m) => m.draft.def))
  primeDefs('emotes', collection.mapped.filter((m) => m.draft.kind === 'emote').map((m) => m.draft.def))
}

/** Null when the account changed meanwhile, so nothing of the old account's reaches the engine. */
async function loadOne(id: string, listing: Listing, started: number): Promise<Loaded | SelfPreviewFailure | null> {
  if (listing === TIMED_OUT) return { collectionId: id, reason: 'unavailable' }
  if ('error' in listing) {
    const e = listing.error
    return { collectionId: id, reason: listingFailure(statusOf(e), e instanceof HttpError ? e.body : '') }
  }
  const listed = listing.items
  // an answer that is not a listing would read as every draft deleted
  if (listed == null) return { collectionId: id, reason: 'unavailable' }
  const mapped = listed.flatMap((raw) => mapItem(record(raw)) ?? [])
  if (started !== generation) return null
  let urns: Partial<Record<string, string>>
  let smart: Set<string>
  let dropped: string[]
  try {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: mapped.map((m) => m.item) })
    if (started !== generation) return null
    if (result?.status === 'failed') {
      const failure = { collectionId: id, reason: result.reason }
      if (result.reason === 'unavailable') hold(failure, true)
      return failure
    }
    urns = result?.urns ?? {}
    smart = new Set(result?.smart ?? [])
    dropped = result?.dropped ?? []
  } catch (e) {
    if (started !== generation) return null
    console.error('[builderPreview] the engine refused a collection', String(e))
    const failure = { collectionId: id, reason: 'unavailable' as const }
    hold(failure, true)
    return failure
  }
  // a load after a failure finds drafts the engine still held; one deleted meanwhile comes off
  if (dropped.length > 0) {
    await unequip(dropped)
    forget(dropped)
    if (started !== generation) return null
  }
  const kept = named(mapped, urns, smart)
  const left = listed.length - kept.length
  if (left > 0) console.log(`[builderPreview] ${left} item(s) of a collection can't be previewed`)
  return { id, mapped: kept, sent: mapped }
}

/** The items the engine named, each with its urn; one it left out has none. */
function named(mapped: Mapped[], urns: Partial<Record<string, string>>, smart: Set<string>): Kept[] {
  return mapped.flatMap((m): Kept[] => {
    const urn = urns[m.item.id]
    return urn == null ? [] : [{ ...m, draft: { ...m.draft, urn, isSmart: smart.has(m.item.id), def: { ...m.draft.def, id: urn } } }]
  })
}

/** Loads the session's builder collections once per account: their listings at once, then each
 *  registered in launch order; nothing while no player is signed in. An unavailable collection is
 *  listed again 30 s later, by the next query, with the collections not loaded yet, and the page is
 *  told when that changes them. */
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
    const listings = new Map(
      ids
        .filter((id) => !loaded.some((c) => c.id === id) && !holding.has(id))
        .map((id) => [id, builder == null ? Promise.resolve<Listing>(TIMED_OUT) : listWithin(builder, id)])
    )
    for (const id of ids) {
      // one an earlier run loaded stays as its refreshes keep it, and a failure fails it as usual
      if (loaded.some((c) => c.id === id)) continue
      const listing = listings.get(id)
      if (listing == null) {
        // held until its wait ends, with the failure it keeps
        const held = holding.get(id)
        if (held != null) load.failed.push(held)
        continue
      }
      const result = await loadOne(id, await listing, started)
      if (result == null || started !== generation) return
      if ('reason' in result) {
        load.failed.push(result)
        if (result.reason === 'unavailable') hold(result, false)
      } else {
        prime(result)
        load.next.push(result)
      }
    }
    if (landing === load) landing = null
    loaded = ids.flatMap((id) => load.next.find((c) => c.id === id) ?? loaded.find((c) => c.id === id) ?? [])
    // a loaded one that failed during this run keeps the failure it got
    const earlier = failures
    failures = ids.flatMap((id) => load.failed.find((f) => f.collectionId === id) ?? (loaded.some((c) => c.id === id) ? [] : earlier.filter((f) => f.collectionId === id)))
    settled = true
    const now = Date.now()
    for (const c of load.next) watches.set(c.id, newWatch(now, c))
    for (const id of earlyNudges) nudgeBuilderCollection(id)
    earlyNudges.clear()
    if (failedUnreachable && !failures.some((f) => f.reason === 'unavailable')) {
      // the collection that failed while the builder was unreachable loaded again
      failedUnreachable = false
      cleared()
    }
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

function newWatch(now: number, c: Loaded): Watch {
  const watch: Watch = {
    next: 0,
    running: false,
    again: null,
    failures: 0,
    unreachable: false,
    backoffMs: 0,
    nudged: false,
    refusedAt: null,
    deadlineMs: refreshTiming.listingTimeoutMs,
    held: new Map()
  }
  watch.next = now + intervalOf(watch, c)
  return watch
}

/** Whether `watch` may list now; a `next` further off than its interval means the clock was set back. */
function mayList(watch: Watch, now: number): boolean {
  return now >= watch.next || watch.next - now > intervalOf(watch, loaded.find((c) => watches.get(c.id) === watch))
}

function intervalOf(watch: Watch, c: Loaded | undefined): number {
  const base = (c?.sent.length ?? 0) > refreshTiming.largeCollection ? refreshTiming.largeIntervalMs : refreshTiming.intervalMs
  return Math.max(base, watch.backoffMs)
}

/** Per frame: lists again the first loaded collection, in launch order, whose interval ran out. On
 *  the wall clock, so the first frame of a tab shown again polls at once. */
export function pollBuilderCollections(): void {
  // a listing needs the player's signature; signed out, every one would count as a miss
  if (!settled || getPlayer()?.userId == null) return
  const now = Date.now()
  const due = loaded.find((c) => {
    const watch = watches.get(c.id)
    return watch != null && !watch.running && mayList(watch, now)
  })
  if (due != null) void refresh(due.id, watches.get(due.id)?.nudged === true ? 'nudge' : 'poll')
}

/** /create saved a change to `id`: lists it again now. An id this session did not load is ignored. */
export function nudgeBuilderCollection(id: string): void {
  if (!settled && loading != null) {
    earlyNudges.add(id)
    return
  }
  const watch = watches.get(id)
  if (!settled || getPlayer()?.userId == null || watch == null) return
  // a builder that asked to slow down is asked again only when the backoff runs out
  if (watch.backoffMs === 0 || mayList(watch, Date.now())) void refresh(id, 'nudge')
  else watch.nudged = true
}

// one refresh at a time across collections, so one that drops an item can first hear whether
// another collection took it
let queue: Promise<void> = Promise.resolve()

async function refresh(id: string, why: 'poll' | 'nudge'): Promise<void> {
  const watch = watches.get(id)
  if (watch == null) return
  if (watch.running) {
    if (why === 'nudge' || watch.again == null) watch.again = why
    return
  }
  watch.running = true
  const started = generation
  const run = queue.then(async () => await refreshOnce(id, why, watch, started, true))
  queue = run.then(
    () => {},
    () => {}
  )
  try {
    await run
  } catch (e) {
    console.error('[builderPreview] refreshing a collection failed', String(e))
  } finally {
    watch.running = false
    watch.next = Date.now() + intervalOf(watch, loaded.find((c) => c.id === id))
    const again = watch.again
    watch.again = null
    // after a 429 the next poll is the next try, and runs as a nudge held meanwhile
    if (again === 'nudge' && watch.backoffMs > 0) watch.nudged = true
    else if (again != null && started === generation && watches.get(id) === watch) void refresh(id, again)
  }
}

const sighting = (m: Mapped): string => JSON.stringify([m.item, m.thumbnailHash ?? null])

/** With `first`, a refresh that drops items lists the other collections first, so one moved
 *  there stays worn; while one of them can't be listed, or holds back one of the `wanted` items it
 *  took over, the drop waits. A sweep (not `first`) adds and keeps what it drops for its own
 *  refresh. Every refresh hands the list to the engine, changed or not: it registers again a draft
 *  one of whose files it read before their upload ended, and on a nudge even after its tries ran
 *  out. Resolves whether the listing was read and took over every `wanted` item. */
async function refreshOnce(id: string, why: 'poll' | 'nudge', watch: Watch, started: number, first: boolean, wanted?: Set<string>): Promise<boolean> {
  // queued before the account changed
  if (started !== generation) return false
  // kept until the nudge is carried out, so a failed listing leaves it for the next refresh
  if (why === 'nudge') watch.nudged = true
  const builder = await serviceBase('builderApi').catch(() => null)
  if (started !== generation) return false
  if (builder == null) return missed(watch)
  let listed: BuilderItem[] | null
  try {
    const answer = await Promise.race([listItems(builder, id), waitMs(watch.deadlineMs).then((): typeof TIMED_OUT => TIMED_OUT)])
    if (started !== generation) return false
    if (answer === TIMED_OUT) {
      // a builder that answers late is given longer, so its answers apply again
      watch.deadlineMs = Math.min(refreshTiming.maxListingTimeoutMs, watch.deadlineMs * 2)
      return missed(watch)
    }
    listed = answer
    watch.refusedAt = null
    // and back down as it answers in time
    watch.deadlineMs = Math.max(refreshTiming.listingTimeoutMs, watch.deadlineMs / 2)
  } catch (e) {
    if (started !== generation) return false
    const status = statusOf(e)
    const reason = listingFailure(status, e instanceof HttpError ? e.body : '')
    // the engine's `fail` decides which drafts a refusal takes off
    if (reason !== 'unavailable') {
      const now = Date.now()
      if (watch.refusedAt == null) watch.refusedAt = now
      else if (now - watch.refusedAt >= intervalOf(watch, loaded.find((c) => c.id === id))) await lose(id, reason)
      return false
    }
    watch.refusedAt = null
    // the builder answered: slower, but not unreachable
    if (status === 429) {
      const base = intervalOf(watch, loaded.find((c) => c.id === id))
      const asked = e instanceof HttpError ? e.retryAfterMs ?? 0 : 0
      watch.backoffMs = Math.min(refreshTiming.maxBackoffMs, Math.max(base * 2, asked))
      // a sweep runs outside `refresh`, which would otherwise set it
      watch.next = Date.now() + watch.backoffMs
      return false
    }
    return missed(watch)
  }
  // an answer that is not a listing would read as every draft deleted
  if (listed == null) return missed(watch)
  const current = loaded.find((c) => c.id === id)
  if (current == null) return false
  const mapped = listed.flatMap((raw) => mapItem(raw) ?? [])
  const before = new Map(current.sent.map((m) => [m.item.id, m]))
  // an item moved from another collection names files already handed over
  const knownFiles = new Set(loaded.flatMap((c) => c.sent.flatMap((m) => m.item.contents.map(([, hash]) => hash))))
  const send: Mapped[] = []
  const applied: Mapped[] = []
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
  }
  // a sweep from another collection's refresh is no sighting of its own
  if (first) watch.held = held
  // an item the sweeping collection drops, held back here, is not taken over yet
  const holdsWanted = wanted != null && [...held.keys()].some((itemId) => wanted.has(itemId))
  const listedIds = new Set(mapped.map((m) => m.item.id))
  const unlisted = current.sent.filter((m) => !listedIds.has(m.item.id))
  // a sweep only adds: what this collection drops waits for its own refresh, which first lists the
  // others, so an item moving on to a third collection is never let go before it is taken over
  if (!first) send.push(...unlisted)
  const unsent = first ? unlisted : []
  // a nudge says an upload ended, so a picture that could not be read is read again
  const resend = why === 'nudge' && first
  if (applied.length === 0 && unsent.length === 0) {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: send.map((m) => m.item), uploaded: resend || undefined }).catch((e: unknown) => {
      console.error('[builderPreview] the engine refused a refresh', String(e))
      return null
    })
    if (started !== generation) return false
    if (result?.status !== 'failed' && resend) {
      for (const k of current.mapped) if (thumbnails.get(thumbnailKey(k)) === null) thumbnails.delete(thumbnailKey(k))
      readPictures(current.mapped, started)
    }
    return done(watch, why) && !holdsWanted
  }

  if (unsent.length > 0 && first) {
    const leaving = new Set(unsent.map((m) => m.item.id))
    let swept = true
    for (const other of loaded.filter((c) => c.id !== id)) {
      const otherWatch = watches.get(other.id)
      swept = otherWatch != null && otherWatch.backoffMs === 0 && (await refreshOnce(other.id, 'poll', otherWatch, started, false, leaving)) && swept
    }
    if (started !== generation || !loaded.includes(current)) return false
    // an item that left may sit in a collection that could not be listed: it stays until it can
    if (!swept) send.push(...unsent)
  }
  const appliedIds = new Set(applied.map((m) => m.item.id))
  let urns: Partial<Record<string, string>>
  let smart: Set<string>
  let dropped: string[]
  try {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: send.map((m) => m.item), uploaded: resend || undefined })
    if (started !== generation) return false
    // the engine's failed event takes it from here
    if (result?.status === 'failed') return true
    urns = result?.urns ?? {}
    smart = new Set(result?.smart ?? [])
    dropped = result?.dropped ?? []
  } catch (e) {
    // the builder answered; the next refresh tries again
    console.error('[builderPreview] the engine refused a refresh', String(e))
    return true
  }
  // the engine decides which drafts are gone: one another collection holds stays
  await unequip(dropped)
  if (started !== generation || !loaded.includes(current)) return false
  const gone = current.mapped.filter((k) => dropped.includes(k.draft.urn))
  const kept = named(send, urns, smart)
  forget(dropped)
  const next: Loaded = { id, mapped: kept, sent: send }
  loaded = loaded.map((c) => (c === current ? next : c))
  const keys = new Set(kept.map(thumbnailKey))
  for (const [key, url] of thumbnails) {
    const itemId = key.slice(0, key.indexOf(':'))
    // a replaced picture goes; a missing one may have been read before its upload ended, and a
    // nudge says the upload ended
    const stale = appliedIds.has(itemId) && !keys.has(key)
    if (stale || (url == null && (appliedIds.has(itemId) || resend)) || gone.some((k) => k.item.id === itemId)) thumbnails.delete(key)
  }
  // the new definitions keep the pictures already read, so the worn drafts keep theirs
  for (const k of kept) withThumbnail(k)
  prime(next)
  draftsChanged()
  readPictures(
    kept.filter((k) => appliedIds.has(k.item.id) || resend),
    started
  )
  const update: Update = {
    updated: applied.filter((m) => urns[m.item.id] != null).map((m) => m.draft.name),
    removed: gone.map((k) => k.draft.name)
  }
  if (update.updated.length > 0 || update.removed.length > 0) updated?.(update)
  return done(watch, why) && !holdsWanted
}

/** Reads the pictures of `kept` not read yet; the lists, the equipped set among them, go again
 *  when one arrives. */
function readPictures(kept: Kept[], started: number): void {
  const unread = kept.filter((k) => k.thumbnailHash != null && thumbnails.get(thumbnailKey(k)) == null)
  if (unread.length === 0) return
  void fetchThumbnails(unread).then(() => {
    if (started !== generation || !unread.some((k) => thumbnails.get(thumbnailKey(k)) != null)) return
    for (const k of unread) withThumbnail(k)
    draftsChanged()
  })
}

/** A refresh carried out: its nudge, if it was one, is done, and the builder answered. */
function done(watch: Watch, why: 'poll' | 'nudge'): true {
  if (why === 'nudge') watch.nudged = false
  reached(watch)
  return true
}

/** The builder answered. A page told the preview is not updating is told it is again once no
 *  collection is unreachable. */
function reached(watch: Watch): void {
  watch.failures = 0
  watch.refusedAt = null
  watch.backoffMs = 0
  if (!watch.unreachable) return
  watch.unreachable = false
  cleared()
}

function cleared(): void {
  if (!failedUnreachable && ![...watches.values()].some((w) => w.unreachable)) updated?.({ updated: [], removed: [] })
}

function missed(watch: Watch): false {
  watch.failures += 1
  if (watch.failures < refreshTiming.unreachableAfter || watch.unreachable) return false
  watch.unreachable = true
  updated?.({ updated: [], removed: [], error: 'unreachable' })
  return false
}

/** The account can no longer read `id`, or it is gone: its drafts come off the look and out of the
 *  engine, and it is no longer listed. */
async function lose(id: string, reason: SelfPreviewFailure['reason']): Promise<void> {
  // the engine fails it, and its failed event takes the drafts off the look
  await BevyApi.setPreviewCollection?.({ collectionId: id, items: [], failed: reason }).catch((e: unknown) => {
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
  // an item moving between collections sits in both until the one it left lists again
  const ofKind = (): Kept[] => {
    const seen = new Set<string>()
    return loaded
      .flatMap((c) => c.mapped)
      .filter((m) => {
        if (m.draft.kind !== kind || seen.has(m.draft.urn)) return false
        seen.add(m.draft.urn)
        return true
      })
  }
  const started = generation
  let waited = false
  const all = fetchThumbnails(ofKind()).then(() => {
    if (waited && started === generation) draftsChanged()
  })
  await Promise.race([all, waitMs(THUMBNAIL_WAIT_MS)])
  waited = true
  // a refresh during the wait changed the list; the one read before it is out of date
  return ofKind().map(withThumbnail)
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
        if (event.kind !== 'failed') return
        // what the engine took out comes off even for a collection no longer loaded; only a loaded
        // one's failure is news
        await drop(event.collectionId, event.reason ?? 'unavailable', event.dropped ?? [], generation)
      }
    )
  }
}
