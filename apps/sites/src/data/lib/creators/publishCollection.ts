import { ContractName, getContract } from './chain/contracts'
import {
  concat,
  encodeAbiParameters,
  getAbiItem,
  getContractAddress,
  keccak256,
  toFunctionSelector,
  toHex,
  type AbiFunction,
  type Hex
} from 'viem'
import { config } from './config'
import { toBytes32 } from './bytes32'
import { erc721BaseUri } from './catalyst'
import { serverNow, type ContractCall } from './auth'
import { BuilderServerError, COLLECTION_LOCKED_STATUS, isRefusedRequest, servedByUpstream } from './builder'
import { isCollectionLocked, type Collection } from './collections'
import type { CollectionCuration } from './curation'
import { CreditsServerError, type ExternalCall, type PublicationAuthorization } from './credits'
import { PublicationFeeMismatchError, withFeeTolerance } from './feeVerification'
import { hasOldHashedContents } from './itemFactory'
import { isMissingSmartWearableVideo, type Item } from './items'
import { fetchManaAllowance } from './mana'
import { weiToUsdCents, type PublicationFee } from './publishFee'
import { isWalletRejection, isWalletStateError } from './walletErrors'
import {
  buildCollectionInitializeData,
  getCollectionSymbol,
  toInitializeItems,
  type InitializeItem
} from './saveCollection'

export type PaymentMethod = 'credits' | 'mana'

// Legacy builder cap: the curation tooling processes collections in chunks of 50 items and refuses
// larger ones, so publishing more would leave the collection impossible to approve.
export const MAX_PUBLISH_ITEMS = 50

export type PublishBlocker =
  'not_draft' | 'no_items' | 'too_many_items' | 'missing_smart_wearable_video' | 'has_invalid_items'

/**
 * `items` are the collection's items; a smart wearable without its preview video blocks publishing, and so do
 * items with validation errors when the caller says they block (`hasInvalidItems`). A locked draft stays
 * publishable, as in legacy: its last transaction may have reverted, and a retry reuses the frozen salt, so at
 * most one createCollection can land.
 */
export function getPublishBlocker(
  collection: Collection,
  itemCount: number,
  items: Item[],
  { hasInvalidItems = false }: { hasInvalidItems?: boolean } = {}
): PublishBlocker | null {
  if (collection.isPublished) return 'not_draft'
  if (itemCount === 0) return 'no_items'
  if (itemCount > MAX_PUBLISH_ITEMS) return 'too_many_items'
  if (items.some(isMissingSmartWearableVideo)) return 'missing_smart_wearable_video'
  if (hasInvalidItems) return 'has_invalid_items'
  return null
}

export function getMaticChainId(): number {
  return Number(config.get('MATIC_CHAIN_ID'))
}

export function getAvailablePaymentMethods(manaBalanceWei: bigint | undefined, creditsEnabled = true): PaymentMethod[] {
  if (!creditsEnabled) return ['mana']
  const methods: PaymentMethod[] = ['credits']
  if (manaBalanceWei !== undefined && manaBalanceWei > 0n) methods.push('mana')
  return methods
}

export function canPayWith(method: PaymentMethod, fee: PublicationFee, balances: CreditsAndMana): boolean {
  if (method === 'credits') return balances.credits >= fee.total.credits
  return balances.manaWei >= fee.total.manaWei
}

export type CreditsAndMana = { credits: number; manaWei: bigint }

export async function fetchCollectionManagerAllowance(address: string): Promise<bigint> {
  const chainId = getMaticChainId()
  return fetchManaAllowance(address, getContract(ContractName.CollectionManager, chainId).address, chainId)
}

/**
 * The MANA approval a publish paid in MANA still needs, or null when the allowance already covers it. The
 * CollectionManager pulls the on-chain total (which a verified quote may sit below), so that total plus the same
 * tolerance the verification grants the oracle is what must fit. A failed allowance read counts as no allowance: an
 * extra approval prompt beats a publish that reverts.
 */
export async function getManaApprovalNeeded(
  onChainTotalWei: bigint,
  fetchAllowance: () => Promise<bigint>
): Promise<bigint | null> {
  const required = withFeeTolerance(onChainTotalWei)
  if (required === 0n) return null
  const allowance = await fetchAllowance().catch(() => 0n)
  return allowance < required ? required : null
}

export type CreateCollectionArgs = [string, string, string, string, string, string, string, InitializeItem[]]

