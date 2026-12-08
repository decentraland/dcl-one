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
    for (let width = 203; width < 2400; width += 7) {
      const gap = spreadGap(width, 203)
      const count = Math.max(1, Math.floor((width + gap) / (203 + gap)))
      expect(count * 203 + (count - 1) * gap).toBeLessThanOrEqual(width)
    }
  })
})

describe('the grid beside the item panel', () => {
  let resized: (() => void) | undefined
  afterEach(() => {
    vi.unstubAllGlobals()
    resized = undefined
  })

  /** A scroller of `width` (12px and 13px of padding inside it) holding a grid of 203px columns. */
  function Section({ width, panelOpen }: { width: number; panelOpen: boolean }): React.JSX.Element {
    const scroller = useRef<HTMLDivElement>(null)
    const closed = useClosedWidth(scroller, panelOpen)
    return (
      <div ref={scroller} data-testid="scroller" data-width={width} style={{ paddingLeft: 12, paddingRight: 13 }}>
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
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback
        }
        observe() {}
        // a disconnected observer tells nothing more
        disconnect() {
          resized = undefined
        }
      }
    )
    // jsdom lays nothing out: the scroller's width is whatever the test says
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.width ?? 0)
    })
    const view = render(<Section width={1343} panelOpen={false} />)
    const grid = view.getByTestId('grid')
    // 1343px less its 25px of padding: six columns 20px apart, from the left edge
    expect(grid.style.columnGap).toBe('20px')
    expect(grid.style.justifyContent).toBe('start')

    // the panel opens and the scroller narrows to a width that would spread four columns 37.66px apart: the gap stays
    expect(spreadGap(950 - 25, 203)).toBe(37.66)
    view.rerender(<Section width={950} panelOpen />)
    act(() => resized?.())
    expect(grid.style.columnGap).toBe('20px')

    // closed again, it follows the scroller's width
    view.rerender(<Section width={1300} panelOpen={false} />)
    expect(grid.style.columnGap).toBe(`${spreadGap(1300 - 25, 203)}px`)
  })

  it('leaves the CSS spacing alone until the scroller has a width', () => {
    const view = render(<Section width={0} panelOpen={false} />)
    expect(view.getByTestId('grid').style.columnGap).toBe('')
  })
})
