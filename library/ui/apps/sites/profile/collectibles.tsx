import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
  type Ref
} from 'react'
import {
  Button,
  ShopCard,
  ShopCardPrice,
  ShopCardSkeleton,
  Skeleton,
  Spinner,
  Tabs,
  TabsBar,
  type ShopCardCreator,
  type ShopCardLinkProps,
  type ShopCardProps
} from '../../../index'
import {
  BackpackBody,
  BackpackEarrings,
  BackpackEyebrows,
  BackpackEyes,
  BackpackEyewear,
  BackpackFacialHair,
  BackpackFeet,
  BackpackGenderFemale,
  BackpackGenderMale,
  BackpackGenderUnisex,
  BackpackHair,
  BackpackHandwear,
  BackpackHat,
  BackpackHead,
  BackpackHelmet,
  BackpackLowerBody,
  BackpackMask,
  BackpackMouth,
  BackpackSkins,
  BackpackTiara,
  BackpackUpperBody,
  GeneralSmartItem,
  MenusMention
} from '../../../foundations/icons'
import { TextArrow } from '../../../components/TextArrow/TextArrow'

import styles from './collectibles.module.css'
import { profileCopy, useProfileCopy, type CollectiblesCopy } from './profile-copy'

export type CollectibleLinkProps = {
  to: string
  className?: string | undefined
  children?: ReactNode
}

/**
 * Under a list: one button that stays mounted (so keyboard focus survives a click) reading Load more,
 * or Try again after the next page failed, plus a live region that announces the page loading and
 * its failure. Nothing at the end of the list. Button's `loading` keeps it focusable and refuses
 * a second click while the page loads.
 */
export function LoadMore({
  noun,
  fetching,
  failed,
  onRequest
}: {
  noun: string
  fetching: boolean
  failed: boolean
  onRequest: () => void
}) {
  const { collectibles: copy, tryAgain } = useProfileCopy()
  return (
    <>
      <span role="status">
        {fetching ? (
          <span className={styles.visuallyHidden}>{copy.loadingMore(noun)}</span>
        ) : failed ? (
          copy.moreFailed(noun)
        ) : null}
      </span>
      <Button variant="secondary" size="md" loading={fetching} onClick={onRequest}>
        {failed ? tryAgain : copy.loadMore}
      </Button>
    </>
  )
}

/**
 * Where focus goes after a read, and whether the reader asked for the read under way: `retry` is
 * `reading` from a Try again until that read ends, then `done` until the next read ends.
 */
export type FocusRows = {
  expectRowsFrom: (index: number) => void
  retryAgain: () => void
  retry: 'idle' | 'reading' | 'done'
}

/**
 * Where keyboard focus goes when the control that held it unmounts: the last Load more (the list
 * ended) or the first read's Try again. A click calls `expectRowsFrom` with the index of the first
 * row it will bring. When the read ends, and only if focus has fallen to the page body, the link of
 * that row takes it; when the read brought no new row, the panel's error action (a failed read's
 * Try again or Load more) does, or else the panel (an empty list, only repeated rows). A control that stays mounted keeps the focus. `readAt` changes with
 * every read that ends (TanStack's data and error update times), so a read that ends within one
 * render still counts.
 */
export function useFocusNewRows(rows: number, readAt: number) {
  const listRef = useRef<HTMLUListElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const pending = useRef<number | null>(null)
  const [retry, setRetry] = useState<FocusRows['retry']>('idle')
  useEffect(() => {
    // A read ended: the reader's Try again is done, and an earlier one no longer describes it.
    setRetry((now) => (now === 'reading' ? 'done' : 'idle'))
  }, [readAt])
  useEffect(() => {
    const from = pending.current
    if (from === null) return
    pending.current = null
    const active = document.activeElement
    if (active && active !== document.body) return
    const row = listRef.current?.children[from]?.querySelector<HTMLElement>(FOCUSABLE)
    const action = panelRef.current?.querySelector<HTMLElement>(
      `[data-error-action] :is(${FOCUSABLE})`
    )
    ;(row ?? action ?? panelRef.current)?.focus()
  }, [rows, readAt])
  return {
    listRef,
    panelRef,
    retry,
    expectRowsFrom: (index: number) => {
      pending.current = index
    },
    retryAgain: () => {
      pending.current = 0
      setRetry('reading')
    }
  }
}

/** What a reader can tab to: not a pointer-only target. */
const FOCUSABLE = 'a:not([tabindex="-1"]), button:not([tabindex="-1"])'

export type CategoryOption<T> = { value: T; label: string; icon?: ReactNode }

/** The tabpanel the category tabs control. */
type CategoryPanel = {
  role: 'tabpanel'
  id: string
  'aria-labelledby': string
}

