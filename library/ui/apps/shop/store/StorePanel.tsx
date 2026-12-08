// from: shop@053885fd:app/src/pages/MyStore.tsx (Panel, PanelHead, the feeds, SaleItem, Buyer, Face, ListFoot),
//       app/src/components/SortHeader/SortHeader.tsx
// The store's panels and the tables inside them: a dark panel with its head, a sortable column header, a list's
// foot with the count and the pager, and the item and person cells the tables share.

import type { ReactNode } from 'react'
import { GeneralDownArrow } from '../../../foundations/icons/general'
import { Pager } from '../../../components/Pager/Pager'
import { ProfilePic } from '../../../components/ProfilePic/ProfilePic'
import { t } from '../../../../shop/discovery/intl'
import type { SortDir } from '../../../../shop/market/tableSort'
import styles from './MyStore.module.css'

export function StorePanel({
  title,
  titleId,
  sub,
  hint,
  actions,
  align,
  children,
  id,
  testId
}: {
  title: ReactNode
  titleId: string
  sub?: ReactNode
  hint?: ReactNode
  actions?: ReactNode
  align?: 'start' | 'baseline' | 'center'
  children: ReactNode
  id?: string
  testId?: string
}) {
  return (
    <section className={styles.panel} aria-labelledby={titleId} id={id} data-testid={testId}>
      <div className={styles.panelHead} data-align={align ?? (sub ? 'start' : 'center')}>
        <div>
          <h2 className={styles.panelTitle} id={titleId}>
            {title}
          </h2>
          {sub ? <p className={styles.panelSub}>{sub}</p> : null}
        </div>
        {hint || actions ? (
          <div className={styles.headActions}>
            {hint ? <span className={styles.panelHint}>{hint}</span> : null}
            {actions}
          </div>
        ) : null}
      </div>
      {children}
    </section>
  )
}

export function ariaSort(dir: SortDir | undefined): 'ascending' | 'descending' | undefined {
  return dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined
}

export function StoreSortHeader({
  label,
  dir,
  onSort,
  align = 'left',
  testId
}: {
  label: string
  dir?: SortDir
  onSort: () => void
  align?: 'left' | 'right'
  testId?: string
}) {
  return (
    <button
      type="button"
      className={styles.sortHeader}
      onClick={onSort}
      data-dir={dir}
      data-align={align}
      data-testid={testId}
      aria-label={t(
        dir === 'asc' ? 'myStore.sortedAsc' : dir === 'desc' ? 'myStore.sortedDesc' : 'myStore.sortColumn',
        { column: label }
      )}
    >
      {label}
      <GeneralDownArrow size={12} className={styles.sortArrow} aria-hidden />
    </button>
  )
}

export function StoreFeed({
  columns,
  children,
  minWidth,
  compact,
  label
}: {
  columns: { key: string; head: ReactNode; width?: string; align?: 'left' | 'right' | 'center'; sort?: SortDir }[]
  children: ReactNode
  minWidth?: number
  compact?: boolean
  label?: string
}) {
  return (
    <div className={styles.feedWrap}>
      <table
        className={styles.feed}
        style={minWidth ? { minWidth } : undefined}
        data-compact={compact || undefined}
        aria-label={label}
      >
        <thead>
          <tr>
            {columns.map(column => (
              <th
                key={column.key}
                scope="col"
                style={column.width ? { width: column.width } : undefined}
                data-align={column.align}
                aria-sort={ariaSort(column.sort)}
              >
                {column.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

export function StoreListFoot({
  summary,
  page,
  pages,
  onPage,
  name
}: {
  summary?: ReactNode
  page: number
  pages: number
  onPage: (page: number) => void
  name: string
}) {
  if (!summary && pages <= 1) return null
  return (
    <div className={styles.listFoot}>
      {summary ? <span>{summary}</span> : null}
      <Pager
        page={page}
        count={pages}
        onChange={onPage}
        variant="catalogue"
        label={t('myStore.pagination')}
        previousLabel={t('myStore.prev')}
        nextLabel={t('myStore.next')}
        className={`store-pager-${name}`}
      />
    </div>
  )
}

export function StoreEmpty({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p className={styles.empty} data-testid={testId}>
      {children}
    </p>
  )
}

export function StoreNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p className={styles.note} data-testid={testId}>
      {children}
    </p>
  )
}

export function StoreItemCell({
  href,
  name,
  thumbnail,
  backdrop,
  below,
  testId,
  onOpen
}: {
  href?: string
  name: string
  thumbnail?: string
  backdrop?: string
  below?: ReactNode
  testId?: string
  onOpen?: () => void
}) {
  const content = (
    <>
      <span className={styles.saleThumb} style={backdrop ? { backgroundImage: backdrop } : undefined}>
        {thumbnail ? <img src={thumbnail} alt="" loading="lazy" /> : null}
      </span>
      {below ? (
        <span className={styles.saleLines}>
          <span className={styles.saleName}>{name}</span>
          {below}
        </span>
      ) : (
        <span className={styles.saleName}>{name}</span>
      )}
    </>
  )
  return href ? (
    <a
      className={styles.saleItem}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onOpen}
      data-testid={testId}
    >
      {content}
    </a>
  ) : (
    <span className={styles.saleItem}>{content}</span>
  )
}

export function StorePerson({
  href,
  name,
  face,
  testId,
  onOpen
}: {
  href: string
  name: string
  face?: string
  testId?: string
  onOpen?: () => void
}) {
  return (
    <a
      className={styles.buyer}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onOpen}
      data-testid={testId}
    >
      <ProfilePic name={name} alt="" src={face} size={24} ring={false} aria-hidden />
      {name}
    </a>
  )
}

export function StoreRank({ rank, children }: { rank: ReactNode; children: ReactNode }) {
  return (
    <span className={styles.rankCell}>
      <span className={styles.rank}>{rank}</span>
      {children}
    </span>
  )
}

export function StoreMoney({ children }: { children: ReactNode }) {
  return <span className={styles.money}>{children}</span>
}

export function StoreSaleKind({ kind }: { kind: 'mint' | 'order' | 'bid' }) {
  return (
    <span className={styles.kind} data-kind={kind === 'mint' ? 'mint' : 'resale'} title={t('myStore.kindHint')}>
      {kind === 'mint' ? t('myStore.kindMint') : t('myStore.kindResale')}
    </span>
  )
}
