import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopPagedGrid } from './ShopPagedGrid'

type State = { cards?: number; hasMore?: boolean; loadingMore?: boolean; failed?: boolean }

const grid = ({ cards = 2, hasMore = true, loadingMore = false, failed = false }: State = {}) => (
  <>
    <a href="/elsewhere">Elsewhere</a>
    <ShopPagedGrid
      className="grid"
      skeletons={3}
      hasMore={hasMore}
      loadingMore={loadingMore}
      onLoadMore={vi.fn()}
      failure={failed ? <button type="button">Try again</button> : null}
    >
      {Array.from({ length: cards }, (_, i) => (
        <div key={i}>
          <a href={`/card/${i + 1}`} tabIndex={-1} aria-hidden="true" />
          <a href={`/card/${i + 1}`}>Card {i + 1}</a>
        </div>
      ))}
    </ShopPagedGrid>
  </>
)

/** The next page asked for from the button, with the keyboard unless `detail` says a mouse's click. */
function askForMore(detail = 0) {
  const view = render(grid())
  const button = screen.getByRole('button', { name: 'Load more' })
  button.focus()
  fireEvent.click(button, { detail })
  // A browser takes focus away from a button that is disabled as it loads; this one doesn't.
  button.blur()
  view.rerender(grid({ loadingMore: true }))
  return view
}

describe('ShopPagedGrid', () => {
  it('should keep its cards and show what failed in place of the button', () => {
    render(grid({ failed: true }))
    expect(screen.getByRole('link', { name: 'Card 2' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    expect(document.body).toHaveFocus()
  })

  it('should take the keyboard on to the first of the new cards', () => {
    const view = askForMore()
    view.rerender(grid({ cards: 4 }))
    expect(screen.getByRole('link', { name: 'Card 3' })).toHaveFocus()
    // Once: a later page that nobody asked for here moves nothing.
    screen.getByRole('link', { name: 'Card 3' }).blur()
    view.rerender(grid({ cards: 4, loadingMore: true }))
    view.rerender(grid({ cards: 6 }))
    expect(document.body).toHaveFocus()
  })

  it('should take the keyboard on to the way to try again, and from there to the first of the new cards', () => {
    const view = askForMore()
    view.rerender(grid({ failed: true }))
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry).toHaveFocus()
    fireEvent.click(retry)
    view.rerender(grid({ loadingMore: true }))
    view.rerender(grid({ cards: 3, hasMore: false }))
    expect(screen.getByRole('link', { name: 'Card 3' })).toHaveFocus()
  })

  it('should take the keyboard back to the button when what failed goes away with no new card', () => {
    const view = askForMore()
    view.rerender(grid({ failed: true }))
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus()
    view.rerender(grid())
    expect(screen.getByRole('button', { name: 'Load more' })).toHaveFocus()
  })

  it('should take the keyboard to the last card when the next page brings none', () => {
    const view = askForMore()
    view.rerender(grid({ hasMore: false }))
    expect(screen.getByRole('link', { name: 'Card 2' })).toHaveFocus()
  })

  it('should leave focus where the account moved it meanwhile', () => {
    const view = askForMore()
    screen.getByRole('link', { name: 'Elsewhere' }).focus()
    view.rerender(grid({ failed: true }))
    expect(screen.getByRole('link', { name: 'Elsewhere' })).toHaveFocus()
  })

  it("should move nothing after a mouse's click", () => {
    const view = askForMore(1)
    view.rerender(grid({ cards: 4 }))
    expect(document.body).toHaveFocus()
  })
})
