import type { ReactNode } from 'react'
import { textClasses } from '@dcl/one-ui'
import { LinkIcon } from '../Icons'
import { cx } from '@/data/lib/creators/cx'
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
    <span className={cx(textClasses.labelXsCaps, styles.pill)} data-testid="collection-status" data-status={status}>
      {status === CollectionDisplayStatus.LINKED && <LinkIcon aria-hidden />}
      {t(`collection_status.${status}`)}
      {hint && <InfoTooltip placement="right" content={hint} testId="collection-status-hint" />}
    </span>
  )
}
