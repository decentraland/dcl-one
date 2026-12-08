import type { CurationRequestStatus } from './curation'

export type Collection = {
  id: string
  name: string
  owner: string
  contractAddress?: string
  urn: string
  salt?: string
  isPublished: boolean
  isApproved: boolean
  itemCount: number
  minters: string[]
  managers: string[]
  forumLink?: string
  lock?: number
  reviewedAt?: number
  linkedContractAddress?: string
  linkedContractNetwork?: string
  createdAt: number
  updatedAt: number
  isMappingComplete?: boolean
  isProgrammatic?: boolean
  curationStatus?: CurationStatus | null
  lastActivityAt?: number
}

export enum CollectionType {
  STANDARD = 'standard',
  THIRD_PARTY = 'third_party'
}

export enum CollectionSort {
  MOST_RELEVANT = 'MOST_RELEVANT',
  NAME_DESC = 'NAME_DESC',
  NAME_ASC = 'NAME_ASC',
  CREATED_AT_DESC = 'CREATED_AT_DESC',
  CREATED_AT_ASC = 'CREATED_AT_ASC',
  UPDATED_AT_DESC = 'UPDATED_AT_DESC',
  UPDATED_AT_ASC = 'UPDATED_AT_ASC',
  LAST_ACTIVITY_DESC = 'LAST_ACTIVITY_DESC',
  LAST_ACTIVITY_ASC = 'LAST_ACTIVITY_ASC',
  REQUESTED_AT_DESC = 'REQUESTED_AT_DESC',
  REQUESTED_AT_ASC = 'REQUESTED_AT_ASC'
}

export enum CurationStatus {
  UNDER_REVIEW = 'under_review',
  TO_REVIEW = 'to_review',
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  DISABLED = 'disabled'
}

/** A server-provided link, or undefined unless it is http(s): it is opened as a page, so `javascript:` must not pass. */
export function toSafeLink(url: string | null): string | undefined {
  if (!url) return undefined
  try {
    return ['https:', 'http:'].includes(new URL(url).protocol) ? url : undefined
  } catch {
    return undefined
  }
}

export enum CollectionDisplayStatus {
  DRAFT = 'draft',
  PUBLISHING = 'publishing',
  UNDER_REVIEW = 'under_review',
  PUBLISHED = 'published',
  REJECTED = 'rejected',
  DISABLED = 'disabled',
  LINKED = 'linked'
}

export enum CollectionStatusFilter {
  ALL = 'all',
  PUBLISHED = 'published',
  DRAFT = 'draft',
  UNDER_REVIEW = 'under_review',
  REJECTED = 'rejected',
  DISABLED = 'disabled'
}

export type CollectionStatusCounts = Record<Exclude<CollectionStatusFilter, CollectionStatusFilter.ALL>, number>

const OPTIONAL_STATUS_FILTERS = [
  CollectionStatusFilter.UNDER_REVIEW,
  CollectionStatusFilter.REJECTED,
  CollectionStatusFilter.DISABLED
]

export function isStatusFilterShown(
  filter: CollectionStatusFilter,
  counts: CollectionStatusCounts | undefined
): boolean {
  if (!OPTIONAL_STATUS_FILTERS.includes(filter)) return true
  return !!counts?.[filter as keyof CollectionStatusCounts]
}

export type FetchCollectionsParams = {
  page?: number
  limit?: number
  q?: string
  contractAddress?: string
  type?: CollectionType
  sort?: CollectionSort
  status?: Exclude<CollectionStatusFilter, CollectionStatusFilter.ALL>
  isPublished?: boolean
}

export type PaginationStats = { total: number; limit: number; page: number; pages: number }
export type PaginatedResource<T> = { results: T[] } & PaginationStats
export type CollectionsList = PaginatedResource<Collection> & { counts?: CollectionStatusCounts }

const CONTRACT_ADDRESS = /^0x[0-9a-fA-F]{40}$/

export function isContractAddress(value: string): boolean {
  return CONTRACT_ADDRESS.test(value)
}

export function findCollectionByContract(collections: Collection[], contractAddress: string): Collection | undefined {
  if (!isContractAddress(contractAddress)) return undefined
  const wanted = contractAddress.toLowerCase()
  return collections.find(collection => collection.contractAddress?.toLowerCase() === wanted)
}

export const LINKED_FILTER = 'linked'

export type CollectionListFilter = CollectionStatusFilter | typeof LINKED_FILTER

export function listFilterToParams(filter: CollectionListFilter): Partial<FetchCollectionsParams> {
  if (filter === LINKED_FILTER) return { type: CollectionType.THIRD_PARTY }
  return filter === CollectionStatusFilter.ALL ? {} : { status: filter }
}

export type CollectionsSummary = { counts: CollectionStatusCounts; linkedTotal: number }

