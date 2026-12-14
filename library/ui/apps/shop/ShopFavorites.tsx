// from: shop@2d3bf62:app/src/pages/MyFavorites.tsx, app/src/pages/MyFavorites.styles.ts,
//       app/src/components/EmptyState/EmptyState.tsx (favorites-empty.svg vendored from app/src/assets/empty);
//       marketplace@3bf3662f:webapp/src/components/ListsPage (the signed-in "My lists" tab, which upstream Shop lacks)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import type { MouseEvent, MouseEventHandler, ReactNode } from 'react'
import { Button } from '../../components/Button/Button'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import type { ShopCardLinkComponent } from '../../components/ShopCard/ShopCard'
import { Tabs } from '../../components/Tabs/Tabs'
import { TabsBar } from '../../components/TabsBar/TabsBar'
import { Tag } from '../../components/Tag/Tag'
import { GeneralAdd, GeneralEntityList } from '../../foundations/icons/general'
import { ShopCart } from '../../foundations/icons/shop'
import { ShopSkeletonCards } from './ShopLoading'
import { ShopLoadMore } from './ShopLoadMore'
import styles from './ShopFavorites.module.css'
import emptyIllustration from './assets/favorites-empty.svg?url'

export type ShopFavoritesTab = 'saved' | 'lists'

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** What the favorites page's title says of the saved items. */
export const savedItemsCount = (n: number) => plural(n, 'item', 'items')
/** What the favorites page's title says of the lists. */
export const listsCount = (n: number) => plural(n, 'list', 'lists')

/**
 * The favorites page: its title, what the open tab holds beside it, and, signed in, the Saved items and My lists tabs
 * with the open tab's action at their end (My lists' Create a list).
 */
export function ShopFavoritesView({
  tab,
  onTabChange,
  count,
  action,
  children
}: {
  tab: ShopFavoritesTab
  onTabChange?: (tab: ShopFavoritesTab) => void
  /** The open tab's count, beside the title ("8 items", "3 lists"); left out while unknown. */
  count?: string
  /** The open tab's own action, at the end of the tabs' row. */
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className={styles.root} data-testid="favorites-page">
      <header className={styles.head}>
        <div className={styles.titleRow}>
          <h1 className={styles.title}>My Favorites</h1>
          {count && <span className={styles.count}>{count}</span>}
        </div>
        {onTabChange && (
          <div className={styles.bar}>
            <TabsBar label="Favorites" variant="pill">
              <Tabs
                label="Saved items"
                variant="pill"
                selected={tab === 'saved'}
                id="shop-favorites-saved"
                aria-controls="shop-favorites-panel"
                onClick={() => onTabChange('saved')}
              />
              <Tabs
                label="My lists"
                variant="pill"
                selected={tab === 'lists'}
                id="shop-favorites-lists"
                aria-controls="shop-favorites-panel"
                onClick={() => onTabChange('lists')}
              />
            </TabsBar>
            {action && <div className={styles.barAction}>{action}</div>}
          </div>
        )}
      </header>
      {onTabChange ? (
        <div role="tabpanel" id="shop-favorites-panel" aria-labelledby={'shop-favorites-' + tab} className={styles.panel}>
          {children}
        </div>
      ) : (
        <div className={styles.panel}>{children}</div>
      )}
    </section>
  )
}

/**
 * The Shop's card grid: columns of 220px at least, 16px apart; two columns 12px apart on a phone. Loading, it shows
 * skeleton cards and announces `loadingLabel`.
 */
export function ShopFavoritesGrid({
  loading,
  loadingLabel = 'Loading your favorites…',
  children
}: {
  loading?: boolean
  loadingLabel?: string
  children?: ReactNode
}) {
  return (
    <div className={styles.grid} data-testid={loading ? 'favorites-loading' : undefined} aria-busy={loading || undefined}>
      {loading ? (
        <>
          <span className={styles.srOnly} role="status">
            {loadingLabel}
          </span>
          <ShopSkeletonCards count={8} />
        </>
      ) : (
        children
      )}
    </div>
  )
}

