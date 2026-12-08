import errorArt from '../../../../assets/modal-error.png'
import { useTranslation } from '@/data/lib/creators/intl'
import type { LinkedPublishError, LinkedPublishFailureReason } from '@/data/lib/creators/publishLinkedItems'
import { Button } from '../../../Button'
import { ConfirmModal } from '../../../ConfirmModal'
import styles from './LinkedPublishRow.module.css'
import { PublishSuccessModal } from '../../PublishCollectionModal/PublishSuccessModal'

type Props = {
  outcome: 'success' | LinkedPublishError
  onClose: () => void
  onRetry: () => void
  onForgetPayment?: () => void
}

const DESCRIBED: LinkedPublishFailureReason[] = [
  'rejected',
  'reverted',
  'payment_pending',
  'fee_changed',
  'insufficient_slots',
  'pending_review',
  'tos_failed',
  'push_failed'
]
const UNRETRIABLE: LinkedPublishFailureReason[] = ['pending_review']

export function LinkedPublishOutcomeModal({ outcome, onClose, onRetry, onForgetPayment }: Props) {
  const { t } = useTranslation()
  if (outcome === 'success') return <PublishSuccessModal onDone={onClose} />
  const description =
    outcome.reason === 'wallet'
      ? 'wallet_error.wrong_account'
      : `publish_linked_modal.error.${DESCRIBED.includes(outcome.reason) ? outcome.reason : 'generic'}`
  const canRetry = !UNRETRIABLE.includes(outcome.reason)
  return (
    <ConfirmModal
      title={t('publish_linked_modal.error.title')}
      description={t(description)}
      art={{ src: errorArt }}
      onClose={onClose}
      cancel={{ label: t('publish_collection_modal.error.cancel'), onClick: onClose, testId: 'publish-error-cancel' }}
      confirm={
        canRetry
          ? { label: t('publish_collection_modal.error.try_again'), onClick: onRetry, testId: 'publish-error-retry' }
          : undefined
      }
      testId="publish-linked-error-modal"
    >
      {outcome.reason === 'payment_pending' && onForgetPayment && (
        <div className={styles.forget}>
          <p className={styles.forgetText}>{t('publish_linked_modal.error.forget_payment_note')}</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="publish-forget-payment"
            onClick={onForgetPayment}
          >
            {t('publish_linked_modal.error.forget_payment')}
          </Button>
        </div>
      )}
    </ConfirmModal>
  )
}
