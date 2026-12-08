import type { ContractCall, TransactionSender, TransactionSettlement } from './auth'
import { BuilderServerError, type LinkedApprovalData } from './builder'
import {
  ApprovalError,
  INDEXER_TIMEOUT_MS,
  waitForIndexer,
  type DeployDeps,
  type DeployFailure
} from './approveCollection'
import {
  buildDeploymentForm,
  buildLinkedItemEntity,
  computeLinkedItemContentHash,
  getLinkedEntityContent,
  type LinkedMerkleProof
} from './catalystEntity'
import { generateTree } from './contentHashTree'
import { CurationStatus, type Collection } from './collections'
import type { ItemCuration } from './linkedItemStatus'
import { VIDEO_PATH, type Item } from './items'
import type { ThirdParty } from './thirdParty'
import { buildReviewThirdPartyWithRootCall, toChequeSlot, type ChequeSlot } from './thirdPartyRegistry'

// Governance proposal f69c4d40-aaaf-11ec-87a7-6d2a41508231: a sample of 1% of the items, between 50 and 300.
export const MIN_ITEMS_TO_REVIEW = 50
export const MAX_ITEMS_TO_REVIEW = 300
const REVIEW_RATIO = 0.01

export function getReviewThreshold(totalItems: number): number {
  if (totalItems < MIN_ITEMS_TO_REVIEW) return totalItems
  return Math.min(MAX_ITEMS_TO_REVIEW, Math.max(MIN_ITEMS_TO_REVIEW, Math.ceil(totalItems * REVIEW_RATIO)))
}

export type LinkedApprovalPlan = {
  pendingItems: Item[]
  approvalData: LinkedApprovalData
  merkleRoot: string
  needsRoot: boolean
  slots: ChequeSlot[]
  proofOf: (itemId: string) => LinkedMerkleProof
}

export type PrepareDeps = {
  fetchPendingItems: (collectionId: string) => Promise<Item[]>
  fetchApprovalData: (collectionId: string) => Promise<LinkedApprovalData>
  fetchItemCurations: (collectionId: string) => Promise<Map<string, ItemCuration>>
  fetchRegistryRoot: () => Promise<string>
  fetchDeployedHashes: (collectionId: string) => Promise<Map<string, string | undefined>>
}

export type ReviewedContent = {
  pendingIds: Set<string>
  reviewedHashes: Map<string, string | undefined>
}

export function matchesReviewedContent(
  pendingItems: Item[],
  review: ReviewedContent,
  curations: Map<string, ItemCuration> = new Map()
): boolean {
  const stillPending = (id: string) => curations.get(id)?.status !== CurationStatus.APPROVED
  const expected = [...review.pendingIds].filter(stillPending)
  if (pendingItems.length !== expected.length) return false
  const byId = new Map(pendingItems.map(item => [item.id, item]))
  if (expected.some(id => !byId.has(id))) return false
  return [...review.reviewedHashes]
    .filter(([id]) => stillPending(id))
    .every(([id, hash]) => byId.get(id)?.currentContentHash === hash)
}

const sameRoot = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase()

function refuseUnsubmitted(error: unknown): never {
  const itemIds =
    error instanceof BuilderServerError && error.status === 409 && (error.data as { itemIds?: unknown })?.itemIds
  if (Array.isArray(itemIds)) {
    throw new ApprovalError('unsubmitted', `Items ${itemIds.join(', ')} have changes that were not submitted`)
  }
  throw error
}

