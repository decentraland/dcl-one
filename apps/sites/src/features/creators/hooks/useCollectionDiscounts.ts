import { privateKey } from '@/data/lib/creators/queryKeys'
import { useEffect, useMemo, useState } from 'react'
import { useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  readTransactionOutcome,
  requireAccount,
  sendWalletTransaction,
  signTypedData,
  waitForTransaction,
  type Session
} from '@/data/lib/creators/auth'
import { errorCode, track } from '@/data/lib/creators/analytics'
import {
  DiscountError,
  createDiscount,
  endDiscount,
  fetchCreatorDiscounts,
  liveDiscountStatus,
  findStoredDiscount,
  openDiscountsFor,
  postCoupon,
  storeSignedDiscount,
  toDiscountError,
  type CollectionDiscount,
  type CouponCreation,
  type DiscountTerms
} from '@/data/lib/creators/coupons'
import type { Collection } from '@/data/lib/creators/collections'
import {
  clearPendingEnd,
  clearUnconfirmedCreate,
  pendingEndOf,
  pendingEnds,
  resetDiscountAttempts,
  savePendingEnd,
  saveUnconfirmedCreate,
  updatePendingEnd,
  type PendingEnd
} from '@/data/lib/creators/discountAttempts'
import { FeatureFlag } from '@/data/lib/creators/featureFlags'
import { getMaticChainId } from '@/data/lib/creators/publishCollection'
import { readSignatureIndexes } from '@/data/lib/creators/trades'
import { useFeatureFlag } from './useFeatureFlag'
import { captureError } from '@/data/lib/creators/monitoring'

export const DISCOUNT_OPENED_EVENT = 'bd_discount_opened'
const DISCOUNT_CREATED_EVENT = 'bd_discount_created'
const DISCOUNT_FAILED_EVENT = 'bd_discount_create_failed'
const DISCOUNT_ENDED_EVENT = 'bd_discount_ended'
const DISCOUNT_END_FAILED_EVENT = 'bd_discount_end_failed'

const createdFor = new Map<string, string>()

export function useAnyDiscountInFlight(): boolean {
  return useIsMutating({ mutationKey: CREATE_KEY }) + useIsMutating({ mutationKey: END_KEY }) > 0
}

export function resetDiscountSession(): void {
  createdFor.clear()
  serverReads.clear()
  resetDiscountAttempts()
}

export function endOutcome(address: string, discountId: string): 'ended' | 'pending' | undefined {
  const end = pendingEndOf(address, discountId)
  if (!end) return undefined
  return end.minedAt ? 'ended' : 'pending'
}

// Cancellations settle within minutes: poll often while fresh, then back off; one absent from a list keeps its record until it expires.
const FRESH_END_MS = 10 * 60_000

export function pollEvery(ends: PendingEnd[], now = Date.now()): number | false {
  if (ends.length === 0) return false
  return ends.some(end => now - end.sentAt < FRESH_END_MS) ? 30_000 : 5 * 60_000
}

const isRunning = (discount: CollectionDiscount, now: number) =>
  ['active', 'scheduled'].includes(liveDiscountStatus(discount, now))

export async function reconcilePendingEnds(
  address: string,
  rows: CollectionDiscount[] | undefined,
  now = Date.now()
): Promise<{ ending: string[]; ended: string[] }> {
  for (const end of pendingEnds(address, now)) {
    const row = rows?.find(discount => discount.id === end.discountId)
    if (row && !isRunning(row, now)) {
      clearPendingEnd(address, end.discountId)
      continue
    }
    if (end.minedAt) continue
    if (end.supersededAt) {
      if (row?.state && row.state.checkedAt > end.supersededAt) clearPendingEnd(address, end.discountId)
      continue
    }
    const outcome = await readTransactionOutcome(end.chainId, end.txHash, address, end.nonce)
    if (outcome === 'mined') updatePendingEnd(address, end.discountId, { minedAt: now })
    else if (outcome === 'reverted') clearPendingEnd(address, end.discountId)
    else if (outcome === 'superseded') updatePendingEnd(address, end.discountId, { supersededAt: now })
  }
  const remaining = pendingEnds(address, now)
  return {
    ending: remaining.filter(end => !end.minedAt).map(end => end.discountId),
    ended: remaining.filter(end => end.minedAt).map(end => end.discountId)
  }
}

export function lastCreatedDiscount(collectionId: string): string | undefined {
  return createdFor.get(collectionId)
}

// A sped-up or replaced transaction gets a new hash this one never sees mined, so the wait gives up.
const END_TIMEOUT_MS = 5 * 60_000

const CREATE_KEY = ['create-collection-discount']
const END_KEY = ['end-collection-discount']

