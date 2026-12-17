export { notificationIcon } from '../../../components/EventEntry/notificationIcon'

// Notifications about the account itself (Credits, governance, Worlds, streaming, rentals, referrals and reward
// campaigns): the image they carry is a type picture of their own, not content, so they draw the type icon alone.
const accountFamilies = [
  'credits_',
  'governance_',
  'worlds_',
  'streaming_',
  'rental_',
  'referral_invited_users_accepted',
  'reward_campaign_'
]

/**
 * What a notification's row draws: its content image (an item, a profile, a community) over HTTPS with the type icon
 * as the badge or, without one and for a notification about the account itself, the type icon alone.
 */
export function notificationMedia(
  type: string,
  image: string | null
): { image?: string; standalone?: boolean } {
  const thumbnail = image && /^https:\/\//i.test(image) ? image : undefined
  if (!thumbnail || accountFamilies.some((family) => type.startsWith(family)))
    return { standalone: true }
  return { image: thumbnail }
}
