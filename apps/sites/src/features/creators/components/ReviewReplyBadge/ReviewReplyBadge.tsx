import { useMemo } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useRecentCollectionEvents } from '../../hooks/useCollectionEvents'
import {
  CollectionDisplayStatus,
  canManageCollectionItems,
  getCollectionDisplayStatus,
  type Collection
} from '@/data/lib/creators/collections'
import { getAwaitedReply } from '@/data/lib/creators/events'
import { cx } from '@/data/lib/creators/cx'
import styles from './ReviewReplyBadge.module.css'

const IN_REVIEW: CollectionDisplayStatus[] = [CollectionDisplayStatus.UNDER_REVIEW, CollectionDisplayStatus.REJECTED]

type Props = { collection: Collection; address: string | undefined; className?: string }

export function ReviewReplyBadge({ collection, address, className }: Props) {
  const { t } = useTranslation()
  const inReview =
    IN_REVIEW.includes(getCollectionDisplayStatus(collection)) && canManageCollectionItems(collection, address)
  const recent = useRecentCollectionEvents(address, collection.id, inReview)
  const awaited = useMemo(() => !!recent.data && getAwaitedReply(recent.data) === 'creator', [recent.data])
  if (!awaited) return null
  return (
    <span className={cx(styles.badge, className)} data-testid="review-reply-badge">
      {t('review_flow.curator_replied')}
    </span>
  )
}
