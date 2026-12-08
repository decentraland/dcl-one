// Whether a published item still matches the entity deployed to the Catalyst — the version the world
// and the marketplace show. Ported from the legacy builder (modules/item/utils areSynced + the
// getStatusForStandard selector). The deliberate divergences are `ignoreTags` and `ignoreMetrics`: every view here
// leaves both out of the comparison, so an item the legacy builder reads as unsynced may read as published here.
import type { Entity } from '@dcl/schemas'
import type { Collection } from './collections'
import type { CollectionCuration } from './curation'
import { ItemType, VIDEO_PATH, type Item, type ItemData, type ItemMetrics, type ItemRepresentation } from './items'

export function hasPendingChanges(status: ItemSyncStatus | undefined): boolean {
  return status === ItemSyncStatus.UNSYNCED || status === ItemSyncStatus.UNDER_REVIEW
}

export enum ItemSyncStatus {
  UNPUBLISHED = 'unpublished',
  UNDER_REVIEW = 'under_review',
  SYNCED = 'synced',
  UNSYNCED = 'unsynced',
  LOADING = 'loading'
}

type CatalystItemMetadata = {
  id: string
  name: string
  description: string
  data?: ItemData
  emoteDataADR74?: ItemData
  metrics?: ItemMetrics
}

// Hash of an empty file: directory entries and 0-byte files are never deployed.
const EMPTY_CONTENT_HASH = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'

function getEntityItemData(entity: Entity): ItemData | undefined {
  const metadata = entity.metadata as CatalystItemMetadata
  return metadata.emoteDataADR74 ?? metadata.data
}

export function mapEntitiesByItemId(items: Item[], entities: Entity[]): Map<string, Entity> {
  const itemIdByUrn = new Map<string, string>()
  for (const item of items) {
    if (item.urn) itemIdByUrn.set(item.urn, item.id)
  }
  const byItemId = new Map<string, Entity>()
  for (const entity of entities) {
    const itemId = itemIdByUrn.get((entity.metadata as CatalystItemMetadata).id)
    if (itemId) byItemId.set(itemId, entity)
  }
  return byItemId
}

export function getDeployableFiles(contents: Record<string, string>): Set<string> {
  return new Set(Object.keys(contents).filter(path => !path.endsWith('/') && contents[path] !== EMPTY_CONTENT_HASH))
}

function sameList(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  const listA = a ?? []
  const listB = b ?? []
  return listA.length === listB.length && listA.every((x, i) => x === listB[i])
}

