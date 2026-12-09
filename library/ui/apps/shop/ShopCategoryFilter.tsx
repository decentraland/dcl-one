import { Fragment, useId, type ComponentType, type ReactNode } from 'react'
import { t } from '../../../shop/discovery/intl'
import { CATEGORIES, type Sub } from '../../../shop/discovery/lib/categories'
import { RARITIES, rarityColor, rarityLabel } from '../../../shop/discovery/lib/rarity'
import { MaskIcon } from '../../components/MaskIcon/MaskIcon'
import { FilterSection, ShopFilters } from '../../components/ShopFilters/ShopFilters'
import type { ShopCardLinkProps } from '../../components/ShopCard/ShopCard'
import { ShopCategoryGlyph as Icon } from './ShopCategoryGlyph'
import wearablesIcon from './assets/names/web/filter-wearables.svg'
import emotesIcon from './assets/names/web/filter-emotes.svg'
import namesIcon from './assets/names/web/filter-names-at.svg'
import landsIcon from './assets/names/web/filter-lands.svg'
import styles from './ShopCatalogueFilters.module.css'

/**
 * The design system's shop-filters categories, for the content of a ShopFilterSection: filter-wearables and
 * filter-emotes (Head and Accessories inside Wearables are filter-sections of their own), then the NAMEs and Lands
 * menu items. The browsed category pressed again drops its sub-category (`onSub(null)`) if one is picked, and
 * otherwise goes back to every category (`onCategory('all')`).
 */
export function ShopCategoryFilter({
  category,
  subCategory,
  onCategory,
  onSub,
  hideNames = false,
  collections = false,
  onCollections,
  collectionsTestId = 'filter-collections',
  lands,
  linkComponent,
  children
}: {
  category: string
  subCategory: string | null
  onCategory: (key: string) => void
  onSub: (key: string | null) => void
  hideNames?: boolean
  collections?: boolean
  onCollections?: () => void
  collectionsTestId?: string
  /** The Lands row's link. */
  lands?: { href: string }
  linkComponent?: ComponentType<ShopCardLinkProps>
  /** Rows after the categories, as ShopCategoryButton (My Items' My Creations, Lands and Bids). */
  children?: ReactNode
}) {
  // The browsed category with sub-categories is open; any other (another page's section, none) is closed.
  const expandedKey = CATEGORIES.some((top) => top.key === category && top.subs) ? category : null

  // Head and Accessories stay open with Wearables, as the design draws them: a header picks or drops its group.
  const clickSub = (sub: Sub) => onSub(subCategory === sub.key ? null : sub.key)

  const Anchor = linkComponent ?? 'a'
  const topIcon: Record<string, string> = { wearable: wearablesIcon, emote: emotesIcon }
  return (
    <div className={styles.fs_content} data-testid="category-filter">
      {CATEGORIES.filter((top) => top.key !== 'all' && !(hideNames && top.key === 'names')).map((top) => {
        const browsing = !collections && top.key === category
        if (!top.subs) {
          return (
            <button
              key={top.key}
              type="button"
              className={styles.fs_item}
              data-selected={browsing || undefined}
              aria-pressed={browsing}
              onClick={() => onCategory(browsing ? 'all' : top.key)}
            >
              {top.key === 'names' ? <MaskIcon src={namesIcon} size={20} /> : null}
              <span className={styles.fs_label}>{t(top.labelKey)}</span>
            </button>
          )
        }
        const open = expandedKey === top.key
        return (
          <FilterSectionGroup
            key={top.key}
            icon={topIcon[top.key] ? <MaskIcon src={topIcon[top.key]!} size={16} /> : null}
            label={t(top.labelKey)}
            open={open}
            selected={browsing && !subCategory}
            // The browsed category with a sub-category picked: all of it again, keeping the category.
            onClick={() => (browsing && subCategory ? onSub(null) : onCategory(browsing ? 'all' : top.key))}
          >
            {top.subs.map((sub) =>
              sub.subs ? (
                <FilterSectionGroup
                  key={sub.key}
                  icon={<Icon name={sub.icon} size={16} />}
                  label={t(sub.labelKey)}
                  open
                  selected={subCategory === sub.key}
                  onClick={() => clickSub(sub)}
                >
                  {sub.subs.map((leaf) => (
                    <button
                      key={leaf.key}
                      type="button"
                      className={styles.fs_item}
                      data-selected={subCategory === leaf.key || undefined}
                      aria-pressed={subCategory === leaf.key}
                      onClick={() => onSub(subCategory === leaf.key ? null : leaf.key)}
                    >
                      <Icon name={leaf.icon} size={20} />
                      <span className={styles.fs_label}>{t(leaf.labelKey)}</span>
                    </button>
                  ))}
                </FilterSectionGroup>
              ) : (
                <button
                  key={sub.key}
                  type="button"
                  className={styles.fs_item}
                  data-selected={subCategory === sub.key || undefined}
                  aria-pressed={subCategory === sub.key}
                  onClick={() => clickSub(sub)}
                >
                  <Icon name={sub.icon} size={20} />
                  <span className={styles.fs_label}>{t(sub.labelKey)}</span>
                </button>
              )
            )}
          </FilterSectionGroup>
        )
      })}
      {lands ? (
        <Anchor className={styles.fs_item} href={lands.href}>
          <ShopCategoryLandsIcon />
          <span className={styles.fs_label}>{t('categories.lands')}</span>
        </Anchor>
      ) : null}
      {onCollections ? (
        <button
          type="button"
          className={styles.fs_item}
          data-testid={collectionsTestId}
          data-selected={collections || undefined}
          aria-pressed={collections}
          onClick={onCollections}
        >
          <span className={styles.fs_label}>{t('categories.collections')}</span>
        </button>
      ) : null}
      {children}
    </div>
  )
}