/**
 * The category filter as the shared pill TabsBar, and the attributes of the tabpanel it controls.
 * Choosing a tab is a button press; the arrows, Home and End move between them.
 */
export function useCategoryTabs<T extends string | null>(
  label: string,
  options: readonly CategoryOption<T>[],
  selected: T,
  onSelect: (value: T) => void
): { filters: ReactNode; panel: CategoryPanel } {
  const ids = useId()
  const tabId = (value: T) => `${ids}-${value ?? 'all'}`
  const panelId = `${ids}-panel`
  const filters = (
    <TabsBar label={label} variant="pill">
      {options.map((option) => (
        <Tabs
          key={option.value ?? 'all'}
          id={tabId(option.value)}
          variant="pill"
          selected={option.value === selected}
          aria-controls={panelId}
          onClick={() => onSelect(option.value)}
          label={
            <span className={styles.tabLabel}>
              {option.icon}
              {option.label}
            </span>
          }
        />
      ))}
    </TabsBar>
  )
  return {
    filters,
    panel: {
      role: 'tabpanel',
      id: panelId,
      'aria-labelledby': tabId(selected)
    }
  }
}

export type CollectiblesState =
  /**
   * `cards` draws that many card skeletons in the grid while loading; without it, a spinner. With skeletons the
   * line of the count is held too, unless the list will show none (`showCount: false`, as the list's own).
   */
  | {
      kind: 'loading'
      label: string
      cards?: number
      showCount?: boolean
      layout?: 'grid' | 'rows' | 'photos'
    }
  /** A read failed: say so, with the way to try again. Never shown as an empty list. */
  | { kind: 'error'; message: string; action?: ReactNode }
  /** Nothing to list: an empty message, announced by its title, or a one-line note. */
  | { kind: 'empty'; label: string; children: ReactNode }
  /** `more` keeps Load more under a note when a filter matched nothing on the pages loaded so far. */
  | { kind: 'empty-note'; message: string; more?: ReactNode }
  | {
      kind: 'list'
      /** Announced when loading ends; shown above the list unless `showCount` is false. */
      count: string
      showCount?: boolean
      /** Cards in a grid, full-width rows (NAMEs), or the photo grid. */
      layout?: 'grid' | 'rows' | 'photos'
      children: ReactNode
      /** The list element, so the page can move focus to a row it loaded. */
      listRef?: Ref<HTMLUListElement>
      /** Under the list: Load more, its progress, or why the next page failed. */
      more?: ReactNode
    }

type CollectiblesPanelProps = {
  /** Caps the creation grid at six columns and puts View all below the filters on phones. */
  creations?: boolean
  /** The category tabs; shown above every state. */
  filters?: ReactNode
  /** Beside the filters, e.g. a "View all" link. */
  aside?: ReactNode
  /** The tabpanel attributes when `filters` are category tabs. */
  panel?: CategoryPanel
  state: CollectiblesState
  /** Makes the panel focusable from script, so focus has somewhere to go when a control leaves. */
  panelRef?: Ref<HTMLDivElement>
}

/**
 * A tabpanel with nothing focusable inside is a tab stop itself, so the keyboard reaches its text;
 * otherwise the panel takes focus only from script, after a control it held went away.
 */
function panelTabIndex(
  state: CollectiblesState,
  tabpanel: boolean,
  scripted: boolean
): number | undefined {
  const empty =
    state.kind === 'loading' ||
    (state.kind === 'empty-note' && !state.more) ||
    (state.kind === 'error' && !state.action)
  if (tabpanel && empty) return 0
  return scripted ? -1 : undefined
}