export function withoutCollection<T>(data: T, collectionId: string): T {
  if (!isCollectionsPage(data)) return data
  const results = data.results.filter(collection => collection.id !== collectionId)
  if (results.length === data.results.length) return data
  return { ...data, results }
}

function isCollectionsPage(data: unknown): data is PaginatedResource<Collection> {
  return typeof data === 'object' && data !== null && Array.isArray((data as { results?: unknown }).results)
}

export function summarizeCollections(list: CollectionsList): CollectionsSummary | undefined {
  if (!list.counts) return undefined
  const counts = list.counts
  const standardTotal = counts.published + counts.draft + counts.under_review + counts.rejected + counts.disabled
  return { counts, linkedTotal: Math.max(0, list.total - standardTotal) }
}

export function isLinkedCollection(collection: Pick<Collection, 'urn'>): boolean {
  return collection.urn?.split(':')[3] === 'collections-thirdparty'
}

export function getCollectionDisplayStatus(
  collection: Collection,
  curationStatus: CurationStatus | CurationRequestStatus | null | undefined = collection.curationStatus
): CollectionDisplayStatus {
  if (isLinkedCollection(collection)) return CollectionDisplayStatus.LINKED
  // A locked draft has its publish transaction in flight: the server just hasn't seen it yet, so it stays
  // under the Draft chip while its pill already says Publishing.
  if (!collection.isPublished) {
    return isCollectionLocked(collection) ? CollectionDisplayStatus.PUBLISHING : CollectionDisplayStatus.DRAFT
  }
  if (curationStatus === CurationStatus.REJECTED) return CollectionDisplayStatus.REJECTED
  // reviewedAt also moves on rescueItems, so a pending curation means a first approval in progress, not a disable.
  if (!collection.isApproved) {
    const isDisabled =
      curationStatus === CurationStatus.APPROVED || (curationStatus == null && hasBeenApproved(collection))
    return isDisabled ? CollectionDisplayStatus.DISABLED : CollectionDisplayStatus.UNDER_REVIEW
  }
  return curationStatus === CurationStatus.PENDING
    ? CollectionDisplayStatus.UNDER_REVIEW
    : CollectionDisplayStatus.PUBLISHED
}

export function hasBeenApproved(collection: Collection): boolean {
  if (!collection.isPublished) return false
  if (collection.isApproved) return true
  return collection.reviewedAt !== undefined && collection.reviewedAt !== collection.createdAt
}

export enum CollectionRole {
  COLLABORATOR = 'collaborator',
  MINTER = 'minter'
}

export function getCollectionRole(collection: Collection, address: string): CollectionRole | null {
  const target = address.toLowerCase()
  if (collection.owner.toLowerCase() === target) return null
  if (collection.managers.some(manager => manager.toLowerCase() === target)) return CollectionRole.COLLABORATOR
  if (collection.minters.some(minter => minter.toLowerCase() === target)) return CollectionRole.MINTER
  return null
}

// Same limit as the legacy builder's standard collections (the server schema allows 42, but the
// legacy UI caps standard collections at 32 and we keep that contract).
export const COLLECTION_NAME_MAX_LENGTH = 32

// The exact error string builder-server answers when the (globally unique, case-insensitive)
// collection name is taken — the legacy front end string-matches it too.
export const NAME_ALREADY_IN_USE_ERROR = 'Name already in use'

export type CollectionNameError = 'empty' | 'too_long' | 'invalid_character'

export function validateCollectionName(name: string): CollectionNameError | null {
  const trimmed = name.trim()
  if (!trimmed) return 'empty'
  if (trimmed.length > COLLECTION_NAME_MAX_LENGTH) return 'too_long'
  if (trimmed.includes(':')) return 'invalid_character'
  return null
}

export function isCollectionLocked(collection: Collection, now = Date.now()): boolean {
  if (!collection.lock || collection.isPublished) return false
  const DAY = 24 * 60 * 60 * 1000
  return collection.lock + DAY > now
}

export function hasCollectionRole(collection: Collection, address: string | undefined): boolean {
  if (!address) return false
  return collection.owner.toLowerCase() === address.toLowerCase() || getCollectionRole(collection, address) !== null
}

export function canViewCollection(collection: Collection, address: string | undefined): boolean {
  return !!address && (collection.isPublished || hasCollectionRole(collection, address))
}

export function canManageCollectionItems(collection: Collection, address: string | undefined): boolean {
  if (!address) return false
  const isOwner = collection.owner.toLowerCase() === address.toLowerCase()
  return isOwner || getCollectionRole(collection, address) === CollectionRole.COLLABORATOR
}

export function canSellCollectionItems(collection: Collection, address: string | undefined): boolean {
  if (!address) return false
  return collection.owner.toLowerCase() === address.toLowerCase()
}
