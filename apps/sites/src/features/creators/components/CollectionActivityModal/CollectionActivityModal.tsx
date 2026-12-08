import { useEffect } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { Button } from '../Button'
import { Modal } from '../Modal'
import { useCollectionEvents } from '../../hooks/useCollectionEvents'
import { useCommittee } from '../../hooks/useCommittee'
import { track } from '@/data/lib/creators/analytics'
import type { Collection } from '@/data/lib/creators/collections'
import type { ReviewParty } from '@/data/lib/creators/events'
import type { Item } from '@/data/lib/creators/items'
import { CommentComposer } from './CommentComposer'
import { EventRow } from './EventRow'
import styles from './CollectionActivityModal.module.css'

type Props = {
  collection: Collection
  address: string
  items?: Item[]
  commentAs?: ReviewParty
  onClose: () => void
}

export function CollectionActivityModal({ collection, address, items = [], commentAs, onClose }: Props) {
  const { t } = useTranslation()
  const { isCurator } = useCommittee(address)
  const query = useCollectionEvents(address, collection)
  const { isLoading, isAvailable, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, refetch } =
    query
  const events = query.events ?? []
  const isError = query.isError && !isFetchNextPageError

  useEffect(() => {
    track('bd_activity_opened', { collection_id: collection.id })
  }, [collection.id])

  const composer = commentAs && isAvailable && (
    <CommentComposer collection={collection} address={address} role={commentAs} />
  )

  return (
    <Modal title={t('activity_modal.title')} onClose={onClose} size="large" testId="activity-modal">
      <div className={styles.body}>
        {isLoading ? (
          <ol className={styles.timeline} aria-busy="true" data-testid="activity-loading">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className={`${styles.skeletonRow} skeleton`} />
            ))}
          </ol>
        ) : isError ? (
          <>
            <p className={styles.state} data-testid="activity-error">
              {t('activity_modal.error')}
            </p>
            <div className={styles.stateActions}>
              <Button type="button" variant="secondary" onClick={() => void refetch()}>
                {t('activity_modal.retry')}
              </Button>
            </div>
          </>
        ) : !isAvailable ? (
          <p className={styles.state} data-testid="activity-unavailable">
            {t('activity_modal.unavailable')}
          </p>
        ) : events.length === 0 ? (
          <>
            {composer}
            <p className={styles.state} data-testid="activity-empty">
              {t('activity_modal.empty')}
            </p>
          </>
        ) : (
          <>
            {composer}
            <ol className={styles.timeline} data-testid="activity-timeline">
              {events.map(event => (
                <EventRow key={event.id} event={event} items={items} isCurator={isCurator} />
              ))}
            </ol>
            {isFetchNextPageError && (
              <p className={styles.state} data-testid="activity-load-more-error">
                {t('activity_modal.error')}
              </p>
            )}
            {hasNextPage && (
              <div className={styles.more}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={isFetchingNextPage}
                  data-testid="activity-load-more"
                  onClick={() => void fetchNextPage()}
                >
                  {t(isFetchNextPageError ? 'activity_modal.retry' : 'activity_modal.load_more')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
