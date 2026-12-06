import type { ReactNode } from 'react'
import styles from './CollectionCardView.module.css'

type Props = {
  name: string
  mosaic: ReactNode
  status: ReactNode
  renderRole?: (className?: string) => ReactNode
  renderReply: (className?: string) => ReactNode
  itemCount: string
  updated: string
  manage: string
  renderLink: (props: {
    className?: string
    'data-testid': string
    children: ReactNode
  }) => ReactNode
}

export function CollectionCardView({
  name,
  mosaic,
  status,
  renderRole,
  renderReply,
  itemCount,
  updated,
  manage,
  renderLink
}: Props) {
  return renderLink({
    className: styles.card,
    'data-testid': 'collection-card',
    children: (
      <>
        <div className={styles.media}>
          {mosaic}
          {renderRole?.(styles.roleBadge)}
          {renderReply(styles.replyBadge)}
        </div>
        <div className={styles.body}>
          <div className={styles.nameRow}>
            <h3 className={styles.name} data-testid="collection-card-name" title={name}>
              {name}
            </h3>
            {status}
          </div>
          <span className={styles.meta} data-testid="collection-card-items">
            {itemCount}
          </span>
          <span className={styles.meta} data-testid="collection-card-updated">
            {updated}
          </span>
          <span className={styles.manage} data-testid="collection-card-manage" aria-hidden>
            {manage}
          </span>
        </div>
      </>
    )
  })
}