function sameSet<T>(a: T[], b: T[]): boolean {
  const setA = new Set(a)
  const setB = new Set(b)
  return setA.size === setB.size && a.every(x => setB.has(x))
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function sameRepresentations(a: ItemRepresentation[], b: ItemRepresentation[]): boolean {
  if (a.length !== b.length) return false
  return a.every((repA, i) => {
    const repB = b[i]
    if (!sameSet(repA.bodyShapes, repB.bodyShapes) || !sameSet(repA.contents, repB.contents)) return false
    if (repA.mainFile !== repB.mainFile) return false
    if (!sameSet(repA.overrideHides ?? [], repB.overrideHides ?? [])) return false
    return sameSet(repA.overrideReplaces ?? [], repB.overrideReplaces ?? [])
  })
}

const MODEL_METRICS = ['triangles', 'materials', 'textures', 'meshes', 'bodies', 'entities'] as const

function sameModelMetrics(a: ItemMetrics | undefined, b: ItemMetrics | undefined): boolean {
  if (!a || !b) return true
  return MODEL_METRICS.every(key => (a[key] ?? 0) === (b[key] ?? 0))
}

function sameMetadata(item: Item, metadata: CatalystItemMetadata, deployed: ItemData, options: SyncOptions): boolean {
  if (item.name !== metadata.name || item.description !== metadata.description) return false
  const data = item.data
  if (data.category !== deployed.category) return false
  if (!options.ignoreTags && !sameList(data.tags, deployed.tags)) return false
  if (item.type === ItemType.EMOTE) {
    if (data.loop !== deployed.loop) return false
    if (data.outcomes && data.outcomes.length > 0) {
      return sameJson(data.outcomes, deployed.outcomes) && data.randomizeOutcomes === deployed.randomizeOutcomes
    }
    return true
  }
  if (!options.ignoreMetrics && !sameModelMetrics(item.metrics, metadata.metrics)) return false
  return (
    sameList(data.hides, deployed.hides) &&
    sameList(data.replaces, deployed.replaces) &&
    sameList(data.removesDefaultHiding, deployed.removesDefaultHiding) &&
    data.blockVrmExport === deployed.blockVrmExport &&
    data.outlineCompatible === deployed.outlineCompatible
  )
}

export type SyncOptions = {
  /**
   * Leave tags out: the marketplace and the Shop read them from the builder, so a tag edit is live without a
   * review. For what the UI shows; what to deploy is still decided on the full entity, so the edit reaches
   * the Catalyst with the collection's next approval.
   */
  ignoreTags?: boolean
  /**
   * Leave a wearable's metrics out: the editor corrects stored metrics that have no geometry, and they ride
   * along with the owner's next save. Like tags, that alone never reads as a change, and it reaches the Catalyst
   * with the collection's next approval.
   */
  ignoreMetrics?: boolean
}

export function isItemSynced(item: Item, entity: Entity, options: SyncOptions = {}): boolean {
  const metadata = entity.metadata as CatalystItemMetadata
  const deployed = getEntityItemData(entity)
  // A pre-ADR-74 emote has to be redeployed no matter what.
  if (!deployed || (item.type === ItemType.EMOTE && !metadata.emoteDataADR74)) return false
  if (!sameMetadata(item, metadata, deployed, options)) return false

  const deployable = getDeployableFiles(item.contents)
  const representations = item.data.representations.map(rep => ({
    ...rep,
    contents: rep.contents.filter(path => deployable.has(path))
  }))
  if (!sameRepresentations(representations, deployed.representations)) return false

  const deployedHashes = new Map((entity.content ?? []).map(({ file, hash }) => [file, hash]))
  for (const path of deployable) {
    // The preview video of a smart wearable never reaches the Catalyst.
    if (path === VIDEO_PATH) continue
    if (deployedHashes.get(path) !== item.contents[path]) return false
  }
  const isSmart = Object.keys(item.contents).some(path => path.endsWith('.js'))
  if (isSmart && item.contents[VIDEO_PATH] !== item.video) return false
  return true
}

type SyncContext = SyncOptions & {
  isCurationPending: boolean
  curationLoaded: boolean
  entitiesLoaded: boolean
}

export function getItemSyncStatus(item: Item, entity: Entity | undefined, context: SyncContext): ItemSyncStatus {
  if (!item.isPublished) return ItemSyncStatus.UNPUBLISHED
  if (!context.curationLoaded) return ItemSyncStatus.LOADING
  if (entity) {
    if (isItemSynced(item, entity, context)) return ItemSyncStatus.SYNCED
    return context.isCurationPending ? ItemSyncStatus.UNDER_REVIEW : ItemSyncStatus.UNSYNCED
  }
  if (!item.isApproved) return ItemSyncStatus.UNDER_REVIEW
  return context.entitiesLoaded ? ItemSyncStatus.UNSYNCED : ItemSyncStatus.LOADING
}

export type ItemSync = {
  status: ItemSyncStatus
  entity?: Entity
  lookupFailed?: true
}

export enum ItemRowStatus {
  PUBLISHED = 'published',
  MODIFIED = 'modified',
  REJECTED = 'rejected',
  UNDER_REVIEW = 'under_review',
  MISSING = 'missing'
}

export type RowStatusCuration = Pick<CollectionCuration, 'status' | 'updatedAt'>

export function wasEditedAfterRejection(
  item: Pick<Item, 'updatedAt'>,
  curation: RowStatusCuration | null | undefined
): boolean {
  return curation?.status === 'rejected' && item.updatedAt > curation.updatedAt
}

export function hasUpdatesSinceRejection(
  curation: RowStatusCuration | null | undefined,
  items: Pick<Item, 'updatedAt'>[]
): boolean {
  return items.some(item => wasEditedAfterRejection(item, curation))
}

export function getItemRowStatus(
  item: Pick<Item, 'updatedAt'>,
  sync: ItemSync | undefined,
  curation: RowStatusCuration | null | undefined
): ItemRowStatus | null {
  const pending = curation?.status === 'pending'
  const rejected = curation?.status === 'rejected' && !wasEditedAfterRejection(item, curation)
  switch (sync?.status) {
    case ItemSyncStatus.SYNCED:
      return ItemRowStatus.PUBLISHED
    case ItemSyncStatus.UNDER_REVIEW:
      return pending ? ItemRowStatus.UNDER_REVIEW : null
    case ItemSyncStatus.UNSYNCED:
      if (sync.entity) return rejected ? ItemRowStatus.REJECTED : ItemRowStatus.MODIFIED
      return pending ? ItemRowStatus.UNDER_REVIEW : ItemRowStatus.MISSING
    default:
      return null
  }
}

/**
 * The Status column exists on collections approved on chain, while some row on the page says more than
 * "published": until then the collection pill already tells the whole story. Approved on chain, not merely
 * reviewed: the rescue step of a first approval already stamps `reviewedAt`, with the deploy still to come.
 */
export function showsItemStatusColumn(collection: Collection, statuses: Iterable<ItemRowStatus | null>): boolean {
  if (!collection.isApproved) return false
  for (const status of statuses) if (status !== null && status !== ItemRowStatus.PUBLISHED) return true
  return false
}

export function buildResetItem(item: Item, entity: Entity): Item {
  const metadata = entity.metadata as CatalystItemMetadata
  const deployed = getEntityItemData(entity)
  if (!deployed || !entity.content) throw new Error(`Entity ${entity.id} has no item data or content`)
  const contents = Object.fromEntries(entity.content.map(({ file, hash }) => [file, hash]))
  // The preview video and the permission list never reach the Catalyst, and tags are live from the builder;
  // keep the builder's. `item.video` is the approved hash, so a video uploaded after approval (pending in
  // `contents`) is discarded with the reset.
  const video = item.video ?? item.contents[VIDEO_PATH]
  if (video) contents[VIDEO_PATH] = video
  const data: ItemData = { ...deployed, tags: item.data.tags ?? deployed.tags }
  if (item.data.requiredPermissions) data.requiredPermissions = item.data.requiredPermissions
  return { ...item, name: metadata.name, description: metadata.description, data, contents }
}
