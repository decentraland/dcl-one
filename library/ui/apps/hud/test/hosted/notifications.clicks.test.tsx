import { afterEach, describe, it, expect, vi } from 'vitest'

let isNative = false
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => isNative }))
vi.mock('../../features/profile/Passport', () => ({ openPassport: vi.fn() }))
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { pending } from '@explorer-core/lib/analytics'
import type { AppNotification } from '@explorer-core/engine/protocol'
import { ToastHost } from '../../design'
import { setBackpackOpener } from '../../features/backpack/backpackOpener'
import { NotificationsPanel } from '../../features/notifications/NotificationsPanel'
import { openPassport } from '../../features/profile/Passport'
import type { NotificationsState } from '../../features/session/useEngineSession'
import { fakeSession } from '../harness'

function panel(over: Partial<NotificationsState>): NotificationsState {
  return { ...fakeSession().notifications, open: true, markAllRead: vi.fn(), toggle: vi.fn(), ...over }
}

const RECIPIENT = '0x1111111111111111111111111111111111111111'
const notice = (id: string, type: string, metadata: Record<string, unknown>): AppNotification => ({ id, type, timestamp: '2026', read: false, metadata })

afterEach(() => {
  setBackpackOpener(null)
  vi.mocked(openPassport).mockClear()
})

