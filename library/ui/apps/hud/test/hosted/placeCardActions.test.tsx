import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest'
import { clearPlacesCache } from '@explorer-core/features/places/placesApi'
import * as analytics from '@explorer-core/lib/analytics'
import { setPlaceLike } from '@explorer-core/features/map/mapApi'
import type { EngineSession } from '../../features/session/useEngineSession'
import { PlaceCard } from '../../features/places/PlaceCard'
import { PlacesPage } from '../../features/places/PlacesPage'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeSession } from '../harness'

vi.mock('@explorer-core/features/map/mapApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@explorer-core/features/map/mapApi')>()),
  setPlaceLike: vi.fn()
}))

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
    expect(session.places.worldAccess).not.toHaveBeenCalled()
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'Plaza' }))
    if (access === 'password') {
      fireEvent.click(await screen.findByRole('button', { name: 'Enter password for Plaza' }))
      expect(onTravel).toHaveBeenCalledWith(world)
    } else {
      expect(await screen.findByText('Invited only')).toBeInTheDocument()
      expect(onTravel).not.toHaveBeenCalled()
    }
    expect(screen.queryByRole('button', { name: 'Jump in to Plaza' })).toBeNull()
  })

  it('should check only the focused World and withhold travel until the current wallet receives its own verdict', async () => {
    const session = fakeSession()
    let resolveAccess!: (verdict: 'denied') => void
    vi.mocked(session.places.worldAccess)
      .mockResolvedValueOnce('invited')
      .mockReturnValueOnce(new Promise(resolve => { resolveAccess = resolve }))
    const view = (current: EngineSession) => (
      <SessionProvider value={current}>
        <PlaceCard place={world} onClick={vi.fn()} onTravel={() => true} />
        <PlaceCard place={{ ...world, id: 'p2', title: 'Other World', world_name: 'other.dcl.eth' }} onClick={vi.fn()} onTravel={() => true} />
      </SessionProvider>
    )
    const { rerender } = render(view(session))
    expect(session.places.worldAccess).not.toHaveBeenCalled()
    fireEvent.focus(screen.getByRole('button', { name: 'Plaza' }))
    expect(await screen.findByRole('button', { name: 'Jump in to Plaza' })).toBeInTheDocument()
    expect(session.places.worldAccess).toHaveBeenCalledTimes(1)
    const other = { ...session, profile: { ...session.profile, data: { ...session.profile.data, address: '0xother' } } } as EngineSession
    rerender(view(other))
    expect(screen.queryByRole('button', { name: 'Jump in to Plaza' })).toBeNull()
    expect(vi.mocked(session.places.worldAccess).mock.calls).toEqual([['plaza.dcl.eth'], ['plaza.dcl.eth']])
    await act(async () => resolveAccess('denied'))
    expect(screen.getByText('Invited only')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Jump in to Plaza' })).toBeNull()
  })

  it('should hide an empty confirmed vote total and keep a real zero percent for dislikes alone', async () => {
    const session = fakeSession()
    vi.mocked(setPlaceLike)
      .mockResolvedValueOnce({ likes: 0, dislikes: 0, user_like: false, user_dislike: false })
      .mockResolvedValueOnce({ likes: 0, dislikes: 1, user_like: false, user_dislike: true })
    render(<SessionProvider value={session}><PlaceCard place={{ ...parcel, likes: 1, dislikes: 0 }} onClick={vi.fn()} onTravel={() => true} /></SessionProvider>)
    expect(screen.getByText('100%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Like' }))
    await waitFor(() => expect(screen.queryByText('100%')).toBeNull())
    expect(screen.queryByText('0%')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dislike' }))
    expect(await screen.findByText('0%')).toBeInTheDocument()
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

describe('when the startup lobby opens the recent Places grid', () => {
  const scene = { ...parcel, image: 'https://example.org/plaza.png', contact_name: 'Creator' }
  const places = { open: true, close: vi.fn(), toggle: vi.fn() }
  let teleport: Mock<(x: number, y: number) => 'sent'>
  let closeLobbyPlaces: Mock<() => void>
  let track: MockInstance<typeof analytics.track>

  beforeEach(() => {
    clearPlacesCache()
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      total: url.includes('/worlds') ? 0 : 1,
      data: url.includes('/worlds') ? [] : [scene]
    })))))
    track = vi.spyOn(analytics, 'track').mockImplementation(() => undefined)
    teleport = vi.fn(() => 'sent' as const)
    closeLobbyPlaces = vi.fn()
    const session = { ...fakeSession(), phase: 'lobby' as const }
    render(
      <SessionProvider value={session}>
        <PlacesPage
          places={places}
          profile={session.profile}
          compact={{ onTravel: closeLobbyPlaces }}
          onNavigate={vi.fn()}
          onTeleport={teleport}
          onVisitWorld={() => 'refused'}
        />
      </SessionProvider>
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('should attribute direct travel to the lobby section without recording a detail open', async () => {
    await userEvent.click(screen.getByRole('tab', { name: 'Recent' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Jump in to Plaza' }))
    expect(teleport).toHaveBeenCalledOnce()
    expect(closeLobbyPlaces).toHaveBeenCalledOnce()
    expect(track).toHaveBeenCalledWith('place_jumped_in', expect.objectContaining({
      place_id: parcel.id,
      source: 'lobby',
      from_section: 'places_recent',
      is_startup: true
    }))
    expect(track).not.toHaveBeenCalledWith('place_card_clicked', expect.anything())
  })
})
