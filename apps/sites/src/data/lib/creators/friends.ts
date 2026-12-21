// The creator's friends, for picking a sale beneficiary, a recipient, a collection owner or a role holder. The node
// lists friends as addresses only, so their names and faces come from its public profiles.
import { fetchMemberProfiles } from '../catalyst/social/member-profiles'
import { fetchFriendsPage } from '../friends/friends'
import { identityOf } from './auth'

export type Friend = {
  address: string
  name: string
  hasClaimedName: boolean
  avatarUrl: string
}

/** The node's largest page; it answers a larger limit with this many. */
const PAGE_SIZE = 100

/** Every friend of the signed-in creator that has a profile, sorted by name. */
export async function fetchFriends(address: string, opts: { signal?: AbortSignal } = {}): Promise<Friend[]> {
  const identity = identityOf(address)
  if (!identity) throw new Error('Not signed in')
  // A set: a friendship made between two reads moves the last friend of a page onto the next one.
  const addresses = new Set<string>()
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await fetchFriendsPage(identity, { limit: PAGE_SIZE, offset }, opts)
    for (const friend of page.addresses) addresses.add(friend)
    if (page.addresses.length === 0 || offset + PAGE_SIZE >= page.total) break
  }
  const profiles = await fetchMemberProfiles([...addresses], opts)
  return [...addresses]
    .flatMap(friend => {
      const profile = profiles[friend]
      if (!profile) return []
      return [{ address: friend, name: profile.name, hasClaimedName: profile.claimed ?? false, avatarUrl: profile.picture ?? '' }]
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}
