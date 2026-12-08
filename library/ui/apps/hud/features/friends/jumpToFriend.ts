
import type { Friend } from '@explorer-core/engine/protocol'
import { friendJumpClicked, type FriendJumpSource } from '@explorer-core/features/friends/friendAnalytics'
import { locateFriend, type FriendLocation } from '@explorer-core/features/friends/friendLocation'

export function canJumpToFriend(friends: { list: readonly Friend[] }, address: string): boolean {
  const a = address.toLowerCase()
  const friend = friends.list.find((f) => f.address.toLowerCase() === a)
  return friend != null && friend.status !== 'offline'
}

export interface JumpTravel {
  teleportToPlace: (x: number, y: number) => void
  changeRealm: (realm: string) => void
}

let pending: AbortController | null = null

export async function jumpToFriend(
  map: JumpTravel,
  address: string,
  source?: FriendJumpSource
): Promise<FriendLocation | null> {
  pending?.abort()
  const ctl = new AbortController()
  pending = ctl
  const where = await locateFriend(address, ctl.signal)
  if (ctl.signal.aborted) return null
  pending = null
  if (where == null) return null
  if (source != null) {
    friendJumpClicked({
      source,
      startup: false,
      parcel: where.kind === 'parcel' ? where : undefined
    })
  }
  if (where.kind === 'parcel') map.teleportToPlace(where.x, where.y)
  else map.changeRealm(where.world)
  return where
}
