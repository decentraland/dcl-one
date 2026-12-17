// The bids an account received or made, as the design system's offers-row (pdp-activity) with the item in front: Black 40
// rows at radius/md, the thumbnail on its rarity and the name, the other account, the MANA, when it ends and what can be
// done. Where the list is narrow, a phone or a small window beside the filters, each bid is a stacked card. The caller
// reads the bids and the items and hands over each row's actions.
import type { ComponentType, ReactNode } from 'react'
import type { ShopCardLinkProps } from '../../components/ShopCard/ShopCard'
import { Skeleton } from '../../components/Skeleton/Skeleton'
import { rarityMedia } from '../../../shop/discovery/lib/rarity'
import styles from './ShopBids.module.css'

export type ShopBidListProps = {
  /** The list's name for assistive technology, such as "Bids received". */
  label: string
  /** The column of the other account: "From" for the bids received, "To" for the ones made. */
  accountLabel: string
  /** `ShopBidItem`s. */
  children: ReactNode
}

/** A table to assistive technology (each value read with its column), laid out as rows or cards. */
export function ShopBidList({ label, accountLabel, children }: ShopBidListProps) {
  return (
    <div className={styles.list} role="table" aria-label={label}>
      <div className={styles.header} role="row">
        <span role="columnheader">Item</span>
        <span role="columnheader">{accountLabel}</span>
        <span role="columnheader">Offer</span>
        <span role="columnheader">Expires</span>
        <span role="columnheader" className={styles.hidden}>
          Actions
        </span>
      </div>
      <ul className={styles.rows} role="rowgroup">
        {children}
      </ul>
    </div>
  )
}

export type ShopBidItemProps = {
  /** The item's name, or null while it is read. */
  name: string | null
  /** Under the name: a token's number among its item's. */
  detail?: string | null
  image?: string | null
  /** Colours the thumbnail's background. Without one (LAND, a NAME) it is neutral. */
  rarity?: string | null
  /** Stands in the thumbnail of an item with no picture. */
  glyph?: ReactNode
  href: string
  Link: ComponentType<ShopCardLinkProps>
  /** The other account (`ShopUserCell`), and the word before it in a card, which has no columns: "From". */
  account: ReactNode
  accountLabel: string
  price: ReactNode
  /** How long it has left ("in 5 days"), or null once it expired. */
  expires: string | null
  actions: ReactNode
  /** In a row of its own under the bid's: how a cancellation is going. */
  status?: ReactNode
  testId?: string
}

/** One bid of a `ShopBidList`. */
export function ShopBidItem({
  name,
  detail,
  image,
  rarity,
  glyph,
  href,
  Link,
  account,
  accountLabel,
  price,
  expires,
  actions,
  status,
  testId
}: ShopBidItemProps) {
  return (
    <li className={styles.bid} role="presentation" data-testid={testId}>
      <div className={styles.row} role="row">
      <span className={styles.item} role="cell">
        <span
          className={styles.thumb}
          style={rarity ? { backgroundImage: rarityMedia(rarity) } : undefined}
          aria-hidden="true"
        >
          {image ? <img src={image} alt="" loading="lazy" /> : name === null ? null : glyph}
        </span>
        {name === null ? (
          <Skeleton tone="neutral" className={styles.placeholder} />
        ) : (
          <span className={styles.title}>
            <Link className={styles.name} href={href} title={name}>
              {name}
            </Link>
            {detail ? <span className={styles.detail}>{detail}</span> : null}
          </span>
        )}
      </span>
      <span className={styles.account} role="cell">
        <span className={styles.cardOnly} aria-hidden="true">
          {accountLabel}
        </span>
        {account}
      </span>
      <span className={styles.price} role="cell">
        {price}
      </span>
      <span className={styles.expires} role="cell">
        {expires === null ? (
          'Expired'
        ) : (
          <>
            <span className={styles.cardOnly} aria-hidden="true">
              {'Expires '}
            </span>
            {expires}
          </>
        )}
      </span>
      <span className={styles.actions} role="cell">
        {actions}
      </span>
      </div>
      {status ? (
        <div role="row">
          <div className={styles.status} role="cell" aria-colspan={5}>
            {status}
          </div>
        </div>
      ) : null}
    </li>
  )
}
