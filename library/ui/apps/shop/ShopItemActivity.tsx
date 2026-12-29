// The item page's activity, drawn as the design system's pdp-activity (an item's listings, owners and offers in one
// block of tabs, each sorted from a dropdown, five rows a page with a "Showing" summary and the pagination; on a phone
// every row is a stacked card) and pdp-sales-table (the latest sales). The caller requests one ordered page
// and hands over the rows, its routes and its router's link.
import { useId, type ComponentType, type MouseEvent, type ReactNode } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { Dropdown } from '../../components/Dropdown/Dropdown'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { Skeleton } from '../../components/Skeleton/Skeleton'
import { Pager } from '../../components/Pager/Pager'
import { ProfilePic } from '../../components/ProfilePic/ProfilePic'
import type { ShopCardLinkProps } from '../../components/ShopCard/ShopCard'
import { Tabs } from '../../components/Tabs/Tabs'
import { TabsBar } from '../../components/TabsBar/TabsBar'
import { GeneralRightArrow, GeneralSale } from '../../foundations/icons/general'
import { GeneralUser } from '../../foundations/icon-additions'
import { ShopOffer, ShopSale } from '../../foundations/icons/shop'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { pdpText } from '../../../shop/detail/lib/copy'
import { t } from '../../../shop/discovery/intl'
import { accountName, shortAddress } from '../../../shop/model/address'
import type { ManaWei } from '../../../shop/model/money'
import { ShopCatalogueManaAmount } from './ShopCataloguePrice'
import { ShopManaMark } from './ShopManaMark'
import { useCurrencyTipsOn } from '../../components/CurrencyTip/CurrencyTip'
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
  /** Null for a price that can't be read, drawn as a dash. */
  mana: ManaWei | null
  network: ShopActivityNetwork
}

