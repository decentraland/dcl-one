import { textClasses } from '@dcl/one-ui'
import { cx } from '@/data/lib/creators/cx'
import { useIntl } from '@/data/lib/creators/intl'
import { Link, useLocation } from 'react-router'
import { useTranslation } from '@/data/lib/creators/intl'
import { useWallet } from '../../../store/wallet'
import { formatTimeAgo } from '@/data/lib/creators/time'
import type { Collection } from '@/data/lib/creators/collections'
import { CollectionMosaic } from '../../CollectionMosaic'
import { CollectionActionsMenu } from '../../CollectionActionsMenu'
import { CollectionRolePill } from '../../CollectionRolePill'
import { CollectionStatusPill } from '../../CollectionStatusPill'
import { ReviewReplyBadge } from '../../ReviewReplyBadge'
import styles from './CollectionListRow.module.css'

type Props = {
  collection: Collection
}

const DATE_FORMAT = { month: 'short', day: 'numeric', year: 'numeric' } as const

export function CollectionListRow({ collection }: Props) {
  const { t } = useTranslation()
  const intl = useIntl()
  const address = useWallet(state => state.session?.address)
  const { search } = useLocation()

  return (
    <article className={styles.row} data-testid="collection-row">
      <div className={styles.nameCell}>
        <div className={styles.thumb}>
          <CollectionMosaic collectionId={collection.id} itemCount={collection.itemCount} showEmptyLabel={false} />
        </div>
        {/* Stretched over the whole row (see RowLink) so the row is one real link. */}
        <Link className={styles.rowLink} to={`/create/collections/${collection.id}`} state={{ listSearch: search }}>
          <h3 className={cx(textClasses.bodySmStrong, styles.name)} title={collection.name}>
            {collection.name}
          </h3>
        </Link>
        {address && <CollectionRolePill className={styles.role} collection={collection} address={address} />}
      </div>
      <div className={cx(textClasses.bodySmStrong, styles.cell)} data-testid="collection-row-items">
        {t('collections_page.item_count', { count: collection.itemCount })}
      </div>
      <div className={styles.statusCell}>
        <CollectionStatusPill collection={collection} />
        <ReviewReplyBadge collection={collection} address={address} />
      </div>
      <div className={styles.dateCell} data-testid="collection-row-updated">
        <span className={textClasses.bodySmStrong}>
          {formatTimeAgo(collection.lastActivityAt ?? collection.updatedAt, intl.locale)}
        </span>
        <span className={cx(textClasses.bodyXs, styles.date)}>
          {intl.formatDate(collection.lastActivityAt ?? collection.updatedAt, DATE_FORMAT)}
        </span>
      </div>
      <div className={cx(textClasses.bodySmStrong, styles.cell)} data-testid="collection-row-created">
        {intl.formatDate(collection.createdAt, DATE_FORMAT)}
      </div>
      <div className={styles.actionsCell}>
        {address && (
          <CollectionActionsMenu
            collection={collection}
            address={address}
            variant="row"
            showRoles={false}
            label={t('collections_page.row_actions')}
          />
        )}
      </div>
    </article>
  )
}