export function buildCreateCollectionArgs(
  collection: Collection,
  items: Item[],
  creator: string,
  chainId: number
): CreateCollectionArgs {
  if (!collection.salt) throw new PublishCollectionError('missing_salt')
  return [
    getContract(ContractName.Forwarder, chainId).address,
    getContract(ContractName.CollectionFactoryV3, chainId).address,
    collection.salt,
    collection.name,
    getCollectionSymbol(collection.name),
    erc721BaseUri(),
    creator,
    toInitializeItems(items)
  ]
}

const COLLECTION_FACTORY_CODE_HASH: Record<number, Hex> = {
  137: '0x5a1d707e8f0be7be88213a8216231468689b96dcd4abed0931276f4886a87beb',
  80002: '0xe8aa6287567a0945907cc65108e8b18ba8cd8bff5675eb3b3d405125525ed1cf'
}

/**
 * The address createCollection deploys a collection at, lowercase, as the node derives the one it stores: the
 * factory's CREATE2 of keccak256(salt, forwarder, initialize data) over the factory's proxy code hash.
 */
export function getCollectionAddress(chainId: number, salt: string, data: string): string {
  return getContractAddress({
    opcode: 'CREATE2',
    from: getContract(ContractName.CollectionFactoryV3, chainId).address as Hex,
    salt: keccak256(concat([salt as Hex, getContract(ContractName.Forwarder, chainId).address as Hex, data as Hex])),
    bytecodeHash: COLLECTION_FACTORY_CODE_HASH[chainId]
  }).toLowerCase()
}

export function buildCreateCollectionCall(chainId: number, args: CreateCollectionArgs): ContractCall {
  return { contract: getContract(ContractName.CollectionManager, chainId), method: 'createCollection', args }
}

const EXTERNAL_CALL_TTL_MS = 15 * 60 * 1000

const randomSalt = () => toHex(crypto.getRandomValues(new Uint8Array(32)))

/**
 * The CreditsManager external call that runs createCollection on the creator's behalf. Byte-compatible
 * with decentraland-dapps' `buildCollectionManagerExternalCall`: selector + ABI-encoded params.
 * @param now the node's clock, not the device's, since the node measures the window against its own
 * @returns the call, expiring inside the node's publication credit life, since the node co-signs no call
 *   that outlives the credit it issues with it
 */
export function buildCollectionManagerExternalCall(
  chainId: number,
  args: CreateCollectionArgs,
  now = Date.now(),
  salt: string = randomSalt()
): ExternalCall {
  const manager = getContract(ContractName.CollectionManager, chainId)
  const createCollection = getAbiItem({ abi: manager.abi, name: 'createCollection' }) as AbiFunction
  return {
    target: manager.address,
    selector: toFunctionSelector(createCollection),
    data: encodeAbiParameters(createCollection.inputs, args),
    expiresAt: Math.floor((now + EXTERNAL_CALL_TTL_MS) / 1000),
    salt
  }
}

export function buildUseCreditsCall(
  chainId: number,
  authorization: PublicationAuthorization,
  externalCall: ExternalCall
): ContractCall {
  const { credit, externalCallSignature } = authorization
  return {
    contract: getContract(ContractName.CreditsManager, chainId),
    method: 'useCredits',
    args: [
      {
        credits: [{ value: credit.amount, expiresAt: credit.expiresAt, salt: toBytes32(credit.id) }],
        creditsSignatures: [credit.signature],
        externalCall,
        customExternalCallSignature: externalCallSignature,
        maxUncreditedValue: '0',
        maxCreditedValue: credit.amount
      }
    ]
  }
}

const CREDITS_UNAVAILABLE_STATUS = 503

export type PublishFailureReason =
  | 'missing_salt'
  | 'unsynced'
  | 'locked'
  | 'insufficient_credits'
  | 'credits_unavailable'
  | 'credits_expired'
  | 'fee_mismatch'
  | 'tos_failed'
  | 'rejected'
  | 'wallet'
  | 'generic'

export class PublishCollectionError extends Error {
  reason: PublishFailureReason
  cause?: unknown

  constructor(reason: PublishFailureReason, message: string = reason, cause?: unknown) {
    super(message)
    this.name = 'PublishCollectionError'
    this.reason = reason
    this.cause = cause
  }
}

