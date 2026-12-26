import { useProfile } from '../session/profileStore'

interface Identity {
  address: string
  name: string
  picture?: string
  claimed?: boolean
  nameColor?: { r: number; g: number; b: number }
}

/** Who a friend's row or card shows: the profile store's copy once it has one (the engine's, kept
 *  current), and until then the name and face the friends service sent — which only ever seed the
 *  store, so a service that stops sending faces costs one round trip, not the face.
 *  `askOnlyIfNameless` leaves out that round trip for a user the service named. */
export function useFriendIdentity<T extends Identity>(user: T, askOnlyIfNameless = false): T {
  const known = useProfile(user.address, !askOnlyIfNameless || user.name.trim() === '')
  if (known == null) return user
  return {
    ...user,
    name: known.name,
    picture: known.picture ?? user.picture,
    claimed: known.hasClaimedName,
    nameColor: known.nameColor ?? user.nameColor
  }
}
