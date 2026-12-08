import { useRef, useState, type ReactElement } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useEnableSales, useSalesEnabled } from '../../../hooks/useSales'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import { toSellItemError, type SellFailureReason } from '@/data/lib/creators/sales'
import { PendingModal } from '../../PendingModal'
import { EnableSalesModal, type EnableSalesReason } from './EnableSalesModal'

export type Phase = 'confirm' | 'pending'

type Step = 'enable' | 'enabling' | 'done'

type Options = {
  collection: Collection
  session: Session
  reason: EnableSalesReason
  onClose: () => void
  onFailed: (reason: SellFailureReason) => void
}

type EnableSalesStep = {
  modal: ReactElement | null
  isPending: boolean
}

/**
 * The Enable Sales step a sale starts with while the current marketplace cannot mint the collection. A backed-out
 * transaction is never sent twice: confirming again picks the one in flight back up, or moves on if it went through.
 */
export function useEnableSalesStep({ collection, session, reason, onClose, onFailed }: Options): EnableSalesStep {
  const { t } = useTranslation()
  const social = isSocialLogin(session)
  const salesEnabled = useSalesEnabled(collection)
  const enableSales = useEnableSales(session)

  const [step, setStep] = useState<Step>(salesEnabled ? 'done' : 'enable')
  const [phase, setPhase] = useState<Phase>('confirm')
  const attempt = useRef(0)
  const inFlight = useRef<{ id: number; signed: boolean } | null>(null)
  const enabled = useRef(false)
  const resumed = useRef(false)

  function start() {
    if (enabled.current) {
      setStep('done')
      return
    }
    if (inFlight.current) {
      attempt.current = inFlight.current.id
      resumed.current = true
      setPhase(inFlight.current.signed ? 'pending' : 'confirm')
      if (!social) setStep('enabling')
      return
    }
    const sent = { id: ++attempt.current, signed: false }
    inFlight.current = sent
    resumed.current = false
    setPhase('confirm')
    if (!social) setStep('enabling')
    enableSales.mutate(
      {
        collection,
        onSigned: () => {
          sent.signed = true
          if (attempt.current === sent.id) setPhase('pending')
        }
      },
      {
        onSuccess: () => {
          if (inFlight.current === sent) inFlight.current = null
          enabled.current = true
          if (attempt.current === sent.id) setStep('done')
        },
        onError: cause => {
          if (inFlight.current === sent) inFlight.current = null
          if (attempt.current !== sent.id) return
          setStep('enable')
          const failure = toSellItemError(cause).reason
          if (failure !== 'rejected') onFailed(failure)
        }
      }
    )
  }

  function backOut() {
    attempt.current++
    // Signing it later only repeats setMinters, which is redundant rather than harmful.
    if (resumed.current && inFlight.current && !inFlight.current.signed) inFlight.current = null
    resumed.current = false
    setStep('enable')
  }

  let modal: ReactElement | null = null
  if (!salesEnabled && step === 'enable') {
    modal = (
      <EnableSalesModal reason={reason} busy={social && enableSales.isPending} onCancel={onClose} onConfirm={start} />
    )
  } else if (!salesEnabled && step === 'enabling') {
    modal = (
      <PendingModal
        label={phase === 'confirm' ? t('sell_item_modal.confirm_in_wallet') : t('sell_item_modal.enable_sales.pending')}
        onCancel={phase === 'confirm' ? backOut : undefined}
        testId="enable-sales-pending"
      />
    )
  }

  return { modal, isPending: enableSales.isPending }
}
