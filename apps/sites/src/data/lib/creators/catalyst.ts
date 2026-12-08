// Read-only client for the Catalyst content server: the deployed entity of a published item is the
// version the world and the marketplace show, which the builder copy is compared against.
import type { BodyShape, Entity, WearableCategory } from '@dcl/schemas'
import { catalystUrl } from '../catalyst/bases'
import { config } from './config'
import { isDecentralandHost } from './config/env'
import { getBaseWearableName, type BaseWearable } from './avatar'

export const peerUrl = (host = typeof window === 'undefined' ? '' : window.location.host) =>
  isDecentralandHost(host) ? config.get('PEER_URL') : catalystUrl()

function nodeLambdasBase(): string {
  const published = typeof window === 'undefined' ? '' : (window.__DCL_PUBLIC__?.nodeLambdasUrl ?? '')
  return published ? published.replace(/\/+$/, '') : `${catalystUrl()}/lambdas`
}

/**
 * The token metadata base a standard collection is initialized with.
 * @returns the environment's on a Decentraland host; elsewhere the token metadata route under the address the
 *   node publishes as its lambdas (`/about`), which is the only one besides the network's its builder accepts,
 *   falling back to the page's own node base while the node has published none
 */
export const erc721BaseUri = (host = typeof window === 'undefined' ? '' : window.location.host) =>
  isDecentralandHost(host)
    ? config.get('ERC721_COLLECTION_BASE_URI')
    : `${nodeLambdasBase()}/collections/standard/erc721/`

const contentUrl = () => `${peerUrl()}/content`

export async function fetchEntitiesByPointers(pointers: string[]): Promise<Entity[]> {
  if (pointers.length === 0) return []
  const response = await fetch(`${contentUrl()}/entities/active`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pointers })
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`catalyst request failed: entities/active (${response.status})`)
  }
  return (await response.json()) as Entity[]
}

export async function fetchCatalystContent(hash: string): Promise<Blob> {
  const response = await fetch(`${contentUrl()}/contents/${hash}`)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`catalyst request failed: contents/${hash} (${response.status})`)
  }
  return response.blob()
}

export async function fetchAvailableContent(hashes: string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set()
  const query = hashes.map(hash => `cid=${encodeURIComponent(hash)}`).join('&')
  const response = await fetch(`${contentUrl()}/available-content?${query}`)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`catalyst request failed: available-content (${response.status})`)
  }
  const results = (await response.json()) as { cid: string; available: boolean }[]
  return new Set(results.filter(result => result.available).map(result => result.cid))
}

export async function deployEntity(form: FormData): Promise<void> {
  const response = await fetch(`${contentUrl()}/entities`, { method: 'POST', body: form })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { errors?: string[] } | null
    throw new Error(`catalyst deployment failed (${response.status}): ${(body?.errors ?? []).join(' ')}`)
  }
  await response.body?.cancel()
}

const BASE_AVATARS_COLLECTION = 'urn:decentraland:off-chain:base-avatars'

type CatalystWearable = {
  id: string
  data: {
    category: WearableCategory
    hides?: string[]
    replaces?: string[]
    representations: Array<{ bodyShapes: BodyShape[] }>
  }
}

export async function fetchBaseWearables(): Promise<BaseWearable[]> {
  const response = await fetch(
    `${peerUrl()}/lambdas/collections/wearables?collectionId=${BASE_AVATARS_COLLECTION}`
  )
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`catalyst request failed: base wearables (${response.status})`)
  }
  const { wearables } = (await response.json()) as { wearables: CatalystWearable[] }
  return wearables
    .filter(wearable => !wearable.data.hides?.length && !wearable.data.replaces?.length)
    .map(wearable => ({
      urn: wearable.id,
      category: wearable.data.category,
      bodyShapes: Array.from(
        new Set(wearable.data.representations.flatMap(representation => representation.bodyShapes))
      ),
      name: getBaseWearableName(wearable.id)
    }))
}
