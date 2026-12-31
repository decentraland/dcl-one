import { hasName } from '@explorer-core/lib/identity'
import { useProfile, type ProfileSeed } from '../session/profileStore'

/** Who a friend's row or card shows: the profile store's copy once it has one (the engine's, kept
 *  current), and until then the name and face the friends service sent — which only ever seed the
 *  store, so a service that stops sending faces costs one round trip, not the face.
 *  `askOnlyIfNameless` leaves out that round trip for a user the service named. */
export function useFriendIdentity<T extends ProfileSeed>(user: T, askOnlyIfNameless = false): T {
  const known = useProfile(user.address, !askOnlyIfNameless || !hasName(user.name))
  if (known == null) return user
  return {
    ...user,
    name: known.name,
    picture: known.picture ?? user.picture,
    claimed: known.hasClaimedName,
    nameColor: known.nameColor ?? user.nameColor
  }
}
