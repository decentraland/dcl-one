import { useMemo } from 'react'
import { useIntl } from '@/data/lib/creators/intl'
import { Link } from 'react-router'
import { EditIcon } from '../../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { CollectionMosaic } from '../../CollectionMosaic'
import { CurationStatePill } from '../../CurationStatePill'
import { ReviewTypePill } from '../ReviewTypePill'
import { ProfileBadge } from '../../ProfileBadge'
import { AutomatedReviewIcon } from '../../AutomatedReviewIcon'
import { Tooltip } from '../../Tooltip'
import { useRecentCollectionEvents } from '../../../hooks/useCollectionEvents'
import { getAwaitedReply, getCurrentVerdict, type CollectionEvent } from '@/data/lib/creators/events'
import { isLinkedCollection, type Collection } from '@/data/lib/creators/collections'
import { openForumPost } from '@/data/lib/creators/forumPost'
import {
  canEditAssignee,
  getReviewStage,
  getReviewType,
  type CollectionCuration,
  getCuratorState,
  ReviewStage,
  VALIDATOR_REVIEWER
} from '@/data/lib/creators/curation'
import { formatTimeAgo } from '@/data/lib/creators/time'
import { CurationRowView } from '@dcl/one-ui'

type Props = {
  collection: Collection
  curation: CollectionCuration | null
  address: string
  onAssign: (collection: Collection, curation: CollectionCuration | null, mode: 'self' | 'edit') => void
}

const NO_EVENTS: CollectionEvent[] = []

function reviewUrl(collection: Collection): string {
  return `/create/collections/editor?collection=${collection.id}&reviewing=true`
}

export function CurationRow({ collection, curation, address, onAssign }: Props) {
  const { t } = useTranslation()
  const intl = useIntl()
  // Only a pending request needs the timeline to tell its step. A decided one carries its reviewer, which
  // only a server with the timeline writes, so its stage needs no request per row.
  const pending = curation?.status === 'pending'
  // A curator's request for fixes is the other case with a conversation: the creator may answer it in writing.
  const fixesRequested =
    curation?.status === 'rejected' && !!curation.reviewedBy && curation.reviewedBy !== VALIDATOR_REVIEWER
  const recent = useRecentCollectionEvents(address, collection.id, pending || fixesRequested)
  const events = pending ? (recent.data ?? null) : recent.flagEnabled && curation?.reviewedBy ? NO_EVENTS : null
  const stage = useMemo(() => getReviewStage(collection, curation, events), [collection, curation, events])
  const curatorState = getCuratorState(collection, curation, stage)
  // Only the current request's result says why it is in the queue; an older run belongs to another request.
  const verdict = useMemo(() => (events ? getCurrentVerdict(events, curation) : null), [events, curation])
  const automatedStatus =
    stage === ReviewStage.REJECTED_BY_VALIDATOR ? 'rejected' : pending && verdict ? verdict.outcome : null
  const creatorReplied = useMemo(() => !!recent.data && getAwaitedReply(recent.data) === 'curator', [recent.data])
  const assignee = curation?.assignee ?? null
  const canAssign = canEditAssignee(collection, curation)

  const itemCount = t('collections_page.item_count', { count: collection.itemCount })
  const subtitle = isLinkedCollection(collection) ? `${itemCount} · ${t('collection_status.linked')}` : itemCount
  return (
    <CurationRowView
      state={curatorState}
      stage={stage}
      name={collection.name}
      subtitle={subtitle}
      mosaic={<CollectionMosaic collectionId={collection.id} itemCount={collection.itemCount} />}
      owner={collection.owner ? <ProfileBadge address={collection.owner} testId="curation-row-owner" /> : undefined}
      thirdParty={t('curation_page.list.third_party')}
      requestedLabel={t(curation ? 'curation_page.list.requested' : 'curation_page.list.created')}
      requestedDate={formatTimeAgo(curation?.createdAt ?? collection.createdAt, intl.locale)}
      reviewType={<ReviewTypePill type={getReviewType(collection)} />}
      reviewState={<CurationStatePill state={curatorState} />}
      automatedReview={automatedStatus && (
        <Tooltip
          content={[
            t(`automated_verdict.status_${automatedStatus}`),
            stage === ReviewStage.APPEALED && t('automated_verdict.reason_requested')
          ].filter(Boolean).join('\n')}
          testId="curation-row-automated"
        >
          <AutomatedReviewIcon status={automatedStatus} />
        </Tooltip>
      )}
      discussionLabel={t('curation_page.list.discussion')}
      replyLabel={creatorReplied ? t('curation_page.list.creator_replied') : undefined}
      forum={collection.forumLink ? {
        label: t('curation_page.list.forum_post'),
        onClick: () => openForumPost(collection, 'curation_list')
      } : undefined}
      noForum={t('curation_page.list.not_posted')}
      assignee={assignee ? <ProfileBadge address={assignee} self={assignee === address.toLowerCase()} testId="curation-row-curator" /> : undefined}
      editAssignee={canAssign ? {
        label: t('curation_page.list.edit_assignee'),
        icon: <EditIcon fontSize="small" />,
        onClick: () => onAssign(collection, curation, 'edit')
      } : undefined}
      unassignedLabel={t('curation_page.list.unassigned')}
      assignSelf={canAssign ? {
        label: t('curation_page.list.assign_to_me'),
        onClick: () => onAssign(collection, curation, 'self')
      } : undefined}
      renderLink={props => <Link {...props} to={reviewUrl(collection)} />}
    />
  )
}
