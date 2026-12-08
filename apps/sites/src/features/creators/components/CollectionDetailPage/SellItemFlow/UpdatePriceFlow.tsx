import { useRef, useState } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useBeforeUnloadGuard } from '../../../hooks/useBeforeUnloadGuard'
import { useSellItem, useUpdatePrice } from '../../../hooks/useSales'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import type { ItemListing } from '@/data/lib/creators/listings'
import { toSellItemError, type ListingTerms, type PricedSale, type SellFailureReason } from '@/data/lib/creators/sales'
import { PendingModal } from '../../PendingModal'
import type { PriceFormValues } from './PriceField'
import { SaleErrorModal, type SaleStage } from './SaleErrorModal'
import { SuccessModal } from '../../SuccessModal'
import { UpdatePriceModal } from './UpdatePriceModal'
import { useEnableSalesStep } from './useEnableSalesStep'

type View = 'form' | 'signing' | 'storing' | 'success' | 'error'
type Step = 'cancel' | 'sign'

type Props = {
  item: Item
  collection: Collection
  listing: ItemListing & { tradeId: string }
  session: Session
  onClose: () => void
}

export function UpdatePriceFlow({ item, collection, listing, session, onClose }: Props) {
  const { t } = useTranslation()
  const social = isSocialLogin(session)

  const [view, setView] = useState<View>('form')
  const [step, setStep] = useState<Step>('cancel')
  const [stage, setStage] = useState<SaleStage>('update')
  const [reason, setReason] = useState<SellFailureReason>('generic')
  const [values, setValues] = useState<PriceFormValues | undefined>()
  // Set once the old listing is cancelled, so only the new order is missing. A ref: the mutation callbacks close over a stale render.
  const terms = useRef<ListingTerms | null>(null)
  const attempt = useRef(0)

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
    // Rejecting the first prompt leaves the listing untouched; rejecting the second means the item is already off sale.
    if (failure === 'rejected' && !terms.current) {
      setView('form')
      return
    }
    setStage('update')
    setReason(failure)
    setView('error')
  }

  function submit(formValues: PriceFormValues, price: PricedSale) {
    setValues(formValues)
    const id = ++attempt.current
    const guard =
      <T,>(fn: (arg: T) => void) =>
      (arg: T) =>
        attempt.current === id && fn(arg)
    if (terms.current) {
      setStep('sign')
      if (!social) setView('signing')
      sell.mutate(
        {
          collection,
          item,
          price,
          ...terms.current,
          onSigned: guard<void>(() => setView('storing'))
        },
        { onSuccess: guard(() => setView('success')), onError: guard(fail) }
      )
      return
    }
    setStep('cancel')
    setView(social ? 'storing' : 'signing')
    update.mutate(
      {
        collection,
        item,
        tradeId: listing.tradeId,
        price,
        onSigned: guard(signed => {
          if (signed === 'cancel') setStep('sign')
          else setView('storing')
        }),
        onCancelled: guard((cancelled: ListingTerms) => {
          terms.current = cancelled
        })
      },
      { onSuccess: guard(() => setView('success')), onError: guard(fail) }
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

  if (enableStep.modal && view !== 'error') return enableStep.modal

  switch (view) {
    case 'form':
      return (
        <UpdatePriceModal item={item} listing={listing} initialValues={values} onSubmit={submit} onClose={onClose} />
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
