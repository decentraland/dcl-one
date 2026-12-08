import type { CollectionCuration, CurationFilters, CurationRequestStatus } from '../curation'
import type { Collection, PaginatedResource } from '../collections'
import type { RejectReasonCode } from '../events'
import type { ItemCuration } from '../linkedItemStatus'
import { isDecentralandHost } from '../config/env'
import { fromRemoteCollection, fromRemoteCuration, fromRemoteItemCuration, toCurationQueryString } from './mappers'
import { toValidationLimitError } from './review'
import { BuilderServerError, UNPUBLISHED_COLLECTION_STATUS, request } from './transport'
import type {
  RemoteCollection,
  RemoteCollectionCuration,
  RemoteCollectionCurationBody,
  RemoteItemCuration,
  RemoteItemCurationBody
} from './wire'

export async function fetchCollectionCuration(
  address: string,
  collectionId: string
): Promise<CollectionCuration | null> {
  const curation = await request<RemoteCollectionCuration | null | undefined>(
    address,
    'GET',
    `/collections/${collectionId}/curation`,
    '',
    undefined,
    false
  )
  return curation ? fromRemoteCuration(curation) : null
}

export async function fetchCommittee(): Promise<string[]> {
  const accounts = await request<{ address: string }[]>(undefined, 'GET', '/committee')
  return accounts.map(account => account.address.toLowerCase())
}

export async function fetchCurationCollections(
  address: string,
  filters: CurationFilters
): Promise<PaginatedResource<Collection>> {
  const remote = await request<PaginatedResource<RemoteCollection>>(
    address,
    'GET',
    '/collections',
    toCurationQueryString(filters)
  )
  return { ...remote, results: remote.results.map(fromRemoteCollection) }
}

export async function fetchCurations(address: string): Promise<CollectionCuration[]> {
  const remote = await request<RemoteCollectionCuration[]>(address, 'GET', '/curations')
  return remote.map(fromRemoteCuration)
}

/** Opens a review request (POST /collections/{id}/curation): pushes changes of an approved collection with an optional note, or asks the committee to assign a never-requested one. 400 while one is pending. */
export async function pushCollectionCuration(
  address: string,
  collectionId: string,
  assignee?: string | null,
  note?: string
): Promise<CollectionCuration> {
  const curation = { ...(assignee === undefined ? {} : { assignee }), ...(note ? { note } : {}) }
  const body = Object.keys(curation).length > 0 ? ({ curation } satisfies RemoteCollectionCurationBody) : undefined
  try {
    const remote = await request<RemoteCollectionCuration>(
      address,
      'POST',
      `/collections/${collectionId}/curation`,
      '',
      body
    )
    return fromRemoteCuration(remote)
  } catch (error) {
    // A creator's changes wait for the day's automated reviews like a retry does.
    throw toValidationLimitError(error)
  }
}

export type CurationUpdate = {
  status?: CurationRequestStatus
  assignee?: string | null
  rejectionReasons?: RejectReasonCode[]
  rejectionMessage?: string
  note?: string
}

export async function updateCollectionCuration(
  address: string,
  collectionId: string,
  curation: CurationUpdate
): Promise<CollectionCuration> {
  const remote = await request<RemoteCollectionCuration>(
    address,
    'PATCH',
    `/collections/${collectionId}/curation`,
    '',
    {
      curation
    } satisfies RemoteCollectionCurationBody
  )
  return fromRemoteCuration(remote)
}

export async function createCollectionForumPost(address: string, collectionId: string): Promise<string> {
  return request<string>(address, 'POST', `/collections/${collectionId}/post`)
}

export async function createCurationForumReply(
  address: string,
  collectionId: string,
  forumPost: { raw: string }
): Promise<void> {
  await request(address, 'POST', `/collections/${collectionId}/curation/post`, '', { forumPost }, false)
}

export async function fetchItemCurations(
  address: string,
  collectionId: string,
  itemIds?: string[]
): Promise<Map<string, ItemCuration>> {
  try {
    const chunks = itemIds ? chunk(itemIds, ITEM_CURATIONS_CHUNK) : [undefined]
    const pages = await Promise.all(
      chunks.map(ids => {
        const query = ids ? `?${new URLSearchParams(ids.map(id => ['itemIds[]', id])).toString()}` : ''
        return request<RemoteItemCuration[]>(address, 'GET', `/collections/${collectionId}/itemCurations`, query)
      })
    )
    return new Map(pages.flat().map(remote => [remote.item_id, fromRemoteItemCuration(remote)]))
  } catch (error) {
    // builder-server answers 409 "Unpublished collection" until an item of the collection has been submitted.
    if (error instanceof BuilderServerError && error.status === UNPUBLISHED_COLLECTION_STATUS) return new Map()
    throw error
  }
}

const ITEM_CURATIONS_CHUNK = 30

function chunk<T>(list: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < list.length; start += size) chunks.push(list.slice(start, start + size))
  return chunks.length > 0 ? chunks : [[]]
}

export async function pushItemCuration(address: string, itemId: string): Promise<ItemCuration> {
  const remote = await request<RemoteItemCuration>(address, 'POST', `/items/${itemId}/curation`)
  return fromRemoteItemCuration(remote)
}

export async function updateItemCuration(
  address: string,
  itemId: string,
  status: CurationRequestStatus,
  contentHash?: string,
  host = typeof window === 'undefined' ? '' : window.location.host
): Promise<ItemCuration> {
  const named = contentHash !== undefined && !isDecentralandHost(host)
  const remote = await request<RemoteItemCuration>(address, 'PATCH', `/items/${itemId}/curation`, '', {
    curation: named ? { status, contentHash } : { status }
  } satisfies RemoteItemCurationBody)
  return fromRemoteItemCuration(remote)
}