export async function prepareLinkedApproval(
  collection: Collection,
  deps: PrepareDeps,
  review?: ReviewedContent
): Promise<LinkedApprovalPlan> {
  const [pendingItems, approvalData, curations, registryRoot, deployedHashes] = await Promise.all([
    deps.fetchPendingItems(collection.id),
    deps.fetchApprovalData(collection.id).catch(error => {
      refuseUnsubmitted(error)
    }),
    deps.fetchItemCurations(collection.id),
    deps.fetchRegistryRoot(),
    deps.fetchDeployedHashes(collection.id)
  ])
  if (pendingItems.length === 0) throw new ApprovalError('nothing_pending', 'The collection has no items to approve')
  if (review && !matchesReviewedContent(pendingItems, review, curations)) {
    throw new ApprovalError('changed', 'The pending items changed since they were reviewed')
  }
  const unhashed = pendingItems.find(item => !approvalData.contentHashes[item.id])
  if (unhashed) throw new ApprovalError('missing_hash', `Item ${unhashed.id} has no curated content hash`)
  const unsubmitted = pendingItems.find(item => approvalData.contentHashes[item.id] !== item.currentContentHash)
  if (unsubmitted) throw new ApprovalError('unsubmitted', `Item ${unsubmitted.id} has changes that were not submitted`)
  const withVideo = pendingItems.filter(item => VIDEO_PATH in item.contents)
  if (withVideo.length > 0) {
    throw new ApprovalError('has_video', `${withVideo.length} items have a preview video`, withVideo)
  }
  const drifted = pendingItems.find(
    item => approvalData.contentHashes[item.id] !== computeLinkedItemContentHash(collection, item)
  )
  if (drifted) throw new ApprovalError('changed', `Item ${drifted.id} changed since it was curated`)

  const newItems = pendingItems.filter(item => !item.isApproved).length

  const pendingIds = new Set(pendingItems.map(item => item.id))
  const leaves = Object.entries(approvalData.contentHashes)
    .filter(
      ([id, hash]) =>
        pendingIds.has(id) || (curations.get(id)?.status === CurationStatus.APPROVED && deployedHashes.get(id) === hash)
    )
    .map(([, hash]) => hash)
  const tree = generateTree(leaves)
  // A root the registry already holds was set by an earlier attempt, which consumed the cheque with it.
  const needsRoot = !sameRoot(registryRoot || approvalData.root, tree.merkleRoot)
  if (needsRoot && !approvalData.chequeWasConsumed && approvalData.cheque.qty < newItems) {
    throw new ApprovalError('invalid_cheque', `The cheque covers ${approvalData.cheque.qty} items, ${newItems} are new`)
  }
  return {
    pendingItems,
    approvalData,
    merkleRoot: tree.merkleRoot,
    needsRoot,
    slots: approvalData.chequeWasConsumed || !needsRoot ? [] : [toChequeSlot(approvalData.cheque)],
    proofOf: itemId => {
      const entityHash = approvalData.contentHashes[itemId]
      const leaf = tree.proofs[entityHash]
      if (!leaf) throw new ApprovalError('missing_hash', `Item ${itemId} is not in the Merkle tree`)
      return { index: leaf.index, proof: leaf.proof, entityHash }
    }
  }
}

export type SentRoot = { hash: string; merkleRoot: string; sender?: TransactionSender }

export type RootDeps = {
  chainId: number
  sendTransaction: (call: ContractCall) => Promise<string>
  settleTransaction: (
    txHash: string,
    sender?: TransactionSender,
    onSeen?: (sender: TransactionSender) => void
  ) => Promise<TransactionSettlement>
  fetchThirdParty: (thirdPartyId: string) => Promise<ThirdParty>
  fetchRegistryRoot: () => Promise<string>
  /**
   * A root transaction an earlier attempt sent and never saw settle: waited on first, since sending another with the
   * same cheque would revert once either lands. Only one setting this plan's root counts.
   */
  previousTx?: SentRoot
  onSent?: (sent: SentRoot) => void
  sleep?: (ms: number) => Promise<void>
}

export async function setLinkedMerkleRoot(
  thirdPartyId: string,
  plan: LinkedApprovalPlan,
  deps: RootDeps,
  timeoutMs = INDEXER_TIMEOUT_MS
): Promise<string> {
  const previous =
    deps.previousTx && sameRoot(deps.previousTx.merkleRoot, plan.merkleRoot) ? deps.previousTx : undefined
  let txHash = previous?.hash
  // Nodes forget a replaced transaction: its sender, recorded once seen, still tells it was replaced.
  const remember = (sent: SentRoot) => (seen: TransactionSender) => deps.onSent?.({ ...sent, sender: seen })
  let outcome = previous ? await deps.settleTransaction(previous.hash, previous.sender, remember(previous)) : undefined
  if (outcome === 'dropped' && sameRoot(await deps.fetchRegistryRoot(), plan.merkleRoot)) {
    return txHash!
  }
  // Only one that can never land (reverted, or replaced without setting the root) makes way for a new one.
  if (!txHash || outcome === 'reverted' || outcome === 'dropped') {
    const call = buildReviewThirdPartyWithRootCall(deps.chainId, thirdPartyId, plan.merkleRoot, plan.slots)
    txHash = await deps.sendTransaction(call)
    const sent = { hash: txHash, merkleRoot: plan.merkleRoot }
    deps.onSent?.(sent)
    outcome = await deps.settleTransaction(txHash, undefined, remember(sent))
  }
  if (outcome === 'reverted') throw new ApprovalError('reverted', `Merkle root ${txHash} reverted`)
  if (outcome === 'pending') throw new ApprovalError('not_indexed', `Merkle root ${txHash} is still pending`)
  await waitForIndexer(
    () => deps.fetchThirdParty(thirdPartyId),
    thirdParty => sameRoot(thirdParty.root, plan.merkleRoot),
    timeoutMs,
    deps.sleep
  )
  return txHash
}