/** A profile's Creations, Assets or Photos tab body: the filters, then loading, an error, an empty state or the list. */
export function CollectiblesPanel({
  creations,
  filters,
  aside,
  panel,
  state,
  panelRef
}: CollectiblesPanelProps) {
  const list = state.kind === 'list' ? state : null
  const countShown = list !== null && list.showCount !== false
  // While skeletons stand for a list that will show its count, the count's line is held for it.
  const countHeld = state.kind === 'loading' && Boolean(state.cards) && state.showCount !== false
  const more = state.kind === 'list' || state.kind === 'empty-note' ? state.more : undefined

  return (
    <div className={styles.root} data-creations={creations || undefined}>
      {filters || aside ? (
        <div className={styles.header}>
          {filters}
          {aside ? <div className={styles.aside}>{aside}</div> : null}
        </div>
      ) : null}
      <div
        {...panel}
        ref={panelRef}
        className={styles.panel}
        tabIndex={panelTabIndex(state, panel !== undefined, panelRef !== undefined)}
      >
        {/* One live region, always mounted, so a screen reader hears how loading ended. */}
        <p className={countShown || countHeld ? styles.count : styles.status} role="status">
          {state.kind === 'loading' ? (
            <>
              {countHeld ? (
                // The line the count takes once loaded, so the grid does not move when it arrives.
                <span aria-hidden="true">{'\u00a0'}</span>
              ) : state.cards ? null : (
                <Spinner variant="light" className={styles.spinner} aria-hidden="true" />
              )}
              <span className={styles.visuallyHidden}>{state.label}</span>
            </>
          ) : state.kind === 'error' ? (
            state.message
          ) : state.kind === 'empty-note' ? (
            <span className={styles.note}>{state.message}</span>
          ) : state.kind === 'list' ? (
            countShown ? (
              state.count
            ) : (
              <span className={styles.visuallyHidden}>{state.count}</span>
            )
          ) : (
            // The empty message below shows this title; the region only announces it.
            <span className={styles.visuallyHidden}>{state.label}</span>
          )}
        </p>
        {state.kind === 'error' && state.action ? (
          <div className={styles.errorAction} data-error-action="">
            {state.action}
          </div>
        ) : null}
        {state.kind === 'loading' && state.cards ? (
          <ul className={styles[state.layout ?? 'grid']} aria-hidden="true">
            {Array.from({ length: state.cards }, (_, index) => (
              <li key={index} className={styles.skeletonCell}>
                {state.layout === 'photos' ? (
                  <Skeleton className={styles.photoSkeleton} data-testid="profile-photo-skeleton" />
                ) : state.layout === 'rows' ? (
                  <Skeleton className={styles.rowSkeleton} data-testid="profile-row-skeleton" />
                ) : (
                  <ShopCardSkeleton variant="catalogue" data-testid="profile-item-skeleton" />
                )}
              </li>
            ))}
          </ul>
        ) : null}
        {state.kind === 'empty' ? <div className={styles.empty}>{state.children}</div> : null}
        {list ? (
          <ul ref={list.listRef} className={styles[list.layout ?? 'grid']}>
            {list.children}
          </ul>
        ) : null}
        {more ? <div className={styles.more}>{more}</div> : null}
      </div>
    </div>
  )
}

/** One cell of the list; wraps a ShopCard or a NameRow. */
export function CollectiblesItem({ children }: { children: ReactNode }) {
  return <li className={styles.item}>{children}</li>
}

/** The header's link to the full list elsewhere, with its chevron. */
export function ViewAllLink({
  href,
  label,
  linkComponent: Link
}: {
  href: string
  label: string
  linkComponent: ComponentType<CollectibleLinkProps>
}) {
  return <TextArrow as={Link} to={href} label={label} viewport="responsive" />
}

/** A NAME as a row: the NAME tile, the name and its `.dcl.eth` suffix, and its actions. */
export function NameRow({ name, actions }: { name: string; actions?: ReactNode }) {
  return (
    <div className={styles.name}>
      <div className={styles.nameInfo}>
        <span className={styles.nameTile} aria-hidden="true">
          <MenusMention size={24} />
        </span>
        <p className={styles.nameLabel}>
          {name}
          <span className={styles.nameSuffix}>.dcl.eth</span>
        </p>
      </div>
      {actions ? <div className={styles.nameActions}>{actions}</div> : null}
    </div>
  )
}

type IconComponent = typeof BackpackHat

/** The catalogue's wearable slots, keyed as it spells them. */
const CATEGORY_ICON: Record<string, IconComponent> = {
  body_shape: BackpackBody,
  earring: BackpackEarrings,
  eyebrows: BackpackEyebrows,
  eyes: BackpackEyes,
  eyewear: BackpackEyewear,
  facial_hair: BackpackFacialHair,
  feet: BackpackFeet,
  hair: BackpackHair,
  hands_wear: BackpackHandwear,
  hat: BackpackHat,
  helmet: BackpackHelmet,
  lower_body: BackpackLowerBody,
  mask: BackpackMask,
  mouth: BackpackMouth,
  skin: BackpackSkins,
  tiara: BackpackTiara,
  top_head: BackpackHead,
  upper_body: BackpackUpperBody
}

