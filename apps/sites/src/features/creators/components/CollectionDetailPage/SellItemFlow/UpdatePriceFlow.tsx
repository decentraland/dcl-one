import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ReviewToken } from '@shop/model/review'
import { useTranslation } from '@/data/lib/creators/intl'
import { useBeforeUnloadGuard } from '../../../hooks/useBeforeUnloadGuard'
import { usePreparedOrder, useSellItem, useUpdatePrice, type UpdatePriceVariables } from '../../../hooks/useSales'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import type { ItemListing } from '@/data/lib/creators/listings'
import { toSellItemError, type ListingTerms, type PricedSale, type SellFailureReason } from '@/data/lib/creators/sales'
import { PendingModal } from '../../PendingModal'
import type { PriceFormValues } from './PriceField'
import { PreparedOrderNotice } from './PreparedOrderNotice'
import { SaleErrorModal, type SaleStage } from './SaleErrorModal'
import { SuccessModal } from '../../SuccessModal'
import { UpdatePriceModal } from './UpdatePriceModal'
import { useEnableSalesStep } from './useEnableSalesStep'

type View = 'form' | 'signing' | 'storing' | 'success' | 'error'
// The two wallet prompts of a price change, then the order being stored.
type Step = 'cancel' | 'sign'

type Props = {
  item: Item
  collection: Collection
  listing: ItemListing & { tradeId: string }
  session: Session
  onClose: () => void
}

/**
 * Change a listing's price or currency: the current order is cancelled on chain and a new one is signed
 * with the same beneficiary and expiration. Web3 wallets see the two signatures as steps; social login signs
 * silently and only sees "Updating price". Once the old order is gone, a retry re-lists directly.
 * The new order is signed on the current marketplace, so if that one cannot mint the collection yet
 * (the listing is on an older one), sales are enabled for it first. An email account's order is read and matched to the
 * listing shown as the dialog opens (`usePreparedOrder`): submitting waits for it, its in-app wallet cancels only that
 * order, and the new one is signed and stored, retries included, only while the sign-in it was read under lasts.
 */
