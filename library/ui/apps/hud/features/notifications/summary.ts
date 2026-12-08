
import { openCommunityModal } from '../communities/CommunityModal'
import { trackCommunityProfileClick } from '@explorer-core/features/communities/analytics'
import { COMMUNITY_REQUEST_NOTIFICATIONS } from '@explorer-core/features/communities/notifications'
import type { AppNotification } from '@explorer-core/engine/protocol'
import type { ChatState, EngineSession, FriendsState, VoiceChatSession } from '../session/useEngineSession'
import { helpUrl } from '../session/PlatformBanDialog'
import { openExternal, type OpenExternalUrl } from '../gallery/reelActions'
import { nativeProfileImage, siteUrl } from '@hud-host'
import { notificationTimeMs } from '@explorer-core/lib/notificationTime'
import { track } from '@explorer-core/lib/analytics'
import { relationshipOf } from '@explorer-core/lib/relationship'
import { openPassport } from '../profile/Passport'
import { openFriendRequest } from '../friends/FriendRequestPopup'
import { peekProfile } from '../session/profileStore'
import { showToast } from '../../design'
import { GIFT_ON_ITS_WAY, giftOf, openGiftReceived } from '../gifting/GiftReceivedPopup'
import { openBackpack } from '../backpack/backpackOpener'
import { inCommunityStream, streamAct, streamLive } from '../voiceChat/callGate'
import giftThumbnail from '../../assets/gifting/gift-thumbnail.png'

function humanize(s: string): string {
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function str(m: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = m[k]
    if (typeof v === 'string' && v) return v
  }
  return undefined
}

function nested(m: Record<string, unknown>, parent: string, ...keys: string[]): string | undefined {
  const p = m[parent]
  if (p && typeof p === 'object') return str(p as Record<string, unknown>, ...keys)
  return undefined
}

