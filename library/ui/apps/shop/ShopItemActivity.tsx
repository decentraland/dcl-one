// The item page's activity, drawn as the design system's pdp-activity (an item's listings, owners and offers in one
// block of tabs, each sorted from a dropdown, five rows a page with a "Showing" summary and the pagination; on a phone
// every row is a stacked card) and pdp-sales-table (the latest sales). The caller reads the data, sorts and pages it,
// and hands over the rows, its routes and its router's link.
import { useId, type ComponentType, type MouseEvent, type ReactNode } from 'react'
import { Button } from '../../components/Button/Button'
import { Dropdown } from '../../components/Dropdown/Dropdown'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { Pager } from '../../components/Pager/Pager'
import { ProfilePic } from '../../components/ProfilePic/ProfilePic'
import type { ShopCardLinkProps } from '../../components/ShopCard/ShopCard'
import { Tabs } from '../../components/Tabs/Tabs'
import { TabsBar } from '../../components/TabsBar/TabsBar'
import { GeneralRightArrow } from '../../foundations/icons/general'
import { ShopOffer, ShopSale } from '../../foundations/icons/shop'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { pdpText } from '../../../shop/detail/lib/copy'
import { t } from '../../../shop/discovery/intl'
import { shortAddress } from '../../../shop/model/address'
import type { ManaWei } from '../../../shop/model/money'
import { ShopCatalogueManaAmount } from './ShopCataloguePrice'
import { ShopManaMark } from './ShopManaMark'
import styles from './ShopItemActivity.module.css'

/** Rows a page, in every tab and in the latest sales. */
export const SHOP_ACTIVITY_PAGE = 5

export type ShopActivityTab = 'listings' | 'owners' | 'offers'
export const SHOP_LISTING_SORTS = ['cheapest', 'mostExpensive', 'issueNumber'] as const
export type ShopListingSort = (typeof SHOP_LISTING_SORTS)[number]
export const SHOP_OWNER_SORTS = ['issueNumber', 'latestIssued'] as const
export type ShopOwnerSort = (typeof SHOP_OWNER_SORTS)[number]
export const SHOP_OFFER_SORTS = ['highest', 'newest'] as const
export type ShopOfferSort = (typeof SHOP_OFFER_SORTS)[number]

export type ShopActivityNetwork = 'polygon' | 'ethereum'

/** A listing: its token page (`href`), and `own` when the visitor is its seller (a link to it, not BUY). */
export type ShopActivityListingRow = {
  key: string
  tokenId: string
  seller: string | null
  issuedId: string | null
  mana: ManaWei | null
  expires: string
  href: string
  own: boolean
}
export type ShopActivityOwnerRow = { key: string; owner: string; issuedId: string | null; href: string }
export type ShopActivityOfferRow = { key: string; bidder: string; mana: ManaWei | null; expires: string }
export type ShopSaleRow = {
  key: string
  seller: string
  buyer: string
  type: string
  when: string
  mana: ManaWei
  network: ShopActivityNetwork
}

/** An account's name and picture, as the caller read them; an account without one shows its short address. */
export type ShopActivityProfile = { name?: string | null; picture?: string | null }

/** The caller's router (its link, the page of an account) and the profiles it read, by lowercase address. */
type Routing = {
  Link: ComponentType<ShopCardLinkProps>
  accountHref(address: string): string
  profiles: Record<string, ShopActivityProfile>
}

type Paging = { page: number; total: number; onPage(page: number): void }

/** Figma pdp-activity's phone layout, which also collapses the pagination to its counter. */
const PHONE = '(max-width: 767.98px)'

function issueText(issuedId: string | null | undefined): string {
  return issuedId ? pdpText('activity.issue', { issued: issuedId }) : '—'
}

/** table-footer: the "Showing" summary and the pagination (the counter on a phone). */
export function ShopActivityFooter({
  page,
  total,
  onPage,
  label,
  previousLabel = pdpText('activity.previous'),
  nextLabel = pdpText('activity.next')
}: Paging & { label: string; previousLabel?: string; nextLabel?: string }) {
  const count = Math.max(1, Math.ceil(total / SHOP_ACTIVITY_PAGE))
  const phone = useMediaQuery(PHONE)
  const from = total === 0 ? 0 : page * SHOP_ACTIVITY_PAGE + 1
  const to = Math.min(total, (page + 1) * SHOP_ACTIVITY_PAGE)
  return (
    <div className={styles.footer}>
      <p className={styles.summary}>{pdpText('activity.showing', { from, to, total })}</p>
      {count > 1 ? (
        <Pager
          variant="catalogue"
          layout={phone ? 'counter' : undefined}
          previousLabel={previousLabel}
          nextLabel={nextLabel}
          page={page}
          count={count}
          label={label}
          onChange={onPage}
        />
      ) : null}
    </div>
  )
}