export function ShopSavedItems({
  count,
  loading,
  updateFailed,
  hasMore,
  onLoadMore,
  exploreHref,
  onExplore,
  children,
  suggestions
}: {
  count: number
  loading: boolean
  updateFailed: boolean
  hasMore: boolean
  onLoadMore: () => void
  exploreHref: string
  onExplore: MouseEventHandler<HTMLAnchorElement>
  children: ReactNode
  suggestions: ReactNode
}) {
  if (!loading && count === 0)
    return (
      <div className={styles.emptywrap}>
        <EmptyState
          appearance="shop"
          variant="card"
          titleAs="h2"
          data-testid="shop-empty"
          icon={<img src={emptyIllustration} alt="" />}
          title="Nothing here... yet!"
          subtitle="Start exploring and save the items you love to keep them close for later."
          actions={
            <Button href={exploreHref} onClick={onExplore} variant="secondary" size="md">
              Start exploring
            </Button>
          }
        />
        <div className={styles.suggested}>{suggestions}</div>
      </div>
    )
  return (
    <>
      {updateFailed && (
        <p className={styles.note} role="alert">
          Couldn't update favorites. Please try again.
        </p>
      )}
      <ShopFavoritesGrid loading={loading}>{children}</ShopFavoritesGrid>
      <ShopLoadMore hasNextPage={hasMore} isFetching={false} onLoadMore={onLoadMore} />
      {!loading && <div className={styles.suggested}>{suggestions}</div>}
    </>
  )
}

/** A card's own action. `busy` while its write runs: the button shows its spinner and ignores presses. */
export type ShopFavoriteCardAction = { label: string; icon?: ReactNode; busy?: boolean; onClick: () => void }

/** Add to cart on a card: `full` once the cart holds all there is of it, which reads In cart and does nothing. */
export type ShopFavoriteCardCart = { label: string; fullLabel: string; full: boolean; itemName: string; onClick: () => void }

/** A press on a card's action stays on the page: it never reaches the card's link. */
const own = (run: () => void) => (event: MouseEvent) => {
  event.preventDefault()
  event.stopPropagation()
  run()
}

/**
 * A card's actions row (shown on hover or focus, always on a touch screen): its own action across the card, such as
 * Add to list, with Add to cart beside it as the cart's icon. With no action of its own, Add to cart takes the row.
 */
export function ShopFavoriteCardActions({ action, cart }: { action?: ShopFavoriteCardAction; cart?: ShopFavoriteCardCart }) {
  const cartName = cart ? `${cart.full ? cart.fullLabel : cart.label}: ${cart.itemName}` : ''
  if (action && cart)
    return (
      <span className={styles.cardActions}>
        <Button
          variant="secondary"
          size="md"
          contentLayout="center"
          startIcon={action.icon}
          loading={action.busy}
          onClick={own(action.onClick)}
        >
          {action.label}
        </Button>
        <Button
          variant="primary"
          iconOnly
          square="md"
          aria-label={cartName}
          title={cart.full ? cart.fullLabel : cart.label}
          disabled={cart.full}
          data-testid="card-cart"
          onClick={own(cart.onClick)}
        >
          <ShopCart size={20} aria-hidden />
        </Button>
      </span>
    )
  if (cart)
    return (
      <Button
        size="md"
        contentLayout="center"
        startIcon={<ShopCart size={20} />}
        aria-label={cartName}
        disabled={cart.full}
        data-testid="card-cart"
        onClick={own(cart.onClick)}
      >
        {cart.full ? cart.fullLabel : cart.label}
      </Button>
    )
  if (action)
    return (
      <Button
        variant="secondary"
        size="md"
        contentLayout="center"
        startIcon={action.icon}
        loading={action.busy}
        onClick={own(action.onClick)}
      >
        {action.label}
      </Button>
    )
  return null
}

export type ShopFavoriteListCardData = {
  id: string
  name: string
  description?: string | null
  isPrivate: boolean
  itemsCount: number
  /** The list's page. */
  href: string
  /** Up to four of its items' pictures, in its order. Decorative: the card's text names the list. */
  previews: readonly ReactNode[]
}

/** A list among the account's lists: up to four of its items above its name, privacy, count and description. */
export function ShopFavoriteListCard({
  list,
  linkComponent: LinkComponent
}: {
  list: ShopFavoriteListCardData
  linkComponent?: ShopCardLinkComponent
}) {
  const previews = list.previews.slice(0, 4)
  const Link = LinkComponent ?? 'a'
  return (
    <li className={styles.listCard} data-testid="shop-list-row">
      <div className={styles.mosaic} data-tiles={previews.length > 1 ? 4 : previews.length} aria-hidden>
        {previews.length === 0 ? (
          <GeneralEntityList size={40} className={styles.mosaicEmpty} />
        ) : previews.length === 1 ? (
          <span className={styles.tile}>{previews[0]}</span>
        ) : (
          [0, 1, 2, 3].map((i) => (
            <span key={i} className={styles.tile}>
              {previews[i]}
            </span>
          ))
        )}
      </div>
      <div className={styles.listInfo}>
        <h2 className={styles.listName}>
          <Link href={list.href} className={styles.listLink}>
            {list.name}
          </Link>
        </h2>
        <div className={styles.listMeta}>
          <Tag variant={list.isPrivate ? 'private' : 'public'}>{list.isPrivate ? 'Private' : 'Shared'}</Tag>
          <span className={styles.dot} aria-hidden>
            ·
          </span>
          <span>{plural(list.itemsCount, 'item', 'items')}</span>
        </div>
        {list.description && <p className={styles.listDesc}>{list.description}</p>}
      </div>
    </li>
  )
}

