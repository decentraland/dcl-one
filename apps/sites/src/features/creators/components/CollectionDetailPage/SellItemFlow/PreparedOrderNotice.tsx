import errorArt from '../../../assets/modal-error.png'
import { ConfirmModal } from '../../ConfirmModal'
import { useTranslation } from '@/data/lib/creators/intl'

type Props = {
  /** `unread`: the listing's order couldn't be read; `changed`: it isn't the one the page shows. */
  kind: 'unread' | 'changed'
  onClose: () => void
  /** Reads the order again, and does nothing else. */
  onRetry: () => void
  /** Drops the page's copy of the listings and closes, so the page shows them as they are now. */
  onRefresh: () => void
}

/** Why an email account's listing can't be taken down or re-priced yet: nothing was sent. */
export function PreparedOrderNotice({ kind, onClose, onRetry, onRefresh }: Props) {
  const { t } = useTranslation()
  return (
    <ConfirmModal
      title={t(`sell_item_modal.prepare.${kind}_title`)}
      description={t(`sell_item_modal.prepare.${kind}_description`)}
      art={{ src: errorArt }}
      onClose={onClose}
      cancel={{ label: t('sell_item_modal.cancel'), onClick: onClose, testId: 'prepared-order-cancel' }}
      confirm={
        kind === 'unread'
          ? { label: t('sell_item_modal.error.try_again'), onClick: onRetry, testId: 'prepared-order-retry' }
          : { label: t('sell_item_modal.prepare.refresh'), onClick: onRefresh, testId: 'prepared-order-refresh' }
      }
      testId="prepared-order-notice"
    />
  )
}