/** Figma user-cell: the 24px profile picture and the name as a link to the account. */
function UserCell({ address, profiles, Link, accountHref }: Routing & { address: string }) {
  const profile = profiles[address.toLowerCase()]
  const name = profile?.name || shortAddress(address)
  return (
    <Link className={styles.user} href={accountHref(address)} title={address}>
      <ProfilePic size={24} name={name} src={profile?.picture || undefined} alt="" />
      <span className={styles.userName}>{name}</span>
    </Link>
  )
}

/** A MANA figure, or "MANA only" for a listing the feed has no figure for (it is priced when it is bought). */
function ManaPrice({
  mana,
  network,
  size
}: {
  mana: ManaWei | null
  network: ShopActivityNetwork
  size: 'sm' | 'md'
}) {
  if (mana) return <ShopCatalogueManaAmount wei={mana} network={network} size={size} />
  return (
    <span className="shop-price" data-kind="mana-at-checkout" title={t('assetCard.manaPriceOnPage')}>
      <ShopManaMark size={14} network={network} />
      <span>{t('assetCard.manaOnly')}</span>
    </span>
  )
}

function SortDropdown<T extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: T
  options: readonly T[]
  onChange(value: T): void
}) {
  return (
    <Dropdown
      variant="semiTransparent"
      className={styles.sort}
      label={label}
      labelHidden
      value={value}
      options={options.map((o) => ({ value: o, label: pdpText(`activity.sort.${o}`) }))}
      onChange={(v) => onChange(v as T)}
    />
  )
}

/** One tab's content: the sort over it (the bar's on desktop), the column titles, the rows and the footer. */
function Panel({
  sort,
  header,
  action = false,
  chevron = false,
  empty,
  footer,
  children
}: {
  sort: ReactNode
  header: string[] | null
  action?: boolean
  chevron?: boolean
  empty: ReactNode
  footer: ReactNode
  children: ReactNode
}) {
  return (
    <>
      <div className={styles.sortSlot}>{sort}</div>
      {empty ?? (
        <>
          {header ? (
            <div
              className={styles.header}
              aria-hidden="true"
              data-action={action || undefined}
              data-chevron={chevron || undefined}
            >
              {header.map((h) => (
                <span key={h}>{h}</span>
              ))}
              {action || chevron ? <span /> : null}
            </div>
          ) : null}
          <ul className={styles.rows}>{children}</ul>
          {footer}
        </>
      )}
    </>
  )
}

/** A followed link drawn as the design system's button: a plain click goes through the caller's router. */
function follow(href: string, onNavigate?: (href: string) => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onNavigate) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onNavigate(href)
  }
}

