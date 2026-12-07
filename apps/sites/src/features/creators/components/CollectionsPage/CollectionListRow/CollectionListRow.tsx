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
import { CollectionListRowView } from '@dcl/one-ui'

type Props = {
  collection: Collection
}

const DATE_FORMAT = { month: 'short', day: 'numeric', year: 'numeric' } as const

export function CollectionListRow({ collection }: Props) {
  const { t } = useTranslation()
  const intl = useIntl()
  const address = useWallet(state => state.session?.address)
  const { search } = useLocation()

  const updated = collection.lastActivityAt ?? collection.updatedAt

  return (
    <CollectionListRowView
      name={collection.name}
      mosaic={<CollectionMosaic collectionId={collection.id} itemCount={collection.itemCount} showEmptyLabel={false} />}
      role={address && <CollectionRolePill collection={collection} address={address} />}
      status={<CollectionStatusPill collection={collection} />}
      reply={<ReviewReplyBadge collection={collection} address={address} />}
      itemCount={t('collections_page.item_count', { count: collection.itemCount })}
      updatedAgo={formatTimeAgo(updated, intl.locale)}
      updatedDate={intl.formatDate(updated, DATE_FORMAT)}
      createdDate={intl.formatDate(collection.createdAt, DATE_FORMAT)}
      actions={address && (
        <CollectionActionsMenu
          collection={collection}
          address={address}
          variant="row"
          showRoles={false}
          label={t('collections_page.row_actions')}
        />
      )}
      renderLink={props => <Link {...props} to={`/create/collections/${collection.id}`} state={{ listSearch: search }} />}
    />
  )
}