/**
 * A category with its own rows inside the shop-filters categories (filter-wearables, filter-emotes, and Head and
 * Accessories inside Wearables): the filter-section header (a 16px icon, the body/sm-strong label and the 16px
 * chevron), then its rows space/16 in. `selected` is the design's selected header, the category being browsed.
 */
function FilterSectionGroup({
  icon,
  label,
  open,
  selected,
  onClick,
  children
}: {
  icon: ReactNode
  label: string
  open: boolean
  selected: boolean
  onClick: () => void
  children: ReactNode
}) {
  const id = useId()
  return (
    <div className={styles.fs_group}>
      <button
        type="button"
        className={styles.fs_head}
        data-selected={selected || undefined}
        aria-pressed={selected}
        aria-expanded={open}
        aria-controls={id}
        onClick={onClick}
      >
        <span className={styles.fs_title}>
          {icon}
          {label}
        </span>
        <Icon
          name="chevron-down"
          size={16}
          className={open ? [styles.category_chev, styles.category_chev__open].join(' ') : styles.category_chev}
        />
      </button>
      <div id={id} className={styles.filter_collapse} data-open={open || undefined} inert={!open || undefined}>
        <div className={styles.filter_inner}>
          <div className={styles.fs_rows}>{children}</div>
        </div>
      </div>
    </div>
  )
}

export function ShopFilterSection({
  title,
  open,
  onToggle,
  summary,
  desktopStatic,
  testId,
  variant = 'default',
  divider = false,
  children
}: {
  title: string
  open: boolean
  onToggle: () => void
  summary?: string
  testId?: string
  /** Ends the section with the filter-section's divider (Transparencies/White 20), as shop-filters draws each one. */
  divider?: boolean
  children: ReactNode
} & (
  | {
      /** `default` is the catalogue's section; `desktopStatic` keeps it open with no toggle on desktop. */
      variant?: 'default'
      desktopStatic?: boolean
    }
  | {
      /** The design system's filter-section, the shared FilterSection. */
      variant: 'filterSection'
      desktopStatic?: never
    }
)) {
  const id = useId()
  if (variant === 'filterSection') {
    return (
      <FilterSection title={title} open={open} onToggle={onToggle} summary={summary} divider={divider} testId={testId}>
        {children}
      </FilterSection>
    )
  }
  const section = (
    <section className={styles.filter_section} data-static={desktopStatic || undefined}>
      <button
        type="button"
        className={styles.filter_head}
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        data-testid={testId}
      >
        <span className={styles.filter_title}>{title}</span>
        <Icon
          name="chevron-down"
          size={24}
          className={
            open
              ? [styles.category_chev, styles.category_chev__open].join(' ')
              : styles.category_chev
          }
        />
      </button>
      {!open && summary ? <p className={styles.filter_summary}>{summary}</p> : null}
      <div
        id={id}
        inert={(!open && !desktopStatic) || undefined}
        className={styles.filter_collapse}
        data-open={open || undefined}
      >
        <div className={styles.filter_inner}>{children}</div>
      </div>
    </section>
  )
  return divider ? (
    <Fragment>
      {section}
      <hr className={styles.filter_divider} />
    </Fragment>
  ) : (
    section
  )
}

export function ShopRarityFilter({
  rarities,
  onToggle
}: {
  rarities: readonly string[]
  onToggle: (r: string) => void
}) {
  return (
    <div
      className={styles.filter_rarities}
      role="group"
      aria-label={t('assets.rarity')}
      data-testid="rarity-filter"
    >
      {RARITIES.map((r) => {
        const selected = rarities.includes(r)
        return (
          <button
            key={r}
            data-rarity={r}
            type="button"
            className={styles.filter_rarity}
            aria-pressed={selected}
            onClick={() => onToggle(r)}
            data-testid="rarity-filter-check"
          >
            <span className={styles.filter_swatch} style={{ background: rarityColor(r) }}>
              {selected ? <Icon name="check" size={16} /> : null}
            </span>
            <span>{rarityLabel(r)}</span>
          </button>
        )
      })}
    </div>
  )
}
/** The Lands row's 20px navbar/places, for another LAND row (My Items'): its pin inset in the box as the design's. */
export function ShopCategoryLandsIcon() {
  return (
    <span className={styles.fs_places} aria-hidden="true">
      <MaskIcon src={landsIcon} width="100%" height="100%" />
    </span>
  )
}
/** A filters column laid out as the design's shop-filters: its sections stacked, each closed by its divider. */
export function ShopFilterSidebar({ children, testId }: { children: ReactNode; testId?: string }) {
  return <ShopFilters data-testid={testId}>{children}</ShopFilters>
}
/** A bold/menu-item row after ShopCategoryFilter's categories: a 20px icon and its label, pressed while shown. */
export function ShopCategoryButton({
  icon,
  label,
  selected,
  onClick
}: {
  icon?: ReactNode
  label: string
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={styles.fs_item}
      data-selected={selected || undefined}
      aria-pressed={selected}
      onClick={onClick}
    >
      {icon}
      <span className={styles.fs_label}>{label}</span>
    </button>
  )
}
