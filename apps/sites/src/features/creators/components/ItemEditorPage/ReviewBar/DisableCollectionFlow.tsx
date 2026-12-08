import { useState } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { ConfirmModal } from '../../ConfirmModal'
import { PendingModal } from '../../PendingModal'
import { useBeforeUnloadGuard } from '../../../hooks/useBeforeUnloadGuard'
import { useDisableCollection } from '../../../hooks/useCuration'
import { isSocialLogin, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import { useNotifications } from '@/data/lib/creators/notifications'
import { isWalletRejection, isWalletStateError } from '@/data/lib/creators/walletErrors'

type Props = {
  session: Session
  collection: Collection
  onClose: () => void
  onDisabled?: () => void
}

type Phase = 'confirm' | 'signing' | 'pending'

export function DisableCollectionFlow({ session, collection, onClose, onDisabled }: Props) {
  const { t } = useTranslation()
  const showToast = useNotifications(state => state.showToast)
  const disable = useDisableCollection(session)
  const [phase, setPhase] = useState<Phase>('confirm')
  useBeforeUnloadGuard(phase !== 'confirm' || disable.isPending)
  const awaitingWallet = disable.isPending && !isSocialLogin(session)

  function submit() {
    disable.reset()
    if (!isSocialLogin(session)) setPhase('signing')
    disable.mutate(
      { collection, onSigned: () => setPhase('pending') },
      {
        onSuccess: () => {
          showToast(t('item_editor.review.disable.success', { collection: collection.name }))
          onClose()
          onDisabled?.()
        },
        onError: error => {
          setPhase('confirm')
          if (isWalletRejection(error)) disable.reset()
        }
      }
    )
  }

  if (phase === 'signing') {
    return (
      <PendingModal
        title={t('approval_flow.signature_title')}
        label={t('item_editor.review.disable.signing')}
        onCancel={() => setPhase('confirm')}
        testId="review-disable-signing"
      />
    )
  }
  if (phase === 'pending') {
    return <PendingModal label={t('item_editor.review.disable.pending')} testId="review-disable-pending" />
  }
  return (
    <ConfirmModal
      title={t('item_editor.review.disable.title', { collection: collection.name })}
      description={t('item_editor.review.disable.description')}
      error={
        disable.isError
          ? t(isWalletStateError(disable.error) ? 'wallet_error.wrong_account' : 'item_editor.review.disable.error')
          : null
      }
      busy={disable.isPending && !awaitingWallet}
      // Closing would lose track of the open request; a second Disable would revert and cost gas.
      onClose={disable.isPending ? () => undefined : onClose}
      fillActions
      cancel={
        disable.isPending
          ? undefined
          : { label: t('item_editor.review.cancel'), onClick: onClose, testId: 'review-disable-cancel' }
      }
      confirm={{
        label: t('item_editor.review.disable.confirm'),
        onClick: awaitingWallet ? () => setPhase('signing') : submit,
        testId: 'review-disable-confirm'
      }}
      testId="review-disable"
    />
  )
}
