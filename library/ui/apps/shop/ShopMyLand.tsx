// My items › LAND as the design system's Shop file draws it: two pills, My LANDs and Rented, over their panel, and in
// Rented a bordered card for each LAND the account rents, with its map, how long it is rented for, its transaction and
// what its tenant can do with it. Not in the design: a second rental, one that ended and no LAND at all. The steps are
// the same for every LAND, so only the first card lists them; ended rentals follow under their own heading; with none,
// the panel is the item page's empty state. The caller owns the LAND, the dates' text and the links.
import type { MouseEventHandler, ReactNode } from 'react'

import { Button } from '../../components/Button/Button'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import type { ShopCardLinkComponent } from '../../components/ShopCard/ShopCard'
import { Tabs } from '../../components/Tabs/Tabs'
import { TabsBar } from '../../components/TabsBar/TabsBar'
import { GeneralExternalLink, GeneralMapPin } from '../../foundations/icons/general'
import { ShopOpenFilters } from './ShopFilterBar'
import { ShopSkeletonCards } from './ShopLoading'
import styles from './ShopMyLand.module.css'

/** The design system's general/arrow-right at 20px, heavier and taller than the library's general/right-arrow. */
function ArrowRight() {
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M8.8293 18.0778L16.668 9.99999L8.8293 1.92221C8.71206 1.80059 8.57263 1.70408 8.41904 1.63822C8.26545 1.57236 8.10074 1.53845 7.93438 1.53845C7.76803 1.53845 7.60331 1.57236 7.44973 1.63822C7.29614 1.70408 7.15671 1.80059 7.03946 1.92221C6.92177 2.04208 6.82834 2.18483 6.76457 2.34218C6.7008 2.49953 6.66797 2.66835 6.66797 2.83888C6.66797 3.0094 6.7008 3.17822 6.76457 3.33557C6.82834 3.49292 6.92177 3.63567 7.03946 3.75554L13.0991 9.99999L7.03946 16.2444C6.92177 16.3643 6.82834 16.5071 6.76457 16.6644C6.7008 16.8218 6.66797 16.9906 6.66797 17.1611C6.66797 17.3316 6.7008 17.5005 6.76457 17.6578C6.82834 17.8152 6.92177 17.9579 7.03946 18.0778C7.15671 18.1994 7.29614 18.2959 7.44973 18.3618C7.60331 18.4276 7.76803 18.4615 7.93438 18.4615C8.10074 18.4615 8.26545 18.4276 8.41904 18.3618C8.57263 18.2959 8.71206 18.1994 8.8293 18.0778Z"
      />
    </svg>
  )
}

export type ShopLandTab = 'owned' | 'rented'

const TAB_LABEL: Record<ShopLandTab, string> = { owned: 'My LANDs', rented: 'Rented' }

/**
 * My items' LAND: the pills and, under them, what the chosen one lists. Where the sections beside it fold away, its
 * heading shows, with the button that opens them.
 */
export function ShopLandTabs({
  tab,
  onTab,
  onOpenFilters,
  children
}: {
  tab: ShopLandTab
  onTab: (tab: ShopLandTab) => void
  onOpenFilters: () => void
  children: ReactNode
}) {
  return (
    <div className={styles.root}>
      <div className={styles.heading}>
        <h2 className={styles.title}>LAND</h2>
        <ShopOpenFilters onOpenFilters={onOpenFilters} inline />
      </div>
      <TabsBar label="LAND" variant="pillText">
        {(['owned', 'rented'] as const).map((key) => (
          <Tabs
            key={key}
            id={`shop-land-${key}`}
            label={TAB_LABEL[key]}
            variant="pillText"
            selected={tab === key}
            aria-controls="shop-land-results"
            onClick={() => onTab(key)}
          />
        ))}
      </TabsBar>
      <div role="tabpanel" id="shop-land-results" aria-labelledby={`shop-land-${tab}`}>
        {children}
      </div>
    </div>
  )
}

type ShopLandLink = { href: string; onClick?: MouseEventHandler<HTMLAnchorElement> }

function NoLand({ title, subtitle, action, link, testId }: { title: string; subtitle: string; action: string; link: ShopLandLink; testId: string }) {
  return (
    <div className={styles.empty}>
      <EmptyState
        size="lg"
        iconWash
        titleAs="h2"
        icon={<GeneralMapPin size={48} />}
        title={title}
        subtitle={subtitle}
        actions={
          <Button variant="text" size="lg" viewport="responsive" href={link.href} onClick={link.onClick}>
            {action}
          </Button>
        }
        data-testid={testId}
      />
    </div>
  )
}

