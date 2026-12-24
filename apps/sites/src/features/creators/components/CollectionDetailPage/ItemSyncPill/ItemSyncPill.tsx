import { Tag } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { ItemRowStatus } from '@/data/lib/creators/itemSync'
import { InfoTooltip } from '../../Tooltip'
import styles from './ItemSyncPill.module.css'

type Props = {
  status: ItemRowStatus
}

/** The item row's Status pill; every state but "published" explains itself in an (i) tooltip. */
export function ItemSyncPill({ status }: Props) {
  const { t } = useTranslation()
  const hint = status === ItemRowStatus.PUBLISHED ? null : t(`collection_detail_page.item_status.${status}_hint`)
  return (
    <Tag
      variant="outlined"
      className={styles.pill}
      data-testid="item-sync-status"
      data-status={status}
      trailing={hint && <InfoTooltip content={hint} testId="item-sync-status-hint" />}
    >
      {t(`collection_detail_page.item_status.${status}`)}
    </Tag>
  )
}
