// Where clicking a notification leads, by its type: one rule for the panel's rows and the new-notification toast.

import type { AppNotification } from '@explorer-core/engine/protocol'
import { eventDestination, type EventDestination } from '@explorer-core/features/events/eventsApi'
import { track } from '@explorer-core/lib/analytics'
import { DECENTRALAND_DOMAINS } from '@explorer-core/lib/gateway'
import { siteUrl } from '@hud-host'
import { showToast } from '../../design'
import type { ChatState, EngineSession, FriendsState, MapState, VoiceChatSession } from '../session/useEngineSession'
import { openExternal, type OpenExternalUrl } from '../gallery/reelActions'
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

/** Where an event notice's jump-in link (`…/events?id=…&position=x,y&realm=…`) leads: the World its realm names, else
 *  the parcel at its position. A realm that is not a World's name (an old Genesis City event's catalyst) is never
 *  travelled to, as the Events page's jump; the event's parcel is. */
export function eventJump(link: unknown): { dest: EventDestination; x: number; y: number } | null {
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
  const dest = (realm != null ? eventDestination({ ...parcel, world: true, server: realm }) : null) ?? eventDestination(parcel)
  return dest && { dest, x: parcel.x, y: parcel.y }
}

/** Whether the occurrence a notice is about is over. The end of an event with no length of its own is its start,
 *  which says nothing about when it is over. */
function eventEnded({ startsAt, endsAt }: Record<string, unknown>): boolean {
  if (typeof startsAt !== 'string' || typeof endsAt !== 'string') return false
  const end = Date.parse(endsAt)
  return end > Date.parse(startsAt) && end <= Date.now()
}

/** An event that started travels to it: its World, or its parcel in Genesis City. One that is over says so. */
export function eventStartTarget(n: AppNotification, map?: NotificationClickContext['map'], closeAllPanels?: () => void): (() => void) | undefined {
  if (n.type !== 'events_started' || map == null) return undefined
  const jump = eventJump(n.metadata.link)
  if (jump == null) return undefined
  const { dest, x, y } = jump
  return () => {
    if (eventEnded(n.metadata)) return showToast('This event has ended.')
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

/** Use the current deployment's Marketplace routes. Sites redirects these to the Shop.
 * Only the asset identity travels from a notice to the page we open. */
function shopTarget(n: AppNotification, openExternalUrl?: OpenExternalUrl): (() => void) | undefined {
  if (n.type !== 'bid_received' && n.type !== 'bid_accepted' && n.type !== 'item_sold') return
  const link = n.metadata.link
  if (typeof link !== 'string') return
  const site = siteUrl('/')
  let url: URL
  try {
    url = new URL(link, site)
  } catch {
    return
  }
  if (url.username || url.password || (url.origin !== new URL(site).origin && !DECENTRALAND_DOMAINS.some(domain => url.origin === `https://${domain}`))) return
  if (n.type === 'bid_received') {
    if (url.pathname !== '/marketplace/account' || url.searchParams.get('section') !== 'bids') return
    return () => openExternal(siteUrl('/marketplace/account?section=bids'), openExternalUrl)
  }
  if (!/^\/marketplace\/contracts\/0x[0-9a-fA-F]{40}\/(items|tokens)\/\d+$/.test(url.pathname)) return
  return () => openExternal(siteUrl(url.pathname), openExternalUrl)
}

/** The click of a notification, or undefined where its type leads nowhere (or what it needs is missing). */
export function notificationTarget(n: AppNotification, ctx: NotificationClickContext): (() => void) | undefined {
  return (
    shopTarget(n, ctx.openExternalUrl) ??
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
