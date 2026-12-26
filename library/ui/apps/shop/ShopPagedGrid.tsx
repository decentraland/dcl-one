// A grid of cards that loads a page at a time: the cards, and under them the button for the next ones or, when they
// didn't come, what says so. The button goes away as it loads or fails, and keyboard focus would go with it: whoever
// asked with the keyboard goes on to the way to try again, or to the first of the new cards.
import { Children, useEffect, useRef, type ReactNode } from 'react'

import { Button } from '../../components/Button/Button'
import { ShopSkeletonCards } from './ShopLoading'
import styles from './ShopPagedGrid.module.css'

/** What the keyboard can reach in a card: some lay a second link, out of its reach, over the picture. */
const REACHABLE = 'a[href]:not([tabindex="-1"]), button:not([tabindex="-1"])'

export function ShopPagedGrid({
  className,
  children,
  skeletons,
  hasMore,
  loadingMore,
  onLoadMore,
  failure
}: {
  className: string | undefined
  /** The cards, one child each. */
  children: ReactNode
  /** How many cards stand for the next ones while they load. */
  skeletons: number
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  /** What says that the next ones couldn't be read, with its own way to try again: it takes the button's place. */
  failure?: ReactNode
}) {
  const grid = useRef<HTMLDivElement>(null)
  const next = useRef<HTMLDivElement>(null)
  // How many cards there were when the keyboard asked for more; null when it didn't.
  const asked = useRef<number | null>(null)
  const failed = Boolean(failure)

  useEffect(() => {
    if (loadingMore || asked.current === null) return
    const at = document.activeElement
    const moved = at !== null && at !== document.body && !next.current?.contains(at)
    const card = (at?: Element | null) => at?.querySelector<HTMLElement>(REACHABLE)
    // With no new card (none came, or what failed went away by itself), it goes on to the button, or to the last card.
    const target =
      (failed ? null : card(grid.current?.children[asked.current])) ??
      next.current?.querySelector('button') ??
      card(grid.current?.lastElementChild)
    if (!moved) target?.focus()
    if (moved || !failed) asked.current = null
  }, [loadingMore, failed])

  return (
    <>
      <div ref={grid} className={className} data-testid="grid" aria-busy={loadingMore || undefined}>
        {children}
        {loadingMore ? <ShopSkeletonCards count={skeletons} /> : null}
      </div>
      {failed || hasMore ? (
        <div
          ref={next}
          className={failed ? styles.failure : styles.more}
          // A click of the keyboard, or of a screen reader, has no detail.
          onClickCapture={(event) => {
            asked.current = event.detail === 0 ? Children.count(children) : null
          }}
        >
          {failure || (
            <Button size="md" variant="secondary" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </Button>
          )}
        </div>
      ) : null}
    </>
  )
}
