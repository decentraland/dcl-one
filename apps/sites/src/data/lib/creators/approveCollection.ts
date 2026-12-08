import type { Entity } from '@dcl/schemas'
import type { ContractCall } from './auth'
import type { Collection } from './collections'
import { RESCUE_CHUNK_SIZE, buildRescueItemsCalls, buildSetApprovedCall } from './collectionApproval'
import {
  buildDeploymentForm,
  buildItemEntity,
  buildMissingImage,
  computeItemContentHash,
  getEntityContent,
  type AuthLink,
  type ImageDeps,
  type MissingImage
} from './catalystEntity'
import { isItemSynced } from './itemSync'
import { ItemType, getItemMetadata, type Item } from './items'

export { buildMissingImage }

export type RescueTarget = { item: Item; contentHash: string }

export class ApprovalError extends Error {
  reason:
    | 'reverted'
    | 'not_indexed'
    | 'no_identity'
    | 'deploy_failed'
    | 'nothing_pending'
    | 'missing_hash'
    | 'invalid_cheque'
    | 'changed'
    | 'unsubmitted'
    | 'has_video'
  items?: Item[]

  constructor(reason: ApprovalError['reason'], message: string, items?: Item[]) {
    super(message)
    this.name = 'ApprovalError'
    this.reason = reason
    this.items = items
  }
}

export async function findItemsToRescue(
  collection: Collection,
  items: Item[],
  imageOf: (item: Item) => Promise<MissingImage | null>
): Promise<RescueTarget[]> {
  const targets: RescueTarget[] = []
  for (const item of items) {
    if (!item.currentContentHash || item.type === ItemType.EMOTE) {
      const content = getEntityContent(item, (await imageOf(item))?.hash)
      const [v0, v1] = await Promise.all([
        computeItemContentHash(collection, item, content, 'v0'),
        computeItemContentHash(collection, item, content, 'v1')
      ])
      if (v0 !== item.blockchainContentHash && v1 !== item.blockchainContentHash) {
        targets.push({ item, contentHash: v1 })
      }
    } else if (item.currentContentHash !== item.blockchainContentHash) {
      targets.push({ item, contentHash: item.currentContentHash })
    }
  }
  return targets
}

export type RescueDeps = {
  chainId: number
  sendTransaction: (call: ContractCall) => Promise<string>
  waitForTransaction: (txHash: string) => Promise<boolean>
  fetchItems: () => Promise<Item[]>
  sleep?: (ms: number) => Promise<void>
  onChunkMined?: (targets: RescueTarget[]) => void
  alreadyMined?: RescueTarget[]
}

const INDEXER_POLL_MS = 2000
export const INDEXER_TIMEOUT_MS = 10 * 60_000
export const APPROVAL_INDEX_TIMEOUT_MS = 2 * 60_000

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export async function rescueItems(
  collection: Collection,
  targets: RescueTarget[],
  deps: RescueDeps,
  timeoutMs = INDEXER_TIMEOUT_MS
): Promise<Item[]> {
  const entries = targets.map(({ item, contentHash }) => ({
    tokenId: item.tokenId!,
    contentHash,
    metadata: getItemMetadata(item)
  }))
  const calls = buildRescueItemsCalls(deps.chainId, collection, entries)
  for (const [index, call] of calls.entries()) {
    const txHash = await deps.sendTransaction(call)
    if (!(await deps.waitForTransaction(txHash))) throw new ApprovalError('reverted', `Rescue ${txHash} reverted`)
    deps.onChunkMined?.(targets.slice(index * RESCUE_CHUNK_SIZE, (index + 1) * RESCUE_CHUNK_SIZE))
  }

  const expected = new Map(
    [...(deps.alreadyMined ?? []), ...targets].map(({ item, contentHash }) => [item.id, contentHash])
  )
  return waitForIndexer(
    deps.fetchItems,
    items => items.every(item => !expected.has(item.id) || item.blockchainContentHash === expected.get(item.id)),
    timeoutMs,
    deps.sleep
  )
}

/**
 * Polls `read` until builder-server reflects an on-chain change; a failed read counts as "not yet", since a retry would resend (and pay for) the step's transactions.
 */
export async function waitForIndexer<T>(
  read: () => Promise<T>,
  isDone: (value: T) => boolean,
  timeoutMs: number,
  sleep = defaultSleep
): Promise<T> {
  for (let waited = 0; waited <= timeoutMs; waited += INDEXER_POLL_MS) {
    const value = await read().then(
      result => ({ result }),
      () => null
    )
    if (value && isDone(value.result)) return value.result
    await sleep(INDEXER_POLL_MS)
  }
  throw new ApprovalError('not_indexed', 'The change was not indexed in time')
}

/**
 * Published items missing from the Catalyst or differing from the builder copy. `missingOnly` drops edited items, which the Catalyst rejects until their hash is approved on chain.
 */
export function findItemsToDeploy(items: Item[], entities: Entity[], missingOnly = false): Item[] {
  const byPointer = new Map<string, Entity>()
  for (const entity of entities) {
    for (const pointer of entity.pointers) byPointer.set(pointer.toLowerCase(), entity)
  }
  return items.filter(item => {
    if (!item.urn) return false
    const entity = byPointer.get(item.urn.toLowerCase())
    return !entity || (!missingOnly && !isItemSynced(item, entity))
  })
}

export type DeployDeps = ImageDeps & {
  sign: (entityId: string) => Promise<AuthLink[] | null>
  fetchAvailableContent: (hashes: string[]) => Promise<Set<string>>
  deployEntity: (form: FormData) => Promise<void>
}

async function deployItem(collection: Collection, item: Item, deps: DeployDeps): Promise<void> {
  const image = await buildMissingImage(item, deps)
  const content = getEntityContent(item, image?.hash)
  const entity = await buildItemEntity(collection, item, content)
  const authChain = await deps.sign(entity.entityId)
  if (!authChain) throw new ApprovalError('no_identity', 'The session has no signing identity')

  const hashes = [...new Set(Object.values(content))]
  const available = await deps.fetchAvailableContent(hashes)
  const files = new Map<string, Blob>()
  for (const hash of hashes) {
    if (available.has(hash)) continue
    files.set(hash, image && hash === image.hash ? image.blob : await deps.fetchContent(hash))
  }
  await deps.deployEntity(buildDeploymentForm(entity, authChain, files))
}

export type DeployFailure = { item: Item; message: string }
export type DeployResult = { deployed: Item[]; failed: DeployFailure[] }

export async function deployItems(
  collection: Collection,
  items: Item[],
  deps: DeployDeps,
  onProgress?: (done: number, total: number) => void
): Promise<DeployResult> {
  const result: DeployResult = { deployed: [], failed: [] }
  for (const item of items) {
    try {
      await deployItem(collection, item, deps)
      result.deployed.push(item)
    } catch (error) {
      if (error instanceof ApprovalError && error.reason === 'no_identity') throw error
      result.failed.push({ item, message: error instanceof Error ? error.message : String(error) })
    }
    onProgress?.(result.deployed.length + result.failed.length, items.length)
  }
  return result
}

export type ApproveDeps = {
  chainId: number
  sendTransaction: (call: ContractCall) => Promise<string>
  waitForTransaction: (txHash: string) => Promise<boolean>
}

export async function approveOnChain(collection: Collection, deps: ApproveDeps): Promise<string> {
  const txHash = await deps.sendTransaction(buildSetApprovedCall(deps.chainId, collection, true))
  if (!(await deps.waitForTransaction(txHash))) throw new ApprovalError('reverted', `Approval ${txHash} reverted`)
  return txHash
}
