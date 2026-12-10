// @vitest-environment jsdom
import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClosedWidth, spreadGap, useCardColumns, useClosedWidth } from './cardColumns'

describe('spreadGap', () => {
  it('shares the spare width between as many columns as fit at least 12px apart, as space-between does', () => {
    // the design's rows: six 203px cards 20px apart in 1318px, four in the panel's 872px
    expect(spreadGap(1318, 203)).toBe(20)
    expect(spreadGap(872, 203)).toBe(20)
    // RESALE NAME's six 197px cards in its 1282px row
    expect(spreadGap(1282, 197)).toBe(20)
    // a row a little short of six still takes six, closer together
    expect(spreadGap(1290, 203)).toBe(14.4)
    // a wide spare shared between four, rounded down to a hundredth
    expect(spreadGap(1000, 203)).toBe(62.66)
    // one column, or none that fits: the least gap
    expect(spreadGap(300, 203)).toBe(12)
    expect(spreadGap(100, 203)).toBe(12)
  })

  it('never leaves the columns wider than the row', () => {
    for (let width = 203; width < 2400; width += 7.125) {
      const gap = spreadGap(width, 203)
      const count = Math.max(1, Math.floor((width + gap) / (203 + gap)))
      expect(count * 203 + (count - 1) * gap).toBeLessThanOrEqual(width)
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

  /** A scroller of `width` holding a grid of 203px columns. */
  function Section({ width, panelOpen }: { width: number; panelOpen: boolean }): React.JSX.Element {
    const scroller = useRef<HTMLDivElement>(null)
    const closed = useClosedWidth(scroller, panelOpen)
    return (
      <div ref={scroller} data-testid="scroller" data-width={width}>
        <ClosedWidth.Provider value={closed}>
          <Grid />
        </ClosedWidth.Provider>
      </div>
    )
  }
  function Grid(): React.JSX.Element {
    return <div data-testid="grid" style={useCardColumns(203)} />
  }

  it('keeps the gap it had with the panel closed while the panel is open, so the columns that stay keep their places', () => {
    stubObserver()
    const view = render(<Section width={1343} panelOpen={false} />)
    const grid = view.getByTestId('grid')
    // a 1318px content box: six columns 20px apart, from the left edge
    expect(grid.style.columnGap).toBe('20px')
    expect(grid.style.justifyContent).toBe('start')

    // the panel opens and the scroller narrows to a width that would spread four columns 37.66px apart: the gap stays
    expect(spreadGap(950 - 25, 203)).toBe(37.66)
    view.rerender(<Section width={950} panelOpen />)
    act(() => report?.())
    expect(grid.style.columnGap).toBe('20px')

    // closed again, it follows the scroller's width
    view.rerender(<Section width={1300} panelOpen={false} />)
    expect(grid.style.columnGap).toBe(`${spreadGap(1300 - 25, 203)}px`)
  })

  it('spaces a fractional row by its fractional width, so every column the CSS fits still fits', () => {
    stubObserver()
    // a 1100.625px content box, which a scaled HUD gives: five 203px columns fit 12px apart, and one rounded up to
    // 1101px would spread them 21.5px apart, too wide by 0.375px, leaving four
    const view = render(<Section width={1125.625} panelOpen={false} />)
    const gap = parseFloat(view.getByTestId('grid').style.columnGap)
    expect(gap).toBe(21.4)
    expect(5 * 203 + 4 * gap).toBeLessThanOrEqual(1100.625)
  })

  it('leaves the CSS spacing alone until the scroller has a width, or without an observer', () => {
    stubObserver()
    const view = render(<Section width={0} panelOpen={false} />)
    expect(view.getByTestId('grid').style.columnGap).toBe('')
    vi.stubGlobal('ResizeObserver', undefined)
    const bare = render(<Section width={1343} panelOpen={false} />)
    expect(bare.getAllByTestId('grid')[1]!.style.columnGap).toBe('')
  })
})