/** The My lists tab: the account's lists as cards, or why there are none to show. */
export function ShopFavoriteLists({
  onCreate,
  loading,
  error,
  rows,
  linkComponent
}: {
  onCreate: () => void
  loading: boolean
  error: ReactNode
  rows: readonly ShopFavoriteListCardData[]
  linkComponent?: ShopCardLinkComponent
}) {
  if (loading)
    return (
      <div className={styles.listGrid} aria-busy>
        <ShopSkeletonCards count={4} />
      </div>
    )
  if (error) return <>{error}</>
  if (rows.length === 0)
    return (
      <div className={styles.emptywrap}>
        <EmptyState
          appearance="shop"
          variant="card"
          titleAs="h2"
          data-testid="shop-empty"
          icon={<img src={emptyIllustration} alt="" />}
          title="No lists yet"
          subtitle="Group items into lists; keep them private or share them with a link."
          actions={
            <Button variant="secondary" size="md" startIcon={<GeneralAdd size={20} />} onClick={onCreate}>
              Create a list
            </Button>
          }
        />
      </div>
    )
  return (
    <ul className={styles.listGrid} aria-label="Lists">
      {rows.map((row) => (
        <ShopFavoriteListCard key={row.id} list={row} linkComponent={linkComponent} />
      ))}
    </ul>
  )
}

/** One list's page: the favorites page's column, its head and its items or state inside. */
export function ShopFavoriteListPage({ children }: { children: ReactNode }) {
  return (
    <section className={styles.root} data-testid="favorite-list-page">
      {children}
    </section>
  )
}

/** One list's page head: back to the lists, its name and privacy, its actions, then its description, owner and date. */
export function ShopFavoriteListHead({
  back,
  name,
  isPrivate,
  actions,
  description,
  owner,
  updated
}: {
  back?: ReactNode
  name: string
  isPrivate: boolean
  actions?: ReactNode
  description?: string | null
  owner?: ReactNode
  /** When it last changed, as read ("3 hours ago"). */
  updated?: string
}) {
  return (
    <header className={styles.listHead}>
      <div className={styles.listHeadRow}>
        <div className={styles.listHeadName}>
          {back}
          <h1 className={styles.listTitle}>{name}</h1>
          <Tag variant={isPrivate ? 'private' : 'public'} size="lg">
            {isPrivate ? 'Private' : 'Shared'}
          </Tag>
        </div>
        {actions && <div className={styles.listActions}>{actions}</div>}
      </div>
      {(description || owner || updated) && (
        <div className={styles.listSub}>
          {description && <p className={styles.listSubDesc}>{description}</p>}
          {(owner || updated) && (
            <p className={styles.listSubMeta}>
              {owner}
              {owner && updated && (
                <span className={styles.dot} aria-hidden>
                  ·
                </span>
              )}
              {updated && <span data-testid="shop-list-updated">Updated {updated}</span>}
            </p>
          )}
        </div>
      )}
    </header>
  )
}

/** A list page's whole state (empty, unavailable, failed): the Shop's empty card with its own picture. */
export function ShopFavoriteListState({
  icon,
  title,
  subtitle,
  actions,
  testId,
  titleAs = 'h2'
}: {
  icon: string
  title: string
  subtitle?: string
  actions?: ReactNode
  testId?: string
  /** `h1` when the state is the whole page (no list to head it). */
  titleAs?: 'h1' | 'h2'
}) {
  return (
    <div className={styles.emptywrap}>
      <EmptyState
        appearance="shop"
        variant="card"
        titleAs={titleAs}
        data-testid={testId}
        icon={<img src={icon} alt="" />}
        title={title}
        subtitle={subtitle}
        actions={actions}
      />
    </div>
  )
}
