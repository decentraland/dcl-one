import { textClasses } from '@dcl/one-ui'
import { cx } from '@/data/lib/creators/cx'
import { useIntl } from '@/data/lib/creators/intl'
import { Link, useLocation } from 'react-router'
import { useTranslation } from '@/data/lib/creators/intl'
import { useWallet } from '../../../store/wallet'
import { formatTimeAgo } from '@/data/lib/creators/time'
import type { Collection } from '@/data/lib/creators/collections'
import { CollectionMosaic } from '../../CollectionMosaic'
import { CollectionRolePill } from '../../CollectionRolePill'
import { CollectionStatusPill } from '../../CollectionStatusPill'
import { ReviewReplyBadge } from '../../ReviewReplyBadge'
import styles from './CollectionCard.module.css'

type Props = {
  collection: Collection
}

/**
 * A collection in the grid: its first four items over its name, status, item count and last update. On a phone the
 * items sit at the left of the text.
 */
export function CollectionCard({ collection }: Props) {
  const { t } = useTranslation()
  const { locale } = useIntl()
  const address = useWallet(state => state.session?.address)
  const { search } = useLocation()

  return (
    <Link
      className={styles.card}
      data-testid="collection-card"
      to={`/create/collections/${collection.id}`}
      state={{ listSearch: search }}
    >
      <div className={styles.media}>
        <CollectionMosaic collectionId={collection.id} itemCount={collection.itemCount} />
        {address && <CollectionRolePill className={styles.roleBadge} collection={collection} address={address} />}
        <ReviewReplyBadge className={styles.replyBadge} collection={collection} address={address} />
      </div>
      <div className={styles.body}>
        <div className={styles.nameRow}>
          <h3 className={cx(textClasses.bodySmStrong, styles.name)} data-testid="collection-card-name" title={collection.name}>
            {collection.name}
          </h3>
          <CollectionStatusPill collection={collection} />
        </div>
        <span className={cx(textClasses.bodyXs, styles.meta)} data-testid="collection-card-items">
          {t('collections_page.item_count', { count: collection.itemCount })}
        </span>
        <span className={cx(textClasses.bodyXs, styles.meta)} data-testid="collection-card-updated">
          {t('collections_page.updated_ago', {
            timeAgo: formatTimeAgo(collection.lastActivityAt ?? collection.updatedAt, locale)
          })}
        </span>
      </div>
    </Link>
  )
}
