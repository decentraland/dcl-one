import type { ReactNode } from 'react'
import styles from './CurationRowView.module.css'

type Action = { label: string; onClick: () => void }

type Props = {
  state: string
  stage?: string | null
  name: string
  subtitle: string
  mosaic: ReactNode
  owner?: ReactNode
  thirdParty: string
  requestedLabel: string
  requestedDate: string
  reviewType: ReactNode
  reviewState: ReactNode
  automatedReview?: ReactNode
  discussionLabel: string
  replyLabel?: string
  forum?: Action
  noForum: string
  assignee?: ReactNode
  editAssignee?: Action & { icon: ReactNode }
  unassignedLabel: string
  assignSelf?: Action
  renderLink: (props: {
    className?: string
    'data-testid': string
    children: ReactNode
  }) => ReactNode
}

export function CurationRowView({
  state,
  stage,
  name,
  subtitle,
  mosaic,
  owner,
  thirdParty,
  requestedLabel,
  requestedDate,
  reviewType,
  reviewState,
  automatedReview,
  discussionLabel,
  replyLabel,
  forum,
  noForum,
  assignee,
  editAssignee,
  unassignedLabel,
  assignSelf,
  renderLink
}: Props) {
  return (
    <article
      className={styles.row}
      data-testid="curation-row"
      data-state={state}
      data-stage={stage ?? undefined}
    >
      <div className={styles.nameCell}>
        <div className={styles.thumb}>{mosaic}</div>
        {renderLink({
          className: styles.rowLink,
          'data-testid': 'curation-row-link',
          children: (
            <>
              <h3 className={styles.name} title={name}>
                {name}
              </h3>
              <span className={styles.sub}>{subtitle}</span>
            </>
          )
        })}
      </div>
      <div className={styles.cell} data-cell="owner">
        {owner ?? (
          <span className={styles.unassigned} data-testid="curation-row-owner">
            {thirdParty}
          </span>
        )}
      </div>
      <div className={styles.cell} data-cell="requested" data-testid="curation-row-requested">
        <span className={styles.cellLabel}>{requestedLabel}</span>
        {requestedDate}
      </div>
      <div className={styles.pills}>
        <div className={styles.cell} data-cell="type">
          {reviewType}
        </div>
        <div className={styles.cell} data-cell="state">
          <span className={styles.stateWithReview}>
            {reviewState}
            {automatedReview}
          </span>
        </div>
      </div>
      <div className={styles.discussionCell} data-testid="curation-row-discussion">
        <span className={styles.cellLabel} data-mobile-only>
          {discussionLabel}
        </span>
        {replyLabel && (
          <span className={styles.replied} data-testid="curation-row-replied">
            {replyLabel}
          </span>
        )}
        {forum ? (
          <button
            className={`${styles.textAction} ${styles.forumLink}`}
            type="button"
            data-testid="curation-row-forum-link"
            onClick={forum.onClick}
          >
            {forum.label}
          </button>
        ) : (
          <span className={styles.unassigned}>{noForum}</span>
        )}
      </div>
      <div
        className={styles.assigneeCell}
        data-testid="curation-row-assignee"
        data-unassigned={assignee ? undefined : ''}
      >
        {assignee ? (
          <>
            {assignee}
            {editAssignee && (
              <button
                className={styles.iconAction}
                type="button"
                aria-label={editAssignee.label}
                data-testid="curation-row-edit-assignee"
                onClick={editAssignee.onClick}
              >
                {editAssignee.icon}
              </button>
            )}
          </>
        ) : (
          <>
            <span className={styles.unassigned}>{unassignedLabel}</span>
            {assignSelf && (
              <button
                className={styles.textAction}
                type="button"
                data-testid="curation-row-assign-me"
                onClick={assignSelf.onClick}
              >
                {assignSelf.label}
              </button>
            )}
          </>
        )}
      </div>
    </article>
  )
}
