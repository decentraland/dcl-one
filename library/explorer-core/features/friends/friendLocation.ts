// Where a friend is, for "Jump to Location", as unity-explorer does: the Archipelago stats' parcel first, then the worlds server's world. Null when neither has the friend or a read fails. Mock mode answers from fixed data.

import { PARCEL_METERS } from '../map/atlas'
import { fetchConnectedWorld, fetchPeers } from '../map/mapApi'

export type FriendLocation = { kind: 'parcel'; x: number; y: number } | { kind: 'world'; world: string }

export async function locateFriend(address: string, signal?: AbortSignal): Promise<FriendLocation | null> {
  try {
    const wanted = address.toLowerCase()
    const peer = (await fetchPeers(signal, address)).find((p) => p.address.toLowerCase() === wanted)
    if (peer != null) return { kind: 'parcel', x: Math.floor(peer.x / PARCEL_METERS), y: Math.floor(peer.z / PARCEL_METERS) }
    const world = await fetchConnectedWorld(address, signal)
    return world != null ? { kind: 'world', world } : null
  } catch {
    return null
  }
}
