import { useState } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useDiscardGuard } from '../../../hooks/useDiscardGuard'
import { useTransferCollectionOwnership } from '../../../hooks/useTransferCollectionOwnership'
import { useFriends } from '../../../hooks/useSales'
import { shortenAddress } from '@/data/lib/creators/address'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import { matchesCollectionName } from '@/data/lib/creators/collectionOwnership'
import { toSellItemError, type SellFailureReason } from '@/data/lib/creators/sales'
import { PendingModal } from '../../PendingModal'
import { SuccessModal } from '../../SuccessModal'
import { SaleErrorModal } from '../SellItemFlow/SaleErrorModal'
import { TransferOwnershipModal, type TransferStep } from './TransferOwnershipModal'

type View = 'form' | 'saving' | 'success' | 'error'
type Phase = 'confirm' | 'pending'

type Props = {
  collection: Collection
  session: Session
  onDone: () => void
  onClose: () => void
}

export function TransferOwnershipFlow({ collection, session, onDone, onClose }: Props) {
  const { t } = useTranslation()
  const social = isSocialLogin(session)
  const friends = useFriends(session, true)

  const [view, setView] = useState<View>('form')
  const [phase, setPhase] = useState<Phase>('confirm')
  const [step, setStep] = useState<TransferStep>('details')
  const [newOwner, setNewOwner] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [reason, setReason] = useState<SellFailureReason | null>(null)

  const transfer = useTransferCollectionOwnership(session)
  const ready = newOwner !== '' && matchesCollectionName(collection, confirmation)
  const busy = transfer.isPending
  const { requestClose } = useDiscardGuard({
    state: view === 'saving' || busy ? 'busy' : 'done',
    dirty: false,
    pending: transfer.isPending,
    onClose
  })

  function submit() {
    setPhase('confirm')
    if (!social) setView('saving')
    transfer.mutate(
      { collection, newOwner, onSigned: () => setPhase('pending') },
      {
        onSuccess: () => setView('success'),
        onError: cause => {
          const failure = toSellItemError(cause).reason
          if (failure === 'rejected') return setView('form')
          setReason(failure)
          setView('error')
        }
      }
    )
  }

  switch (view) {
    case 'form':
      return (
        <TransferOwnershipModal
          collection={collection}
          step={step}
          newOwner={newOwner}
          confirmation={confirmation}
          friends={friends.data}
          isLoadingFriends={friends.isLoading}
          busy={busy}
          canContinue={ready && !busy}
          onStep={setStep}
          onNewOwnerChange={setNewOwner}
          onConfirmationChange={setConfirmation}
          onSubmit={submit}
          onClose={requestClose}
        />
      )
    case 'saving':
      return (
        <PendingModal
          label={phase === 'confirm' ? t('sell_item_modal.confirm_in_wallet') : t('transfer_ownership_modal.saving')}
          testId="transfer-ownership-pending"
        />
      )
    case 'success':
      return (
        <SuccessModal
          title={t('transfer_ownership_modal.success_title')}
          description={t('transfer_ownership_modal.success_description', {
            name: collection.name,
            owner: shortenAddress(transfer.data?.owner ?? newOwner)
          })}
          onDone={onDone}
        />
      )
    case 'error':
      return reason ? (
        <SaleErrorModal
          stage="transfer"
          reason={reason}
          onCancel={onClose}
          onRetry={() => {
            setReason(null)
            setView('form')
          }}
        />
      ) : null
  }
}
