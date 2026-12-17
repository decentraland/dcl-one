import type { ComponentType } from 'react'
import {
  NotificationsCoauthor,
  NotificationsCommunity,
  NotificationsDefault,
  NotificationsFriend,
  NotificationsGift,
  NotificationsItemAirdropped,
  NotificationsLandRented,
  NotificationsNewComment,
  NotificationsProjectEnacted,
  NotificationsProposalFinished,
  NotificationsReferralFriend,
  NotificationsRentPeriodEnd,
  NotificationsReward,
  NotificationsTip,
  NotificationsWorldAccessRestored,
  NotificationsWorldUnaccessible
} from '../../foundations/icons/notifications'
import type { IconProps } from '../../foundations/icons/types'

type Icon = ComponentType<IconProps>

// The design system's notification type icons (Figma `notifications/*`, the round red-to-orange badges): the badge on
// a notification's thumbnail, and the whole picture of a notification about the account itself.
const typeIcons: Record<string, Icon> = {
  badge_granted: NotificationsReward,
  bid_accepted: NotificationsItemAirdropped,
  bid_received: NotificationsItemAirdropped,
  governance_authored_proposal_finished: NotificationsProposalFinished,
  governance_coauthor_requested: NotificationsCoauthor,
  governance_new_comment_on_project_update: NotificationsNewComment,
  governance_new_comment_on_proposal: NotificationsNewComment,
  governance_pitch_passed: NotificationsProjectEnacted,
  governance_proposal_enacted: NotificationsProjectEnacted,
  governance_tender_passed: NotificationsProjectEnacted,
  governance_voting_ended_voter: NotificationsProposalFinished,
  item_sold: NotificationsItemAirdropped,
  land_transfer_received: NotificationsItemAirdropped,
  rental_ended: NotificationsRentPeriodEnd,
  rental_started: NotificationsLandRented,
  royalties_earned: NotificationsItemAirdropped,
  tip_received: NotificationsTip,
  transfer_received: NotificationsGift,
  worlds_access_restored: NotificationsWorldAccessRestored,
  worlds_access_restricted: NotificationsWorldUnaccessible,
  worlds_permission_granted: NotificationsWorldAccessRestored,
  worlds_permission_revoked: NotificationsWorldUnaccessible
}

/** The type icon of a notification: by its type, then by its type's family, then the bell. */
export function notificationIcon(type: string | undefined): Icon {
  const t = type ?? ''
  const own = Object.hasOwn(typeIcons, t) ? typeIcons[t] : undefined
  if (own) return own
  if (t.startsWith('credits_') || t.startsWith('reward_')) return NotificationsReward
  if (t.startsWith('referral_')) return NotificationsReferralFriend
  if (t.startsWith('social_service_friendship')) return NotificationsFriend
  if (t.startsWith('community_')) return NotificationsCommunity
  return NotificationsDefault
}