/** My LANDs: the account's LAND as the LAND page's cards (`children`), and the button for the next ones. */
export function ShopOwnedLands({
  children,
  hasMore,
  loadingMore,
  onLoadMore
}: {
  children: ReactNode
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
}) {
  return (
    <>
      <div className={styles.grid} data-testid="grid" aria-busy={loadingMore || undefined}>
        {children}
        {loadingMore ? <ShopSkeletonCards count={4} /> : null}
      </div>
      {hasMore ? (
        <div className={styles.more}>
          <Button size="md" variant="secondary" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </>
  )
}

/** My LANDs with none in it: the way to the LAND on sale. */
export function ShopNoOwnedLand({ browse }: { browse: ShopLandLink }) {
  return (
    <NoLand
      title="You don’t own any LAND yet"
      subtitle="Get one to build your own scene. You’ll find it here."
      action="See LAND for sale"
      link={browse}
      testId="owned-empty"
    />
  )
}

export type ShopRentedLand = {
  id: string
  /** The LAND's name, such as "Parcel 12,-4". */
  name: string
  href: string
  /** Its map. */
  image?: string
  /** When it ends or ended, with the year, such as "Dec 31, 2026". */
  end: string
  /** The same without the year, for the sentence over the steps. */
  endShort: string
  days: number
  /** The whole rental's MANA, such as "14"; left out when it can't be told. */
  mana?: string
  /** The rental's transaction on the network's explorer; left out while it isn't known. */
  transactionHref?: string
  /** The account named another wallet as its operator, so it can't publish a scene on it itself. */
  operatedByOther?: boolean
}

export type ShopRentedLandStep = { title: string; detail: string; href: string; external?: boolean }

function RentedLand({
  land,
  ended = false,
  steps,
  linkComponent
}: {
  land: ShopRentedLand
  ended?: boolean
  steps?: readonly ShopRentedLandStep[]
  linkComponent?: ShopCardLinkComponent
}) {
  const Anchor = linkComponent ?? 'a'
  const facts = [
    `${ended ? 'Rental ended on' : 'Rented until'} ${land.end}`,
    // A line breaks between two facts, never inside one.
    `${land.days}\u00a0${land.days === 1 ? 'day' : 'days'}`,
    ...(land.mana === undefined ? [] : [`${land.mana}\u00a0MANA`])
  ]
  const Name = ended ? 'h4' : 'h3'
  return (
    <li className={styles.card} data-ended={ended || undefined} data-testid="rented-land">
      <div className={styles.head}>
        <div className={styles.land}>
          <ItemThumb image={land.image} />
          <div className={styles.info}>
            <Name className={styles.name}>
              <Anchor href={land.href}>{land.name}</Anchor>
            </Name>
            <p className={styles.facts}>{facts.join(' · ')}</p>
          </div>
        </div>
        {land.transactionHref ? (
          <Button
            className={styles.transaction}
            variant="text"
            size="sm"
            viewport="responsive"
            href={land.transactionHref}
            target="_blank"
            rel="noreferrer"
            endIcon={<GeneralExternalLink size={16} />}
          >
            View transaction
          </Button>
        ) : null}
      </div>
      {steps ? (
        <>
          <p className={styles.lead}>
            Awesome! You rented {land.name} until {land.endShort}. Here is what you can do with it:
          </p>
          <ul className={styles.steps}>
            {steps.map(({ title, detail, href, external }) => {
              const Step = external ? 'a' : Anchor
              return (
              <li key={title}>
                <Step className={styles.step} href={href} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
                  <span className={styles.stepText}>
                    <span className={styles.stepTitle}>{title}</span>
                    <span className={styles.facts}>{detail}</span>
                  </span>
                  <ArrowRight />
                </Step>
              </li>
              )
            })}
          </ul>
        </>
      ) : null}
    </li>
  )
}

/** The LAND an account rents: what it holds now, then what it held before. */
export function ShopRentedLands({
  active,
  ended,
  steps,
  browse,
  linkComponent
}: {
  active: readonly ShopRentedLand[]
  ended: readonly ShopRentedLand[]
  steps: readonly ShopRentedLandStep[]
  /** The LAND for rent, offered when there is no rental to show. */
  browse: ShopLandLink
  /** The app's link, for the LAND's page and its own steps. */
  linkComponent?: ShopCardLinkComponent
}) {
  if (active.length === 0 && ended.length === 0)
    return (
      <NoLand
        title="You haven’t rented any LAND yet"
        subtitle="Rent one to build your own scene. You’ll find it here."
        action="See LAND for rent"
        link={browse}
        testId="rented-empty"
      />
    )
  // The steps are the same for all: they show once, on the first LAND the account can build on.
  const first = active.find((land) => !land.operatedByOther)
  return (
    <div className={styles.rentals}>
      {active.length > 0 ? (
        <ul className={styles.list} aria-label="Rented LAND">
          {active.map((land) => (
            <RentedLand key={land.id} land={land} steps={land === first ? steps : undefined} linkComponent={linkComponent} />
          ))}
        </ul>
      ) : null}
      {ended.length > 0 ? (
        <section className={styles.past} aria-labelledby="shop-land-past">
          <h3 id="shop-land-past" className={styles.pastTitle}>
            Past rentals
          </h3>
          <ul className={styles.list}>
            {ended.map((land) => (
              <RentedLand key={land.id} land={land} ended linkComponent={linkComponent} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
