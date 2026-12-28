import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EventDetailPanel } from './EventDetailPanel'

const first = {
  id: 'a',
  label: 'Wednesday, Aug 30 from 04:00pm to 05:00pm (UTC-3)',
  dateTime: '2026-08-30T19:00:00Z'
}
const second = { id: 'b', label: 'Wednesday, Sep 06 from 04:00pm to 05:00pm (UTC-3)' }
const dates = [first, second]

describe('EventDetailPanel', () => {
  describe('when the event is upcoming', () => {
    it('offers the reminder, the calendar and share in the hero, and each date and the place below', () => {
      const remind = vi.fn()
      const heroCalendar = vi.fn()
      const dateCalendar = vi.fn()
      const share = vi.fn()
      const jump = vi.fn()
      const close = vi.fn()
      render(
        <EventDetailPanel
          title="Media Nights"
          time="Mon, JUL 24 @ 02:00PM"
          organizer="bitfiend"
          description="Parkour and keys."
          dates={dates.map((date) => ({ ...date, addToCalendar: { onClick: () => dateCalendar(date.id) } }))}
          location="Fairyland (37,-4)"
          onRemind={remind}
          addToCalendar={{ onClick: heroCalendar }}
          onShare={(event) => share(event.currentTarget)}
          jumpIn={{ onClick: jump }}
          onClose={close}
        />
      )
      const dialog = within(screen.getByRole('dialog', { name: 'Media Nights' }))
      expect(dialog.getByRole('heading', { level: 2, name: 'Media Nights' })).toBeInTheDocument()
      expect(dialog.getByText('Mon, JUL 24 @ 02:00PM')).toBeInTheDocument()
      expect(dialog.getByText('bitfiend').closest('p')).toHaveTextContent('Organized by bitfiend')
      expect(dialog.getByRole('heading', { name: "WHAT WE'LL DO" })).toBeInTheDocument()

      const reminder = dialog.getByRole('button', { name: 'Remind me' })
      expect(reminder).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(reminder)
      expect(remind).toHaveBeenCalledOnce()

      fireEvent.click(dialog.getByRole('button', { name: 'Add to calendar' }))
      expect(heroCalendar).toHaveBeenCalledOnce()

      const shareButton = dialog.getByRole('button', { name: 'Share' })
      expect(shareButton).toHaveAttribute('aria-haspopup', 'menu')
      fireEvent.click(shareButton)
      expect(share).toHaveBeenCalledWith(shareButton)

      fireEvent.click(dialog.getByRole('button', { name: `Add ${second.label} to calendar` }))
      expect(dateCalendar).toHaveBeenCalledWith('b')
      expect(dialog.getByText(first.label)).toHaveAttribute('datetime', first.dateTime)

      // Upcoming, the only JUMP IN is the place's, described by the place.
      const [placeJump, ...more] = dialog.getAllByRole('button', { name: 'Jump in' })
      expect(more).toHaveLength(0)
      expect(placeJump).toHaveAccessibleDescription('Fairyland (37,-4)')
      fireEvent.click(placeJump!)
      expect(jump).toHaveBeenCalledOnce()

      fireEvent.click(dialog.getByRole('button', { name: 'Close event detail' }))
      expect(close).toHaveBeenCalledOnce()
    })

    it('marks a set reminder pressed and a pending one busy', () => {
      const { rerender } = render(<EventDetailPanel title="Quiz" reminded onRemind={() => {}} />)
      expect(screen.getByRole('button', { name: 'Remind me' })).toHaveAttribute('aria-pressed', 'true')
      rerender(<EventDetailPanel title="Quiz" reminding onRemind={() => {}} />)
      expect(screen.getByRole('button', { name: 'Remind me' })).toHaveAttribute('aria-busy', 'true')
    })

    it('opens calendar links in a new tab', () => {
      render(
        <EventDetailPanel
          title="Quiz"
          addToCalendar={{ href: 'https://calendar.example/next' }}
          dates={[{ ...first, addToCalendar: { href: 'https://calendar.example/a' } }]}
        />
      )
      const hero = screen.getByRole('link', { name: 'Add to calendar' })
      expect(hero).toHaveAttribute('href', 'https://calendar.example/next')
      expect(hero).toHaveAttribute('target', '_blank')
      const date = screen.getByRole('link', { name: `Add ${first.label} to calendar` })
      expect(date).toHaveAttribute('href', 'https://calendar.example/a')
      expect(date).toHaveAttribute('target', '_blank')
    })
  })

  describe('when the event is live', () => {
    it('puts JUMP IN in the hero in place of the reminder and leaves add-to-calendar out of it', () => {
      const jump = vi.fn()
      render(
        <EventDetailPanel
          title="Live Set"
          live
          time="Started 5 min ago"
          location="Fairyland (37,-4)"
          badges={<span>LIVE</span>}
          onRemind={() => {}}
          addToCalendar={{ onClick: () => {} }}
          onShare={() => {}}
          jumpIn={{ onClick: jump }}
          onClose={() => {}}
        />
      )
      const dialog = within(screen.getByRole('dialog', { name: 'Live Set' }))
      expect(dialog.queryByRole('button', { name: 'Remind me' })).toBeNull()
      expect(dialog.queryByRole('button', { name: 'Add to calendar' })).toBeNull()
      expect(dialog.getByRole('button', { name: 'Share' })).toBeInTheDocument()
      expect(dialog.getByText('LIVE')).toBeInTheDocument()
      const [heroJump, ...more] = dialog.getAllByRole('button', { name: 'Jump in' })
      expect(more).toHaveLength(1)
      fireEvent.click(heroJump!)
      expect(jump).toHaveBeenCalledOnce()
    })
  })

  describe('when the host supplies its own dialog', () => {
    it('draws no dialog role, close button or host-only actions', () => {
      render(<EventDetailPanel title="Quiet" />)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByRole('list', { name: 'Dates' })).toBeNull()
      expect(screen.getByText('No description.')).toBeInTheDocument()
    })
  })

  it('stops a click inside the panel from reaching the backdrop', () => {
    const backdrop = vi.fn()
    render(
      <div onClick={backdrop}>
        <EventDetailPanel title="Quiz" onClose={() => {}} />
      </div>
    )
    fireEvent.click(screen.getByRole('heading', { name: 'Quiz' }))
    expect(backdrop).not.toHaveBeenCalled()
  })
})
