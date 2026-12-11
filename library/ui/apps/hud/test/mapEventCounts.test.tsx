// The live badge of the event panel (features/map/panel/EventInfo) shows the place's server count,
// and no number at all while the count is unknown (null), never 0.
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { eventOf, placeOf } from '@explorer-core/test/mapFixtures'

vi.mock('@explorer-core/features/map/mapApi', async (importOriginal) => ({ ...(await importOriginal<object>()), setEventAttending: vi.fn() }))

import { EventInfo } from '../features/map/panel/EventInfo'

const LIVE = eventOf({ id: 'e', name: 'Party', x: 0, y: 0, live: true, start_at: '2099-01-01T10:00:00.000Z', total_attendees: 4 })

function show(userCount: number | null): HTMLElement {
  const place = placeOf({ id: 'plaza', title: 'Genesis Plaza', positions: ['0,0'], user_count: userCount })
  const { container } = render(<EventInfo view={{ event: LIVE, place, visit: 1 }} referrer={undefined} onEventChange={() => {}} onJumpIn={() => {}} />)
  return container.querySelector('[class*="eventLiveBadge"]') as HTMLElement
}

describe('map event panel: live count', () => {
  it('shows the count of the place', () => {
    expect(show(7).textContent).toContain('7')
  })

  it('shows zero for a place the server counted as empty', () => {
    expect(show(0).textContent).toContain('0')
  })

  it('shows no number while the count is unknown', () => {
    const badge = show(null)
    expect(badge.textContent).toBe('LIVE')
    expect(screen.queryByText('0')).toBeNull()
  })
})
