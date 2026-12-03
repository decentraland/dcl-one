import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PlaceCard } from '../../features/places/PlaceCard'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeSession } from '../harness'

const parcel = { id: 'p1', title: 'Plaza', description: '', image: '', positions: ['1,1'], base_position: '1,1', owner: null }
const world = { ...parcel, world: true, world_name: 'plaza.dcl.eth' }

describe('Places browser cards', () => {
  it('keeps the detail and travel actions independent and reads signed votes on interaction', async () => {
    const session = fakeSession()
    const onOpen = vi.fn()
    const onTravel = vi.fn(() => true)
    render(<SessionProvider value={session}><PlaceCard place={parcel} onClick={onOpen} onTravel={onTravel} /></SessionProvider>)
    expect(session.places.readSigned).not.toHaveBeenCalled()
    const title = screen.getByRole('button', { name: 'Plaza' })
    fireEvent.focus(title)
    await waitFor(() => expect(session.places.readSigned).toHaveBeenCalledWith('p1'))
    fireEvent.click(title)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onTravel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Jump in to Plaza' }))
    expect(onTravel).toHaveBeenCalledWith(parcel)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it.each(['password', 'denied'] as const)('keeps direct travel unavailable when the World returns %s', async (access) => {
    const session = fakeSession()
    vi.mocked(session.places.worldAccess).mockResolvedValue(access)
    const onTravel = vi.fn(() => true)
    render(<SessionProvider value={session}><PlaceCard place={world} onClick={vi.fn()} onTravel={onTravel} /></SessionProvider>)
    expect(screen.queryByRole('button', { name: 'Jump in to Plaza' })).toBeNull()
    if (access === 'password') {
      fireEvent.click(await screen.findByRole('button', { name: 'Enter password for Plaza' }))
      expect(onTravel).toHaveBeenCalledWith(world)
    } else {
      expect(await screen.findByText('Invited only')).toBeInTheDocument()
      expect(onTravel).not.toHaveBeenCalled()
    }
    expect(screen.queryByRole('button', { name: 'Jump in to Plaza' })).toBeNull()
  })

  it('keeps onboarding selection independent of votes and travel', () => {
    const session = fakeSession()
    const onPick = vi.fn()
    render(<SessionProvider value={session}><PlaceCard place={world} onClick={onPick} /></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Plaza' }))
    expect(onPick).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
    expect(session.places.worldAccess).not.toHaveBeenCalled()
  })
})
