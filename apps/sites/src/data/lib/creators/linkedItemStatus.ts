import { CurationStatus } from './collections'
import type { Item } from './items'

export type ItemCuration = {
  id: string
  itemId: string
  status: CurationStatus
  contentHash: string
  isMappingComplete: boolean | null
  createdAt: number
  updatedAt: number
}

export enum LinkedItemStatus {
  READY_TO_PUBLISH = 'ready_to_publish',
  UNDER_REVIEW = 'under_review',
  REJECTED = 'rejected',
  PUBLISHED = 'published',
  READY_TO_PUSH = 'ready_to_push',
  PENDING_MAPPING = 'pending_mapping',
  PENDING_MIGRATION = 'pending_migration'
}

/** Whether the item has ever been sent for review: builder-server locks URN edits and deletes from then on. */
export function isLinkedItemPublished(item: Item, curation: ItemCuration | null | undefined): boolean {
  return item.isPublished || !!curation
}

export function getLinkedItemStatus(item: Item, curation: ItemCuration | null | undefined): LinkedItemStatus {
  if (!item.mappings) return LinkedItemStatus.PENDING_MAPPING
  if (item.isMappingComplete === false) return LinkedItemStatus.PENDING_MIGRATION
  if (!curation) return LinkedItemStatus.READY_TO_PUBLISH
  if (curation.status === CurationStatus.PENDING) return LinkedItemStatus.UNDER_REVIEW
  if (curation.status === CurationStatus.REJECTED) return LinkedItemStatus.REJECTED
  if (curation.status === CurationStatus.APPROVED) {
    return item.currentContentHash !== item.catalystContentHash
      ? LinkedItemStatus.READY_TO_PUSH
      : LinkedItemStatus.PUBLISHED
  }
  return LinkedItemStatus.READY_TO_PUBLISH
}

export function canPublishLinkedItem(status: LinkedItemStatus): boolean {
  return status === LinkedItemStatus.READY_TO_PUBLISH || status === LinkedItemStatus.REJECTED
}

export function canPushLinkedItem(item: Item, curation: ItemCuration | null | undefined): boolean {
  if (!item.isApproved || !curation) return false
  if (curation.status === CurationStatus.REJECTED) return false
  // Already sent: the pending request holds this very content.
  if (curation.status === CurationStatus.PENDING && curation.contentHash === item.currentContentHash) return false
  if (item.currentContentHash !== item.catalystContentHash) return true
  return curation.contentHash !== item.currentContentHash
}

export type LinkedPublishAction = 'publish' | 'push' | 'publish_and_push'

export type LinkedSelection = { toPublish: Item[]; toPush: Item[] }

export function splitLinkedSelection(selected: Iterable<Item>, curations: Map<string, ItemCuration>): LinkedSelection {
  const toPublish: Item[] = []
  const toPush: Item[] = []
  for (const item of selected) {
    const curation = curations.get(item.id) ?? null
    if (canPublishLinkedItem(getLinkedItemStatus(item, curation))) toPublish.push(item)
    else if (canPushLinkedItem(item, curation)) toPush.push(item)
  }
  return { toPublish, toPush }
}

export function getLinkedPublishAction(selection: LinkedSelection): LinkedPublishAction | null {
  if (selection.toPublish.length > 0 && selection.toPush.length > 0) return 'publish_and_push'
  if (selection.toPublish.length > 0) return 'publish'
  if (selection.toPush.length > 0) return 'push'
  return null
}

export function isLinkedItemSelectable(item: Item, curation: ItemCuration | null | undefined): boolean {
  const status = getLinkedItemStatus(item, curation)
  return canPublishLinkedItem(status) || canPushLinkedItem(item, curation)
}

export enum LinkedItemFilter {
  ALL = 'all',
  DRAFT = 'draft',
  UNDER_REVIEW = 'under_review',
  PUBLISHED = 'published',
  READY_TO_PUSH = 'ready_to_push',
  PENDING_MAPPING = 'pending_mapping',
  PENDING_MIGRATION = 'pending_migration'
}

export type LinkedItemsQuery = {
  status?: CurationStatus
  synced?: boolean
  mappingStatus?: 'missing_mapping' | 'unpublished_mapping'
}

export function linkedItemFilterToQuery(filter: LinkedItemFilter): LinkedItemsQuery {
  switch (filter) {
    case LinkedItemFilter.UNDER_REVIEW:
      return { status: CurationStatus.PENDING }
    case LinkedItemFilter.PUBLISHED:
      return { synced: true }
    case LinkedItemFilter.READY_TO_PUSH:
      return { synced: false }
    case LinkedItemFilter.PENDING_MAPPING:
      return { mappingStatus: 'missing_mapping' }
    case LinkedItemFilter.PENDING_MIGRATION:
      return { mappingStatus: 'unpublished_mapping' }
    default:
      return {}
  }
}

export function isLinkedDraft(curation: ItemCuration | null | undefined): boolean {
  return !curation || curation.status === CurationStatus.REJECTED
}

export function parseLinkedItemFilter(raw: string | null): LinkedItemFilter {
  return Object.values(LinkedItemFilter).includes(raw as LinkedItemFilter)
    ? (raw as LinkedItemFilter)
    : LinkedItemFilter.ALL
}

export type LinkedWorkCounts = {
  itemCount: number
  curations: Map<string, ItemCuration>
  unsynced: number
  missingMappingIds: string[]
}

export function hasLinkedWork({ itemCount, curations, unsynced, missingMappingIds }: LinkedWorkCounts): boolean {
  if (unsynced > 0) return true
  const rejected = [...curations.values()].filter(curation => curation.status === CurationStatus.REJECTED).length
  // Items published before mappings existed are curated already: only the never-submitted ones count here.
  const unsubmittedWithoutMapping = missingMappingIds.filter(id => !curations.has(id)).length
  return rejected > 0 || itemCount - curations.size - unsubmittedWithoutMapping > 0
}
