import type { ReactNode } from 'react'
import { Tag } from '@dcl/one-ui'
import { LinkIcon } from '../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { InfoTooltip } from '../Tooltip'
import { CollectionDisplayStatus, getCollectionDisplayStatus, type Collection } from '@/data/lib/creators/collections'
import styles from './CollectionStatusPill.module.css'

type Props = {
  collection: Collection
  /** Overrides the status derived from the collection, e.g. once its curation has loaded. */
  status?: CollectionDisplayStatus
  /** Shown as an (i) tooltip inside the pill; the caller decides which status deserves one. */
  hint?: ReactNode
}

export function CollectionStatusPill({ collection, status: statusOverride, hint }: Props) {
  const { t } = useTranslation()
  const status = statusOverride ?? getCollectionDisplayStatus(collection)
  return (
    <Tag
      variant="outlined"
      className={styles.pill}
      data-testid="collection-status"
      data-status={status}
      leadingIcon={status === CollectionDisplayStatus.LINKED ? <LinkIcon fontSize="small" /> : undefined}
      trailing={hint && <InfoTooltip placement="right" content={hint} testId="collection-status-hint" />}
    >
      {t(`collection_status.${status}`)}
    </Tag>
  )
}
