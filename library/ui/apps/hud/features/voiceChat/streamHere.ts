import type { ActiveCommunityVoiceChat } from '@explorer-core/engine/protocol'

/** The stream whose places include the player's location (first match wins). A world's parcels never match a Genesis place; nothing matches before the realm is known. */
export function streamHere(chats: ActiveCommunityVoiceChat[], parcel: string, realm: string): ActiveCommunityVoiceChat | null {
  const name = realm.toLowerCase()
  if (name === '') return null
  if (name.endsWith('.eth')) return chats.find((c) => c.worlds.some((w) => w.toLowerCase() === name)) ?? null
  return chats.find((c) => c.positions.includes(parcel)) ?? null
}
