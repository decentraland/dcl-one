// from: shop@2d3bf62:app/src/components/FilterBar/FilterBar.tsx (+ FilterBar.styles.ts),
//       app/src/components/Dropdown/Dropdown.tsx (+ Dropdown.styles.ts), app/src/components/Chevron

import type { ReactNode } from 'react'

import { t } from '../../../shop/discovery/intl'

import { Button } from '../../components/Button/Button'
import { Dropdown } from '../../components/Dropdown/Dropdown'
import { Chip } from '../../components/Chip/Chip'
import { Skeleton } from '../../components/Skeleton/Skeleton'
import { GeneralClose, GeneralFilters } from '../../foundations/icons/general'
import styles from './ShopFilterBar.module.css'

export type ShopFilterChip = { key: string; label: string; onRemove: () => void }

export function ShopFilterBar({
  sort,
  onSort,
  sortOptions,
  total,
  loading,
  query,
  onOpenFilters,
  chips,
  onClearChips,
  search,
  controls = 'dark'
}: {
  sort: string
  onSort: (key: string) => void
  sortOptions: readonly { key: string; label: string }[]
  total: number | null
  loading: boolean
  query?: string
  onOpenFilters?: () => void
  chips?: ShopFilterChip[]
  onClearChips?: () => void
  /** A page-scoped search field beside Sort By (upstream: count on the left, search then SORT BY on the right). */
  search?: ReactNode
  /**
   * `semiTransparent` draws the design's shop-results-bar: the count in text/secondary, a 240px search and Sort by
   * as the 48px semi-transparent dropdown-trigger, space/12 apart, space/16 over the grid. `dark` (the default)
   * keeps the dark Sort by.
   */
  controls?: 'dark' | 'semiTransparent'
}) {
  const selectedSort = sortOptions.find((option) => option.key === sort)?.key ?? sortOptions[0]?.key
  return (
    <div className={styles.root} data-testid="browse-toolbar" data-controls={controls}>
      <p
        className={styles.count}
        data-testid="browse-count"
        aria-busy={loading || undefined}
        aria-live="polite"
      >
        {loading ? (
          <Skeleton className={styles.shimmer} tone="overlay" data-testid="browse-count-skeleton" />
        ) : (
          <>
            {total === null
              ? t('filterBar.countUnavailable')
              : t('filterBar.count', { count: total })}
            {query ? ` ${t('filterBar.forQuery', { query })}` : ''}
          </>
        )}
      </p>
      {chips && chips.length ? (
        <div className={styles.chips} data-testid="filter-chips">
          {chips.map((c) => (
            <Chip
              key={c.key}
              variant="filter"
              clearOnly
              clearIcon={<GeneralClose size={16} aria-hidden="true" />}
              label={c.label}
              onClear={c.onRemove}
              clearLabel={t('filterBar.removeFilter', { filter: c.label })}
            />
          ))}
          {onClearChips ? (
            <button type="button" className={styles.clear} onClick={onClearChips}>
              {t('filterBar.clearAll')}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className={styles.right}>
        {search ? <div className={styles.search}>{search}</div> : null}
        <div className={styles.sort}>
          <Dropdown
            label={t('filterBar.sortBy')}
            labelHidden
            variant={controls}
            data-testid="sort-select"
            data-value={sort}
            options={sortOptions.map((option) => ({ value: option.key, label: t(option.label) }))}
            placeholder={t('filterBar.sortBy')}
            value={selectedSort ?? ''}
            onChange={onSort}
          />
        </div>
        {onOpenFilters && <ShopOpenFilters onOpenFilters={onOpenFilters} inline />}
      </div>
    </div>
  )
}

export function ShopOpenFilters({
  onOpenFilters,
  inline = false
}: {
  onOpenFilters: () => void
  inline?: boolean
}) {
  return (
    <div className={styles.mobileFilter} data-inline={inline || undefined}>
      <Button variant="outline" size="sm" leadingIcon={<GeneralFilters size={16} />} onClick={onOpenFilters} data-testid="open-filters">
        {t('filterBar.filters')}
      </Button>
    </div>
  )
}
