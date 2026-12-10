// What the community card shows while it loads, and how it writes an event's start and a
// place's like rate.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CommunityModal, eventDate } from '../../features/communities/CommunityModal'
import { PopupHost, resetPopups } from '../../design'
import type { Community, CommunityDetailMessage } from '@explorer-core/engine/protocol'

afterEach(resetPopups)

const community = (over: Partial<Community> = {}): Community => ({ id: 'c1', name: 'Builders', description: '', membersCount: 3, role: 'member', ownerName: 'Owner', privacy: 'public', ...over })
const detail = (over: Partial<CommunityDetailMessage> = {}): CommunityDetailMessage => ({ kind: 'communityDetail', id: 'c1', members: [], places: [], events: [], photos: [], ...over })

function renderCard(c: Community, d: CommunityDetailMessage | null) {
  return render(
    <>
      <PopupHost />
      <CommunityModal community={c} detail={d} onJoin={vi.fn()} onRequestToJoin={vi.fn()} onCancelRequest={vi.fn()} onLeave={vi.fn()} onOpenChat={vi.fn()} onClose={vi.fn()} />
    </>
  )
}

describe('community card event start', () => {
  it('writes the day, then the time with AM or PM right after the minutes', () => {
    expect(eventDate(new Date(2026, 11, 11, 0, 0).getTime())).toBe('FRI, DEC 11 @ 12:00AM')
    expect(eventDate(new Date(2026, 11, 10, 16, 30).getTime())).toBe('THU, DEC 10 @ 4:30PM')
    expect(eventDate(new Date(2026, 11, 5, 12, 5).getTime())).toBe('SAT, DEC 05 @ 12:05PM')
  })

  it('shows it on an event row', () => {
    renderCard(community(), detail({ events: [{ id: 'e1', name: 'Launch', startsAt: new Date(2026, 11, 11, 6, 0).getTime() }] }))
    expect(screen.getByText('FRI, DEC 11 @ 6:00AM')).toBeInTheDocument()
  })
})

describe('community card loading', () => {
  it('shows placeholders in the events column and in each tab, and no loading text', async () => {
    renderCard(community(), null)
    // the events column loads with the card, whatever the tab
    const column = screen.getByRole('complementary')
    expect(within(column).getByRole('status', { name: 'Loading' })).toHaveAttribute('aria-busy', 'true')
    for (const tab of ['MEMBERS', 'PLACES', 'PHOTOS']) {
      await userEvent.click(screen.getByRole('tab', { name: tab }))
      expect(screen.getAllByRole('status', { name: 'Loading' })).toHaveLength(2)
    }
    expect(screen.queryByText('Loading…')).toBeNull()
  })

  it('drops them once the card is read', async () => {
    renderCard(community(), detail())
    await userEvent.click(screen.getByRole('tab', { name: 'MEMBERS' }))
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull()
    expect(screen.getByText('No upcoming events.')).toBeInTheDocument()
  })
})

describe('community card place', () => {
  it('writes the like rate beside an icon, with no emoji', async () => {
    renderCard(community(), detail({ places: [{ id: 'pl-1', title: 'Plaza', positions: '3,4', likeRate: 0.87 }] }))
    await userEvent.click(screen.getByRole('tab', { name: 'PLACES' }))
    const rate = screen.getByText('87%')
    expect(rate.textContent).toBe(' 87%')
  })
})
