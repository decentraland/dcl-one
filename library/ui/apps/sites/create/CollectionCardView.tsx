import type { ReactNode } from 'react'
import { textClasses } from '../../../text-styles'
import styles from './CollectionCardView.module.css'

export type CollectionCardViewProps = {
  name: string
  /** The picture of its first items, filling the card's media. */
  mosaic: ReactNode
  /** The status tag beside the name; on a phone it sits under the item count. */
  status: ReactNode
  /** A badge over the media's bottom right corner, such as the viewer's role; it takes the corner's class. */
  renderRole?: (className?: string) => ReactNode
  /**
   * A badge over the media's top left corner, such as an unread review reply. It takes the corner's class, which sets
   * `--reply-badge-background`: the badge's own background reads it, to stay readable over the art.
   */
  renderReply?: (className?: string) => ReactNode
  itemCount: string
  updated: string
  /** The host's link to the collection, which spreads these props on its anchor. */
  renderLink: (props: {
    className?: string
    'data-testid': string
    children: ReactNode
  }) => ReactNode
}

/**
 * Figma's `collection-card` (Builder Collections): its first items over its name, status, item count and last update,
 * on Transparencies/Black 40. On a phone the items sit at the left of the text.
 */
export function CollectionCardView({
  name,
  mosaic,
  status,
  renderRole,
  renderReply,
  itemCount,
  updated,
  renderLink
}: CollectionCardViewProps) {
  return renderLink({
    className: styles.card,
    'data-testid': 'collection-card',
    children: (
      <>
        <div className={styles.media}>
          {mosaic}
          {renderRole?.(styles.roleBadge)}
          {renderReply?.(styles.replyBadge)}
        </div>
        <div className={styles.body}>
          <div className={styles.nameRow}>
            <h3
              className={`${textClasses.bodySmStrong} ${styles.name}`}
              data-testid="collection-card-name"
              title={name}
            >
              {name}
            </h3>
            <span className={styles.status}>{status}</span>
          </div>
          <span
            className={`${textClasses.bodyXs} ${styles.meta} ${styles.items}`}
            data-testid="collection-card-items"
          >
            {itemCount}
          </span>
          <span
            className={`${textClasses.bodyXs} ${styles.meta} ${styles.updated}`}
            data-testid="collection-card-updated"
          >
            {updated}
          </span>
        </div>
      </>
    )
  })
}
