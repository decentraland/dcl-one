import { useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useBeforeUnloadGuard } from '../../../hooks/useBeforeUnloadGuard'
import { useSellItem } from '../../../hooks/useSales'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import { getMaticChainId } from '@/data/lib/creators/publishCollection'
import { isSellingOnOlderMarketplace, toSellItemError, type SellFailureReason } from '@/data/lib/creators/sales'
import { PendingModal } from '../../PendingModal'
import type { EnableSalesReason } from './EnableSalesModal'
import { SaleErrorModal, type SaleStage } from './SaleErrorModal'
import { SuccessModal } from '../../SuccessModal'
import { DEFAULT_SELL_VALUES, SellItemModal, type SellFormValues, type SellSubmission } from './SellItemModal'
import { useEnableSalesStep, type Phase } from './useEnableSalesStep'

type View = 'form' | 'selling' | 'success' | 'error'

type Props = {
  item: Item
  collection: Collection
  session: Session
  hasPendingChanges?: boolean
  onClose: () => void
}

export function SellItemFlow({ item, collection, session, hasPendingChanges = false, onClose }: Props) {
  const { t } = useTranslation()
  const social = isSocialLogin(session)
  const reason = useMemo<EnableSalesReason>(
    () => (isSellingOnOlderMarketplace(collection, getMaticChainId()) ? 'marketplace-upgrade' : 'first-sale'),
    [collection]
  )

  const [view, setView] = useState<View>('form')
  const [phase, setPhase] = useState<Phase>('confirm')
  const [error, setError] = useState<{ stage: SaleStage; reason: SellFailureReason } | null>(null)
  const [values, setValues] = useState<SellFormValues>(DEFAULT_SELL_VALUES)
  const attempt = useRef(0)

  const enableStep = useEnableSalesStep({
    collection,
    session,
    reason,
    onClose,
    onFailed: failure => {
      setError({ stage: 'enable', reason: failure })
      setView('error')
    }
  })
  const sell = useSellItem(session)
  useBeforeUnloadGuard(enableStep.isPending || sell.isPending)

  function fail(cause: unknown) {
    const failure = toSellItemError(cause).reason
    if (failure === 'rejected') {
      setView('form')
      return
    }
    setError({ stage: 'sell', reason: failure })
    setView('error')
  }

  function submitSell(formValues: SellFormValues, submission: SellSubmission) {
    setValues(formValues)
    const id = ++attempt.current
    setPhase('confirm')
    if (!social) setView('selling')
    sell.mutate(
      { collection, item, ...submission, onSigned: () => attempt.current === id && setPhase('pending') },
      {
        onSuccess: () => attempt.current === id && setView('success'),
        onError: cause => attempt.current === id && fail(cause)
      }
    )
  }

  function backOut() {
    attempt.current++
    setView('form')
  }

  if (enableStep.modal && view !== 'error') return enableStep.modal

  switch (view) {
    case 'form':
      return (
        <SellItemModal
          item={item}
          session={session}
          initialValues={values}
          hasPendingChanges={hasPendingChanges}
          busy={social && sell.isPending}
          onSubmit={submitSell}
          onClose={onClose}
        />
      )
    case 'selling':
      return (
        <PendingModal
          label={phase === 'confirm' ? t('sell_item_modal.confirm_in_wallet') : t('sell_item_modal.selling')}
          onCancel={phase === 'confirm' ? backOut : undefined}
          testId="sell-item-pending"
        />
      )
    case 'success':
      return (
        <SuccessModal
          title={t('sell_item_modal.success.title')}
          description={t('sell_item_modal.success.description')}
          onDone={onClose}
        />
      )
    case 'error':
      return error ? (
        <SaleErrorModal
          stage={error.stage}
          reason={error.reason}
          onCancel={onClose}
          onRetry={() => {
            setError(null)
            setView('form')
          }}
        />
      ) : null
  }
}
