// @vitest-environment jsdom
import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClosedWidth, fillColumn, useCardColumns, useClosedWidth, type CardColumns } from './cardColumns'

/** The catalogue's columns: at least 187px, 32px apart. */
const CARDS: CardColumns = { min: 187, gap: 32 }

describe('fillColumn', () => {
  it('fills the row with as many columns as fit at least the card width apart by the gap, the spare width shared', () => {
    // the design's 1283px row: six columns, a hair over 187px
    expect(fillColumn(1283, CARDS)).toBe(187.16)
    // a wider row takes a seventh column as soon as it fits, each stretched
    expect(fillColumn(1650, CARDS)).toBe(208.28)
    // a row a little short of six takes five, wider
    expect(fillColumn(1270, CARDS)).toBe(228.4)
    // RESALE NAME's six 197px cards in its 1282px row, 20px apart
    expect(fillColumn(1282, { min: 197, gap: 20 })).toBe(197)
    // one column narrower than a card stays a card wide
    expect(fillColumn(100, CARDS)).toBe(187)
  })

  it('never leaves the columns wider than the row, nor room for one more card', () => {
    for (let width = 187; width < 2400; width += 7.125) {
      const column = fillColumn(width, CARDS)
      const count = Math.max(1, Math.floor((width + 32) / (column + 32)))
      expect(column).toBeGreaterThanOrEqual(187)
      expect(count * column + (count - 1) * 32).toBeLessThanOrEqual(width)
      // as many as fit at the card width: one more would not
      expect((count + 1) * 187 + count * 32).toBeGreaterThan(width)
    }
  })
})

describe('the grid beside the item panel', () => {
  // The observer of the scroller now observed, which reports its content box (its width less 25px of padding).
  let report: (() => void) | undefined
  afterEach(() => {
    vi.unstubAllGlobals()
    report = undefined
  })
  const stubObserver = (): void =>
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: (entries: { contentRect: { width: number } }[]) => void) {}
        observe(el: HTMLElement) {
          report = () => this.callback([{ contentRect: { width: Number(el.dataset.width ?? 0) - 25 } }])
          // an observer reports the size once on observing
          report()
        }
        // a disconnected observer tells nothing more
        disconnect() {
          report = undefined
        }
      }
    )

  /** A scroller of `width` holding a grid of the catalogue's columns (or `columns`). */
  function Section({ width, panelOpen, columns = CARDS }: { width: number; panelOpen: boolean; columns?: CardColumns | null }): React.JSX.Element {
    const scroller = useRef<HTMLDivElement>(null)
    const closed = useClosedWidth(scroller, panelOpen)
    return (
      <div ref={scroller} data-testid="scroller" data-width={width}>
        <ClosedWidth.Provider value={closed}>
          <Grid columns={columns} />
        </ClosedWidth.Provider>
      </div>
    )
  }
  function Grid({ columns }: { columns: CardColumns | null }): React.JSX.Element {
    return <div data-testid="grid" style={useCardColumns(columns)} />
  }

  it('keeps the gap at every width, and the columns it had with the panel closed while the panel is open', () => {
    stubObserver()
    const view = render(<Section width={1343} panelOpen={false} />)
    const grid = view.getByTestId('grid')
    // a 1318px content box: six 193px columns, 32px apart
    expect(grid.style.gridTemplateColumns).toBe('repeat(auto-fill, 193px)')
    expect(grid.style.columnGap).toBe('32px')

    // the panel opens and the scroller narrows: the columns and the gap stay, so fewer fit where they were
    view.rerender(<Section width={950} panelOpen />)
    act(() => report?.())
    expect(grid.style.gridTemplateColumns).toBe('repeat(auto-fill, 193px)')
    expect(grid.style.columnGap).toBe('32px')

    // closed again on a narrower screen: five wider columns, the same gap
    view.rerender(<Section width={1300} panelOpen={false} />)
    expect(grid.style.gridTemplateColumns).toBe('repeat(auto-fill, 229.4px)')
    expect(grid.style.columnGap).toBe('32px')
  })

  it('sizes a fractional row by its fractional width, so every column it counts still fits', () => {
    stubObserver()
    // a 1100.625px content box, which a scaled HUD gives: five columns 32px apart, each 194.52px; one rounded up to
    // 1101px would make them 194.6px, too wide by 0.375px, leaving four
    const view = render(<Section width={1125.625} panelOpen={false} />)
    const column = parseFloat(view.getByTestId('grid').style.gridTemplateColumns.replace('repeat(auto-fill, ', ''))
    expect(column).toBe(194.52)
    expect(5 * column + 4 * 32).toBeLessThanOrEqual(1100.625)
  })

  it("leaves the CSS's columns alone until the scroller has a width, without an observer, or for a grid with none", () => {
    stubObserver()
    const view = render(<Section width={0} panelOpen={false} />)
    expect(view.getByTestId('grid').style.gridTemplateColumns).toBe('')
    const lands = render(<Section width={1343} panelOpen={false} columns={null} />)
    expect(lands.getAllByTestId('grid')[1]!.style.gridTemplateColumns).toBe('')
    vi.stubGlobal('ResizeObserver', undefined)
    const bare = render(<Section width={1343} panelOpen={false} />)
    expect(bare.getAllByTestId('grid')[2]!.style.gridTemplateColumns).toBe('')
  })
})