const isReportable = (error: unknown) =>
  !['rejected', 'wallet', 'pending', 'unconfirmed'].includes(toDiscountError(error).reason)

export function useDiscountInFlight({ collectionId, discountId }: { collectionId?: string; discountId?: string }) {
  const creating = useIsMutating({
    mutationKey: CREATE_KEY,
    predicate: mutation =>
      !!collectionId &&
      (mutation.state.variables as CreateDiscountVariables | undefined)?.collection.id === collectionId
  })
  const ending = useIsMutating({
    mutationKey: END_KEY,
    predicate: mutation =>
      !!discountId && (mutation.state.variables as EndDiscountVariables | undefined)?.discount.id === discountId
  })
  return { creating: creating > 0, ending: ending > 0 }
}

const discountsKey = (address: string | undefined) => privateKey(address, 'collection-discounts')

// What the server itself last answered, per account, apart from the query cache this app patches for display:
// only a real server read may settle a recorded cancellation.
const serverReads = new Map<string, { rows: CollectionDiscount[]; at: number }>()

async function readFromServer(address: string): Promise<CollectionDiscount[]> {
  const rows = await fetchCreatorDiscounts(address)
  serverReads.set(address.toLowerCase(), { rows, at: Date.now() })
  return rows
}

export type DiscountFlags = {
  shopApplies: boolean
  enabled: boolean
  manaListings: boolean | undefined
}

export function useDiscountFlags(): DiscountFlags {
  const shop = useFeatureFlag(FeatureFlag.SHOP_CREATOR_SALES)
  const own = useFeatureFlag(FeatureFlag.COLLECTION_DISCOUNTS, { enabled: shop.enabled })
  const enabled = own.enabled && shop.enabled
  const mana = useFeatureFlag(FeatureFlag.SHOP_LEGACY_COUPONS, { enabled })
  return { shopApplies: shop.enabled, enabled, manaListings: mana.isLoading ? undefined : mana.enabled }
}

export function useCollectionDiscounts(address: string | undefined, contractAddress: string | undefined) {
  const [now, setNow] = useState(() => Date.now())
  const query = useQuery({
    queryKey: discountsKey(address),
    queryFn: () => readFromServer(address!),
    enabled: !!address && !!contractAddress,
    staleTime: 30_000,
    refetchInterval: () => (address ? pollEvery(pendingEnds(address)) : false)
  })
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const reconcile = useQuery({
    queryKey: privateKey(address, 'collection-discount-ends', query.dataUpdatedAt),
    queryFn: () => reconcilePendingEnds(address!, serverReads.get(address!.toLowerCase())?.rows),
    enabled: !!address && !!contractAddress && query.isSuccess,
    refetchInterval: () => (address ? pollEvery(pendingEnds(address).filter(end => !end.minedAt)) : false)
  })
  const discounts = useMemo(() => {
    if (!query.data || !contractAddress || !address) return undefined
    const recorded = new Map(pendingEnds(address).map(end => [end.discountId, end]))
    return (
      openDiscountsFor(query.data, contractAddress, now)
        .filter(discount => !recorded.get(discount.id)?.minedAt && !reconcile.data?.ended.includes(discount.id))
        .map(discount => (recorded.has(discount.id) ? { ...discount, ending: true } : discount))
    )
  }, [query.data, contractAddress, address, now, reconcile.data])
  return { ...query, discounts, now }
}

function updateDiscounts(
  queryClient: QueryClient,
  address: string,
  update: (discounts: CollectionDiscount[]) => CollectionDiscount[]
) {
  const key = discountsKey(address)
  if (queryClient.getQueryData<CollectionDiscount[]>(key)) {
    queryClient.setQueryData<CollectionDiscount[]>(key, current => update(current!))
  } else {
    void queryClient.invalidateQueries({ queryKey: key })
  }
}

export type CreateDiscountVariables = Omit<DiscountTerms, 'collections'> & {
  collection: Collection
  resume?: CouponCreation
  discountedCount: number
  onSigned?: () => void
}

function discountProps(variables: CreateDiscountVariables) {
  return {
    collection_id: variables.collection.id,
    discount_pct: variables.discountPct,
    duration_days: Math.round((variables.endsAtMs - (variables.startsAtMs ?? Date.now())) / 86_400_000),
    capped: variables.uses !== undefined,
    discounted_count: variables.discountedCount
  }
}