export function toPublishError(error: unknown): PublishCollectionError {
  if (error instanceof PublishCollectionError) return error
  if (error instanceof PublicationFeeMismatchError) return new PublishCollectionError('fee_mismatch', error.message)
  if (error instanceof CreditsServerError && error.code === 'insufficient_credits') {
    return new PublishCollectionError('insufficient_credits', error.message)
  }
  if (error instanceof CreditsServerError && error.status === CREDITS_UNAVAILABLE_STATUS) {
    return new PublishCollectionError('credits_unavailable', error.message)
  }
  if (
    (error instanceof BuilderServerError || error instanceof CreditsServerError) &&
    error.status === COLLECTION_LOCKED_STATUS
  ) {
    return new PublishCollectionError('locked', error.message)
  }
  const message = error instanceof Error ? error.message : String(error)
  if (isWalletRejection(error)) return new PublishCollectionError('rejected', message)
  if (isWalletStateError(error)) return new PublishCollectionError('wallet', message, error)
  return new PublishCollectionError('generic', message)
}

async function retry<T>(
  times: number,
  delayMs: number,
  fn: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean = () => true
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < times; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (!shouldRetry(error)) break
      if (attempt < times - 1) await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
  throw lastError
}

const isTransientFailure = (error: unknown) => !isRefusedRequest(error)

const SIGNING_WINDOW_MS = 60_000

const hasSigningWindow = (call: ExternalCall) => call.expiresAt * 1000 - SIGNING_WINDOW_MS > serverNow()

export type PublishParams = {
  address: string
  collection: Collection
  items: Item[]
  paymentMethod: PaymentMethod
  fee: PublicationFee
  email: string
  chainId: number
}

export type PublishDeps = {
  saveCollection: (collection: Collection, items: Item[]) => Promise<Collection>
  fetchItems: (collectionId: string) => Promise<Item[]>
  rehashItem: (item: Item) => Promise<Item>
  saveTOS: (collection: Collection, email: string) => Promise<void>
  authorizePublication: (params: {
    usdPriceCents: number
    chainId: number
    creditsManagerAddress: string
    externalCall: ExternalCall
  }) => Promise<PublicationAuthorization>
  sendTransaction: (call: ContractCall) => Promise<string>
  lockCollection: (collectionId: string) => Promise<number>
  randomSalt?: () => string
}

export type PublishResult = {
  collection: Collection
  txHash: string
}

export async function publishCollection(params: PublishParams, deps: PublishDeps): Promise<PublishResult> {
  const { address, paymentMethod, fee, email, chainId } = params
  try {
    let collection = params.collection
    let items = params.items
    const locked = isCollectionLocked(collection)
    if (!locked) {
      collection = await deps.saveCollection(collection, items)
    }
    if (!collection.salt) throw new PublishCollectionError('missing_salt')

    const serverItems = await deps.fetchItems(collection.id)
    const localIds = new Set(items.map(item => item.id))
    if (serverItems.length !== items.length || serverItems.some(item => !localIds.has(item.id))) {
      throw new PublishCollectionError('unsynced')
    }

    const rehashed: Item[] = []
    for (const item of items) rehashed.push(hasOldHashedContents(item) ? await deps.rehashItem(item) : item)
    items = rehashed

    const args = buildCreateCollectionArgs(collection, items, address, chainId)
    if (
      collection.contractAddress?.toLowerCase() !==
      getCollectionAddress(chainId, collection.salt, buildCollectionInitializeData(collection, items, address))
    ) {
      throw new PublishCollectionError(locked ? 'locked' : 'generic')
    }

    try {
      await retry(3, 500, () => deps.saveTOS(collection, email), isTransientFailure)
    } catch (error) {
      throw new PublishCollectionError('tos_failed', error instanceof Error ? error.message : String(error), error)
    }

    let txHash: string
    if (paymentMethod === 'credits') {
      const authorize = async () => {
        const externalCall = buildCollectionManagerExternalCall(
          chainId,
          args,
          serverNow(),
          (deps.randomSalt ?? randomSalt)()
        )
        const authorization = await deps.authorizePublication({
          usdPriceCents: weiToUsdCents(fee.total.usdWei),
          chainId,
          creditsManagerAddress: getContract(ContractName.CreditsManager, chainId).address,
          externalCall
        })
        return { externalCall, authorization }
      }
      let signed = await authorize()
      if (!hasSigningWindow(signed.externalCall)) signed = await authorize()
      if (!hasSigningWindow(signed.externalCall)) throw new PublishCollectionError('credits_expired')
      try {
        txHash = await deps.sendTransaction(buildUseCreditsCall(chainId, signed.authorization, signed.externalCall))
      } catch (error) {
        if (!hasSigningWindow(signed.externalCall)) throw new PublishCollectionError('credits_expired')
        throw error
      }
    } else {
      txHash = await deps.sendTransaction(buildCreateCollectionCall(chainId, args))
    }

    let lock = collection.lock
    try {
      lock = await retry(10, 500, () => deps.lockCollection(collection.id))
    } catch (error) {
      console.error('Collection lock failed after publishing', error)
    }
    return { collection: { ...collection, lock }, txHash }
  } catch (error) {
    throw toPublishError(error)
  }
}

