// The in-world Shop's card grids: as many columns as fit the scroller's width with no item panel open, each at least the
// design's card width and stretched to fill the row (the design's explorer-shop-card at Fill), always the design's gap
// apart, whatever the screen's width. The columns keep that width while a panel is open: opening it then leaves every
// column that still fits exactly where it was, and only the last ones wrap to the next rows.

import { createContext, useContext, useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react'

/** A grid's columns: the design's card width, the least a column takes, and the gap between two. */
export type CardColumns = { min: number; gap: number }

/**
 * The width of columns at least `min` wide and `gap` apart that fill `width`: as many as fit, the spare width shared
 * between them. Rounded down to a hundredth of a pixel, so the columns end within a pixel of the row's edge and a
 * rounding error can never leave one fewer. One column narrower than `min` stays `min`.
 */
export function fillColumn(width: number, { min, gap }: CardColumns): number {
  const count = Math.max(1, Math.floor((width + gap) / (min + gap)))
  return Math.max(min, Math.floor(((width - (count - 1) * gap) / count) * 100) / 100)
}

/** The scroller's content width the last time no item panel was open beside it; null before it was measured. */
export const ClosedWidth = createContext<number | null>(null)

/**
 * `scroller`'s content width, measured while `panelOpen` is false and kept, unchanged, while it is true. The observer's
 * content box: fractional and in layout pixels (a scaled HUD's widths are rarely whole, and a width rounded up would
 * fit one column too many), reported once on observing and then on each change. None without an observer.
 */
export function useClosedWidth(scroller: RefObject<HTMLElement | null>, panelOpen: boolean): number | null {
  const [width, setWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el == null || panelOpen || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const measured = entries[entries.length - 1]?.contentRect.width ?? 0
      // No width yet (laid out hidden, or not at all): the CSS's own columns until there is one.
      setWidth(measured > 0 ? measured : null)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [scroller, panelOpen])
  return width
}

/**
 * A grid's columns: `columns.min`-or-wider columns filling the closed width, `columns.gap` apart, from the left edge; the
 * CSS's own (the same columns stretched across the row's current width) before the width is known, or with no columns.
 */
export function useCardColumns(columns: CardColumns | null): CSSProperties | undefined {
  const width = useContext(ClosedWidth)
  if (width == null || columns == null) return undefined
  return { gridTemplateColumns: `repeat(auto-fill, ${fillColumn(width, columns)}px)`, columnGap: `${columns.gap}px` }
}
