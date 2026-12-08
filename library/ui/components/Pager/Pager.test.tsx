import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import postcss, { type AtRule, type Rule } from 'postcss'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Pager, pageWindow } from './Pager'

const sheet = postcss.parse(readFileSync(join(__dirname, 'Pager.module.css'), 'utf8'))
const foundations = (file: string) => readFileSync(join(__dirname, '../../foundations', file), 'utf8')

/** Classes, attributes and pseudo-classes count alike; `:not()` counts its argument only. No ids or types here. */
const specificity = (selector: string) =>
  (selector.match(/\.[\w-]+|\[|:(?!not\()[\w-]+/g) ?? []).length

/**
 * The value of `property` the sheet gives `element` outside any media query, by specificity and then source order,
 * with `:focus-visible` read as `:focus` (jsdom has no keyboard modality). The test environment keeps the class names
 * unscoped, so the sheet's selectors match the rendered elements.
 */
function cascaded(element: Element, property: string): string | undefined {
  let winner: { weight: number; value: string } | undefined
  sheet.walkRules((rule: Rule) => {
    if (rule.parent?.type === 'atrule' && (rule.parent as AtRule).name === 'media') return
    let value: string | undefined
    rule.each((node) => {
      if (node.type === 'decl' && node.prop === property) value = node.value
    })
    if (value === undefined) return
    for (const selector of rule.selectors) {
      if (!element.matches(selector.replaceAll(':focus-visible', ':focus'))) continue
      const weight = specificity(selector)
      // Walked in source order, so a later rule of equal weight wins.
      if (!winner || weight >= winner.weight) winner = { weight, value }
    }
  })
  return winner?.value
}

describe('pageWindow', () => {
  it('shows every page when there are five or fewer', () => {
    expect(pageWindow(0, 1)).toEqual([0])
    expect(pageWindow(0, 3)).toEqual([0, 1, 2])
    expect(pageWindow(3, 4)).toEqual([0, 1, 2, 3])
    expect(pageWindow(2, 5)).toEqual([0, 1, 2, 3, 4])
  })

  it('starts at the first page until the current one passes the middle', () => {
    expect(pageWindow(0, 20)).toEqual([0, 1, 2, 3, 4])
    expect(pageWindow(1, 20)).toEqual([0, 1, 2, 3, 4])
    expect(pageWindow(2, 20)).toEqual([0, 1, 2, 3, 4])
  })

  it('centres the current page', () => {
    expect(pageWindow(3, 20)).toEqual([1, 2, 3, 4, 5])
    expect(pageWindow(9, 20)).toEqual([7, 8, 9, 10, 11])
  })

  it('clamps at the last pages', () => {
    expect(pageWindow(18, 20)).toEqual([15, 16, 17, 18, 19])
    expect(pageWindow(19, 20)).toEqual([15, 16, 17, 18, 19])
  })

  it('stays inside the pages for a current page outside them', () => {
    expect(pageWindow(-1, 9)).toEqual([0, 1, 2, 3, 4])
    expect(pageWindow(12, 9)).toEqual([4, 5, 6, 7, 8])
  })
})

describe('Pager', () => {
  describe('when there is nothing to page through', () => {
    it.each([0, 1])('renders nothing for %s pages', (count) => {
      const { container } = render(<Pager page={0} count={count} onChange={() => {}} />)
      expect(container).toBeEmptyDOMElement()
    })
  })

  describe('when there are several pages', () => {
    it('is a navigation with the pages numbered from one and the current one marked', () => {
      render(<Pager page={2} count={9} onChange={() => {}} className="mine" />)
      const nav = screen.getByRole('navigation', { name: 'Pages' })
      expect(nav).toHaveClass('mine')
      expect(nav).toHaveAttribute('data-variant', 'backpack')
      expect(screen.getByRole('button', { name: '3' })).toHaveAttribute('aria-current', 'page')
      expect(screen.getByRole('button', { name: '1' })).not.toHaveAttribute('aria-current')
      expect(screen.queryByText('…')).toBeNull()
    })

    it('goes to the page that is clicked', () => {
      const onChange = vi.fn()
      render(<Pager page={2} count={9} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: '5' }))
      expect(onChange).toHaveBeenCalledWith(4)
    })

    it('steps back and forward with the arrows', () => {
      const onChange = vi.fn()
      render(<Pager page={2} count={9} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
      expect(onChange).toHaveBeenNthCalledWith(1, 1)
      expect(onChange).toHaveBeenNthCalledWith(2, 3)
    })

    it('wraps from the first page to the last and back', () => {
      const onChange = vi.fn()
      const { rerender } = render(<Pager page={0} count={9} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
      rerender(<Pager page={8} count={9} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
      expect(onChange).toHaveBeenNthCalledWith(1, 8)
      expect(onChange).toHaveBeenNthCalledWith(2, 0)
    })

    it('draws a chevron in both arrows by default', () => {
      render(<Pager page={0} count={3} onChange={() => {}} />)
      expect(
        screen.getByRole('button', { name: 'Previous page' }).querySelector('svg')
      ).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Next page' }).querySelector('svg')).not.toBeNull()
    })

    it('marks no page current when the current page is outside the pages', () => {
      render(<Pager page={12} count={9} onChange={() => {}} />)
      expect(screen.getByRole('button', { name: '9' })).not.toHaveAttribute('aria-current')
      expect(
        screen.getAllByRole('button').filter((b) => b.hasAttribute('aria-current'))
      ).toHaveLength(0)
    })

    it('names the landmark and the arrows as the caller says', () => {
      render(
        <Pager
          page={0}
          count={3}
          onChange={() => {}}
          label="Catalog pages"
          previousLabel="Previous catalog page"
          nextLabel="Next catalog page"
        />
      )
      expect(screen.getByRole('navigation', { name: 'Catalog pages' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Previous catalog page' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Next catalog page' })).toBeInTheDocument()
    })

    it("draws the caller's glyph in both arrows", () => {
      render(<Pager page={0} count={3} onChange={() => {}} arrowIcon={<i data-testid="glyph" />} />)
      expect(screen.getAllByTestId('glyph')).toHaveLength(2)
    })
  })

  describe('when it is the shop variant', () => {
    it('shows the ellipsis glyph, not three periods, while pages follow the window', () => {
      render(<Pager variant="shop" page={0} count={9} onChange={() => {}} />)
      expect(screen.getByRole('navigation')).toHaveAttribute('data-variant', 'shop')
      const ellipsis = screen.getByText('…')
      expect(ellipsis).toHaveAttribute('aria-hidden', 'true')
      expect(ellipsis.textContent).toBe('\u2026')
    })

    it('shows none once the window reaches the last page', () => {
      render(<Pager variant="shop" page={8} count={9} onChange={() => {}} />)
      expect(screen.queryByText('…')).toBeNull()
    })

    it('rounds the current page by the 8px radius token, and the other pages fully', () => {
      expect(foundations('spacing/spacing.css')).toMatch(/--dcl-radius-sm: 8px;/)
      render(<Pager variant="shop" page={0} count={9} onChange={() => {}} />)
      expect(cascaded(screen.getByRole('button', { name: '1' }), 'border-radius')).toBe(
        'var(--dcl-radius-sm)'
      )
      expect(cascaded(screen.getByRole('button', { name: '2' }), 'border-radius')).toBe(
        'var(--dcl-radius-full)'
      )
    })
  })

  describe.each(['backpack', 'shop'] as const)('when the %s variant has the keyboard focus', (variant) => {
    it.each(['Previous page', 'Next page', '2', '1'])(
      'outlines %s in snow instead of the browser default',
      (name) => {
        expect(foundations('colors/colors.css')).toMatch(/--dcl-neutrals-snow: #fcfcfc;/)
        render(<Pager variant={variant} page={0} count={9} onChange={() => {}} />)
        const control = screen.getByRole('button', { name })
        control.focus()
        expect(control).toHaveFocus()
        expect(cascaded(control, 'outline')).toBe('2px solid var(--dcl-neutrals-snow)')
        expect(cascaded(control, 'outline-offset')).toBe('2px')
      }
    )

    it('draws no outline without the focus', () => {
      render(<Pager variant={variant} page={0} count={9} onChange={() => {}} />)
      expect(cascaded(screen.getByRole('button', { name: '2' }), 'outline')).toBeUndefined()
    })
  })
})

describe('the web catalogue pager', () => {
  const nativeMatchMedia = window.matchMedia
  // A viewport of `width` CSS pixels: answers the width queries the way a browser does.
  const atWidth = (width: number) => {
    window.matchMedia = ((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query)
      const min = /min-width:\s*(\d+)px/.exec(query)
      const matches = max ? width <= Number(max[1]) : min ? width >= Number(min[1]) : false
      return { matches, media: query, addEventListener() {}, removeEventListener() {} }
    }) as unknown as typeof window.matchMedia
  }
  afterEach(() => {
    window.matchMedia = nativeMatchMedia
  })

  it.each([0, 1])('renders nothing for %s pages', (count) => {
    const { container } = render(
      <Pager variant="catalogue" page={0} count={count} onChange={() => {}} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the first five pages, an ellipsis and the last page on the first page', () => {
    render(<Pager variant="catalogue" page={0} count={12} onChange={() => {}} />)
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(
      within(nav)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent)
    ).toEqual(['Previous page', '1', '2', '3', '4', '5', '12', 'Next page'])
    expect(within(nav).getByText('…')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('button', { name: '1' })).toHaveAttribute('aria-current', 'page')
  })

  it('keeps the arrow at the first page disabled: not focusable and not clickable', () => {
    const onChange = vi.fn()
    render(<Pager variant="catalogue" page={0} count={12} onChange={onChange} />)
    const previous = screen.getByRole('button', { name: 'Previous page' })
    expect(previous).toBeDisabled()
    previous.focus()
    expect(previous).not.toHaveFocus()
    fireEvent.click(previous)
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it('keeps the arrow at the last page disabled: not focusable and not clickable', () => {
    const onChange = vi.fn()
    render(<Pager variant="catalogue" page={11} count={12} onChange={onChange} />)
    const next = screen.getByRole('button', { name: 'Next page' })
    expect(next).toBeDisabled()
    next.focus()
    expect(next).not.toHaveFocus()
    fireEvent.click(next)
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(onChange).toHaveBeenCalledWith(10)
  })

  it('goes to the page that is clicked, the first and last included', () => {
    const onChange = vi.fn()
    render(<Pager variant="catalogue" page={5} count={40} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: '40' }))
    fireEvent.click(screen.getByRole('button', { name: '1' }))
    expect(onChange.mock.calls).toEqual([[39], [0]])
  })

  it.each([
    [50, '12', 'Next page', 'Previous page', 10],
    [-3, '1', 'Previous page', 'Next page', 1]
  ])(
    'draws page %s of 12 as the nearest end and steps from it',
    (page, current, disabled, enabled, target) => {
      const onChange = vi.fn()
      render(<Pager variant="catalogue" page={page} count={12} onChange={onChange} />)
      expect(screen.getByRole('button', { name: current })).toHaveAttribute('aria-current', 'page')
      expect(screen.getByRole('button', { name: disabled })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: enabled }))
      expect(onChange).toHaveBeenCalledWith(target)
    }
  )

  it.each([767, 768])('shows a counter between mobile arrows at %spx', (width) => {
    atWidth(width)
    const onChange = vi.fn()
    render(<Pager variant="catalogue" page={2} count={12} onChange={onChange} />)
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(within(nav).getAllByRole('button')).toHaveLength(2)
    expect(within(nav).getByText('3 / 12')).toHaveAttribute('aria-hidden', 'true')
    expect(within(nav).getByText('Page 3 of 12')).not.toHaveAttribute('aria-hidden')
    const previous = screen.getByRole('button', { name: 'Previous page' })
    expect(previous).toHaveAttribute('data-viewport', 'mobile')
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveAttribute(
      'data-viewport',
      'mobile'
    )
    fireEvent.click(previous)
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it('shows the page numbers and desktop arrows at 769px', () => {
    atWidth(769)
    render(<Pager variant="catalogue" page={2} count={12} onChange={() => {}} />)
    expect(screen.queryByText('Page 3 of 12')).toBeNull()
    expect(screen.getByRole('button', { name: '3' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveAttribute(
      'data-viewport',
      'desktop'
    )
  })

  it("reads the counter with the caller's label and disables the arrow at the boundary", () => {
    atWidth(390)
    render(
      <Pager
        variant="catalogue"
        page={11}
        count={12}
        onChange={() => {}}
        counterLabel={(page, count) => `Página ${page} de ${count}`}
      />
    )
    expect(screen.getByText('Página 12 de 12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  })

  it('announces the counter from one status region that stays mounted as the page changes', () => {
    atWidth(390)
    const { rerender } = render(<Pager variant="catalogue" page={2} count={12} onChange={() => {}} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Page 3 of 12')
    rerender(<Pager variant="catalogue" page={3} count={12} onChange={() => {}} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('Page 4 of 12')
  })

  function Stateful({ start }: { start: number }) {
    const [page, setPage] = useState(start)
    return <Pager variant="catalogue" page={page} count={12} onChange={setPage} />
  }

  it.each([
    ['Next page', 10, 'Previous page'],
    ['Previous page', 1, 'Next page']
  ])(
    'moves the focus from %s to the other arrow when a step disables it',
    (pressed, start, other) => {
      render(<Stateful start={start} />)
      const arrow = screen.getByRole('button', { name: pressed })
      arrow.focus()
      fireEvent.click(arrow)
      expect(arrow).toBeDisabled()
      expect(screen.getByRole('button', { name: other })).toHaveFocus()
    }
  )

  it('leaves the focus alone when a step does not reach the end, or the arrow was clicked without the focus', () => {
    const { unmount } = render(<Stateful start={5} />)
    const next = screen.getByRole('button', { name: 'Next page' })
    next.focus()
    fireEvent.click(next)
    expect(next).toHaveFocus()
    unmount()
    render(<Stateful start={10} />)
    const last = screen.getByRole('button', { name: '12' })
    last.focus()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(last).toHaveFocus()
  })

  it('keeps the focus where the user moved it when the page arrives after they left the arrow', () => {
    const onChange = vi.fn()
    const { rerender } = render(<Pager variant="catalogue" page={10} count={12} onChange={onChange} />)
    const next = screen.getByRole('button', { name: 'Next page' })
    next.focus()
    fireEvent.click(next)
    const elsewhere = screen.getByRole('button', { name: '1' })
    elsewhere.focus()
    rerender(<Pager variant="catalogue" page={11} count={12} onChange={onChange} />)
    expect(elsewhere).toHaveFocus()
  })

  it.each([
    [2, 'Next page'],
    [11, 'Previous page']
  ])(
    'moves the focus from a page number to an arrow that stays when the viewport narrows to the phone layout, on page %s',
    (page, arrow) => {
      let width = 1000
      const listeners = new Set<() => void>()
      window.matchMedia = ((query: string) => ({
        get matches() {
          const max = /max-width:\s*(\d+)px/.exec(query)
          return max ? width <= Number(max[1]) : false
        },
        media: query,
        addEventListener: (_: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => listeners.delete(listener)
      })) as unknown as typeof window.matchMedia
      render(<Pager variant="catalogue" page={page} count={12} onChange={() => {}} />)
      act(() => screen.getByRole('button', { name: '1' }).focus())
      width = 390
      act(() => listeners.forEach((listener) => listener()))
      expect(screen.queryByRole('button', { name: '1' })).toBeNull()
      expect(screen.getByRole('button', { name: arrow })).toHaveFocus()
    }
  )

  it('leaves the focus alone when the viewport narrows while it is outside the page numbers', () => {
    let width = 1000
    const listeners = new Set<() => void>()
    window.matchMedia = ((query: string) => ({
      get matches() {
        const max = /max-width:\s*(\d+)px/.exec(query)
        return max ? width <= Number(max[1]) : false
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener)
    })) as unknown as typeof window.matchMedia
    render(
      <>
        <button type="button">Elsewhere</button>
        <Pager variant="catalogue" page={2} count={12} onChange={() => {}} />
      </>
    )
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    act(() => elsewhere.focus())
    width = 390
    act(() => listeners.forEach((listener) => listener()))
    expect(elsewhere).toHaveFocus()
  })
})
