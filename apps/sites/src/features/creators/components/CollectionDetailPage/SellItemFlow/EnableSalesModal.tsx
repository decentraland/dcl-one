import enableSalesArt from '../../../assets/enable-sales.png'
import { ConfirmModal } from '../../ConfirmModal'
import { useTranslation } from '@/data/lib/creators/intl'

export type EnableSalesReason = 'first-sale' | 'marketplace-upgrade'

type Props = {
  reason: EnableSalesReason
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function EnableSalesModal({ reason, busy, onCancel, onConfirm }: Props) {
  const { t } = useTranslation()
  return (
    <ConfirmModal
      title={t('sell_item_modal.enable_sales.title')}
      description={t(
        reason === 'marketplace-upgrade'
          ? 'sell_item_modal.enable_sales.upgrade_description'
          : 'sell_item_modal.enable_sales.description'
      )}
      art={{ src: enableSalesArt }}
      busy={busy}
      onClose={onCancel}
      cancel={{ label: t('sell_item_modal.cancel'), onClick: onCancel, testId: 'enable-sales-cancel' }}
      confirm={{ label: t('sell_item_modal.enable_sales.confirm'), onClick: onConfirm, testId: 'enable-sales-confirm' }}
      testId="enable-sales-modal"
    />
  )
}
