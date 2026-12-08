import { CurationStatus, type Collection, type PaginatedResource } from '../collections'
import type { Item } from '../items'
import type { ItemCuration, LinkedItemsQuery } from '../linkedItemStatus'
import type { ThirdParty } from '../thirdParty'
import {
  fromRemoteCollection,
  fromRemoteItem,
  fromRemoteItemCuration,
  fromRemoteLinkedApprovalData,
  fromRemoteThirdParty,
  toLinkedItemsQueryString
} from './mappers'
import { request } from './transport'
import type {
  RemoteItemsPage,
  RemoteLinkedApprovalData,
  RemotePublishLinkedItemsResult,
  RemoteThirdParty,
  RemoteTOSBody
} from './wire'

export async function fetchThirdParty(address: string, thirdPartyId: string): Promise<ThirdParty> {
  const remote = await request<RemoteThirdParty>(address, 'GET', `/thirdParties/${encodeURIComponent(thirdPartyId)}`)
  return fromRemoteThirdParty(remote)
}

/** Item slots left for a third party: GET /thirdParties/{id}/slots (bought minus items ever submitted). A failure answers 0, which also means unknown. */
export async function fetchThirdPartySlots(address: string, thirdPartyId: string): Promise<number> {
  const slots = await request<number>(address, 'GET', `/thirdParties/${encodeURIComponent(thirdPartyId)}/slots`)
  return Number(slots) || 0
}

export async function setThirdPartyKind(address: string, thirdPartyId: string, isProgrammatic: boolean): Promise<void> {
  await request<unknown>(
    address,
    'PATCH',
    `/thirdParties/${encodeURIComponent(thirdPartyId)}`,
    '',
    { isProgrammatic },
    false
  )
}

/** Drops the virtual third party once it exists on chain (DELETE /thirdParties/{id}). 400 until the registry index holds it, so callers retry on that status. */
export async function deleteVirtualThirdParty(address: string, thirdPartyId: string): Promise<void> {
  await request<unknown>(address, 'DELETE', `/thirdParties/${encodeURIComponent(thirdPartyId)}`, '', undefined, false)
}

export type LinkedItemsPage = PaginatedResource<Item>

export async function fetchLinkedCollectionItems(
  address: string,
  collectionId: string,
  page: number,
  limit: number,
  filter: LinkedItemsQuery = {}
): Promise<LinkedItemsPage> {
  const remote = await request<RemoteItemsPage>(
    address,
    'GET',
    `/collections/${collectionId}/items`,
    toLinkedItemsQueryString(page, limit, filter)
  )
  return { ...remote, results: remote.results.map(fromRemoteItem) }
}

export async function fetchAllLinkedCollectionItems(
  address: string,
  collectionId: string,
  filter: LinkedItemsQuery = {},
  limit = 500
): Promise<Item[]> {
  const items: Item[] = []
  for (let page = 1; ; page++) {
    const result = await fetchLinkedCollectionItems(address, collectionId, page, limit, filter)
    items.push(...result.results)
    if (page >= result.pages || result.results.length === 0) return items
  }
}

export async function fetchPendingLinkedItems(address: string, collectionId: string, limit = 50): Promise<Item[]> {
  const items: Item[] = []
  for (let page = 1; ; page++) {
    const query = toLinkedItemsQueryString(page, limit, { status: CurationStatus.PENDING })
    const remote = await request<RemoteItemsPage>(address, 'GET', `/collections/${collectionId}/items`, query)
    items.push(...remote.results.map(fromRemoteItem))
    if (page >= remote.pages || remote.results.length === 0) break
  }
  return items
}

export type SlotsCheque = { signature: string; qty: number; salt: string }

export type PublishLinkedItemsResult = { collection: Collection; items: Item[]; itemCurations: ItemCuration[] }

/** Submits linked items for review (POST /collections/{id}/publish) with the item ids and signed cheque. One pending curation per item; 409 when slots are short or a review is pending. */
export async function publishLinkedItems(
  address: string,
  collectionId: string,
  itemIds: string[],
  cheque: SlotsCheque
): Promise<PublishLinkedItemsResult> {
  const result = await request<RemotePublishLinkedItemsResult>(
    address,
    'POST',
    `/collections/${collectionId}/publish`,
    '',
    { itemIds, cheque }
  )
  return {
    collection: fromRemoteCollection(result.collection),
    items: result.items.map(fromRemoteItem),
    itemCurations: result.itemCurations.map(fromRemoteItemCuration)
  }
}

const PUBLISH_LINKED_ITEMS_TOS_EVENT = 'publish_third_party_items_tos'

export async function saveLinkedItemsTOS(
  address: string,
  collection: Collection,
  email: string,
  hashes: string[]
): Promise<void> {
  await request<unknown>(
    address,
    'POST',
    `/collections/${collection.id}/tos`,
    '',
    { event: PUBLISH_LINKED_ITEMS_TOS_EVENT, email, collection_address: collection.id, hashes } satisfies RemoteTOSBody,
    false
  )
}

export type LinkedApprovalData = {
  cheque: SlotsCheque
  root: string | null
  contentHashes: Record<string, string>
  chequeWasConsumed: boolean
}

export async function fetchLinkedApprovalData(address: string, collectionId: string): Promise<LinkedApprovalData> {
  const remote = await request<RemoteLinkedApprovalData>(address, 'GET', `/collections/${collectionId}/approvalData`)
  return fromRemoteLinkedApprovalData(remote)
}
