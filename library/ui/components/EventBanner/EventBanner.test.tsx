import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { EventBanner, type EventBannerProps } from './EventBanner'

const people = [
  { id: 'a', name: 'Ada', avatarUrl: 'https://example.org/a.png' },
  { id: 'g', name: 'Grace', avatarUrl: 'https://example.org/g.png' },
  { id: 'l', name: 'Linus', avatarUrl: 'https://example.org/l.png' },
  { id: 'm', name: 'Margaret', avatarUrl: 'https://example.org/m.png' }
]

describe('EventBanner', () => {
  let onOpen: Mock
  let onRemind: Mock
  let onAddToCalendar: Mock
  let onJumpIn: Mock
  let onShare: Mock

  const setup = (props: Partial<EventBannerProps> = {}) =>
    render(
      <EventBanner
        title="Music Festival"
        onOpen={onOpen}
        image="https://example.org/festival.png"
        host="DCL Foundation"
        time={{ label: 'Mon, Jul 24 · 2:00 PM', dateTime: '2026-07-24T14:00:00Z' }}
        onRemind={onRemind}
        onAddToCalendar={onAddToCalendar}
        onJumpIn={onJumpIn}
        onShare={onShare}
        {...(props as object)}
      />
    )

  beforeEach(() => {
    onOpen = vi.fn()
    onRemind = vi.fn()
    onAddToCalendar = vi.fn()
    onJumpIn = vi.fn()
    onShare = vi.fn()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe('when the event is upcoming', () => {
    beforeEach(() => {
      setup()
    })

    it('should name the banner by a level-3 heading that opens the event', () => {
      const heading = screen.getByRole('heading', { level: 3, name: 'Music Festival' })
      fireEvent.click(within(heading).getByRole('button'))
      expect(onOpen).toHaveBeenCalledOnce()
    })

    it('should show its date and time with the machine-readable instant', () => {
      expect(screen.getByText('Mon, Jul 24 · 2:00 PM').closest('time')).toHaveAttribute(
        'dateTime',
        '2026-07-24T14:00:00Z'
      )
    })

    it('should credit the organizer', () => {
      expect(screen.getByText(/^Organized by/)).toHaveTextContent('Organized by DCL Foundation')
    })

    it('should offer the reminder, the calendar and share, and no JUMP IN', () => {
      expect(screen.getByRole('button', { name: 'Remind me' })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('button', { name: 'Add to calendar' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /jump in/i })).toBeNull()
    })

    it('should report each action with its click', () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remind me' }))
      fireEvent.click(screen.getByRole('button', { name: 'Add to calendar' }))
      fireEvent.click(screen.getByRole('button', { name: 'Share' }))
      expect(onRemind).toHaveBeenCalledOnce()
      expect(onAddToCalendar).toHaveBeenCalledOnce()
      expect(onShare).toHaveBeenCalledOnce()
      expect(onOpen).not.toHaveBeenCalled()
    })

    it('should not mark itself live', () => {
      expect(screen.getByRole('article')).not.toHaveAttribute('data-live')
      expect(screen.queryByText('LIVE')).toBeNull()
    })
  })

  describe('when the reminder is on', () => {
    it('should press the reminder', () => {
      setup({ reminded: true })
      expect(screen.getByRole('button', { name: 'Remind me' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  describe('when a reminder request runs', () => {
    it('should disable the reminder and mark it busy', () => {
      setup({ reminding: true })
      const remind = screen.getByRole('button', { name: 'Remind me' })
      expect(remind).toBeDisabled()
      expect(remind).toHaveAttribute('aria-busy', 'true')
    })
  })

  describe('when the event is live', () => {
    beforeEach(() => {
      setup({
        live: true,
        players: 24,
        playersLabel: '24 online',
        attendees: { label: 'Friends here', people }
      })
    })

    it('should mark itself live with the LIVE badge and the count', () => {
      expect(screen.getByRole('article')).toHaveAttribute('data-live', 'true')
      expect(screen.getByText('LIVE')).toBeInTheDocument()
      expect(screen.getByText('24 online')).toBeInTheDocument()
    })

    it('should offer JUMP IN and share only', () => {
      fireEvent.click(screen.getByRole('button', { name: /jump in/i }))
      expect(onJumpIn).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Remind me' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Add to calendar' })).toBeNull()
    })

    it('should not show the date tag', () => {
      expect(screen.queryByText('Mon, Jul 24 · 2:00 PM')).toBeNull()
    })

    it('should show three faces and how many more', () => {
      const group = screen.getByRole('group', { name: 'Friends here' })
      expect(within(group).getAllByRole('img')).toHaveLength(3)
      expect(group).toHaveTextContent('+1')
    })

    it('should show a face\'s name on hover', () => {
      const group = screen.getByRole('group', { name: 'Friends here' })
      fireEvent.mouseEnter(group.firstElementChild!)
      expect(screen.getByRole('tooltip')).toHaveTextContent('Ada')
    })
  })

  describe('when JUMP IN is a link', () => {
    it('should link to the given address', () => {
      setup({ live: true, onJumpIn: undefined, jumpInHref: '/play?position=0,0' })
      expect(screen.getByRole('link', { name: /jump in/i })).toHaveAttribute('href', '/play?position=0,0')
    })
  })

  describe('when the share opens a menu', () => {
    it('should announce the menu and whether it is open', () => {
      setup({ shareMenuOpen: true })
      const share = screen.getByRole('button', { name: 'Share' })
      expect(share).toHaveAttribute('aria-haspopup', 'menu')
      expect(share).toHaveAttribute('aria-expanded', 'true')
    })
  })

  describe('when it opens through a link', () => {
    it('should make the title a link to the event', () => {
      render(<EventBanner title="Music Festival" href="/events?id=f" />)
      expect(screen.getByRole('link', { name: 'Music Festival' })).toHaveAttribute('href', '/events?id=f')
    })
  })

  describe('when it is one of several highlighted events', () => {
    let onSelect: Mock

    beforeEach(() => {
      onSelect = vi.fn()
      setup({
        pagination: {
          count: 3,
          current: 0,
          onSelect,
          pageLabel: (page, total) => `Highlighted event ${page} of ${total}`
        }
      })
    })

    it('should show a dot for each, the current one marked', () => {
      expect(screen.getByRole('button', { name: 'Highlighted event 1 of 3' })).toHaveAttribute(
        'aria-current',
        'true'
      )
    })

    it('should ask for the page of a pressed dot', () => {
      fireEvent.click(screen.getByRole('button', { name: 'Highlighted event 3 of 3' }))
      expect(onSelect).toHaveBeenCalledWith(2)
    })
  })

  describe('when it is the only highlighted event', () => {
    it('should show no dots', () => {
      setup({ pagination: { count: 1, current: 0, onSelect: vi.fn() } })
      expect(screen.queryByRole('button', { name: /slide/ })).toBeNull()
    })
  })
})
