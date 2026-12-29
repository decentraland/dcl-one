// Where clicking a notification leads, by its type: one rule for the panel's rows and the new-notification toast.

import type { AppNotification } from '@explorer-core/engine/protocol'
import { eventDestination, type EventDestination } from '@explorer-core/features/events/eventsApi'
import { track } from '@explorer-core/lib/analytics'
import { showToast } from '../../design'
import type { ChatState, EngineSession, FriendsState, MapState, VoiceChatSession } from '../session/useEngineSession'
import type { OpenExternalUrl } from '../gallery/reelActions'
import { openPassport } from '../profile/Passport'
import { banTarget, communityTarget, friendshipTarget, giftTarget, referralTarget, rewardTarget, streamTarget, tipTarget } from './summary'

/** What the routes may use: each one that its notification needs and is missing leads nowhere. */
export interface NotificationClickContext {
  friends?: FriendsState
  voiceChat?: VoiceChatSession
  chat?: ChatState
  platformBan?: Pick<EngineSession['platformBan'], 'recheck'>
  openExternalUrl?: OpenExternalUrl
  /** Travels to an event that has started. */
  map?: Pick<MapState, 'teleportToPlace' | 'changeRealm'>
  /** Closes what is open over the world once a travel is under way, so the arrival is on screen. */
  closeAllPanels?: () => void
  /** The signed-in player's address: a badge opens their own passport. */
  selfAddress?: string | null
}

/** Where an event notice's jump-in link (`…/events?id=…&position=x,y&realm=…`) leads. `world`, the notice's own word on
 *  whether its event is in a World, decides as on the Events page: the World the realm names, null when that is not a
 *  World's name, or the parcel at its position. A notice from before the flag leads to the World its realm names, else
 *  to the parcel (the realm of an old Genesis City event is a catalyst). */
export function eventJump(link: unknown, world?: unknown): { dest: EventDestination | null; x: number; y: number } | null {
  if (typeof link !== 'string') return null
  let query: URLSearchParams
  try {
    query = new URL(link).searchParams
  } catch {
    return null
  }
  const [x, y] = (query.get('position') ?? '').split(',').map((v) => (/^\s*-?\d+\s*$/.test(v) ? Number(v) : NaN))
  const realm = query.get('realm')
  const parcel = { world: false, x: x ?? NaN, y: y ?? NaN }
  const named = world === false ? null : eventDestination({ ...parcel, world: true, server: realm })
  const dest = world === true ? named : (named ?? eventDestination(parcel))
  return dest == null && world !== true ? null : { dest, x: parcel.x, y: parcel.y }
}

/** Whether the occurrence a notice is about is over. The end of an event with no length of its own is its start,
 *  which says nothing about when it is over. */
function eventEnded({ startsAt, endsAt }: Record<string, unknown>): boolean {
  if (typeof startsAt !== 'string' || typeof endsAt !== 'string') return false
  const end = Date.parse(endsAt)
  return end > Date.parse(startsAt) && end <= Date.now()
}

/** An event that started travels to it: its World, or its parcel in Genesis City. One that is over, or whose World
 *  cannot be reached, says so. */
export function eventStartTarget(n: AppNotification, map?: NotificationClickContext['map'], closeAllPanels?: () => void): (() => void) | undefined {
  if (n.type !== 'events_started' || map == null) return undefined
  const jump = eventJump(n.metadata.link, n.metadata.world)
  if (jump == null) return undefined
  const { dest, x, y } = jump
  return () => {
    if (eventEnded(n.metadata)) return showToast('This event has ended.')
    if (dest == null) return showToast('This event’s world cannot be reached.', { tone: 'error' })
    const outcome = dest.kind === 'world' ? map.changeRealm(dest.realm) : map.teleportToPlace(dest.x, dest.y)
    if (outcome === 'refused') return
    track('event_jumped_in', { event_id: n.metadata.eventId, event_name: n.metadata.name, event_coords: `(${x}, ${y})`, source: 'notification' })
    if (outcome === 'sent') closeAllPanels?.()
  }
}

/** A badge granted opens the player's own passport on Badges at that badge. */
export function badgeTarget(n: AppNotification, selfAddress?: string | null): (() => void) | undefined {
  if (n.type !== 'badge_granted' || !selfAddress) return undefined
  const badge = typeof n.metadata.id === 'string' && n.metadata.id ? n.metadata.id : undefined
  return () => void openPassport(selfAddress, 'badges', badge)
}

/** The click of a notification, or undefined where its type leads nowhere (or what it needs is missing). */
export function notificationTarget(n: AppNotification, ctx: NotificationClickContext): (() => void) | undefined {
  return (
    friendshipTarget(n, ctx.friends) ??
    tipTarget(n) ??
    giftTarget(n) ??
    rewardTarget(n) ??
    badgeTarget(n, ctx.selfAddress) ??
    referralTarget(n) ??
    streamTarget(n, ctx.voiceChat, ctx.chat) ??
    eventStartTarget(n, ctx.map, ctx.closeAllPanels) ??
    communityTarget(n) ??
    banTarget(n, ctx.platformBan, ctx.openExternalUrl)
  )
}