export function ago(ts: string): string {
  const t = notificationTimeMs(ts)
  if (t == null) return ''
  const mins = Math.floor((Date.now() - t) / 60000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  if (d >= 30) return Math.floor(d / 30) === 1 ? '1 month ago' : `${Math.floor(d / 30)} months ago`
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function pickImage(m: Record<string, unknown>): string | undefined {
  const image = str(m, 'image', 'thumbnail', 'thumbnailUrl', 'tokenImage', 'profileImageUrl') ?? nested(m, 'sender', 'profileImageUrl', 'image')
  return nativeProfileImage(image)
}

// Friendship notifications carry the OTHER user under metadata.sender (name/avatar) and have no
// metadata.title — show the friend's name + a readable action, mirroring unity-explorer.
const FRIENDSHIP_BODY: Record<string, string> = {
  social_service_friendship_request: 'wants to be your friend!',
  social_service_friendship_accepted: 'accepted your friend request.'
}

const cname = (m: Record<string, unknown>): string => str(m, 'communityName') ?? 'a community'

function tipAmount(m: Record<string, unknown>): string {
  const n = Number(m.amount)
  return Number.isFinite(n) && n > 0 ? `a ${Math.round(n * 100) / 100} MANA` : 'a MANA'
}

function tipSender(m: Record<string, unknown>): string {
  const address = str(m, 'senderAddress')
  if (!address) return 'Someone'
  return peekProfile(address)?.name || `${address.slice(0, 6)}…${address.slice(-4)}`
}

const TEMPLATES: Record<string, (m: Record<string, unknown>) => { title: string; body?: string }> = {
  tip_received: (m) => ({ title: 'New Tip received!', body: `${tipSender(m)} sent you ${tipAmount(m)} tip for one of your scenes!` }),
  transfer_received: (m) => ({ title: 'Gift received', body: `${tipSender(m)} sent you something! ${GIFT_ON_ITS_WAY}` }),
  community_post_added: (m) => ({ title: 'New Community Announcement', body: `A new announcement was posted in ${cname(m)}.` }),
  community_invite_received: (m) => ({ title: 'Community Invite Received', body: `You've been invited to join ${cname(m)}.` }),
  community_voice_chat_started: (m) => ({ title: 'Community Voice Stream Started', body: `${cname(m)} is streaming — click to join.` }),
  community_renamed: (m) => ({ title: 'Community Renamed', body: `${str(m, 'oldName') ?? 'A community'} was renamed to ${str(m, 'newName') ?? cname(m)}.` }),
  community_request_to_join_received: (m) => ({ title: 'Membership Request Received', body: `${str(m, 'userName', 'memberName') ?? 'Someone'} wants to join ${cname(m)}.` }),
  community_request_to_join_accepted: (m) => ({ title: 'Membership Request Accepted', body: `You're now a member of ${cname(m)}.` }),
  community_deleted: (m) => ({ title: 'Community Deleted', body: `${cname(m)} has been deleted.` }),
  community_deleted_content_violation: (m) => ({ title: 'Community Deleted', body: `${cname(m)} was deleted for a content violation.` }),
  community_member_banned: (m) => ({ title: 'Banned from Community', body: `You've been banned from ${cname(m)}.` }),
  community_member_removed: (m) => ({ title: 'Removed from Community', body: `You've been removed from ${cname(m)}.` }),
  community_ownership_transferred: (m) => ({ title: 'Community Ownership Transferred', body: `You're now the owner of ${cname(m)}.` }),
  credits_reminder_claim_credits: () => ({ title: 'Marketplace Credits', body: 'You have Credits waiting to be claimed.' }),
  credits_reminder_complete_goals: () => ({ title: 'Marketplace Credits', body: 'Complete your goals to earn Credits.' }),
  credits_reminder_usage: () => ({ title: 'Marketplace Credits', body: "Don't forget to use your Credits." }),
  credits_reminder_usage_24_hours: () => ({ title: 'Marketplace Credits', body: 'Your Credits expire soon — use them now.' }),
  credits_reminder_do_not_miss_out: () => ({ title: 'Marketplace Credits', body: "Don't miss out on your Credits." }),
  credits_new_season_reminder: () => ({ title: 'New Credits Season', body: 'A new Marketplace Credits season has started.' }),
  banned: () => ({ title: 'You Have Been Banned', body: 'Contact Support for more details.' }),
  ban_warning: () => ({ title: 'Policy Violation Detected', body: 'Your account has been flagged. Contact Support for more details.' }),
  ban_lifted: () => ({ title: 'Your Access Has Been Restored', body: 'Your ban has been lifted, and your account is now active again.' })
}

const DEFAULT_THUMBNAILS: Record<string, string> = {
  transfer_received: giftThumbnail
}

export interface NotificationSummary {
  title: string
  body?: string
  image?: string
  fitImage?: boolean
}

export function summarize(n: AppNotification): NotificationSummary {
  const m = n.metadata
  const own = pickImage(m)
  const fallback = own == null ? DEFAULT_THUMBNAILS[n.type] : undefined
  if (fallback != null) return { ...summarizeText(n), image: fallback, fitImage: true }
  return { ...summarizeText(n), ...(own != null ? { image: own } : {}) }
}

function summarizeText(n: AppNotification): { title: string; body?: string } {
  const m = n.metadata
  if (FRIENDSHIP_BODY[n.type]) {
    return { title: nested(m, 'sender', 'name') ?? str(m, 'title') ?? 'Someone', body: FRIENDSHIP_BODY[n.type] }
  }
  const metaTitle = str(m, 'title')
  if (metaTitle != null) return { title: metaTitle, body: str(m, 'description', 'message') }
  const tmpl = TEMPLATES[n.type]
  if (tmpl) return tmpl(m)
  return { title: humanize(n.type), body: str(m, 'description', 'message', 'name') }
}

export function friendshipTarget(n: AppNotification, friends?: FriendsState): (() => void) | undefined {
  if (!FRIENDSHIP_BODY[n.type]) return undefined
  const address = nested(n.metadata, 'sender', 'address')
  if (address == null) return undefined
  const clicked = (action: () => void): (() => void) => () => {
    track('notification_clicked', { notification_type: 'friends' })
    action()
  }
  if (n.type === 'social_service_friendship_request' && friends) {
    const rel = relationshipOf(friends, address)
    if (rel === 'friend') return clicked(() => { if (!friends.open) friends.toggle() })
    if (rel === 'incoming') {
      const req = friends.received.find((r) => r.address.toLowerCase() === address.toLowerCase())
      return clicked(() => openFriendRequest('received', { address, name: req?.name ?? nested(n.metadata, 'sender', 'name') ?? '', picture: req?.picture, message: req?.message, createdAt: req?.createdAt }))
    }
  }
  return clicked(() => openPassport(address))
}

export function tipTarget(n: AppNotification): (() => void) | undefined {
  if (n.type !== 'tip_received') return undefined
  const address = str(n.metadata, 'senderAddress')
  return address == null ? undefined : () => openPassport(address)
}

export function referralTarget(n: AppNotification): (() => void) | undefined {
  if (n.type === 'referral_invited_users_accepted') {
    const invited = str(n.metadata, 'invitedUserAddress')
    return invited == null ? undefined : () => openPassport(invited)
  }
  if (n.type === 'referral_new_tier_reached') {
    const referrer = str(n.metadata, 'address')
    if (referrer == null) return undefined
    return () => {
      window.open(siteUrl(`/profile/${encodeURIComponent(referrer.toLowerCase())}/referral-rewards`), '_blank', 'noopener')
    }
  }
  return undefined
}

export function banTarget(n: AppNotification, platformBan?: Pick<EngineSession['platformBan'], 'recheck'>, openExternalUrl?: OpenExternalUrl): (() => void) | undefined {
  if (n.type === 'ban_warning') return () => {
    track('open_support')
    openExternal(helpUrl(), openExternalUrl)
  }
  if (n.type === 'banned' && platformBan != null) return () => void platformBan.recheck()
  return undefined
}

export function giftTarget(n: AppNotification): (() => void) | undefined {
  const gift = giftOf(n)
  return gift == null ? undefined : () => openGiftReceived(gift)
}

export function rewardTarget(n: AppNotification): (() => void) | undefined {
  return n.type === 'reward_assignment' ? () => openBackpack('wearables') : undefined
}

/** Joins a live community stream unless the user is already in it, then opens that community's chat. */
export function streamTarget(n: AppNotification, voiceChat?: VoiceChatSession, chat?: ChatState): (() => void) | undefined {
  if (n.type !== 'community_voice_chat_started' || voiceChat == null) return undefined
  const communityId = str(n.metadata, 'communityId')
  if (communityId == null) return undefined
  return () => {
    if (!inCommunityStream(voiceChat.state, communityId)) {
      if (streamLive(voiceChat, communityId, true)) streamAct(voiceChat, { op: 'joinCommunityCall', communityId })
      else showToast('This stream has ended.')
    }
    if (chat == null) return
    const known = chat.communities.find((c) => c.id === communityId)
    chat.openCommunity({
      id: communityId,
      name: known?.name ?? str(n.metadata, 'communityName') ?? '',
      thumbnail: known?.thumbnail ?? str(n.metadata, 'communityImage', 'thumbnail', 'thumbnailUrl') ?? '',
      role: known?.role ?? 'member'
    })
  }
}

export function communityTarget(n: AppNotification): (() => void) | undefined {
  if (!COMMUNITY_REQUEST_NOTIFICATIONS.has(n.type)) return undefined
  const communityId = str(n.metadata, 'communityId')
  if (communityId == null) return undefined
  return () => {
    trackCommunityProfileClick(communityId)
    openCommunityModal(communityId, () => undefined)
  }
}