export function useCreateDiscount(session: Session | null) {
  const queryClient = useQueryClient()
  const chainId = getMaticChainId()
  return useMutation({
    mutationKey: CREATE_KEY,
    mutationFn: async ({
      collection,
      discountPct,
      startsAtMs,
      endsAtMs,
      uses,
      onSigned,
      resume
    }: CreateDiscountVariables) => {
      if (!session) throw new Error('Wallet disconnected')
      const address = session.address
      const store = {
        postCoupon: (payload: CouponCreation) => postCoupon(address, payload),
        findStored: (payload: CouponCreation) => findStoredDiscount(address, payload)
      }
      let signed = resume
      try {
        let discount: CollectionDiscount
        if (resume) {
          const mine =
            resume.signer.toLowerCase() === address.toLowerCase() &&
            resume.chainId === chainId &&
            resume.collections.some(c => c.toLowerCase() === collection.contractAddress?.toLowerCase())
          if (!mine) throw new DiscountError('refused', 'The stored attempt is not a coupon for this collection')
          discount = await storeSignedDiscount(resume, store)
        } else {
          discount = await createDiscount(
            {
              signer: address,
              chainId,
              collections: [collection.contractAddress!],
              discountPct,
              startsAtMs,
              endsAtMs,
              uses
            },
            {
              readIndexes: readSignatureIndexes,
              signTypedData: async (domain, types, primaryType, value) => {
                await requireAccount(session)
                return signTypedData(session, domain, types, primaryType, value)
              },
              ...store,
              onSigned,
              onSignedPayload: payload => {
                signed = payload
                saveUnconfirmedCreate(address, { collectionId: collection.id, payload })
              }
            }
          )
        }
        if (signed) clearUnconfirmedCreate(address, signed.signature)
        return discount
      } catch (error) {
        if (signed && toDiscountError(error).reason === 'refused') clearUnconfirmedCreate(address, signed.signature)
        throw error
      }
    },
    onSuccess: (discount, variables) => {
      track(DISCOUNT_CREATED_EVENT, { ...discountProps(variables), discount_id: discount.id })
      createdFor.set(variables.collection.id, discount.id)
      if (session) {
        updateDiscounts(queryClient, session.address, current => [
          discount,
          ...current.filter(entry => entry.id !== discount.id)
        ])
      }
    },
    onError: (error, variables) => {
      track(DISCOUNT_FAILED_EVENT, { ...discountProps(variables), error: errorCode(error) })
      if (isReportable(error)) {
        captureError(error, { flow: 'create_collection_discount', collectionId: variables.collection.id })
      }
    }
  })
}

export type EndDiscountVariables = {
  discount: CollectionDiscount
  collection: Collection
  onSigned?: () => void
}

export function useEndDiscount(session: Session | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: END_KEY,
    mutationFn: ({ discount, onSigned }: EndDiscountVariables) => {
      if (!session) throw new Error('Wallet disconnected')
      if (session.address.toLowerCase() !== discount.signer.toLowerCase()) {
        throw new DiscountError(
          'generic',
          `Discount ${discount.id} was signed by ${discount.signer}, not ${session.address}`
        )
      }
      return endDiscount(discount, {
        sendTransaction: (call, onSent) => sendWalletTransaction(session, call, onSent),
        waitForTransaction: hash => waitForTransaction(discount.chainId, hash, END_TIMEOUT_MS),
        onSigned,
        onBroadcast: (txHash, nonce) =>
          savePendingEnd(session.address, {
            discountId: discount.id,
            txHash,
            nonce,
            chainId: discount.chainId,
            sentAt: Date.now(),
            expiresAt: discount.checks.expiration
          })
      })
    },
    onSuccess: (_, { discount, collection }) => {
      track(DISCOUNT_ENDED_EVENT, { collection_id: collection.id, discount_id: discount.id })
      if (session) {
        const recorded = pendingEndOf(session.address, discount.id)
        if (recorded) updatePendingEnd(session.address, discount.id, { minedAt: Date.now() })
        else {
          savePendingEnd(session.address, {
            discountId: discount.id,
            txHash: '',
            chainId: discount.chainId,
            sentAt: Date.now(),
            minedAt: Date.now(),
            expiresAt: discount.checks.expiration
          })
        }
        updateDiscounts(queryClient, session.address, current => [...current])
      }
    },
    onError: (error, { discount, collection }) => {
      if (session) {
        if (toDiscountError(error).reason !== 'pending') clearPendingEnd(session.address, discount.id)
        updateDiscounts(queryClient, session.address, current => [...current])
        void queryClient.invalidateQueries({ queryKey: privateKey(session.address, 'collection-discount-ends') })
      }
      if (isReportable(error)) {
        captureError(error, { flow: 'end_collection_discount', collectionId: collection.id, discountId: discount.id })
      }
      track(DISCOUNT_END_FAILED_EVENT, {
        collection_id: collection.id,
        discount_id: discount.id,
        error: errorCode(error)
      })
    }
  })
}