export type SyncDeps = {
  publishCollectionItems: (collectionId: string) => Promise<unknown>
}

export type ConsolidateDeps = SyncDeps & {
  waitForTransaction: (txHash: string) => Promise<boolean>
  isCollectionDeployed?: () => Promise<boolean>
  onSynced?: () => void
}

// One hour of 5s polls: the chain copy can lag well past a couple of minutes on a busy Polygon day. Forum post
// recovery (`RECOVERY_GRACE_MS` in forumPost.ts) waits this out, so keep it shorter than that grace.
const CONSOLIDATE_RETRY_DELAY_MS = 5000
const CONSOLIDATE_RETRIES = (60 * 60 * 1000) / CONSOLIDATE_RETRY_DELAY_MS

const NOT_PUBLISHED = 'The collection is not published.'
const CHAIN_UNKNOWN = "The collection's chain state is not available. Try again later."

const isNotIndexedYet = (error: unknown): boolean =>
  error instanceof BuilderServerError &&
  ((error.status === 401 && servedByUpstream()) ||
    (error.status === 503 && error.message === CHAIN_UNKNOWN) ||
    (error.status === 409 && error.message === NOT_PUBLISHED))

export async function syncPublishedItems(
  collectionId: string,
  deps: SyncDeps,
  retries = CONSOLIDATE_RETRIES,
  retryDelayMs = CONSOLIDATE_RETRY_DELAY_MS
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await deps.publishCollectionItems(collectionId)
      return
    } catch (error) {
      if (!isNotIndexedYet(error) || attempt >= retries) throw error
      await new Promise(resolve => setTimeout(resolve, retryDelayMs))
    }
  }
}

const REVIEW_RECOVERY_MAX_AGE_MS = 30 * 24 * 60 * 60_000

export function isRecentPublication(collection: Pick<Collection, 'lock' | 'updatedAt'>, now = Date.now()): boolean {
  return now - Math.max(collection.lock ?? 0, collection.updatedAt) < REVIEW_RECOVERY_MAX_AGE_MS
}

export type ReviewRequestDeps = {
  fetchCollectionCuration: (collectionId: string) => Promise<CollectionCuration | null>
  pushCollectionCuration: (collectionId: string) => Promise<CollectionCuration>
}

const ALREADY_REQUESTED_STATUS = 400

export async function openFirstReviewRequest(
  collectionId: string,
  deps: ReviewRequestDeps
): Promise<CollectionCuration | null> {
  const existing = await deps.fetchCollectionCuration(collectionId)
  if (existing) return existing
  try {
    return await deps.pushCollectionCuration(collectionId)
  } catch (error) {
    const openedMeanwhile =
      error instanceof BuilderServerError &&
      error.status === ALREADY_REQUESTED_STATUS &&
      error.message.includes('ongoing review request')
    if (openedMeanwhile) return deps.fetchCollectionCuration(collectionId)
    throw error
  }
}

export class PublishTransactionRevertedError extends Error {
  txHash: string

  constructor(txHash: string) {
    super(`Publish transaction ${txHash} reverted`)
    this.name = 'PublishTransactionRevertedError'
    this.txHash = txHash
  }
}

export async function consolidatePublishedCollection(
  collectionId: string,
  txHash: string,
  deps: ConsolidateDeps,
  retries = CONSOLIDATE_RETRIES,
  retryDelayMs = CONSOLIDATE_RETRY_DELAY_MS
): Promise<void> {
  const mined = await deps.waitForTransaction(txHash)
  if (!mined && !(await deps.isCollectionDeployed?.().catch(() => false))) {
    throw new PublishTransactionRevertedError(txHash)
  }
  await syncPublishedItems(collectionId, deps, retries, retryDelayMs)
  deps.onSynced?.()
}