export function UpdatePriceFlow({ item, collection, listing, session, onClose }: Props) {
  const { t } = useTranslation()
  const social = isSocialLogin(session)

  const [view, setView] = useState<View>('form')
  const [step, setStep] = useState<Step>('cancel')
  const [stage, setStage] = useState<SaleStage>('update')
  const [reason, setReason] = useState<SellFailureReason>('generic')
  const [values, setValues] = useState<PriceFormValues | undefined>()
  // Set once the old listing is cancelled: from then on only the new order is missing. A ref, because
  // the mutation callbacks close over the render they were created in and nothing renders it.
  const terms = useRef<ListingTerms | null>(null)
  const attempt = useRef(0)
  // The prepared order's review, kept for a retry that only lists the new order once the old one is gone.
  const review = useRef<ReviewToken | undefined>(undefined)
  // Set while a prepared order's cancellation, or a new order on its own, is on its way: a second submit sends nothing.
  const sending = useRef(false)
  const [again, setAgain] = useState(0)
  const queryClient = useQueryClient()
  const prepared = usePreparedOrder(session, collection, listing, again)

  // A live listing means the collection already sells, just not on the marketplace new orders are signed on.
  const enableStep = useEnableSalesStep({
    collection,
    session,
    reason: 'marketplace-upgrade',
    onClose,
    onFailed: failure => {
      setStage('enable')
      setReason(failure)
      setView('error')
    }
  })
  const update = useUpdatePrice(session)
  const sell = useSellItem(session)
  useBeforeUnloadGuard(enableStep.isPending || update.isPending || sell.isPending)

  function fail(cause: unknown) {
    const failure = toSellItemError(cause).reason
    // Rejecting the first prompt leaves the listing untouched, so the form comes back. Rejecting the
    // second one happens after the old order is already cancelled: the item is off sale, hence the error view.
    if (failure === 'rejected' && !terms.current) {
      setView('form')
      return
    }
    setStage('update')
    // The old order is down and its review is over (signed in anew, say): no retry under it can list the new one.
    setReason(terms.current && review.current?.live() === false ? 'review_ended' : failure)
    setView('error')
  }

  function submit(formValues: PriceFormValues, price: PricedSale) {
    // Before it counts as an attempt: the one on its way must still say how it ends.
    if (sending.current) return
    setValues(formValues)
    const id = ++attempt.current
    const guard =
      <T,>(fn: (arg: T) => void) =>
      (arg: T) =>
        attempt.current === id && fn(arg)
    if (terms.current) {
      // The old order is already gone: only the new signature is left.
      sending.current = true
      setStep('sign')
      setView(social ? 'storing' : 'signing')
      sell.mutate(
        {
          collection,
          item,
          price,
          ...terms.current,
          review: review.current,
          onSigned: guard<void>(() => setView('storing'))
        },
        {
          onSuccess: () => {
            sending.current = false
            if (attempt.current === id) setView('success')
          },
          onError: cause => {
            sending.current = false
            if (attempt.current === id) fail(cause)
          }
        }
      )
      return
    }
    let ready: UpdatePriceVariables['prepared']
    if (prepared.kind !== 'off') {
      if (prepared.kind !== 'ready') return
      // Signed in anew since it was read: read it again for this sign-in.
      if (!prepared.review.live()) return setAgain(n => n + 1)
      ready = { order: prepared.order, review: prepared.review }
      review.current = prepared.review
      sending.current = true
    }
    setStep('cancel')
    setView(social ? 'storing' : 'signing')
    update.mutate(
      {
        collection,
        item,
        tradeId: listing.tradeId,
        price,
        prepared: ready,
        onSigned: guard(signed => {
          if (signed === 'cancel') setStep('sign')
          else setView('storing')
        }),
        onCancelled: guard((cancelled: ListingTerms) => {
          terms.current = cancelled
        })
      },
      {
        onSuccess: () => {
          sending.current = false
          if (attempt.current === id) setView('success')
        },
        onError: cause => {
          sending.current = false
          // Until the old order is down, a prepared one is read again before anything else is sent for it.
          if (ready && !terms.current) setAgain(n => n + 1)
          if (attempt.current === id) fail(cause)
        }
      }
    )
  }

  function backOut() {
    attempt.current++
    setView('form')
  }

  const steps = {
    labels: [t('sell_item_modal.update_price.step_remove'), t('sell_item_modal.update_price.step_confirm')],
    current: step === 'cancel' ? 1 : 2
  }

  // Until sales are enabled, the Enable Sales step stands in for the form (a failed enable still shows its error).
  if (enableStep.modal && view !== 'error') return enableStep.modal

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ['collection-listings', collection.contractAddress] })
    onClose()
  }

  switch (view) {
    case 'form':
      // Once the old order is gone only the new one is missing, which needs nothing read.
      if (!terms.current && (prepared.kind === 'unread' || prepared.kind === 'changed'))
        return (
          <PreparedOrderNotice
            kind={prepared.kind}
            onClose={onClose}
            onRetry={() => setAgain(n => n + 1)}
            onRefresh={refresh}
          />
        )
      if (!terms.current && prepared.kind === 'gone')
        return <SaleErrorModal stage="update" reason="not_listed" onCancel={refresh} onRetry={refresh} />
      return (
        <UpdatePriceModal
          item={item}
          listing={listing}
          initialValues={values}
          onSubmit={submit}
          onClose={onClose}
          status={!terms.current && prepared.kind === 'reading' ? t('sell_item_modal.prepare.checking') : undefined}
        />
      )
    case 'signing':
      return (
        <PendingModal
          title={t('sell_item_modal.update_price.two_signatures')}
          steps={steps}
          label={t(
            step === 'cancel'
              ? 'sell_item_modal.update_price.confirm_removal'
              : 'sell_item_modal.update_price.confirm_new'
          )}
          // Only the first prompt can be walked away from: once the cancellation is signed, the listing is going.
          onCancel={step === 'cancel' ? backOut : undefined}
          testId="update-price-signing"
        />
      )
    case 'storing':
      return <PendingModal label={t('sell_item_modal.update_price.pending')} testId="update-price-pending" />
    case 'success':
      return (
        <SuccessModal
          title={t('sell_item_modal.update_price.success_title')}
          description={t('sell_item_modal.update_price.success_description')}
          onDone={onClose}
        />
      )
    case 'error':
      return <SaleErrorModal stage={stage} reason={reason} onCancel={onClose} onRetry={() => setView('form')} />
  }
}
