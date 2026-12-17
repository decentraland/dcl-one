// Builder-collection preview: a self-preview session's unpublished wearables and emotes, listed by
// the builder and handed to the engine, which reads their files under a grant it holds itself.
//   from: builder GET /v1/collections/:id/items (signed); SystemApi.getSelfPreviewEventStream (a
//         collection the engine can no longer read); SystemApi.getPreviewThumbnail (draft pictures)
//   to:   SystemApi.setPreviewCollection; ./collections (primed definitions); ./wearables and
//         ./emotes read the drafts; ./selfPreview reports the failures to the page
import { BevyApi } from '../bevy-api'
import { HttpError, serviceBase, signedBody } from '../http'
import { identity } from '../identity'
import { relay, waitMs } from '../system-helpers'
import { dropDefs, primeDefs, type ItemDef } from './collections'
import type { PreviewItem, PreviewItemKind } from '@explorer-core/engine/generated'
import type { SelfPreviewFailure } from '@explorer-core/engine/protocol'

const PREVIEW_URN_PREFIX = 'urn:decentraland:off-chain:builder-preview:'

// The engine's bounds, in UTF-8 bytes: a collection over them is refused whole, so items past them
// are left out here.
const MAX_ITEMS = 500
const MAX_FILES = 300
const MAX_ITEM_METADATA_BYTES = 64 * 1024
const MAX_FILE_NAME_BYTES = 512
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH = /^[A-Za-z0-9]{1,128}$/
const AUDIO = /\.(mp3|ogg)$/i

const THUMBNAILS_AT_ONCE = 4
const THUMBNAIL_WAIT_MS = 3000

// Both scene runtimes provide TextEncoder, but the scene SDK's lib types don't declare it.
declare const TextEncoder: { new (): { encode(input: string): Uint8Array } }
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length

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

type Mapped = { item: PreviewItem; draft: Draft; thumbnailHash?: string }

type Loaded = { id: string; mapped: Mapped[] }

function previewUrn(itemId: string): string {
  return `${PREVIEW_URN_PREFIX}${itemId.toLowerCase()}`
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
 *  the Backpack's draft; null for an item the engine can't load. */
export function mapItem(raw: BuilderItem): Mapped | null {
  const id = text(raw.id)
  const kind = raw.type === 'wearable' || raw.type === 'emote' ? raw.type : null
  if (id == null || !UUID.test(id) || kind == null) return null
  const contents = Object.fromEntries(
    Object.entries(record(raw.contents)).filter((entry): entry is [string, string] => entry[0] !== '' && typeof entry[1] === 'string')
  )
  const files = Object.entries(contents)
  if (files.length === 0 || files.length > MAX_FILES) return null
  if (files.some(([file, hash]) => !HASH.test(hash) || utf8Bytes(file) > MAX_FILE_NAME_BYTES)) return null
  const data = record(raw.data)
  const reps = Array.isArray(data.representations) ? data.representations.map(record) : []
  if (reps.length === 0) return null

  const urn = previewUrn(id)
  const name = text(raw.name) ?? ''
  const description = text(raw.description)
  const rarity = text(raw.rarity) ?? 'base'
  const thumbnailFile = text(raw.thumbnail)
  const category = text(data.category) ?? 'unknown'
  const common = { id: urn, name, description: description ?? '', thumbnail: thumbnailFile ?? '', rarity, i18n: [{ code: 'en', text: name }] }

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
  if (utf8Bytes(json) > MAX_ITEM_METADATA_BYTES) return null
  const isSmart = files.some(([file]) => file.toLowerCase() === 'scene.json' || file.toLowerCase().endsWith('/scene.json'))
  return {
    item: { kind, id: id.toLowerCase(), metadata: json, contents: files },
    thumbnailHash: thumbnailFile != null ? contents[thumbnailFile] : undefined,
    draft: {
      urn,
      kind,
      name,
      description,
      rarity,
      category,
      isSmart,
      def: { id: urn, name, rarity, thumbnail: thumbnailFile, data: { ...defData, category } }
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
let generation = 0
let changed: (() => void) | null = null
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
  thumbnails.clear()
  fetchingThumbnails.clear()
  changed?.()
})

function fail(id: string, reason: SelfPreviewFailure['reason']): void {
  loaded = loaded.filter((c) => c.id !== id)
  failures = [...failures.filter((f) => f.collectionId !== id), { collectionId: id, reason }]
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
    listed = await listItems(builder, id)
  } catch (e) {
    return { collectionId: id, reason: listingFailure(statusOf(e)) }
  }
  const mapped = listed.flatMap((raw) => mapItem(raw) ?? []).slice(0, MAX_ITEMS)
  const left = listed.length - mapped.length
  if (left > 0) console.log(`[builderPreview] ${left} item(s) of a collection can't be previewed`)
  if (started !== generation) return null
  try {
    const result = await BevyApi.setPreviewCollection?.({ collectionId: id, items: mapped.map((m) => m.item) })
    if (result?.status === 'failed') return { collectionId: id, reason: result.reason }
  } catch (e) {
    console.error('[builderPreview] the engine refused a collection', String(e))
    return { collectionId: id, reason: 'unavailable' }
  }
  return { id, mapped }
}

/** Loads the session's builder collections once per account, one after another in launch order. */
export async function loadBuilderCollections(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  loading ??= (async () => {
    const started = generation
    if (BevyApi.setPreviewCollection == null) {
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
  })()
  await loading
}

/** The collections that could not be loaded, for the page. */
export function builderFailures(): SelfPreviewFailure[] {
  return failures
}

const thumbnailKey = (m: Mapped): string => `${m.item.id}:${m.thumbnailHash ?? ''}`

function withThumbnail(m: Mapped): Draft {
  const url = thumbnails.get(thumbnailKey(m))
  m.draft.def.thumbnailUrl = url ?? undefined
  return m.draft
}

/** Asks the engine for the pictures `mapped` lacks, a few at a time; a late one sends the lists
 *  again. */
async function fetchThumbnails(mapped: Mapped[]): Promise<void> {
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

/** `onChange` runs when the failures change after the first load, or the account changes. */
export function registerBuilderPreview(onChange: () => void): void {
  changed = onChange
  if (BevyApi.getSelfPreviewEventStream != null) {
    const open = BevyApi.getSelfPreviewEventStream
    relay(
      'selfPreviewEvents',
      async () => await open(),
      (event) => {
        if (event.kind !== 'failed' || !loaded.some((c) => c.id === event.collectionId)) return
        fail(event.collectionId, event.reason ?? 'unavailable')
        changed?.()
        for (const listener of draftsChangedListeners) listener()
      }
    )
  }
}
