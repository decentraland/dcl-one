// Where clicking a notification leads, by its type, as unity-explorer's click handlers route each one:
// one rule for the panel's rows and the new-notification toast.

import type { AppNotification } from '@explorer-core/engine/protocol'
import { eventDestination, type EventDestination } from '@explorer-core/features/events/eventsApi'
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
  /** The signed-in player's address: a badge opens their own passport. */
  selfAddress?: string | null
}

/** Where an event notice's jump-in link (`…/events?id=…&position=x,y&realm=…`) leads: the World its realm names, else
 *  the parcel at its position. A realm that is not a World's name (an old Genesis City event's catalyst) is never
 *  travelled to, as the Events page's jump; the event's parcel is. */
export function eventJump(link: unknown): EventDestination | null {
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
  return (realm != null ? eventDestination({ ...parcel, world: true, server: realm }) : null) ?? eventDestination(parcel)
}

/** An event that started travels to it, as unity-explorer's event notification handler does: its World, or its
 *  parcel in Genesis City. */
export function eventStartTarget(n: AppNotification, map?: NotificationClickContext['map']): (() => void) | undefined {
  if (n.type !== 'events_started' || map == null) return undefined
  const dest = eventJump(n.metadata.link)
  if (dest == null) return undefined
  return () => void (dest.kind === 'world' ? map.changeRealm(dest.realm) : map.teleportToPlace(dest.x, dest.y))
}

/** A badge granted opens the player's own passport on Badges at that badge, as unity-explorer's passport does. */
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
    eventStartTarget(n, ctx.map) ??
    communityTarget(n) ??
    banTarget(n, ctx.platformBan, ctx.openExternalUrl)
  )
}