export type LinkedDeployStage = 'build' | 'deploy' | 'curation' | 'changed'
export type LinkedDeployFailure = DeployFailure & { stage: LinkedDeployStage }
export type LinkedDeployResult = { deployed: Item[]; failed: LinkedDeployFailure[] }

export type LinkedDeployDeps = Omit<DeployDeps, 'renderCatalystImage'> & {
  fetchItem: (itemId: string) => Promise<Item>
  approveItem: (itemId: string, contentHash: string) => Promise<Pick<ItemCuration, 'contentHash'>>
  rejectItem: (itemId: string) => Promise<unknown>
  concurrency?: number
}

export const DEPLOY_CONCURRENCY = 5

class StageError extends Error {
  constructor(
    public stage: LinkedDeployStage,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'StageError'
  }
}

async function atStage<T>(stage: LinkedDeployStage, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApprovalError && (error.reason === 'no_identity' || error.reason === 'changed')) throw error
    throw new StageError(stage, error)
  }
}

async function deployLinkedItem(
  collection: Collection,
  item: Item,
  plan: LinkedApprovalPlan,
  deps: LinkedDeployDeps
): Promise<void> {
  const proof = await atStage('build', () => Promise.resolve().then(() => plan.proofOf(item.id)))
  const assertUnchanged = () =>
    atStage('changed', async () => {
      const current = await deps.fetchItem(item.id)
      if (current.currentContentHash !== proof.entityHash) {
        throw new Error(`Item ${item.id} changed during the approval`)
      }
    })
  const { entity, authChain, content } = await atStage('build', async () => {
    const content = getLinkedEntityContent(item)
    // Never sign an entity whose content isn't the one curated into the root.
    if (computeLinkedItemContentHash(collection, item) !== proof.entityHash) {
      throw new ApprovalError('changed', `Item ${item.id} changed since it was curated`)
    }
    const entity = await buildLinkedItemEntity(collection, item, content, proof)
    const authChain = await deps.sign(entity.entityId)
    if (!authChain) throw new ApprovalError('no_identity', 'The session has no signing identity')
    return { entity, authChain, content }
  })
  await assertUnchanged()
  await atStage('deploy', async () => {
    const hashes = [...new Set(Object.values(content))]
    const available = await deps.fetchAvailableContent(hashes)
    const files = new Map<string, Blob>()
    for (const hash of hashes) {
      if (available.has(hash)) continue
      files.set(hash, await deps.fetchContent(hash))
    }
    await deps.deployEntity(buildDeploymentForm(entity, authChain, files))
  })
  await assertUnchanged()
  const curation = await deps.approveItem(item.id, proof.entityHash).catch((error: unknown) => {
    throw new StageError(error instanceof BuilderServerError && error.status === 409 ? 'changed' : 'curation', error)
  })
  if (curation.contentHash !== proof.entityHash) {
    await atStage('curation', () => deps.rejectItem(item.id))
    throw new StageError('changed', new Error(`Item ${item.id} was approved with content saved during the approval`))
  }
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  work: (item: T, isStopped: () => boolean) => Promise<void>
): Promise<void> {
  let next = 0
  // One lane failing for good (no signing identity) stops the others from taking more items; the error is rethrown
  // only once every lane is idle, so a retry never overlaps work still running.
  let failure: { error: unknown } | null = null
  const isStopped = () => failure !== null
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (!failure && next < items.length) {
      try {
        await work(items[next++], isStopped)
      } catch (error) {
        failure ??= { error }
      }
    }
  })
  await Promise.all(lanes)
  if (failure) throw (failure as { error: unknown }).error
}

export async function deployLinkedItems(
  collection: Collection,
  plan: LinkedApprovalPlan,
  deps: LinkedDeployDeps,
  onProgress?: (done: number, total: number) => void
): Promise<LinkedDeployResult> {
  const items = plan.pendingItems
  const result: LinkedDeployResult = { deployed: [], failed: [] }
  await runPool(items, deps.concurrency ?? DEPLOY_CONCURRENCY, async (item, isStopped) => {
    try {
      await deployLinkedItem(collection, item, plan, deps)
      result.deployed.push(item)
    } catch (error) {
      if (!(error instanceof StageError)) throw error
      result.failed.push({ item, stage: error.stage, message: error.message })
    }
    if (!isStopped()) onProgress?.(result.deployed.length + result.failed.length, items.length)
  })
  return result
}
