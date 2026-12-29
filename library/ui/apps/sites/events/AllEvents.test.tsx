import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Profiler } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AllEvents, type AllEventsProps } from './AllEvents'
import type { MyEventCardProps } from './types'

afterEach(cleanup)

const DAY = { key: '2026-11-20', label: 'Today', fullLabel: 'Friday, November 20', isToday: true }
const HREFS = { all: '/events', my: '/events?tab=my' }

function card(over: Partial<MyEventCardProps> = {}): MyEventCardProps {
  return {
    id: 'e1',
    title: 'Poker Night',
    image: 'https://example.test/cover.png',
    href: '/events/edit-event/e1',
    time: { label: 'Tomorrow 8:00 PM', dateTime: '2026-11-21T20:00:00Z' },
    status: 'approved',
    ...over
  }
}

function mount(over: Partial<AllEventsProps> = {}) {
  return render(
    <AllEvents
      id="all-events"
      days={[{ ...DAY, cards: [] }]}
      layout="columns"
      canGoBack={false}
      onPrevious={() => {}}
      onNext={() => {}}
      {...over}
    />
  )
}

describe('AllEvents', () => {
  describe('when the visitor is signed out', () => {
    it('should show the section title and no views', () => {
      mount()
      expect(screen.getByRole('heading', { name: 'All Events' })).toBeTruthy()
      expect(screen.queryByRole('tablist')).toBeNull()
    })
  })

  describe('when a member is on All Events', () => {
    it('should mark All Events as the selected pill tab and show the days', () => {
      mount({ views: { active: 'all', hrefs: HREFS } })
      const tabs = screen.getByRole('tablist', { name: 'Events views' })
      expect(
        within(tabs).getByRole('tab', { name: 'All Events' }).getAttribute('aria-selected')
      ).toBe('true')
      expect(within(tabs).getByRole('tab', { name: 'My Events' }).getAttribute('href')).toBe(
        '/events?tab=my'
      )
      expect(screen.getByRole('tabpanel', { name: 'All Events' })).toBeTruthy()
      expect(screen.getByText('No events this day.')).toBeTruthy()
    })

    it('should hand a tab click to the page', async () => {
      const onFollow = vi.fn((_view: string, event: { preventDefault: () => void }) =>
        event.preventDefault()
      )
      mount({ views: { active: 'all', hrefs: HREFS, onFollow } })
      await userEvent.click(screen.getByRole('tab', { name: 'My Events' }))
      expect(onFollow).toHaveBeenCalledWith('my', expect.anything())
    })
  })

  describe('when the host passes controls', () => {
    it('should show them in the row of the section title', () => {
      mount({ controls: <button type="button">Any date</button> })
      const heading = screen.getByRole('heading', { name: 'All Events' })
      expect(heading.parentElement).toContainElement(
        screen.getByRole('button', { name: 'Any date' })
      )
    })

    it('should keep them on My Events too', () => {
      mount({
        views: { active: 'my', hrefs: HREFS },
        controls: <button type="button">Any date</button>
      })
      expect(screen.getByRole('button', { name: 'Any date' })).toBeTruthy()
    })
  })

  describe('when the host passes no controls', () => {
    it('should render only the title in its row', () => {
      mount()
      expect(
        screen.getByRole('heading', { name: 'All Events' }).parentElement?.children
      ).toHaveLength(1)
    })
  })

  describe('when a day column renders', () => {
    it('should make the column focusable and attach a web-tone scroll thumb to it', () => {
      const { container } = mount({ days: [{ ...DAY, cards: [card()] }] })
      const column = screen.getByRole('list', { name: 'Events for Friday, November 20' })
      expect(column.getAttribute('tabindex')).toBe('0')
      const handle = column.parentElement!.querySelector('[aria-hidden="true"][data-tone]')
      expect(handle?.getAttribute('data-tone')).toBe('web')
      expect(container.querySelectorAll('[data-tone]')).toHaveLength(1)
    })
  })

  describe('when the phone day list renders', () => {
    it('should give its small cards the Remind Me surface', () => {
      const { container } = mount({ layout: 'list', days: [{ ...DAY, cards: [card()] }] })
      const article = container.querySelector('article')
      expect(article?.classList.contains('small')).toBe(true)
      expect(article?.classList.contains('reminderSurface')).toBe(true)
    })
  })

  describe('when the days are loading', () => {
    it('should show a spinner named for the wait, not an empty day', () => {
      mount({ status: 'loading' })
      expect(
        screen.getByRole('progressbar', { name: 'Loading events…' }).closest('[role=status]')
      ).toBeTruthy()
      expect(screen.queryByText('No events this day.')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('when moving between days', () => {
    it('should keep the previous days arrow disabled on the first day and move forward', async () => {
      const onPrevious = vi.fn()
      const onNext = vi.fn()
      mount({ canGoBack: false, onPrevious, onNext })
      const days = screen.getByRole('navigation', { name: 'Event days' })
      const previous = within(days).getByRole<HTMLButtonElement>('button', {
        name: 'Navigate to previous dates'
      })
      const next = within(days).getByRole<HTMLButtonElement>('button', {
        name: 'Navigate to next dates'
      })
      expect(previous.disabled).toBe(true)
      expect(previous.getAttribute('data-icon-only')).toBe('true')
      await userEvent.click(previous)
      expect(onPrevious).not.toHaveBeenCalled()
      await userEvent.click(next)
      expect(onNext).toHaveBeenCalledTimes(1)
    })

    it('should keep the next days arrow disabled at the last day the page offers', async () => {
      const onPrevious = vi.fn()
      const onNext = vi.fn()
      mount({ canGoBack: true, canGoForward: false, onPrevious, onNext })
      const next = screen.getByRole<HTMLButtonElement>('button', { name: 'Navigate to next dates' })
      expect(next.disabled).toBe(true)
      await userEvent.click(next)
      expect(onNext).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: 'Navigate to previous dates' }))
      expect(onPrevious).toHaveBeenCalledTimes(1)
    })
  })

  describe('when an arrow pages the days', () => {
    const twoDays = [
      { ...DAY, cards: [] },
      { ...DAY, key: '2026-11-21', label: 'Tomorrow', isToday: false, cards: [] }
    ]
    const directions = () =>
      [...document.querySelectorAll('[data-direction]')].map((node) =>
        node.getAttribute('data-direction')
      )

    it('should mark neither side before the first page turn', () => {
      mount({ days: twoDays, canGoBack: true })
      expect(directions()).toEqual([])
    })

    it('should slide the days in from the end after next and from the start after previous', async () => {
      mount({ days: twoDays, canGoBack: true })
      await userEvent.click(screen.getByRole('button', { name: 'Navigate to next dates' }))
      expect(directions()).toEqual(['next', 'next'])
      await userEvent.click(screen.getByRole('button', { name: 'Navigate to previous dates' }))
      expect(directions()).toEqual(['previous', 'previous'])
    })

    it('leaves the phone list motion to its track', async () => {
      mount({ layout: 'list', days: [{ ...DAY, cards: [card()] }], canGoBack: true })
      await userEvent.click(screen.getByRole('button', { name: 'Navigate to previous dates' }))
      expect(screen.getByRole('list', { name: /^Events for / })).not.toHaveAttribute(
        'data-direction'
      )
    })
  })

  describe('when the days could not be read', () => {
    it('should report the failure with a Retry instead of a spinner', async () => {
      const onRetry = vi.fn()
      mount({ status: 'unavailable', onRetry })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toContain('Events are temporarily unavailable.')
      expect(screen.queryByRole('progressbar')).toBeNull()
      await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })
  })

  describe('when a member is on My Events', () => {
    const views = { active: 'my' as const, hrefs: HREFS }

    it('should show the empty card with a Create event link when the member has no upcoming events', () => {
      mount({ views, mine: { cards: [], status: 'ready', createHref: '/events/new-event' } })
      const panel = screen.getByRole('tabpanel', { name: 'My Events' })
      expect(within(panel).getByText("You don't have any event created")).toBeTruthy()
      expect(within(panel).getByRole('link', { name: 'Create event' }).getAttribute('href')).toBe(
        '/events/new-event'
      )
      expect(screen.queryByRole('navigation', { name: 'Event days' })).toBeNull()
      expect(screen.getByRole('tab', { name: 'My Events' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })

    it('should list the events under Hosted by me, each linking to its editor with its review status', () => {
      mount({
        views,
        mine: {
          cards: [
            card(),
            card({
              id: 'e2',
              title: 'Draft Party',
              href: '/events/edit-event/e2',
              status: 'pending'
            }),
            card({
              id: 'e3',
              title: 'Nope',
              image: null,
              href: '/events/edit-event/e3',
              status: 'rejected'
            })
          ],
          status: 'ready',
          createHref: '/events/new-event'
        }
      })
      const panel = screen.getByRole('tabpanel', { name: 'My Events' })
      expect(within(panel).getByRole('heading', { name: 'Hosted by me' })).toBeTruthy()
      const items = within(panel).getAllByRole('listitem')
      expect(
        items.map((item) =>
          within(item)
            .getByRole('link', { name: /Poker Night|Draft Party|Nope/ })
            .getAttribute('href')
        )
      ).toEqual(['/events/edit-event/e1', '/events/edit-event/e2', '/events/edit-event/e3'])
      expect(within(items[0]!).getByText('Approved')).toBeTruthy()
      expect(within(items[1]!).getByText('Pending')).toBeTruthy()
      expect(within(items[2]!).getByText('Rejected')).toBeTruthy()
      expect(within(panel).queryByText("You don't have any event created")).toBeNull()
    })

    it('should say the events are loading, not that there are none', () => {
      mount({ views, mine: { cards: [], status: 'loading', createHref: '/events/new-event' } })
      expect(
        screen.getByRole('progressbar', { name: 'Loading your events…' }).closest('[role=status]')
      ).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByText("You don't have any event created")).toBeNull()
    })

    it('should report a failed read with a Retry, not an empty list', async () => {
      const onRetry = vi.fn()
      mount({
        views,
        mine: { cards: [], status: 'unavailable', createHref: '/events/new-event', onRetry }
      })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toContain("Couldn't load your events.")
      expect(alert.dataset.tone).toBe('error')
      await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledOnce()
      expect(screen.queryByText("You don't have any event created")).toBeNull()
    })
  })
})

describe('swiping a single day', () => {
  const bar = () => screen.getByRole('navigation', { name: 'Event days' })
  function setup(over: Partial<AllEventsProps> = {}) {
    const onNext = vi.fn()
    const onPrevious = vi.fn()
    mount({ layout: 'list', canGoBack: true, onNext, onPrevious, ...over })
    return { onNext, onPrevious }
  }
  function touch(target: Element, type: string, x: number, y = 0, id = 1, pointerType = 'touch') {
    fireEvent(
      target,
      new PointerEvent(type, {
        pointerId: id,
        isPrimary: id === 1,
        pointerType,
        clientX: x,
        clientY: y,
        bubbles: true
      })
    )
  }
  function swipe(target: Element, dx: number, dy = 0, pointerType = 'touch') {
    touch(target, 'pointerdown', 200, 0, 1, pointerType)
    touch(target, 'pointerup', 200 + dx, dy, 1, pointerType)
  }
  afterEach(() => vi.unstubAllGlobals())

  it('pages from the bar and an empty day without taking focus', () => {
    const { onNext, onPrevious } = setup({ controls: <button>Filter</button> })
    const focus = screen.getByText('Filter')
    focus.focus()
    swipe(bar(), -50, 49)
    expect(onNext).toHaveBeenCalledOnce()
    expect(bar().querySelector('ol')).toHaveAttribute('data-direction', 'next')
    swipe(screen.getByText('No events this day.'), 50)
    expect(onPrevious).toHaveBeenCalledOnce()
    expect(bar().querySelector('ol')).toHaveAttribute('data-direction', 'previous')
    expect(document.activeElement).toBe(focus)
  })

  it.each([
    [49, 0, 'touch'],
    [-90, 91, 'touch'],
    [60, 60, 'touch'],
    [90, 0, 'mouse'],
    [-90, 0, 'pen']
  ] as const)('ignores a displacement of %i by %i with %s', (dx, dy, type) => {
    const { onNext, onPrevious } = setup()
    swipe(bar(), dx, dy, type)
    expect(onNext).not.toHaveBeenCalled()
    expect(onPrevious).not.toHaveBeenCalled()
  })

  it.each(['pointercancel', 'second touch', 'other release'])(
    'abandons the gesture on %s',
    (reason) => {
      const { onNext } = setup()
      touch(bar(), 'pointerdown', 200)
      if (reason === 'pointercancel') touch(bar(), 'pointercancel', 200)
      if (reason === 'second touch') touch(bar(), 'pointerdown', 220, 0, 2)
      touch(bar(), 'pointerup', 100, 0, reason === 'other release' ? 2 : 1)
      expect(onNext).not.toHaveBeenCalled()
      swipe(bar(), -80)
      expect(onNext).toHaveBeenCalledOnce()
    }
  )

  it('does not hand keyboard focus to the other arrow on a swipe to the last day', () => {
    const props = { layout: 'list' as const, canGoBack: true, onPrevious: vi.fn(), onNext: vi.fn() }
    const { rerender } = mount(props)
    const next = screen.getByRole('button', { name: 'Navigate to next dates' })
    next.focus()
    swipe(bar(), -80)
    rerender(
      <AllEvents {...props} days={[{ ...DAY, key: 'last', cards: [] }]} canGoForward={false} />
    )
    expect(document.activeElement).toBe(next)
  })

  it('does not start a swipe with a secondary finger', () => {
    const { onNext } = setup()
    touch(bar(), 'pointerdown', 200, 0, 2)
    touch(bar(), 'pointerup', 100, 0, 2)
    expect(onNext).not.toHaveBeenCalled()
  })

  it('keeps keyboard and assistive activations after a swipe', () => {
    const { onNext } = setup({ canGoBack: false })
    const next = screen.getByRole('button', { name: 'Navigate to next dates' })
    swipe(next, 80)
    fireEvent.click(next, { detail: 0 })
    expect(onNext).toHaveBeenCalledOnce()
    swipe(next, 80)
    fireEvent.click(next, { detail: 1 })
    expect(onNext).toHaveBeenCalledTimes(2)
  })

  it('cancels a swipe if zoom starts before release', () => {
    const viewport = Object.assign(new EventTarget(), { scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    const { onNext } = setup()
    touch(bar(), 'pointerdown', 200)
    viewport.scale = 2
    touch(bar(), 'pointerup', 100)
    expect(onNext).not.toHaveBeenCalled()
  })

  it.each([true, false])('leaves the day and animation alone at a limit (today %s)', (today) => {
    const { onNext, onPrevious } = setup({ canGoBack: !today, canGoForward: today })
    swipe(bar(), today ? 80 : -80)
    expect(onNext).not.toHaveBeenCalled()
    expect(onPrevious).not.toHaveBeenCalled()
    expect(document.querySelector('[data-direction]')).toBeNull()
  })

  it.each(['responsive', 'columns'] as const)('waits for the measured list in %s', (layout) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const { onNext } = setup({ layout })
    swipe(bar(), -80)
    expect(onNext).not.toHaveBeenCalled()
  })

  it('leaves the zoomed viewport free to pan', () => {
    vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { scale: 1.5 }))
    const { onNext } = setup()
    expect(bar().parentElement).not.toHaveAttribute('data-swipe')
    swipe(bar(), -90)
    expect(onNext).not.toHaveBeenCalled()
  })

  const next = {
    ...DAY,
    key: 'tomorrow',
    fullLabel: 'Tomorrow',
    cards: [{ ...card(), live: false }]
  }

  it.each([
    [-1, -90],
    [1, -90],
    [-1, 90],
    [1, 90],
    [15, -90]
  ])('ignores %i px of vertical jitter before a %i px swipe', (dy, dx) => {
    const { onNext, onPrevious } = setup({
      nextDay: next,
      previousDay: { ...next, key: 'yesterday' },
      canGoBack: dx > 0
    })
    touch(bar(), 'pointerdown', 200, 100)
    touch(bar(), 'pointermove', 200, 100 + dy)
    touch(bar(), 'pointermove', 200 + dx, 100 + dy)
    const track = screen.getByText('Poker Night').closest('[inert]')?.parentElement
    expect(track?.style.getPropertyValue('--day-drag')).toBe(`${dx}px`)
    touch(bar(), 'pointerup', 200 + dx, 100 + dy)
    expect(onNext).toHaveBeenCalledTimes(dx < 0 ? 1 : 0)
    expect(onPrevious).toHaveBeenCalledTimes(dx > 0 ? 1 : 0)
  })

  it.each([-1, 1, 15])('ignores %i px of horizontal jitter before a scroll', (dx) => {
    const { onNext, onPrevious } = setup({ nextDay: next })
    touch(bar(), 'pointerdown', 200, 100)
    touch(bar(), 'pointermove', 200 + dx, 100)
    expect(document.querySelector('[data-dragging]')).toBeNull()
    touch(bar(), 'pointermove', 200 + dx, 116)
    touch(bar(), 'pointerup', 110, 190)
    expect(onNext).not.toHaveBeenCalled()
    expect(onPrevious).not.toHaveBeenCalled()
  })

  it.each([6, 12, 15])('opens a card after %i px of movement without moving the track', (dx) => {
    const onOpen = vi.fn((event: React.MouseEvent) => event.preventDefault())
    const { onNext, onPrevious } = setup({
      days: [{ ...DAY, cards: [{ ...card(), live: false, onOpen }] }],
      nextDay: next
    })
    const target = screen.getByRole('link', { name: /Poker Night/ })
    touch(target, 'pointerdown', 200)
    touch(target, 'pointermove', 200 - dx)
    expect(document.querySelector('[data-dragging]')).toBeNull()
    touch(target, 'pointerup', 200 - dx)
    fireEvent.click(target, { detail: 1 })
    expect(onOpen).toHaveBeenCalledOnce()
    expect(onNext).not.toHaveBeenCalled()
    expect(onPrevious).not.toHaveBeenCalled()
  })

  it('keeps a horizontal drag when the finger curves down', () => {
    const { onNext } = setup({ nextDay: next })
    touch(bar(), 'pointerdown', 200)
    touch(bar(), 'pointermove', 180, 20)
    touch(bar(), 'pointermove', 170, 15)
    touch(bar(), 'pointermove', 130, 90)
    const track = screen.getByText('Poker Night').closest('[inert]')?.parentElement
    expect(track?.style.getPropertyValue('--day-drag')).toBe('-70px')
    touch(bar(), 'pointerup', 130, 90)
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('keeps a vertical scroll when the finger curves sideways', () => {
    const { onNext } = setup({ nextDay: next })
    touch(bar(), 'pointerdown', 200)
    touch(bar(), 'pointermove', 195, 25)
    touch(bar(), 'pointermove', 100, 35)
    expect(document.querySelector('[inert]')).toBeNull()
    touch(bar(), 'pointerup', 100, 35)
    expect(onNext).not.toHaveBeenCalled()
  })

  it('moves the track without rendering both days again', () => {
    const commit = vi.fn()
    render(
      <Profiler id="days" onRender={commit}>
        <AllEvents
          layout="list"
          days={[{ ...next, ...DAY }]}
          nextDay={next}
          canGoBack={false}
          onPrevious={vi.fn()}
          onNext={vi.fn()}
        />
      </Profiler>
    )
    const target = bar()
    touch(target, 'pointerdown', 200)
    touch(target, 'pointermove', 184)
    const track = document.querySelector('[inert]')!.parentElement!
    commit.mockClear()
    for (let x = 180; x >= 100; x -= 10) touch(target, 'pointermove', x)
    expect(track.style.getPropertyValue('--day-drag')).toBe('-100px')
    expect(commit).not.toHaveBeenCalled()
  })

  it('discards the touch when history restores Today before release', () => {
    const props = { layout: 'list' as const, canGoBack: true, onPrevious: vi.fn(), onNext: vi.fn() }
    const { rerender } = mount({ ...props, days: [next], nextDay: { ...next, key: 'friday' } })
    touch(bar(), 'pointerdown', 200)
    touch(bar(), 'pointermove', 110)
    expect(document.querySelector('[inert]')).not.toBeNull()
    rerender(
      <AllEvents {...props} days={[{ ...DAY, cards: [] }]} nextDay={next} canGoBack={false} />
    )
    touch(bar(), 'pointerup', 100)
    expect(props.onNext).not.toHaveBeenCalled()
    expect(document.querySelector('[inert]')).toBeNull()
  })

  it.each(['back', 'no navigation'])(
    'centres the list after %s without another gesture',
    (action) => {
      vi.useFakeTimers()
      try {
        const props = {
          layout: 'list' as const,
          days: [{ ...DAY, cards: [] }],
          nextDay: next,
          canGoBack: false,
          onPrevious: vi.fn(),
          onNext: vi.fn()
        }
        const { rerender } = mount(props)
        const track = screen.getByText('No events this day.').parentElement!.parentElement!
        const animation = { cancel: vi.fn(), onfinish: null }
        Object.defineProperty(track, 'animate', { value: () => animation })
        swipe(bar(), -90)
        expect(props.onNext).toHaveBeenCalledOnce()
        if (action === 'back') {
          rerender(<AllEvents {...props} days={[next]} canGoBack />)
          expect(animation.onfinish).toBeTypeOf('function')
          rerender(<AllEvents {...props} />)
          expect(animation.cancel).toHaveBeenCalledOnce()
          expect(animation.onfinish).toBeNull()
        } else {
          act(() => vi.advanceTimersByTime(500))
        }
        expect(track.querySelector('[inert]')).toBeNull()
        expect(track.style.getPropertyValue('--day-drag')).toBe('')
        expect(track.style.transform).toBe('')
        expect(screen.getByText('No events this day.')).toBeVisible()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each(['release', 'pointercancel', 'second touch'] as const)(
    'follows a short drag and returns on %s',
    (reason) => {
      const { onNext } = setup({ nextDay: next })
      expect(screen.queryByText('Poker Night')).toBeNull()
      touch(bar(), 'pointerdown', 200)
      touch(bar(), 'pointermove', 159)
      const preview = screen.getByText('Poker Night').closest('[inert]')
      expect(preview).toHaveAttribute('aria-hidden', 'true')
      expect(preview?.parentElement?.style.getPropertyValue('--day-drag')).toBe('-41px')
      expect((preview as HTMLElement).style.getPropertyValue('--day-offset')).toBe('100%')
      if (reason === 'second touch') touch(bar(), 'pointerdown', 100, 0, 2)
      else touch(bar(), reason === 'release' ? 'pointerup' : 'pointercancel', 159)
      expect(screen.queryByText('Poker Night')).toBeNull()
      expect(onNext).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'uses the same motion for arrows unless reduced motion is requested (%s)',
    (reduced) => {
      vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
      const props = {
        layout: 'list' as const,
        canGoBack: false,
        onPrevious: vi.fn(),
        onNext: vi.fn()
      }
      const { rerender } = mount({ ...props, nextDay: next })
      const track = screen.getByText('No events this day.').parentElement!.parentElement!
      const animate = vi.fn(() => ({ cancel: vi.fn() }))
      Object.defineProperty(track, 'animate', { value: animate })
      Object.defineProperty(track, 'offsetWidth', { value: 390 })
      fireEvent.click(screen.getByRole('button', { name: 'Navigate to next dates' }))
      expect(props.onNext).toHaveBeenCalledOnce()
      rerender(<AllEvents {...props} days={[next]} canGoBack />)
      if (reduced) {
        expect(animate).not.toHaveBeenCalled()
        expect(document.querySelector('[inert]')).toBeNull()
      } else {
        expect(animate).toHaveBeenCalledWith(
          [{ transform: 'translateX(390px)' }, { transform: 'translateX(0)' }],
          { duration: 400, easing: 'ease' }
        )
      }
    }
  )

  it('returns from the latest offset after the finger reverses direction', () => {
    setup({ nextDay: next, previousDay: { ...next, key: 'yesterday' } })
    touch(bar(), 'pointerdown', 200)
    touch(bar(), 'pointermove', 140)
    const track = document.querySelector('[inert]')!.parentElement!
    const animate = vi.fn(() => ({ cancel: vi.fn() }))
    Object.defineProperty(track, 'animate', { value: animate })
    touch(bar(), 'pointermove', 220)
    touch(bar(), 'pointermove', 240)
    expect(
      track.querySelector<HTMLElement>('[inert]')?.style.getPropertyValue('--day-offset')
    ).toBe('-100%')
    touch(bar(), 'pointercancel', 240)
    expect(animate).toHaveBeenCalledWith(
      [{ transform: 'translateX(40px)' }, { transform: 'translateX(0)' }],
      { duration: 400, easing: 'ease' }
    )
    expect(track.style.getPropertyValue('--day-drag')).toBe('')
  })

  it('honours a native click after a short horizontal movement', () => {
    const { onNext } = setup({ nextDay: next })
    const target = screen.getByRole('button', { name: 'Navigate to next dates' })
    touch(target, 'pointerdown', 200)
    touch(target, 'pointermove', 194)
    touch(target, 'pointerup', 194)
    fireEvent.click(target, { detail: 1 })
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('ignores vertical movement and a pull beyond the first day', () => {
    setup({ nextDay: next, canGoBack: false })
    touch(bar(), 'pointerdown', 200)
    touch(bar(), 'pointermove', 120, 100)
    expect(screen.queryByText('Poker Night')).toBeNull()
    touch(bar(), 'pointermove', 290)
    expect(document.querySelector('[inert]')).toBeNull()
  })

  it.each(['loading', 'unavailable'] as const)(
    'never previews an empty list while %s',
    (status) => {
      const { onNext } = setup({ status, nextDay: next })
      touch(bar(), 'pointerdown', 200)
      touch(bar(), 'pointermove', 100)
      expect(screen.queryByText('No events this day.')).toBeNull()
      expect(screen.queryByText('Poker Night')).toBeNull()
      touch(bar(), 'pointerup', 100)
      expect(onNext).toHaveBeenCalledOnce()
    }
  )

  it('ignores My Events', () => {
    const { onNext } = setup({
      views: { active: 'my', hrefs: HREFS },
      mine: { cards: [], status: 'ready', createHref: '/events/new-event' }
    })
    swipe(screen.getByRole('tabpanel'), -80)
    expect(onNext).not.toHaveBeenCalled()
  })

  it('ignores swipes in the share menu portal and still allows a tap', () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const { onNext, onPrevious } = setup({
      days: [{ ...DAY, cards: [{ ...card(), live: false }] }]
    })
    fireEvent.click(screen.getByRole('button', { name: 'Share: Poker Night' }))
    const share = screen.getByRole('menuitem', { name: 'Share on X' })
    expect(bar().parentElement).not.toContainElement(share)
    swipe(share, -90)
    expect(onNext).not.toHaveBeenCalled()
    expect(onPrevious).not.toHaveBeenCalled()
    swipe(share, 0)
    fireEvent.click(share, { detail: 1 })
    expect(open).toHaveBeenCalledOnce()
  })

  it.each(['link', 'button'])('pages from a card %s and honours a later tap', (role) => {
    const activate = vi.fn()
    const event = {
      ...card(),
      live: false,
      onOpen: (e: React.MouseEvent) => {
        e.preventDefault()
        activate()
      },
      remind: { active: false, pending: false, onToggle: activate }
    }
    const { onNext } = setup({ days: [{ ...DAY, cards: [event] }] })
    const target = screen.getByRole(role, { name: role === 'link' ? /Poker Night/ : /Remind me/ })
    swipe(target, -90)
    expect(onNext).toHaveBeenCalledOnce()
    expect(bar().querySelector('ol')).toHaveAttribute('data-direction', 'next')
    expect(activate).not.toHaveBeenCalled()
    swipe(target, 0)
    fireEvent.click(target, { detail: 1 })
    expect(activate).toHaveBeenCalledOnce()
  })
})
