import { describe, expect, it } from 'vitest'
import {
  NotificationsDefault,
  NotificationsFriend,
  NotificationsItemAirdropped,
  NotificationsReward,
  NotificationsWorldUnaccessible
} from '../../../foundations/icons/notifications'
import { notificationIcon, notificationMedia } from './notification-media'

const image = 'https://example.org/item.png'

describe('notificationMedia', () => {
  describe('when a notification about content carries an HTTPS image', () => {
    it.each(['item_sold', 'reward_assignment', 'social_service_friendship_request'])(
      'should draw the image for %s',
      (type) => {
        expect(notificationMedia(type, image)).toEqual({ image })
      }
    )
  })

  describe('when a notification is about the account itself', () => {
    it.each([
      'credits_on_demand_granted',
      'governance_announcement',
      'worlds_permission_revoked',
      'rental_started'
    ])('should draw the type icon alone for %s, whatever image it carries', (type) => {
      expect(notificationMedia(type, image)).toEqual({ standalone: true })
    })
  })

  describe('when the image is missing or not served over HTTPS', () => {
    it.each([null, 'http://example.org/item.png', '/item.png'])(
      'should draw the type icon alone instead of %s',
      (supplied) => {
        expect(notificationMedia('item_sold', supplied)).toEqual({ standalone: true })
      }
    )
  })
})

describe('notificationIcon', () => {
  it.each([
    ['credits_on_demand_granted', NotificationsReward],
    ['credits_reminder_usage', NotificationsReward],
    ['item_published', NotificationsItemAirdropped],
    ['item_sold', NotificationsItemAirdropped],
    ['social_service_friendship_request', NotificationsFriend],
    ['worlds_permission_revoked', NotificationsWorldUnaccessible]
  ] as const)('should give %s its type icon', (type, icon) => {
    expect(notificationIcon(type)).toBe(icon)
  })

  it.each([
    ['community_post_added', 'NotificationsCommunity'],
    ['referral_new_tier_reached', 'NotificationsReferralFriend'],
    ['reward_in_progress', 'NotificationsReward']
  ] as const)('should give the %s family its icon', (type, name) => {
    expect(notificationIcon(type).name).toBe(name)
  })

  it.each(['streaming_key_reset', 'governance_announcement', 'worlds_missing_resources'])(
    'should give %s, which the design system draws no icon for, the bell and no image',
    (type) => {
      expect(notificationIcon(type)).toBe(NotificationsDefault)
      expect(notificationMedia(type, image)).toEqual({ standalone: true })
    }
  )

  it('should give an unknown type the bell', () => {
    expect(notificationIcon('unrecognized')).toBe(NotificationsDefault)
    expect(notificationIcon(undefined)).toBe(NotificationsDefault)
  })
})