describe('notifications panel clicks', () => {
  it("an event's start travels to the event: a World by its realm, a Genesis City event to its parcel", async () => {
    const map = { ...fakeSession().map }
    const jumpIn = 'https://decentraland.org/jump/events'
    render(
      <NotificationsPanel
        notifications={panel({
          list: [
            notice('w', 'events_started', { title: 'World party started', link: `${jumpIn}?id=e1&position=3%2C4&realm=party.dcl.eth` }),
            notice('g', 'events_started', { title: 'Plaza party started', link: `${jumpIn}?id=e2&position=-10%2C20` }),
            notice('bad', 'events_started', { title: 'Odd party started', link: `${jumpIn}?id=e3&position=1%2C2&realm=https%3A%2F%2Fevil.example` }),
            notice('none', 'events_started', { title: 'Linkless party started' })
          ]
        })}
        map={map}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: /World party started/ }))
    expect(map.changeRealm).toHaveBeenCalledWith('party.dcl.eth')
    expect(map.teleportToPlace).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Plaza party started/ }))
    expect(map.teleportToPlace).toHaveBeenCalledWith(-10, 20)
    // a realm that is not a World's name is never travelled to: the event's parcel is
    await userEvent.click(screen.getByRole('button', { name: /Odd party started/ }))
    expect(map.teleportToPlace).toHaveBeenLastCalledWith(1, 2)
    // a notice with no link leads nowhere
    expect(screen.queryByRole('button', { name: /Linkless party started/ })).toBeNull()
    expect(map.changeRealm).toHaveBeenCalledOnce()
    expect(map.teleportToPlace).toHaveBeenCalledTimes(2)
  })

  it("an event's start that says it is not in a World travels to its parcel, whatever World its link names", async () => {
    const map = { ...fakeSession().map }
    const link = 'https://x.example/jump/events?id=e1&position=3%2C4&realm=party.dcl.eth'
    render(<NotificationsPanel notifications={panel({ list: [notice('g', 'events_started', { title: 'Plaza party started', link, world: false })] })} map={map} />)
    await userEvent.click(screen.getByRole('button', { name: /Plaza party started/ }))
    expect(map.teleportToPlace).toHaveBeenCalledWith(3, 4)
    expect(map.changeRealm).not.toHaveBeenCalled()
  })

  it("an event's start in a World travels to that World, and says so when its link names no valid one", async () => {
    const jumps = (): number => pending().filter((e) => e.event === 'event_jumped_in').length
    const before = jumps()
    const map = { ...fakeSession().map }
    const closeAllPanels = vi.fn()
    const link = 'https://x.example/jump/events?id=e1&position=3%2C4'
    render(
      <>
        <NotificationsPanel
          notifications={panel({
            list: [
              notice('bad', 'events_started', { title: 'Odd party started', link: `${link}&realm=https%3A%2F%2Fevil.example`, world: true }),
              notice('unnamed', 'events_started', { title: 'Unnamed party started', link, world: true }),
              notice('w', 'events_started', { title: 'World party started', link: `${link}&realm=party.dcl.eth`, world: true })
            ]
          })}
          map={map}
          closeAllPanels={closeAllPanels}
        />
        <ToastHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: /Odd party started/ }))
    expect(screen.getAllByText('This event’s world cannot be reached.')).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: /Unnamed party started/ }))
    expect(screen.getAllByText('This event’s world cannot be reached.')).toHaveLength(2)
    expect(map.changeRealm).not.toHaveBeenCalled()
    expect(map.teleportToPlace).not.toHaveBeenCalled()
    expect(closeAllPanels).not.toHaveBeenCalled()
    expect(jumps()).toBe(before)
    await userEvent.click(screen.getByRole('button', { name: /World party started/ }))
    expect(map.changeRealm).toHaveBeenCalledWith('party.dcl.eth')
    expect(map.teleportToPlace).not.toHaveBeenCalled()
  })

  it('travelling to an event closes what is open over the world and is counted; a refused pick does neither', async () => {
    const jumps = (): unknown[] => pending().filter((e) => e.event === 'event_jumped_in').map((e) => e.properties)
    const before = jumps().length
    const link = 'https://x.example/jump/events?id=e1&position=3%2C4&realm=party.dcl.eth'
    const map = { ...fakeSession().map, changeRealm: vi.fn(() => 'refused' as const) }
    const closeAllPanels = vi.fn()
    const list = [notice('w', 'events_started', { title: 'World party started', eventId: 'e1', name: 'World party', link })]
    const view = render(<NotificationsPanel notifications={panel({ list })} map={map} closeAllPanels={closeAllPanels} />)
    await userEvent.click(screen.getByRole('button', { name: /World party started/ }))
    expect(map.changeRealm).toHaveBeenCalledOnce()
    expect(closeAllPanels).not.toHaveBeenCalled()
    expect(jumps()).toHaveLength(before)
    view.rerender(<NotificationsPanel notifications={panel({ list })} map={{ ...map, changeRealm: vi.fn(() => 'sent' as const) }} closeAllPanels={closeAllPanels} />)
    await userEvent.click(screen.getByRole('button', { name: /World party started/ }))
    expect(closeAllPanels).toHaveBeenCalledOnce()
    expect(jumps().slice(before)).toEqual([expect.objectContaining({ event_id: 'e1', event_name: 'World party', event_coords: '(3, 4)', source: 'notification' })])
  })

  it('an event that is over says so and travels nowhere; one with no length of its own still travels', async () => {
    const map = { ...fakeSession().map }
    const closeAllPanels = vi.fn()
    const link = 'https://x.example/jump/events?id=e&position=7%2C8'
    const startsAt = '2026-01-01T10:00:00.000Z'
    render(
      <>
        <NotificationsPanel
          notifications={panel({
            list: [
              notice('over', 'events_started', { title: 'Old party started', link, startsAt, endsAt: '2026-01-01T11:00:00.000Z' }),
              notice('open', 'events_started', { title: 'Endless party started', link, startsAt, endsAt: startsAt })
            ]
          })}
          map={map}
          closeAllPanels={closeAllPanels}
        />
        <ToastHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: /Old party started/ }))
    expect(screen.getByText('This event has ended.')).toBeInTheDocument()
    expect(map.teleportToPlace).not.toHaveBeenCalled()
    expect(closeAllPanels).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Endless party started/ }))
    expect(map.teleportToPlace).toHaveBeenCalledWith(7, 8)
  })

  it("a community's starting event travels to it rather than opening the community", async () => {
    const map = { ...fakeSession().map }
    render(
      <NotificationsPanel
        notifications={panel({ list: [notice('c', 'events_started', { title: 'Community Event starting', communityId: 'c1', link: 'https://x.example/jump/events?id=e&position=7%2C8' })] })}
        map={map}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: /Community Event starting/ }))
    expect(map.teleportToPlace).toHaveBeenCalledWith(7, 8)
  })

  it('a badge opens the own passport on Badges at that badge', async () => {
    const view = render(<NotificationsPanel notifications={panel({ list: [notice('b', 'badge_granted', { id: 'traveler', title: 'New Badge Unlocked!' })] })} selfAddress={RECIPIENT} />)
    await userEvent.click(screen.getByRole('button', { name: /New Badge Unlocked!/ }))
    expect(openPassport).toHaveBeenCalledWith(RECIPIENT, 'badges', 'traveler')
    // with nobody signed in there is no passport of one's own to open
    view.unmount()
    render(<NotificationsPanel notifications={panel({ list: [notice('b', 'badge_granted', { id: 'traveler', title: 'New Badge Unlocked!' })] })} />)
    expect(screen.queryByRole('button', { name: /New Badge Unlocked!/ })).toBeNull()
  })

  it('an event notice without a title says what happened, with the name when it has one', () => {
    render(
      <NotificationsPanel
        notifications={panel({
          list: [
            notice('s', 'events_started', { name: 'Plaza party' }),
            notice('e', 'events_ended', { name: 'Plaza party' }),
            notice('s2', 'events_started', {}),
            notice('e2', 'events_ended', {})
          ]
        })}
      />
    )
    for (const text of ['The event Plaza party has begun!', 'The event Plaza party has ended.', 'An event has begun!', 'An event has ended.']) expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getAllByText('Event started')).toHaveLength(2)
    expect(screen.getAllByText('Event ended')).toHaveLength(2)
  })

  it("a scene ban or its lifting names the place, says what changed and opens nothing", () => {
    render(
      <NotificationsPanel
        notifications={panel({
          list: [notice('ban', 'user_banned_from_scene', { placeTitle: 'Genesis Plaza', userAddress: RECIPIENT }), notice('unban', 'user_unbanned_from_scene', { placeTitle: 'Wonderland' })]
        })}
      />
    )
    expect(screen.getByText('Genesis Plaza')).toBeInTheDocument()
    expect(screen.getByText('Your access to this scene has been restricted by scene admins.')).toBeInTheDocument()
    expect(screen.getByText('Wonderland')).toBeInTheDocument()
    expect(screen.getByText('Your access to this scene has been restored by scene admins.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Genesis Plaza|Wonderland/ })).toBeNull()
  })

  it('a reward that reached the account opens the Backpack on Wearables, by click or Enter; one still in progress opens nothing', async () => {
    const opener = vi.fn()
    setBackpackOpener(opener)
    const reward = (id: string, type: string) => ({ id, type, timestamp: '2026', read: false, metadata: { title: `Reward ${id}` } })
    render(<NotificationsPanel notifications={panel({ list: [reward('a', 'reward_assignment'), reward('b', 'reward_in_progress')] })} />)
    const row = screen.getByRole('button', { name: /Reward a/ })
    await userEvent.click(row)
    row.focus()
    await userEvent.keyboard('{Enter}')
    expect(opener.mock.calls).toEqual([['wearables'], ['wearables']])
    expect(screen.queryByRole('button', { name: /Reward b/ })).toBeNull()
  })

  it('a ban warning opens Support, a ban checks the ban again, and a lifted ban opens nothing', async () => {
    const ban = (type: string) => ({ id: type, type, timestamp: '2026', read: false, metadata: {} })
    const recheck = vi.fn(async () => undefined)
    const openExternalUrl = vi.fn(async (_url: string) => true)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const from = pending().length
    const support = () => pending().slice(from).filter((event) => event.event === 'open_support')
    try {
      render(
        <NotificationsPanel
          notifications={panel({ list: [ban('ban_warning'), ban('banned'), ban('ban_lifted')] })}
          platformBan={{ recheck }}
          openExternalUrl={openExternalUrl}
        />
      )
      expect(support()).toHaveLength(0)
      await userEvent.click(screen.getByRole('button', { name: /Policy Violation Detected/ }))
      expect(open).toHaveBeenCalledOnce()
      expect(open.mock.calls[0][0]).toMatch(/\/help\/$/)
      expect(openExternalUrl).not.toHaveBeenCalled()
      expect(recheck).not.toHaveBeenCalled()
      expect(support()).toHaveLength(1)

      // the native HUD has no tabs: the engine opens the page
      isNative = true
      await userEvent.click(screen.getByRole('button', { name: /Policy Violation Detected/ }))
      expect(openExternalUrl).toHaveBeenCalledOnce()
      expect(openExternalUrl.mock.calls[0][0]).toMatch(/\/help\/$/)
      expect(open).toHaveBeenCalledOnce()
      expect(support()).toHaveLength(2)

      await userEvent.click(screen.getByRole('button', { name: /You Have Been Banned/ }))
      expect(recheck).toHaveBeenCalledOnce()
      expect(screen.queryByRole('button', { name: /Your Access Has Been Restored/ })).toBeNull()
      expect(support().map((event) => event.preAuth)).toEqual([undefined, undefined])
    } finally {
      open.mockRestore()
      isNative = false
    }
  })

  it('Mark all read fires markAllRead (only when unread)', async () => {
    const n = panel({ unread: 2, list: [{ id: 'a', type: 'x', timestamp: '2026', read: false, metadata: {} }] })
    render(<NotificationsPanel notifications={n} />)
    await userEvent.click(screen.getByRole('button', { name: /Mark all read/i }))
    expect(vi.mocked(n.markAllRead)).toHaveBeenCalledTimes(1)
  })

  it('hides Mark all read when nothing is unread', () => {
    render(<NotificationsPanel notifications={panel({ unread: 0 })} />)
    expect(screen.queryByRole('button', { name: /Mark all read/i })).toBeNull()
  })

  it('close button toggles the panel', async () => {
    const n = panel({})
    render(<NotificationsPanel notifications={n} />)
    await userEvent.click(screen.getByRole('button', { name: /Close notifications/i }))
    expect(vi.mocked(n.toggle)).toHaveBeenCalledTimes(1)
  })
})
