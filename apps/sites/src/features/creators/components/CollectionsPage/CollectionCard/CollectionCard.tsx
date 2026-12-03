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
import { CollectionCardView } from '@dcl/one-ui'

type Props = {
  collection: Collection
}

/**
 * A collection in the grid: 2x2 item mosaic over a translucent footer with name, status, item count
 * and last update. Below the mobile breakpoint it reshapes into the design's horizontal row card.
 */
export function CollectionCard({ collection }: Props) {
  const { t } = useTranslation()
  const { locale } = useIntl()
  const address = useWallet(state => state.session?.address)
  const { search } = useLocation()

  return (
    <CollectionCardView
      name={collection.name}
      mosaic={<CollectionMosaic collectionId={collection.id} itemCount={collection.itemCount} />}
      status={<CollectionStatusPill collection={collection} />}
      renderRole={address ? className => <CollectionRolePill className={className} collection={collection} address={address} /> : undefined}
      renderReply={className => <ReviewReplyBadge className={className} collection={collection} address={address} />}
      itemCount={t('collections_page.item_count', { count: collection.itemCount })}
      updated={t('collections_page.updated_ago', {
        timeAgo: formatTimeAgo(collection.lastActivityAt ?? collection.updatedAt, locale)
      })}
      manage={t('collections_page.manage')}
      renderLink={props => <Link {...props} to={`/create/collections/${collection.id}`} state={{ listSearch: search }} />}
    />
  )
}