/** An account's name and picture, as the caller read them; an account without one shows its short address. */
/** `claimed`: the name is a NAME the account owns. Any other is followed by the end of its address. */
export type ShopActivityProfile = { name?: string | null; picture?: string | null; claimed?: boolean | null }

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
  nextLabel = pdpText('activity.next'),
  pageSize = SHOP_ACTIVITY_PAGE,
  showRange = true
}: Paging & {
  label: string
  previousLabel?: string
  nextLabel?: string
  pageSize?: number
  showRange?: boolean
}) {
  const count = Math.max(1, Math.ceil(total / pageSize))
  const phone = useMediaQuery(PHONE)
  if (!showRange && count <= 1) return null
  const from = total === 0 ? 0 : page * pageSize + 1
  const to = Math.min(total, (page + 1) * pageSize)
  return (
    <div className={styles.footer}>
      {showRange ? (
        <p className={styles.summary}>{pdpText('activity.showing', { from, to, total })}</p>
      ) : null}
      {count > 1 ? (
        <Pager
          variant="catalogue"
          placement="footer"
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

/**
 * Figma user-cell, how a table shows an account: the 24px profile picture and what it is called (`accountName`) as a link
 * to it. Without a picture it draws the name's initial, or the blockie of an account with no name. `label` stands in the
 * name's place ("You").
 */
export function ShopUserCell({
  address,
  profile,
  label,
  href,
  Link,
  testId
}: {
  address: string
  profile: ShopActivityProfile | null | undefined
  label?: string
  href: string
  Link: ComponentType<ShopCardLinkProps>
  testId?: string
}) {
  const { name, tag } = accountName(address, profile)
  return (
    <Link className={styles.user} href={href} title={address} data-testid={testId}>
      <ProfilePic
        size={24}
        name={name}
        src={profile?.picture || undefined}
        alt=""
        fallback={name === shortAddress(address) ? 'blockie' : 'initial'}
        seed={address}
      />
      <span className={styles.userText}>
        <span className={styles.userName}>{label ?? name}</span>
        {tag && !label ? <span className={styles.userTag}>{tag}</span> : null}
      </span>
    </Link>
  )
}

function UserCell({ address, profiles, Link, accountHref }: Routing & { address: string }) {
  return (
    <ShopUserCell
      address={address}
      profile={profiles[address.toLowerCase()]}
      href={accountHref(address)}
      Link={Link}
    />
  )
}

/**
 * A MANA figure, or "MANA only" for a listing the feed has no figure for (it is priced when it is bought). `cell` is
 * Figma's table-cell price: the 20px mark beside the `sm` figure.
 */
function ManaPrice({
  mana,
  network,
  size,
  cell = false
}: {
  mana: ManaWei | null
  network: ShopActivityNetwork
  size: 'sm' | 'md'
  cell?: boolean
}) {
  // Under the tips the mark names its MANA on hover, and the note moves to the text (as ShopCataloguePrice's).
  const tips = useCurrencyTipsOn()
  if (mana) return <ShopCatalogueManaAmount wei={mana} network={network} size={size} markSize={cell ? 'lg' : undefined} />
  const note = t('assetCard.manaPriceOnPage')
  return (
    <span className="shop-price" data-kind="mana-at-checkout" title={tips ? undefined : note}>
      <ShopManaMark size={cell ? 20 : 14} network={network} />
      <span title={tips ? note : undefined}>{t('assetCard.manaOnly')}</span>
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
  label,
  sort,
  header,
  action = false,
  chevron = false,
  loading = false,
  listingPage = false,
  unavailable = false,
  empty,
  notice,
  footer,
  children
}: {
  /** The table's name for assistive technology: the tab's. */
  label: string
  sort: ReactNode
  header: string[] | null
  action?: boolean
  chevron?: boolean
  /** Until the read answers, keep a known listing total and show placeholders. */
  loading?: boolean
  listingPage?: boolean
  unavailable?: boolean
  empty: ReactNode
  /** Above the rows: a read that failed while others answered. */
  notice?: ReactNode
  footer: ReactNode
  children: ReactNode
}) {
  const sortSlot = <div className={styles.sortSlot}>{sort}</div>
  if (unavailable) {
    return (
      <>
        {sortSlot}
        {notice}
        {footer}
      </>
    )
  }
  return (
    <>
      {sortSlot}
      {empty ?? (
        <>
          {notice}
          {/* A table to assistive technology (each value read with its column), laid out as the grid. */}
          <div className={styles.table} role="table" aria-label={label} aria-busy={loading || undefined}>
            {header ? (
              <div
                className={styles.header}
                role="row"
                data-action={action || undefined}
                data-chevron={chevron || undefined}
              >
                {header.map((h) => (
                  <span key={h} role="columnheader">
                    {h}
                  </span>
                ))}
                {action || chevron ? <span aria-hidden="true" /> : null}
              </div>
            ) : null}
            <ul className={styles.rows} role="rowgroup">
              {loading
                ? Array.from({ length: SHOP_ACTIVITY_PAGE }, (_, i) => (
                    <li key={i} className={styles.row} aria-hidden="true" data-testid="activity-placeholder">
                      <Skeleton tone={listingPage ? undefined : 'neutral'} className={styles.placeholder} />
                    </li>
                  ))
                : children}
            </ul>
          </div>
          {loading && !listingPage ? null : footer}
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

/** A panel's read failed and nothing is shown yet: say so, with a retry, where the empty state would be. */
function ActivityFailed({
  onRetry,
  message = t('history.loadError'),
  testId = 'activity-error'
}: {
  onRetry(): void
  message?: string
  testId?: string
}) {
  return (
    <Alert
      tone="error"
      data-testid={testId}
      actions={
        <Button variant="secondary" size="sm" onClick={onRetry}>
          {t('loadMore.retry')}
        </Button>
      }
    >
      {message}
    </Alert>
  )
}

/** A panel's failed read: its retry, or null while the read stands. */
/** A read that failed, its retry, and (Listings) what the notice over the rows says when some still show. */
type ActivityFailure = { failed?: { onRetry(): void; message?: string } | null }

/**
 * Listings: seller, issue number, price and expiry; BUY on another's listing, a link to the visitor's own. `loaded`
 * once its reads answered, so the empty state never stands in for a pending or failed read (`failed`).
 */
export function ShopActivityListings({
  rows,
  loaded,
  failed,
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
  Paging &
  ActivityFailure & {
    rows: ShopActivityListingRow[]
    loaded: boolean
    sort: ShopListingSort
    onSort(sort: ShopListingSort): void
    network: ShopActivityNetwork
    onNavigate?(href: string): void
  }) {
  // Figma's phone Buy is a label alone; the desktop one leads with the price tag (`general/sale`).
  const phone = useMediaQuery(PHONE)
  const unavailable = Boolean(failed && rows.length === 0)
  return (
    <Panel
      unavailable={unavailable}
      label={pdpText('activity.listings')}
      listingPage
      loading={!loaded && !failed && rows.length === 0}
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
        !failed && loaded && total === 0 ? (
          <EmptyState
            variant="inline"
            size="lg"
            className={styles.empty}
            icon={<ShopSale size={48} aria-hidden="true" />}
            iconWash
            title={pdpText('activity.noListings')}
            subtitle={pdpText('activity.noListingsLine')}
          />
        ) : null
      }
      notice={
        failed ? (
          <ActivityFailed
            onRetry={failed.onRetry}
            message={failed.message ?? (rows.length ? pdpText('activity.someListingsMissing') : t('history.loadError'))}
          />
        ) : null
      }
      footer={
        total > 0 ? (
          <ShopActivityFooter
            page={page}
            total={total}
            onPage={onPage}
            showRange={!unavailable}
            label={pdpText('activity.listings')}
          />
        ) : null
      }
    >
      {rows.map((r) => (
        <li key={r.key} className={styles.row} data-testid="activity-listing" role="row">
          <span role="cell" className={styles.cell}>
            {r.seller ? (
              <UserCell address={r.seller} profiles={profiles} Link={Link} accountHref={accountHref} />
            ) : (
              '—'
            )}
          </span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(r.issuedId)}</span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>
            <ManaPrice mana={r.mana} network={network} size="sm" cell />
          </span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>{r.expires}</span>
          <span role="cell" className={styles.action}>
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
                startIcon={phone ? undefined : <GeneralSale size={16} aria-hidden="true" />}
                data-testid="activity-buy"
                onClick={follow(r.href, onNavigate)}
              >
                {pdpText('activity.buy')}
              </Button>
            )}
          </span>
          <span role="cell" className={`${styles.meta} ${styles.mobileOnly}`}>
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
  failed,
  sort,
  onSort,
  page,
  total,
  onPage,
  Link,
  accountHref,
  profiles
}: Routing &
  Paging &
  ActivityFailure & {
    rows: ShopActivityOwnerRow[]
    loaded: boolean
    sort: ShopOwnerSort
    onSort(sort: ShopOwnerSort): void
  }) {
  return (
    <Panel
      label={pdpText('activity.owners')}
      loading={!loaded && !failed && rows.length === 0}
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
        failed && rows.length === 0 ? (
          <ActivityFailed onRetry={failed.onRetry} />
        ) : loaded && total === 0 ? (
          <EmptyState
            variant="inline"
            size="lg"
            className={styles.empty}
            icon={<GeneralUser size={48} aria-hidden="true" />}
            iconWash
            title={pdpText('activity.noOwners')}
            subtitle={pdpText('activity.noOwnersLine')}
          />
        ) : null
      }
      // A page that failed over the rows kept from the last one: they show, and the notice says this page didn't load.
      notice={failed && rows.length > 0 ? <ActivityFailed onRetry={failed.onRetry} /> : null}
      footer={
        <ShopActivityFooter page={page} total={total} onPage={onPage} label={pdpText('activity.owners')} />
      }
    >
      {rows.map((o) => (
        <li key={o.key} className={styles.row} data-kind="owner" data-testid="activity-owner" role="row">
          <span role="cell" className={styles.cell}>
            <UserCell address={o.owner} profiles={profiles} Link={Link} accountHref={accountHref} />
          </span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(o.issuedId)}</span>
          <span role="cell" className={styles.action}>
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

/**
 * Offers: bidder, price and expiry; with none open, Figma's empty state. Either way a link to make one (`bidHref`), or, for
 * the token's owner, to the page where the open ones are accepted (`reviewHref`). With neither, they are only read.
 */
export function ShopActivityOffers({
  rows,
  loaded,
  failed,
  sort,
  onSort,
  page,
  total,
  onPage,
  network,
  bidHref,
  reviewHref,
  Link,
  accountHref,
  profiles,
  onNavigate
}: Routing &
  Paging &
  ActivityFailure & {
    rows: ShopActivityOfferRow[]
    loaded: boolean
    sort: ShopOfferSort
    onSort(sort: ShopOfferSort): void
    network: ShopActivityNetwork
    bidHref?: string
    reviewHref?: string
    onNavigate?(href: string): void
  }) {
  const offersLoading = !loaded && !failed && rows.length === 0
  const actionHref = reviewHref ?? bidHref
  return (
    <Panel
      label={pdpText('activity.offers')}
      loading={offersLoading}
      sort={
        <SortDropdown
          label={pdpText('activity.sortOffers')}
          value={sort}
          options={SHOP_OFFER_SORTS}
          onChange={onSort}
        />
      }
      header={
        total || offersLoading
          ? [pdpText('activity.bidder'), pdpText('activity.price'), pdpText('activity.expires')]
          : null
      }
      empty={
        failed && rows.length === 0 ? (
          <ActivityFailed onRetry={failed.onRetry} />
        ) : loaded && total === 0 ? (
          <EmptyState
            variant="inline"
            size="lg"
            className={styles.empty}
            icon={<ShopOffer size={48} aria-hidden="true" />}
            iconWash
            title={pdpText('activity.noOffers')}
            subtitle={bidHref ? pdpText('activity.noOffersLine') : undefined}
            actions={
              bidHref ? (
              <Button
                variant="text"
                size="lg"
                href={bidHref}
                data-testid="activity-make-offer"
                onClick={follow(bidHref, onNavigate)}
              >
                {pdpText('activity.makeOffer')}
              </Button>
              ) : undefined
            }
          />
        ) : null
      }
      notice={failed && rows.length > 0 ? <ActivityFailed onRetry={failed.onRetry} /> : null}
      footer={
        total ? (
          <>
            <ShopActivityFooter page={page} total={total} onPage={onPage} label={pdpText('activity.offers')} />
            {actionHref ? (
            <Button
              variant="text"
              size="lg"
              className={styles.offerAction}
              href={actionHref}
              data-testid={reviewHref ? 'activity-review-offers' : 'activity-make-offer'}
              onClick={follow(actionHref, onNavigate)}
            >
              {pdpText(reviewHref ? 'activity.reviewOffers' : 'activity.makeOffer')}
            </Button>
            ) : null}
          </>
        ) : null
      }
    >
      {rows.map((b) => (
        <li key={b.key} className={styles.row} data-kind="offer" data-testid="activity-offer" role="row">
          <span role="cell" className={styles.cell}>
            <UserCell address={b.bidder} profiles={profiles} Link={Link} accountHref={accountHref} />
          </span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>
            {b.mana ? <ShopCatalogueManaAmount wei={b.mana} network={network} size="sm" markSize="lg" /> : '—'}
          </span>
          <span role="cell" className={`${styles.cell} ${styles.desktopOnly}`}>{b.expires}</span>
          <span role="cell" className={`${styles.action} ${styles.mobileOnly}`}>
            {b.mana ? <ShopCatalogueManaAmount wei={b.mana} network={network} size="md" /> : '—'}
          </span>
          <span role="cell" className={`${styles.meta} ${styles.mobileOnly}`}>{b.expires}</span>
        </li>
      ))}
    </Panel>
  )
}

const TABS: ShopActivityTab[] = ['listings', 'owners', 'offers']

/**
 * Figma pdp-activity: the Listings, Owners and Offers tabs over the open tab's panel (`children`). `id` names the block
 * for a page that scrolls to it; the tabs and the panel take ids of their own, unique to each block. `tabs` narrows the
 * tabs drawn: one alone (a visitor who can't trade sees Owners) is no choice, so it is the block's title, as Latest Sales'.
 */
export function ShopItemActivity({
  id,
  tab,
  onTab,
  tabs = TABS,
  children
}: {
  id?: string
  tab: ShopActivityTab
  onTab(tab: ShopActivityTab): void
  tabs?: readonly ShopActivityTab[]
  children: ReactNode
}) {
  const base = useId()
  const tabId = (t: ShopActivityTab) => `${base}-tab-${t}`
  const panelId = `${base}-panel`
  const alone = tabs.length === 1
  return (
    <section
      className={styles.activity}
      id={id}
      data-testid="item-activity"
      data-tab={tab}
      aria-label={alone ? undefined : pdpText('activity.label')}
      aria-labelledby={alone ? tabId(tab) : undefined}
    >
      <div className={styles.topBar}>
        {alone ? (
          <h2 id={tabId(tab)} className={styles.title}>
            {pdpText(`activity.${tab}`)}
          </h2>
        ) : (
          <TabsBar label={pdpText('activity.label')} variant="plain">
            {tabs.map((each) => (
              <Tabs
                key={each}
                variant="plain"
                label={pdpText(`activity.${each}`)}
                id={tabId(each)}
                aria-controls={panelId}
                selected={tab === each}
                onClick={() => onTab(each)}
              />
            ))}
          </TabsBar>
        )}
      </div>
      <div
        className={styles.panel}
        role={alone ? undefined : 'tabpanel'}
        id={panelId}
        aria-labelledby={alone ? undefined : tabId(tab)}
      >
        {children}
      </div>
    </section>
  )
}

/** A row of a history: the two accounts, two facts and the MANA, as the caller's columns name them. */
type HistoryRow = {
  key: string
  from: string | null
  to: string | null
  facts: readonly [string, string]
  mana: ManaWei | null
  /** What the MANA is for, after it: "/day". */
  per?: string
  network: ShopActivityNetwork
}

/**
 * Figma's sales-row table: both accounts, two facts and the price in five equal columns; on a phone, "from → to" and the
 * price over the two facts. A table to assistive technology (each value read with its column), laid out as the grid: the
 * wrapper draws no box of its own.
 */
function HistoryTable({
  name,
  columns,
  rows,
  rowTestId,
  Link,
  accountHref,
  profiles
}: Routing & {
  name: { 'aria-label': string } | { 'aria-labelledby': string }
  columns: readonly string[]
  rows: readonly HistoryRow[]
  rowTestId: string
}) {
  const price = (r: HistoryRow, phone: boolean) =>
    r.mana === null ? (
      '—'
    ) : (
      <span className={styles.priceFor}>
        <ShopCatalogueManaAmount
          wei={r.mana}
          network={r.network}
          size={phone ? 'md' : 'sm'}
          markSize={phone ? undefined : 'lg'}
          short
          namesNetwork
        />
        {r.per ? <span className={styles.per}>{r.per}</span> : null}
      </span>
    )
  const user = (address: string | null) =>
    address ? <UserCell address={address} profiles={profiles} Link={Link} accountHref={accountHref} /> : '—'
  return (
    <div className={styles.table} role="table" {...name}>
      <div className={styles.header} data-sales role="row">
        {columns.map((column) => (
          <span key={column} role="columnheader">
            {column}
          </span>
        ))}
      </div>
      <ul className={styles.rows} role="rowgroup">
        {rows.map((r) => (
          <li key={r.key} className={styles.row} data-kind="sale" data-testid={rowTestId} role="row">
            <span className={`${styles.cell} ${styles.parties}`} role="cell">
              {user(r.from)}
              <GeneralRightArrow size={24} aria-hidden="true" className={styles.mobileOnly} />
              <span className={styles.mobileOnly}>{user(r.to)}</span>
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly}`} role="cell">
              {user(r.to)}
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly}`} role="cell">
              {r.facts[0]}
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly}`} role="cell">
              {r.facts[1]}
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly}`} role="cell">
              {price(r, false)}
            </span>
            <span className={`${styles.action} ${styles.mobileOnly}`} role="cell">
              {price(r, true)}
            </span>
            <span className={`${styles.meta} ${styles.mobileOnly}`} role="cell">
              {r.facts[0]} · {r.facts[1]}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * Figma pdp-sales-table: the title, the From · To · Type · When · Price table (on a phone, "seller → buyer" and the
 * price over "Type · When") and the table footer, in the activity block's look. `failed` says a later page failed,
 * with a retry, instead of an empty table that reads as "no more". `empty` stands in the table's place while there is
 * nothing to list.
 */
export function ShopLatestSales({
  rows,
  page,
  total,
  onPage,
  failed,
  empty,
  pageSize,
  ...routing
}: Routing &
  Paging & { rows: ShopSaleRow[]; failed: { onRetry(): void } | null; empty?: ReactNode; pageSize?: number }) {
  const titleId = useId()
  return (
    <section
      className={`${styles.activity} ${styles.sales}`}
      data-testid="latest-sales"
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className={styles.title}>
        {t('history.latestSales')}
      </h2>
      {empty ?? (
        <>
          <HistoryTable
            name={{ 'aria-labelledby': titleId }}
            columns={[t('history.from'), t('history.to'), t('history.type'), t('history.when'), t('history.price')]}
            rows={rows.map((s) => ({
              key: s.key,
              from: s.seller,
              to: s.buyer,
              facts: [s.type, s.when],
              mana: s.mana,
              network: s.network
            }))}
            rowTestId="sale-row"
            {...routing}
          />
          {failed && rows.length === 0 ? <ActivityFailed onRetry={failed.onRetry} testId="history-error" /> : null}
          <ShopActivityFooter
            page={page}
            total={total}
            onPage={onPage}
            pageSize={pageSize}
            label={t('history.latestSales')}
            previousLabel={t('overview.previous')}
            nextLabel={t('overview.next')}
          />
        </>
      )}
    </section>
  )
}

/** A LAND's past rental: who let it and who rented it, when it started, for how long and the MANA a day. */
export type ShopRentalRow = {
  key: string
  lessor: string | null
  tenant: string | null
  started: string
  days: string
  mana: ManaWei | null
  network: ShopActivityNetwork
}

/** A LAND's rentals as the latest sales' table, for a panel that has its own title: Lessor · Tenant · Started at · Days · Price. */
export function ShopActivityRentals({
  rows,
  page,
  total,
  onPage,
  pageSize,
  testId,
  ...routing
}: Routing & Paging & { rows: ShopRentalRow[]; pageSize?: number; testId?: string }) {
  return (
    <div className={styles.rentals} data-testid={testId}>
      <HistoryTable
        name={{ 'aria-label': t('history.latestRentals') }}
        columns={[
          t('history.lessor'),
          t('history.tenant'),
          t('history.startedAt'),
          t('history.days'),
          t('history.price')
        ]}
        rows={rows.map((r) => ({
          key: r.key,
          from: r.lessor,
          to: r.tenant,
          facts: [r.started, r.days],
          mana: r.mana,
          per: t('history.perDay'),
          network: r.network
        }))}
        rowTestId="rental-row"
        {...routing}
      />
      <ShopActivityFooter
        page={page}
        total={total}
        onPage={onPage}
        pageSize={pageSize}
        label={t('history.latestRentals')}
      />
    </div>
  )
}
