import type { ReactNode } from 'react'
import styles from './CollectionListRowView.module.css'

type Props = {
  name: string
  mosaic: ReactNode
  role?: ReactNode
  status: ReactNode
  reply: ReactNode
  itemCount: string
  updatedAgo: string
  updatedDate: string
  createdDate: string
  actions?: ReactNode
  renderLink: (props: { className?: string; children: ReactNode }) => ReactNode
}

export function CollectionListRowView({
  name,
  mosaic,
  role,
  status,
  reply,
  itemCount,
  updatedAgo,
  updatedDate,
  createdDate,
  actions,
  renderLink
}: Props) {
  return (
    <article className={styles.row} data-testid="collection-row">
      <div className={styles.nameCell}>
        <div className={styles.thumb}>{mosaic}</div>
        {renderLink({
          className: styles.rowLink,
          children: (
            <h3 className={styles.name} title={name}>
              {name}
            </h3>
          )
        })}
        {role}
      </div>
      <div className={styles.cell} data-testid="collection-row-items">
        {itemCount}
      </div>
      <div className={styles.cell}>
        {status}
        {reply}
      </div>
      <div className={styles.dateCell} data-testid="collection-row-updated">
        <strong>{updatedAgo}</strong>
        <span>{updatedDate}</span>
      </div>
      <div className={styles.cell} data-testid="collection-row-created">
        {createdDate}
      </div>
      <div className={styles.actionsCell}>{actions}</div>
    </article>
  )
}
