// The search box's suggestions (DS searchbar-white, product=explorer, state=results-shop): a light panel under the field
// with the first items and the first collections that match, each row a thumbnail on its rarity's Light colour, the name
// with the typed words in bold (the host marks them) and "By {creator}", then "See all N results". While nothing has
// answered yet it says so, and with no match it says that (state=not-found). Rows left from an earlier text (`stale`)
// stay in place, disabled, until the current text's answer replaces them. Rows are buttons: the host sends ArrowDown
// from the field to the first one (`focusFirst`), the arrows move between them, ArrowUp off the first goes back to the
// field (`onLeave`) and Escape closes the panel (`onClose`).

import { forwardRef, useImperativeHandle, useRef, type ReactNode } from 'react'
import styles from './ShopSearchSuggestions.module.css'

export interface ShopSuggestion {
  id: string
  /** The name, the typed words in bold. */
  label: ReactNode
  /** The name as text (its tooltip, for a name cut short). */
  title: string
  /** "By {creator}". */
  sub?: string
  thumbnail?: string | null
  /** Its rarity, for the thumbnail's colour (base without one). */
  rarity?: string
  onPick: () => void
}

export interface ShopSearchSuggestionsHandle {
  /** Moves the focus to the first row, if there is one; whether it did. */
  focusFirst: () => boolean
}

export const ShopSearchSuggestions = forwardRef<
  ShopSearchSuggestionsHandle,
  {
    query: string
    items: readonly ShopSuggestion[]
    collections: readonly ShopSuggestion[]
    /** How many results See all leads to; null when that isn't known yet (See all then has no number). */
    total: number | null
    loading: boolean
    /** The rows answer an earlier text: shown disabled. */
    stale: boolean
    failed: boolean
    onSeeAll: () => void
    onRetry: () => void
    /** ArrowUp off the first row: the focus goes back to the field. */
    onLeave: () => void
    /** Escape: the panel closes (the focus back to the field). */
    onClose: () => void
    className?: string
  }
>(function ShopSearchSuggestions({ query, items, collections, total, loading, stale, failed, onSeeAll, onRetry, onLeave, onClose, className }, ref) {
  const panel = useRef<HTMLDivElement>(null)
  const rows = (): HTMLButtonElement[] => [...(panel.current?.querySelectorAll<HTMLButtonElement>('button[data-row]:not(:disabled)') ?? [])]
  useImperativeHandle(ref, () => ({
    focusFirst: () => {
      const first = rows()[0]
      first?.focus()
      return first != null
    }
  }))
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') return onClose()
    const all = rows()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next = at + (e.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) onLeave()
    else all[Math.min(next, all.length - 1)]?.focus()
  }
  const empty = items.length === 0 && collections.length === 0
  return (
    <div ref={panel} className={`${styles.panel} ${className ?? ''}`.trim()} role="region" aria-label="Search suggestions" onKeyDown={onKeyDown}>
      {empty ? (
        failed ? (
          <p className={styles.note}>
            Couldn’t load suggestions.{' '}
            <button type="button" className={styles.retry} onClick={onRetry}>
              Retry
            </button>
          </p>
        ) : loading || stale ? (
          <p className={styles.note} role="status">
            Searching…
          </p>
        ) : (
          <p className={styles.note} role="status">
            No results for ‘{query}’
          </p>
        )
      ) : (
        <>
          <Section title="Items" rows={items} stale={stale} />
          <Section title="Collections" rows={collections} stale={stale} />
          {total !== 0 && (
            <button type="button" data-row className={styles.seeAll} disabled={stale} onClick={onSeeAll}>
              {total == null ? 'See all results' : `See all ${total.toLocaleString('en-US')} ${total === 1 ? 'result' : 'results'}`}
            </button>
          )}
        </>
      )}
    </div>
  )
})

function Section({ title, rows, stale }: { title: string; rows: readonly ShopSuggestion[]; stale: boolean }): React.JSX.Element | null {
  if (rows.length === 0) return null
  return (
    <section className={styles.section} aria-label={title}>
      <h3 className={styles.header}>{title}</h3>
      {rows.map((row) => (
        // Named in words, not from its parts: the bold match would split the name where it is read out.
        <button key={row.id} type="button" data-row className={styles.row} title={row.title} aria-label={row.sub != null ? `${row.title}, ${row.sub}` : row.title} disabled={stale} onClick={row.onPick}>
          <span className={styles.thumb} data-rarity={row.rarity ?? 'base'} aria-hidden="true">
            {row.thumbnail != null && <img src={row.thumbnail} alt="" loading="lazy" />}
          </span>
          <span className={styles.text}>
            <span className={styles.name}>{row.label}</span>
            {row.sub != null && <span className={styles.sub}>{row.sub}</span>}
          </span>
        </button>
      ))}
    </section>
  )
}
