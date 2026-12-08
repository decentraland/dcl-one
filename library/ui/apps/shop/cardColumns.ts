// The in-world Shop's card grids space their fixed-width columns as `justify-content: space-between` would across the
// scroller's width with no item panel open, and keep that spacing while one is: opening the panel then leaves every
// column that still fits exactly where it was, and only the last ones wrap to the next rows.

import { createContext, useContext, useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react'

/** The design's least room between two columns. */
export const MIN_COLUMN_GAP = 12

/**
 * The gap `space-between` leaves between `column`-wide columns across `width`: as many columns as fit at least
 * MIN_COLUMN_GAP apart, the spare width shared between them. Rounded down to a hundredth of a pixel, so the columns
 * end within a pixel of the row's edge and a rounding error can never leave one fewer.
 */
export function spreadGap(width: number, column: number): number {
  const count = Math.max(1, Math.floor((width + MIN_COLUMN_GAP) / (column + MIN_COLUMN_GAP)))
  if (count === 1) return MIN_COLUMN_GAP
  return Math.max(MIN_COLUMN_GAP, Math.floor(((width - count * column) / (count - 1)) * 100) / 100)
}

/** The scroller's content width the last time no item panel was open beside it; null before it was measured. */
export const ClosedWidth = createContext<number | null>(null)

/**
 * `scroller`'s content width, measured while `panelOpen` is false and kept, unchanged, while it is true. The observer's
 * content box: fractional and in layout pixels (a scaled HUD's widths are rarely whole, and a width rounded up would
 * spread one column too few), reported once on observing and then on each change. None without an observer.
 */
export function useClosedWidth(scroller: RefObject<HTMLElement | null>, panelOpen: boolean): number | null {
  const [width, setWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el == null || panelOpen || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const measured = entries[entries.length - 1]?.contentRect.width ?? 0
      // No width yet (laid out hidden, or not at all): the CSS's own spacing until there is one.
      setWidth(measured > 0 ? measured : null)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [scroller, panelOpen])
  return width
}

/** A grid's spacing for `column`-wide columns: the closed width's gap from its left edge, or the CSS's own before it is known. */
export function useCardColumns(column: number): CSSProperties | undefined {
  const width = useContext(ClosedWidth)
  return width == null ? undefined : { columnGap: `${spreadGap(width, column)}px`, justifyContent: 'start' }
}
