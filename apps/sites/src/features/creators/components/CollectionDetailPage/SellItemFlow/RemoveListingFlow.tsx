import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from '@/data/lib/creators/intl'
import { useBeforeUnloadGuard } from '../../../hooks/useBeforeUnloadGuard'
import { usePreparedOrder, useRemoveListing, type RemoveListingVariables } from '../../../hooks/useSales'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import type { Item } from '@/data/lib/creators/items'
import type { ItemListing } from '@/data/lib/creators/listings'
import { toSellItemError, type SellFailureReason } from '@/data/lib/creators/sales'
import { ConfirmModal } from '../../ConfirmModal'
import { PendingModal } from '../../PendingModal'
import { PreparedOrderNotice } from './PreparedOrderNotice'
import { SaleErrorModal } from './SaleErrorModal'
import { SuccessModal } from '../../SuccessModal'

type View = 'confirm' | 'pending' | 'success' | 'error'
type Phase = 'confirm' | 'mining'

type Props = {
  item: Item
  collection: Collection
  listing: ItemListing
  session: Session
  onClose: () => void
}

/**
 * Take an item off sale: confirm, cancel its order on chain (one transaction), celebrate. An email account's order is
 * read and matched to the listing shown as the dialog opens (`usePreparedOrder`): confirming waits for it, and its in-app
 * wallet cancels only that order.
 */
export function RemoveListingFlow({ item, collection, listing, session, onClose }: Props) {
  const { t } = useTranslation()
  const social = isSocialLogin(session)

  const [view, setView] = useState<View>('confirm')
  const [phase, setPhase] = useState<Phase>('confirm')
  const [reason, setReason] = useState<SellFailureReason>('generic')
  const attempt = useRef(0)
  // Set while a prepared order's cancellation is on its way: a second press sends nothing.
  const sending = useRef(false)
  const [again, setAgain] = useState(0)
  const queryClient = useQueryClient()

  const prepared = usePreparedOrder(session, collection, listing, again)
  const remove = useRemoveListing(session)
  useBeforeUnloadGuard(remove.isPending)

  function start() {
    let ready: RemoveListingVariables['prepared']
    if (prepared.kind !== 'off') {
      if (prepared.kind !== 'ready' || sending.current) return
      // Signed in anew since it was read: read it again for this sign-in.
      if (!prepared.review.live()) return setAgain(n => n + 1)
      ready = { order: prepared.order, review: prepared.review }
      sending.current = true
    }
    const id = ++attempt.current
    setPhase('confirm')
    if (!social) setView('pending')
    remove.mutate(
      { collection, item, listing, prepared: ready, onSigned: () => attempt.current === id && setPhase('mining') },
      {
        onSuccess: () => {
          sending.current = false
          if (attempt.current === id) setView('success')
        },
        onError: cause => {
          sending.current = false
          // Whatever happened to it, a prepared order is read again before anything else is sent for it.
          if (ready) setAgain(n => n + 1)
          if (attempt.current !== id) return
          const failure = toSellItemError(cause).reason
          if (failure === 'rejected') {
            setView('confirm')
            return
          }
          setReason(failure)
          setView('error')
        }
      }
    )
  }

  function backOut() {
    attempt.current++
    setView('confirm')
  }

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ['collection-listings', collection.contractAddress] })
    onClose()
  }

  switch (view) {
    case 'confirm':
      if (prepared.kind === 'unread' || prepared.kind === 'changed')
        return (
          <PreparedOrderNotice
            kind={prepared.kind}
            onClose={onClose}
            onRetry={() => setAgain(n => n + 1)}
            onRefresh={refresh}
          />
        )
      if (prepared.kind === 'gone')
        return <SaleErrorModal stage="remove" reason="not_listed" onCancel={refresh} onRetry={refresh} />
      return (
        <ConfirmModal
          title={t('sell_item_modal.remove.title')}
          description={t('sell_item_modal.remove.description', { name: item.name })}
          status={prepared.kind === 'reading' ? t('sell_item_modal.prepare.checking') : undefined}
          busy={social && remove.isPending}
          onClose={onClose}
          cancel={{ label: t('sell_item_modal.cancel'), onClick: onClose, testId: 'remove-listing-cancel' }}
          confirm={{
            label: t('sell_item_modal.remove.confirm'),
            onClick: start,
            testId: 'remove-listing-confirm',
            disabled: prepared.kind === 'reading'
          }}
          testId="remove-listing-modal"
        />
      )
    case 'pending':
      return (
        <PendingModal
          label={t(phase === 'confirm' ? 'sell_item_modal.confirm_in_wallet' : 'sell_item_modal.remove.pending')}
          onCancel={phase === 'confirm' ? backOut : undefined}
          testId="remove-listing-pending"
        />
      )
    case 'success':
      return (
        <SuccessModal
          title={t('sell_item_modal.remove.success_title')}
          description={t('sell_item_modal.remove.success_description')}
          onDone={onClose}
        />
      )
    case 'error':
      return <SaleErrorModal stage="remove" reason={reason} onCancel={onClose} onRetry={() => setView('confirm')} />
  }
}
