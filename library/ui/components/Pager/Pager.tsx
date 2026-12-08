import { type MouseEvent, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { pageWindow as catalogueWindow } from '../../../web-core/pageWindow'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { NavArrow } from '../NavArrow/NavArrow'
import styles from './Pager.module.css'

const WINDOW = 5

/**
 * The pages shown: the current one stays centred past the first half, and the window clamps at both
 * ends. Exported for its tests.
 */
export function pageWindow(current: number, count: number): number[] {
  const size = Math.min(WINDOW, count)
  const half = Math.floor(WINDOW / 2)
  const start = current > half ? Math.min(current - half, count - size) : 0
  return Array.from({ length: size }, (_, index) => start + index)
}

type PagerCommonProps = {
  /** The current page, counted from zero. */
  page: number
  /** How many pages there are. Nothing renders for one page or none. */
  count: number
  onChange: (page: number) => void
  /** The landmark's accessible name. "Pages" by default. */
  label?: string
  /** The previous arrow's accessible name. "Previous page" by default. */
  previousLabel?: string
  /** The next arrow's accessible name. "Next page" by default. */
  nextLabel?: string
  className?: string
}

export type PagerProps = PagerCommonProps &
  (
    | {
        /** `backpack` has 34px page buttons and violet arrows. `shop` has 38px round pages, white-washed arrows, and an ellipsis while more pages follow the window. */
        variant?: 'backpack' | 'shop'
        /** The glyph of the previous arrow, 12px; the next arrow mirrors it. A chevron by default. */
        arrowIcon?: ReactNode
        counterLabel?: never
      }
    | {
        /** The web catalogue: Figma's `pagination`, with the shared `NavArrow`. */
        variant: 'catalogue'
        arrowIcon?: never
        /** What a screen reader hears for the phone counter. "Page 3 of 12" by default. */
        counterLabel?: (page: number, count: number) => string
      }
  )

const chevron = (
  <svg width={12} height={12} viewBox="0 0 12 12" fill="none" focusable="false" aria-hidden="true">
    <path
      d="M8 1.5L3.5 6 8 10.5"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

/** Figma's mobile pagination: at 768px and below the catalogue shows a counter between bigger arrows. */
export const CATALOGUE_PHONE = '(max-width: 768px)'

const pageOf = (page: number, count: number) => `Page ${page} of ${count}`

/**
 * The HUD wraps at the ends and shows up to five page numbers. The catalogue keeps the first and last page in a
 * seven-slot window and disables the arrows at the ends.
 */
export function Pager(props: PagerProps) {
  if (!(props.count > 1)) return null
  if (props.variant === 'catalogue') return <CataloguePager {...props} />
  const {
    page,
    count,
    onChange,
    variant = 'backpack',
    arrowIcon = chevron,
    label = 'Pages',
    previousLabel = 'Previous page',
    nextLabel = 'Next page',
    className
  } = props
  const pages = pageWindow(page, count)
  const lastVisiblePage = pages[pages.length - 1]
  const more =
    variant === 'shop' && typeof lastVisiblePage === 'number' && lastVisiblePage < count - 1
  return (
    <nav
      className={[styles.root, variant === 'shop' && styles.shop, className]
        .filter(Boolean)
        .join(' ')}
      data-variant={variant}
      aria-label={label}
    >
      <button
        type="button"
        className={styles.arrow}
        aria-label={previousLabel}
        onClick={() => onChange(page === 0 ? count - 1 : page - 1)}
      >
        <span className={styles.glyph}>{arrowIcon}</span>
      </button>
      <span className={styles.pages}>
        {pages.map((index) => (
          <button
            key={index}
            type="button"
            className={[styles.page, index === page && styles.current].filter(Boolean).join(' ')}
            aria-current={index === page ? 'page' : undefined}
            onClick={() => onChange(index)}
          >
            {index + 1}
          </button>
        ))}
        {more && (
          <span className={styles.more} aria-hidden="true">
            …
          </span>
        )}
      </span>
      <button
        type="button"
        className={`${styles.arrow} ${styles.next}`}
        aria-label={nextLabel}
        onClick={() => onChange(page >= count - 1 ? 0 : page + 1)}
      >
        <span className={styles.glyph}>{arrowIcon}</span>
      </button>
    </nav>
  )
}

/** A page outside `0..count - 1` is drawn and stepped from as the nearest end. */
function CataloguePager({
  page,
  count,
  onChange,
  label = 'Pages',
  previousLabel = 'Previous page',
  nextLabel = 'Next page',
  counterLabel = pageOf,
  className
}: Extract<PagerProps, { variant: 'catalogue' }>) {
  const phone = useMediaQuery(CATALOGUE_PHONE)
  const current = Math.min(Math.max(page, 0), count - 1)
  const viewport = phone ? 'mobile' : 'desktop'
  const previousArrow = useRef<HTMLButtonElement>(null)
  const nextArrow = useRef<HTMLButtonElement>(null)
  // The arrow that had the focus when it was pressed. A disabled button drops the focus to the document, so when the
  // step reaches its end the focus moves to the other arrow instead.
  const stepped = useRef<'previous' | 'next' | null>(null)
  const step = (direction: 'previous' | 'next') => (event: MouseEvent<HTMLButtonElement>) => {
    stepped.current = event.currentTarget === document.activeElement ? direction : null
    onChange(direction === 'previous' ? current - 1 : current + 1)
  }
  useLayoutEffect(() => {
    const direction = stepped.current
    stepped.current = null
    const pressed = direction === 'previous' ? previousArrow.current : nextArrow.current
    const focus = document.activeElement
    // Only while the focus is still on that arrow, or was dropped by it: a late page change must not pull it back.
    if (!direction || (focus !== pressed && focus !== document.body && focus !== null)) return
    if (direction === 'previous' && current === 0) nextArrow.current?.focus()
    if (direction === 'next' && current === count - 1) previousArrow.current?.focus()
  }, [current, count])
  // Narrowed to the phone layout while a page number has the focus: the numbers go, and the focus moves to an arrow
  // that stays instead of dropping to the document.
  const pages = useRef<HTMLSpanElement>(null)
  const toArrow = useRef(false)
  const [laidOutPhone, setLaidOutPhone] = useState(phone)
  if (laidOutPhone !== phone) {
    setLaidOutPhone(phone)
    if (phone && pages.current?.contains(document.activeElement)) toArrow.current = true
  }
  useLayoutEffect(() => {
    if (!toArrow.current) return
    toArrow.current = false
    const next = nextArrow.current
    ;(next && !next.disabled ? next : previousArrow.current)?.focus()
  }, [phone])
  return (
    <nav
      className={[styles.catalogue, className].filter(Boolean).join(' ')}
      data-variant="catalogue"
      aria-label={label}
    >
      <NavArrow
        direction="left"
        viewport={viewport}
        aria-label={previousLabel}
        ref={previousArrow}
        disabled={current === 0}
        onClick={step('previous')}
      />
      {phone ? (
        <span className={styles.counter}>
          <span aria-hidden="true">
            {(current + 1).toLocaleString()} / {count.toLocaleString()}
          </span>
          <span role="status" className={styles.visuallyHidden}>
            {counterLabel(current + 1, count)}
          </span>
        </span>
      ) : (
        <span ref={pages} className={styles.pages}>
          {catalogueWindow(current, count).map((index, slot) =>
            index === 'gap' ? (
              <span key={`gap-${slot}`} className={styles.gap} aria-hidden="true">
                …
              </span>
            ) : (
              <button
                key={index}
                type="button"
                className={styles.page}
                aria-current={index === current ? 'page' : undefined}
                onClick={() => {
                  stepped.current = null
                  onChange(index)
                }}
              >
                {(index + 1).toLocaleString()}
              </button>
            )
          )}
        </span>
      )}
      <NavArrow
        direction="right"
        viewport={viewport}
        aria-label={nextLabel}
        ref={nextArrow}
        disabled={current === count - 1}
        onClick={step('next')}
      />
    </nav>
  )
}