/** Listings: seller, issue number, price and expiry; BUY on another's listing, a link to the visitor's own. */
export function ShopActivityListings({
  rows,
  sort,
  onSort,
  page,
  total,
  onPage,
  network,
  Link,
  accountHref,
  profiles,
  onNavigate
}: Routing &
  Paging & {
    rows: ShopActivityListingRow[]
    sort: ShopListingSort
    onSort(sort: ShopListingSort): void
    network: ShopActivityNetwork
    onNavigate?(href: string): void
  }) {
  return (
    <Panel
      sort={
        <SortDropdown
          label={pdpText('activity.sortListings')}
          value={sort}
          options={SHOP_LISTING_SORTS}
          onChange={onSort}
        />
      }
      header={[
        pdpText('activity.seller'),
        pdpText('activity.issueNumber'),
        pdpText('activity.price'),
        pdpText('activity.expires')
      ]}
      action
      empty={
        total === 0 ? (
          <EmptyState appearance="shop" variant="inline" title={pdpText('activity.noListings')} />
        ) : null
      }
      footer={
        <ShopActivityFooter page={page} total={total} onPage={onPage} label={pdpText('activity.listings')} />
      }
    >
      {rows.map((r) => (
        <li key={r.key} className={styles.row} data-testid="activity-listing">
          <span className={styles.cell}>
            {r.seller ? (
              <UserCell address={r.seller} profiles={profiles} Link={Link} accountHref={accountHref} />
            ) : (
              '—'
            )}
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(r.issuedId)}</span>
          <span className={`${styles.cell} ${styles.desktopOnly} ${styles.priceCell}`}>
            <ManaPrice mana={r.mana} network={network} size="sm" />
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly}`}>{r.expires}</span>
          <span className={styles.action}>
            <span className={`${styles.price} ${styles.mobileOnly}`}>
              <ManaPrice mana={r.mana} network={network} size="md" />
            </span>
            {r.own ? (
              <Link
                className={styles.chevron}
                href={r.href}
                aria-label={pdpText('activity.viewYours', { issued: r.issuedId ?? r.tokenId })}
              >
                <GeneralRightArrow size={20} aria-hidden="true" />
              </Link>
            ) : (
              <Button
                variant="primary"
                size="sm"
                className={styles.buy}
                href={r.href}
                startIcon={<ShopSale size={16} aria-hidden="true" />}
                data-testid="activity-buy"
                onClick={follow(r.href, onNavigate)}
              >
                {pdpText('activity.buy')}
              </Button>
            )}
          </span>
          <span className={`${styles.meta} ${styles.mobileOnly}`}>
            {issueText(r.issuedId)} · {r.expires}
          </span>
        </li>
      ))}
    </Panel>
  )
}

/** Owners: who holds each copy, by issue number, with a link to the copy. `loaded` once the first page answered. */
export function ShopActivityOwners({
  rows,
  loaded,
  sort,
  onSort,
  page,
  total,
  onPage,
  Link,
  accountHref,
  profiles
}: Routing &
  Paging & {
    rows: ShopActivityOwnerRow[]
    loaded: boolean
    sort: ShopOwnerSort
    onSort(sort: ShopOwnerSort): void
  }) {
  return (
    <Panel
      sort={
        <SortDropdown
          label={pdpText('activity.sortOwners')}
          value={sort}
          options={SHOP_OWNER_SORTS}
          onChange={onSort}
        />
      }
      header={[pdpText('activity.owner'), pdpText('activity.issueNumber')]}
      chevron
      empty={
        loaded && total === 0 ? (
          <EmptyState appearance="shop" variant="inline" title={pdpText('activity.noOwners')} />
        ) : null
      }
      footer={
        <ShopActivityFooter page={page} total={total} onPage={onPage} label={pdpText('activity.owners')} />
      }
    >
      {rows.map((o) => (
        <li key={o.key} className={styles.row} data-kind="owner" data-testid="activity-owner">
          <span className={styles.cell}>
            <UserCell address={o.owner} profiles={profiles} Link={Link} accountHref={accountHref} />
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(o.issuedId)}</span>
          <span className={styles.action}>
            <span className={styles.issue}>{issueText(o.issuedId)}</span>
            <Link
              className={styles.chevron}
              href={o.href}
              aria-label={pdpText('activity.viewCopy', { issued: o.issuedId ?? o.key })}
            >
              <GeneralRightArrow size={20} aria-hidden="true" />
            </Link>
          </span>
        </li>
      ))}
    </Panel>
  )
}

/** Offers: bidder, price and expiry; with none open, Figma's empty state with a link to make one (`bidHref`). */
export function ShopActivityOffers({
  rows,
  loaded,
  sort,
  onSort,
  page,
  total,
  onPage,
  network,
  bidHref,
  Link,
  accountHref,
  profiles
}: Routing &
  Paging & {
    rows: ShopActivityOfferRow[]
    loaded: boolean
    sort: ShopOfferSort
    onSort(sort: ShopOfferSort): void
    network: ShopActivityNetwork
    bidHref: string
  }) {
  return (
    <Panel
      sort={
        <SortDropdown
          label={pdpText('activity.sortOffers')}
          value={sort}
          options={SHOP_OFFER_SORTS}
          onChange={onSort}
        />
      }
      header={
        total
          ? [pdpText('activity.bidder'), pdpText('activity.price'), pdpText('activity.expires')]
          : null
      }
      empty={
        loaded && total === 0 ? (
          <EmptyState
            variant="inline"
            size="lg"
            className={styles.empty}
            icon={<ShopOffer size={48} aria-hidden="true" />}
            iconWash
            title={pdpText('activity.noOffers')}
            subtitle={pdpText('activity.noOffersLine')}
            actions={
              <Link className={styles.textAction} href={bidHref} data-testid="activity-make-offer">
                {pdpText('activity.makeOffer')}
              </Link>
            }
          />
        ) : null
      }
      footer={
        total ? (
          <ShopActivityFooter page={page} total={total} onPage={onPage} label={pdpText('activity.offers')} />
        ) : null
      }
    >
      {rows.map((b) => (
        <li key={b.key} className={styles.row} data-kind="offer" data-testid="activity-offer">
          <span className={styles.cell}>
            <UserCell address={b.bidder} profiles={profiles} Link={Link} accountHref={accountHref} />
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly} ${styles.priceCell}`}>
            {b.mana ? <ShopCatalogueManaAmount wei={b.mana} network={network} size="sm" /> : '—'}
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly}`}>{b.expires}</span>
          <span className={`${styles.action} ${styles.mobileOnly}`}>
            {b.mana ? <ShopCatalogueManaAmount wei={b.mana} network={network} size="md" /> : '—'}
          </span>
          <span className={`${styles.meta} ${styles.mobileOnly}`}>{b.expires}</span>
        </li>
      ))}
    </Panel>
  )
}

const TABS: ShopActivityTab[] = ['listings', 'owners', 'offers']

/** Figma pdp-activity: the Listings, Owners and Offers tabs over the open tab's panel (`children`). */
export function ShopItemActivity({
  tab,
  onTab,
  children
}: {
  tab: ShopActivityTab
  onTab(tab: ShopActivityTab): void
  children: ReactNode
}) {
  return (
    <section
      className={styles.activity}
      id="shop-resales"
      data-testid="item-activity"
      data-tab={tab}
      aria-label={pdpText('activity.label')}
    >
      <div className={styles.topBar}>
        <TabsBar label={pdpText('activity.label')} variant="compact" className={styles.tabs}>
          {TABS.map((id) => (
            <Tabs
              key={id}
              variant="underline"
              label={pdpText(`activity.${id}`)}
              id={`item-activity-${id}`}
              aria-controls="item-activity-panel"
              selected={tab === id}
              onClick={() => onTab(id)}
            />
          ))}
        </TabsBar>
      </div>
      <div
        className={styles.panel}
        role="tabpanel"
        id="item-activity-panel"
        aria-labelledby={`item-activity-${tab}`}
      >
        {children}
      </div>
    </section>
  )
}

/**
 * Figma pdp-sales-table: the title, the From · To · Type · When · Price table (on a phone, "seller → buyer" and the
 * price over "Type · When") and the table footer, in the activity block's look. `failed` says a later page failed,
 * with a retry, instead of an empty table that reads as "no more".
 */
export function ShopLatestSales({
  rows,
  page,
  total,
  onPage,
  failed,
  Link,
  accountHref,
  profiles
}: Routing & Paging & { rows: ShopSaleRow[]; failed: { onRetry(): void } | null }) {
  const titleId = useId()
  const user = (address: string) => (
    <UserCell address={address} profiles={profiles} Link={Link} accountHref={accountHref} />
  )
  return (
    <section
      className={`${styles.activity} ${styles.sales}`}
      data-testid="latest-sales"
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className={styles.salesTitle}>
        {t('history.latestSales')}
      </h2>
      <div className={styles.header} data-sales aria-hidden="true">
        <span>{t('history.from')}</span>
        <span>{t('history.to')}</span>
        <span>{t('history.type')}</span>
        <span>{t('history.when')}</span>
        <span>{t('history.price')}</span>
      </div>
      <ul className={styles.rows} aria-label={t('history.latestSales')}>
        {rows.map((s) => (
          <li key={s.key} className={styles.row} data-kind="sale" data-testid="sale-row">
            <span className={`${styles.cell} ${styles.parties}`}>
              {user(s.seller)}
              <GeneralRightArrow size={24} aria-hidden="true" className={styles.mobileOnly} />
              <span className={styles.mobileOnly}>{user(s.buyer)}</span>
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{user(s.buyer)}</span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{s.type}</span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{s.when}</span>
            <span className={`${styles.cell} ${styles.desktopOnly} ${styles.priceCell}`}>
              <ShopCatalogueManaAmount wei={s.mana} network={s.network} size="sm" />
            </span>
            <span className={`${styles.action} ${styles.mobileOnly}`}>
              <ShopCatalogueManaAmount wei={s.mana} network={s.network} size="md" />
            </span>
            <span className={`${styles.meta} ${styles.mobileOnly}`}>
              {s.type} · {s.when}
            </span>
          </li>
        ))}
      </ul>
      {failed && rows.length === 0 ? (
        <p className={styles.failed} role="alert" data-testid="history-error">
          {t('history.loadError')}{' '}
          <button type="button" className={styles.retry} onClick={failed.onRetry}>
            {t('loadMore.retry')}
          </button>
        </p>
      ) : null}
      <ShopActivityFooter
        page={page}
        total={total}
        onPage={onPage}
        label={t('history.latestSales')}
        previousLabel={t('overview.previous')}
        nextLabel={t('overview.next')}
      />
    </section>
  )
}
