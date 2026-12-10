import { useState } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilterSection, FilterSwitchRow, ShopFilters, ShopFiltersSheet } from './ShopFilters'

function Section({ initialOpen = true, summary = '' }: { initialOpen?: boolean; summary?: string }) {
  const [open, setOpen] = useState(initialOpen)
  return (
    <FilterSection title="Status" open={open} onToggle={() => setOpen((o) => !o)} summary={summary} divider>
      <button type="button">On sale</button>
    </FilterSection>
  )
}

describe('ShopFilters', () => {
  it('renders an empty column without sections', () => {
    render(<ShopFilters data-testid="filters" />)
    const column = screen.getByTestId('filters')
    expect(column.childElementCount).toBe(0)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('stacks its sections and switch rows in order', () => {
    render(
      <ShopFilters>
        <Section />
        <FilterSwitchRow label="On Sale" checked={false} onChange={() => {}} />
      </ShopFilters>
    )
    const head = screen.getByRole('button', { name: 'Status' })
    const content = screen.getByRole('button', { name: 'On sale' })
    const row = screen.getByRole('switch', { name: 'On Sale' })
    expect(head.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(content.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('FilterSection', () => {
  describe('when open', () => {
    beforeEach(() => {
      render(<Section summary="On sale" />)
    })

    it('names the content it controls and marks it expanded', () => {
      const head = screen.getByRole('button', { name: 'Status' })
      expect(head).toHaveAttribute('aria-expanded', 'true')
      const content = document.getElementById(head.getAttribute('aria-controls')!)
      expect(content).not.toBeNull()
      expect(content).not.toHaveAttribute('inert')
    })

    it('hides the summary, which only stands in for closed content', () => {
      expect(screen.queryByText('On sale', { selector: 'p' })).toBeNull()
    })

    it('ends with its divider, right after the section', () => {
      expect(document.querySelector('section')?.nextElementSibling?.tagName).toBe('HR')
    })
  })

  describe('when closed', () => {
    it('makes its content inert and shows the summary', () => {
      render(<Section initialOpen={false} summary="On sale" />)
      const head = screen.getByRole('button', { name: 'Status' })
      expect(head).toHaveAttribute('aria-expanded', 'false')
      expect(document.getElementById(head.getAttribute('aria-controls')!)).toHaveAttribute('inert')
      expect(screen.getByText('On sale', { selector: 'p' })).toBeInTheDocument()
    })

    it('shows no summary while nothing is picked', () => {
      render(<Section initialOpen={false} />)
      expect(document.querySelector('p')).toBeNull()
    })

    it('keeps every section closed when all are collapsed', () => {
      render(
        <ShopFilters>
          <Section initialOpen={false} />
          <Section initialOpen={false} />
        </ShopFilters>
      )
      for (const head of screen.getAllByRole('button', { name: 'Status' })) {
        expect(head).toHaveAttribute('aria-expanded', 'false')
        expect(document.getElementById(head.getAttribute('aria-controls')!)).toHaveAttribute('inert')
      }
    })
  })

  it('toggles from the keyboard with Enter and Space', async () => {
    const user = userEvent.setup()
    render(<Section initialOpen={false} />)
    const head = screen.getByRole('button', { name: 'Status' })
    head.focus()
    await user.keyboard('{Enter}')
    expect(head).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard(' ')
    expect(head).toHaveAttribute('aria-expanded', 'false')
  })

  it("starts the title at the content's edge only when flush", () => {
    render(
      <>
        <FilterSection title="Price" open onToggle={() => {}} flush>
          <span>range</span>
        </FilterSection>
        <FilterSection title="Rarity" open onToggle={() => {}}>
          <span>chips</span>
        </FilterSection>
      </>
    )
    expect(screen.getByRole('button', { name: 'Price' }).closest('section')).toHaveAttribute('data-flush')
    expect(screen.getByRole('button', { name: 'Rarity' }).closest('section')).not.toHaveAttribute('data-flush')
  })

  it('draws no divider unless asked', () => {
    render(
      <FilterSection title="Price" open onToggle={() => {}}>
        <span>range</span>
      </FilterSection>
    )
    expect(document.querySelector('hr')).toBeNull()
  })
})

describe('FilterSwitchRow', () => {
  it('reports the next state and clears back to off', async () => {
    const user = userEvent.setup()
    function Row() {
      const [on, setOn] = useState(false)
      return <FilterSwitchRow label="Smart" upper checked={on} onChange={setOn} testId="smart" />
    }
    render(<Row />)
    const toggle = screen.getByRole('switch', { name: 'Smart' })
    await user.click(toggle)
    expect(toggle).toBeChecked()
    await user.click(toggle)
    expect(toggle).not.toBeChecked()
  })

  it('keeps the label as given in its name when shown in capitals', () => {
    render(<FilterSwitchRow label="Smart" upper checked={false} onChange={() => {}} />)
    expect(screen.getByRole('switch', { name: 'Smart' })).toBeInTheDocument()
    expect(screen.getByText('Smart', { selector: 'span[data-upper]' })).toBeInTheDocument()
  })

  it("names the switch by switchLabel when it says more than the row's text", () => {
    render(<FilterSwitchRow label="On Sale" switchLabel="Only NAMEs on sale" checked={false} onChange={() => {}} />)
    expect(screen.getByRole('switch', { name: 'Only NAMEs on sale' })).toBeInTheDocument()
    expect(screen.getByText('On Sale')).toBeInTheDocument()
  })
})

describe('ShopFiltersSheet', () => {
  const nativeShowModal = HTMLDialogElement.prototype.showModal
  const nativeClose = HTMLDialogElement.prototype.close

  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.open = true
    })
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.open = false
    })
  })

  afterEach(() => {
    cleanup()
    HTMLDialogElement.prototype.showModal = nativeShowModal
    HTMLDialogElement.prototype.close = nativeClose
  })

  it('closes from its action when no other action is given', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <ShopFiltersSheet title="Filters" closeLabel="Close filters" actionLabel="Show items" onClose={onClose}>
        <Section />
      </ShopFiltersSheet>
    )
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show items' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('runs its own action instead of closing when one is given', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onAction = vi.fn()
    render(
      <ShopFiltersSheet title="Filters" actionLabel="Apply" onAction={onAction} onClose={onClose}>
        <Section />
      </ShopFiltersSheet>
    )
    await user.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes from its close button', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <ShopFiltersSheet title="Filters" closeLabel="Close filters" actionLabel="Show items" onClose={onClose}>
        <Section />
      </ShopFiltersSheet>
    )
    await user.click(screen.getByRole('button', { name: 'Close filters' }))
    expect(onClose).toHaveBeenCalled()
  })
  // Checked by the typecheck, not at run time: each line fails to compile without its directive.
  it('should not type-check with the Modal content a filters sheet never draws', () => {
    const close = () => undefined
    // @ts-expect-error A filters sheet draws no checkbox.
    void (<ShopFiltersSheet title="Filters" actionLabel="Show items" onClose={close} checkbox={{ label: 'x', checked: false, onChange: close }}>{null}</ShopFiltersSheet>)
    // @ts-expect-error A filters sheet has no cover image.
    void (<ShopFiltersSheet title="Filters" actionLabel="Show items" onClose={close} image={<img alt="" />}>{null}</ShopFiltersSheet>)
    // @ts-expect-error A filters sheet has no description.
    void (<ShopFiltersSheet title="Filters" actionLabel="Show items" onClose={close} description="x">{null}</ShopFiltersSheet>)
    // @ts-expect-error A filters sheet is never page content.
    void (<ShopFiltersSheet title="Filters" actionLabel="Show items" onClose={close} pageContent>{null}</ShopFiltersSheet>)
  })
})