function categoryLabel(category: string): string {
  return category
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function Badge({ icon: Icon, label }: { icon: IconComponent; label: string }) {
  return (
    <span className={styles.badge} role="img" aria-label={label} title={label}>
      <Icon size={16} aria-hidden="true" />
    </span>
  )
}

/**
 * A wearable's slot glyph for the card's corner, named for assistive technology; none for a slot without one.
 * `copy` names it (English by default); a slot it does not list keeps its derived English name.
 */
export function categoryGlyph(
  category: string | undefined,
  copy: Pick<CollectiblesCopy, 'categories'> = profileCopy.en.collectibles
): ReactNode | undefined {
  if (!category || !Object.hasOwn(CATEGORY_ICON, category)) return undefined
  const slot = CATEGORY_ICON[category]
  return slot ? (
    <Badge icon={slot} label={copy.categories[category] ?? categoryLabel(category)} />
  ) : undefined
}

/**
 * A wearable's body shape and smart badges, each named for assistive technology (`BaseMale` and
 * `BaseFemale` together are unisex); none without either.
 */
export function collectibleBadges(
  {
    bodyShapes,
    isSmart
  }: {
    bodyShapes: readonly string[]
    isSmart: boolean
  },
  copy: Pick<CollectiblesCopy, 'unisex' | 'forMale' | 'forFemale' | 'smartWearable'> = profileCopy
    .en.collectibles
): ReactNode | undefined {
  const male = bodyShapes.some((shape) => shape.toLowerCase().includes('basemale'))
  const female = bodyShapes.some((shape) => shape.toLowerCase().includes('basefemale'))
  const body =
    male && female
      ? { icon: BackpackGenderUnisex, label: copy.unisex }
      : male
        ? { icon: BackpackGenderMale, label: copy.forMale }
        : female
          ? { icon: BackpackGenderFemale, label: copy.forFemale }
          : null
  if (!body && !isSmart) return undefined
  return (
    <>
      {body ? <Badge icon={body.icon} label={body.label} /> : null}
      {isSmart ? <Badge icon={GeneralSmartItem} label={copy.smartWearable} /> : null}
    </>
  )
}

/** The price as the Shop's card rule decided it: credits, MANA on its network, or why there is none. */
type CreationCardItem = {
  name: string
  thumbnail?: string
  rarity?: ShopCardProps['rarity']
  network: 'ethereum' | 'polygon'
  payment:
    | { kind: 'credits'; credits: string }
    | { kind: 'mana'; mana: string }
    | { kind: 'creditsUnavailable' | 'none' }
    /** Off its primary sale, with its resales unknown: no price and no claim about whether it is for sale. */
    | { kind: 'resalesUnknown' }
  traits: { category?: string; bodyShapes: readonly string[]; isSmart: boolean }
}

function creationPrice(item: CreationCardItem, copy: CollectiblesCopy) {
  const payment = item.payment
  if (payment.kind === 'resalesUnknown') return undefined
  if (payment.kind === 'credits') return <ShopCardPrice kind="credits" amount={payment.credits} />
  if (payment.kind === 'mana')
    return <ShopCardPrice kind="mana" amount={payment.mana} network={item.network} />
  // A credit-eligible sale whose quote failed says so; anything else unpriced is not for sale.
  return (
    <ShopCardPrice
      kind="none"
      label={payment.kind === 'creditsUnavailable' ? copy.creditsUnavailable : copy.notForSale}
    />
  )
}

export function ViewItemAction({
  href,
  onNavigate,
  name
}: {
  href: string
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void
  name: string
}) {
  const copy = useProfileCopy()
  return (
    <Button href={href} onClick={onNavigate} size="md" aria-label={copy.viewItem(name)}>
      {copy.view}
    </Button>
  )
}

/**
 * A catalogue item as the public ShopCard: its price by the Shop's rule and, unless `actions` is
 * off, Buy when it is for sale, or View in Shop when it is not or its resales are unknown.
 */
export function CreationCard({
  item,
  creator,
  actions = true,
  href,
  onNavigate,
  linkComponent
}: {
  item: CreationCardItem
  creator?: ShopCardCreator
  actions?: boolean | 'view'
  href: string
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void
  linkComponent: ComponentType<ShopCardLinkProps>
}) {
  const copy = useProfileCopy().collectibles
  return (
    <ShopCard
      name={item.name}
      image={item.thumbnail}
      rarity={item.rarity}
      creator={creator}
      price={creationPrice(item, copy)}
      categoryIcon={categoryGlyph(item.traits.category, copy)}
      badges={collectibleBadges(item.traits, copy)}
      href={href}
      linkComponent={linkComponent}
      variant="catalogue"
      headingLevel={3}
      actions={
        actions === 'view' ? (
          <ViewItemAction href={href} onNavigate={onNavigate} name={item.name} />
        ) : !actions ? undefined : item.payment.kind !== 'none' &&
          item.payment.kind !== 'resalesUnknown' ? (
          <Button href={href} onClick={onNavigate} size="md" aria-label={copy.buyItem(item.name)}>
            {copy.buy}
          </Button>
        ) : (
          <Button
            href={href}
            onClick={onNavigate}
            variant="secondary"
            size="md"
            aria-label={copy.viewInShopItem(item.name)}
          >
            {copy.viewInShop}
          </Button>
        )
      }
    />
  )
}
