import type { Collection, CollectionsList, FetchCollectionsParams } from '../collections'
import type { Item } from '../items'
import {
  fromRemoteCollection,
  fromRemoteItem,
  toCollectionItemPreviews,
  toCollectionsQueryString,
  toRemoteCollection
} from './mappers'
import { request } from './transport'
import type {
  RemoteCollection,
  RemoteCollectionsPage,
  RemoteItem,
  RemoteItemsPage,
  RemoteLockBody,
  RemotePublishCollectionResult,
  RemoteTOSBody
} from './wire'

export type CollectionItemPreview = {
  id: string
  name: string
  thumbnailHash: string
  isPublished: boolean
  rarity?: string
}

/** The creator's collections: GET /{address}/collections. Page and limit must both be sent, or builder-server answers a bare array. */
export async function fetchCollections(address: string, params: FetchCollectionsParams): Promise<CollectionsList> {
  const page = params.page ?? 1
  const limit = params.limit ?? 20
  const query = toCollectionsQueryString({ ...params, page, limit })
  const remote = await request<RemoteCollectionsPage>(address, 'GET', `/${address}/collections`, query)
  return { ...remote, results: remote.results.map(fromRemoteCollection) }
}

export async function fetchCollection(address: string, collectionId: string): Promise<Collection> {
  const remote = await request<RemoteCollection>(address, 'GET', `/collections/${collectionId}`)
  return fromRemoteCollection(remote)
}

export async function fetchAllCollectionItems(address: string, collectionId: string): Promise<Item[]> {
  const remote = await request<RemoteItem[]>(address, 'GET', `/collections/${collectionId}/items`)
  return remote.map(fromRemoteItem)
}

/** Create or update a collection: PUT /collections/{id} with `{ collection, data }`; `data` is the ERC721CollectionV2 init calldata the server derives the address from. */
export async function saveCollection(address: string, collection: Collection, data: string): Promise<Collection> {
  const remote = await request<RemoteCollection>(address, 'PUT', `/collections/${collection.id}`, '', {
    collection: toRemoteCollection(collection),
    data
  })
  return fromRemoteCollection(remote)
}

export async function deleteCollection(address: string, collectionId: string): Promise<void> {
  await request<boolean>(address, 'DELETE', `/collections/${collectionId}`, '', undefined, false)
}

export async function fetchCollectionItemPreviews(
  address: string | undefined,
  collectionId: string,
  limit = 4
): Promise<CollectionItemPreview[]> {
  const { results } = await request<RemoteItemsPage>(
    address,
    'GET',
    `/collections/${collectionId}/items`,
    `?page=1&limit=${limit}`
  )
  return toCollectionItemPreviews(results)
}

const PUBLISH_COLLECTION_TOS_EVENT = 'publish_collection_tos'

export async function saveCollectionTOS(address: string, collection: Collection, email: string): Promise<void> {
  await request<unknown>(
    address,
    'POST',
    `/collections/${collection.id}/tos`,
    '',
    {
      event: PUBLISH_COLLECTION_TOS_EVENT,
      email,
      collection_address: collection.contractAddress
    } satisfies RemoteTOSBody,
    false
  )
}

/** Starts the one-day publish lock (POST /collections/{id}/lock). The body mirrors the legacy client and is ignored. */
export async function lockCollection(address: string, collectionId: string): Promise<number> {
  const lock = await request<string>(address, 'POST', `/collections/${collectionId}/lock`, '', {
    collection_address: collectionId
  } satisfies RemoteLockBody)
  return +new Date(lock)
}

/** Stores the collection's on-chain owner (POST /collections/{id}/owner/sync). The answer carries the owner from its chain copy, still the previous one until the transfer is indexed. */
export async function syncCollectionOwner(address: string, collectionId: string): Promise<Collection> {
  const remote = await request<RemoteCollection>(address, 'POST', `/collections/${collectionId}/owner/sync`)
  return fromRemoteCollection(remote)
}

export async function publishCollectionItems(
  address: string,
  collectionId: string
): Promise<{ collection: Collection; items: Item[] }> {
  const result = await request<RemotePublishCollectionResult>(address, 'POST', `/collections/${collectionId}/publish`)
  return { collection: fromRemoteCollection(result.collection), items: result.items.map(fromRemoteItem) }
}
