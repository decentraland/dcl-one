// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UpcomingEventCardProps } from '../events/types'
import {
  CommunityEventsList,
  CommunityMembersList,
  type CommunityEventsListProps,
  type CommunityListMore
} from './CommunityLists'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const more: CommunityListMore = {
  state: 'none',
  manual: false,
  sentinelRef: null,
  onLoadMore: () => {}
}

const card = (over: Partial<UpcomingEventCardProps> = {}): UpcomingEventCardProps => ({
  id: 'ev-1',
  title: 'Takeover Tuesday',
  image: null,
  href: '/events?id=ev-1',
  time: { label: 'Tomorrow, 6:00 PM' },
  ...over
})

describe('CommunityEventsList', () => {
  let onRetry: ReturnType<typeof vi.fn>

  const show = (props: Partial<CommunityEventsListProps>) => {
    onRetry = vi.fn()
    render(
      <CommunityEventsList status="ready" cards={[]} onRetry={onRetry} more={more} {...props} />
    )
  }

  describe('when the first page is loading', () => {
    beforeEach(() => {
      show({ status: 'pending' })
    })

    it('should mark the section busy and show a loader', () => {
      expect(
        screen.getByRole('region', { name: 'Upcoming Events' }).getAttribute('aria-busy')
      ).toBe('true')
      expect(screen.getByRole('progressbar', { name: 'Loading events' })).toBeTruthy()
    })
  })

  describe('when the community has no upcoming events', () => {
    beforeEach(() => {
      show({})
    })

    it('should say so', () => {
      expect(screen.getByText('No Upcoming Events')).toBeTruthy()
      expect(screen.queryByRole('list')).toBeNull()
    })
  })

  describe('when the first page fails', () => {
    beforeEach(() => {
      show({ status: 'error' })
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })

    it('should say so and read it again on Try again', () => {
      expect(screen.getByText("We couldn't load the events right now.")).toBeTruthy()
      expect(onRetry).toHaveBeenCalledTimes(1)
    })
  })

  describe('when a later page fails with events already shown', () => {
    let onLoadMore: ReturnType<typeof vi.fn>

    beforeEach(() => {
      onLoadMore = vi.fn()
      show({ status: 'error', cards: [card()], more: { ...more, state: 'error', onLoadMore } })
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })

    it('should keep the events and read the next page again', () => {
      expect(screen.getByRole('link', { name: 'Takeover Tuesday' })).toBeTruthy()
      expect(screen.getByText("We couldn't load more events.")).toBeTruthy()
      expect(onLoadMore).toHaveBeenCalledTimes(1)
      expect(onRetry).not.toHaveBeenCalled()
    })
  })

  describe('when the community has events', () => {
    let onOpen: ReturnType<typeof vi.fn>

    beforeEach(() => {
      onOpen = vi.fn((click: MouseEvent) => click.preventDefault())
      show({
        cards: [card({ onOpen }), card({ id: 'ev-2', title: 'Art Week', href: '/events?id=ev-2' })]
      })
    })

    it('should show one card per event, each linking to it', () => {
      expect(screen.getAllByRole('listitem')).toHaveLength(2)
      expect(screen.getByRole('link', { name: 'Art Week' }).getAttribute('href')).toBe(
        '/events?id=ev-2'
      )
    })

    it('should keep the plain small card, without the Events reminder surface', () => {
      for (const article of document.querySelectorAll('article'))
        expect(article.classList.contains('reminderSurface')).toBe(false)
    })

    describe('and the visitor clicks a card', () => {
      beforeEach(() => {
        fireEvent.click(screen.getByRole('link', { name: 'Takeover Tuesday' }))
      })

      it("should hand the click to the page's opener", () => {
        expect(onOpen).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('when a Remind me failed', () => {
    beforeEach(() => {
      show({ cards: [card()], notice: "Couldn't update your reminder. Try again." })
    })

    it('should say so', () => {
      expect(screen.getByRole('alert').textContent).toBe(
        "Couldn't update your reminder. Try again."
      )
    })
  })
})

describe('CommunityMembersList fades', () => {
  const members = Array.from({ length: 10 }, (_, index) => ({
    address: '0x' + String(index).padStart(40, '0'),
    name: 'Member ' + index,
    role: 'Member',
    claimedName: false
  }))

  /** The scroller with a 1000px list in a 400px window, scrolled to `top`. */
  function scrolled(top: number) {
    const scrollerRef = { current: null as HTMLDivElement | null }
    render(
      <CommunityMembersList
        total={10}
        status="ready"
        members={members}
        onRetry={() => {}}
        more={more}
        scrollerRef={scrollerRef}
      />
    )
    const scroller = scrollerRef.current!
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    scroller.scrollTop = top
    fireEvent.scroll(scroller)
    return scroller
  }

  it('fades only the bottom at the start of the list', () => {
    const scroller = scrolled(0)
    expect(scroller.dataset.fadeAbove).toBeUndefined()
    expect(scroller.dataset.fadeBelow).toBe('true')
  })

  it('fades both ends in the middle of the list', () => {
    const scroller = scrolled(300)
    expect(scroller.dataset.fadeAbove).toBe('true')
    expect(scroller.dataset.fadeBelow).toBe('true')
  })

  it('fades only the top at the end of the list', () => {
    const scroller = scrolled(600)
    expect(scroller.dataset.fadeAbove).toBe('true')
    expect(scroller.dataset.fadeBelow).toBeUndefined()
  })

  it('fades the bottom again when a failed next page grows the footer under a reader at the end', async () => {
    const scrollerRef = { current: null as HTMLDivElement | null }
    const list = (footer: CommunityListMore) => (
      <CommunityMembersList
        total={20}
        status="ready"
        members={members}
        onRetry={() => {}}
        more={footer}
        scrollerRef={scrollerRef}
      />
    )
    // jsdom has no ResizeObserver: this one records what is observed and reports a resize of it on demand.
    const observed = new Map<Element, () => void>()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly report: () => void) {}
        observe(target: Element) {
          observed.set(target, this.report)
        }
        disconnect() {
          for (const [target, report] of observed)
            if (report === this.report) observed.delete(target)
        }
        unobserve() {}
      }
    )
    const { rerender } = render(list({ ...more, state: 'loading' }))
    const scroller = scrollerRef.current!
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    scroller.scrollTop = 600
    fireEvent.scroll(scroller)
    expect(scroller.dataset.fadeBelow).toBeUndefined()

    // The error block is taller than the spinner it replaces; no scroll and no list resize follow.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1100 })
    rerender(list({ ...more, state: 'error' }))
    const footer = screen.getByRole('alert')
    expect(footer.textContent).toContain("We couldn't load more members")
    // React keeps the footer's element and changes what it holds, so only the footer's own resize tells.
    const report = observed.get(footer)
    expect(report, 'the footer is observed').toBeDefined()
    report!()
    await waitFor(() => expect(scroller.dataset.fadeBelow).toBe('true'))
  })

  it('still hands the scroller to the caller, which the next page read watches', () => {
    expect(scrolled(0).getAttribute('role')).toBe('group')
  })
})

describe('the members list focus ring', () => {
  it('is drawn on the section, which the fades do not mask', () => {
    const css = readFileSync(
      join(process.cwd(), 'apps/sites/social/CommunityLists.module.css'),
      'utf8'
    )
    expect(css).toMatch(/\.membersScroller:focus-visible \{\s*outline: none;\s*\}/)
    expect(css).toMatch(
      /\.section:has\(> \.membersScroller:focus-visible\) \{[^}]*outline: 2px solid/
    )
  })
})
