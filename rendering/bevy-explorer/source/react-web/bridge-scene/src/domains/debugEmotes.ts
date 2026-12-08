// `/own_emote` (the engine's debug tool, preview mode only): the emotes it gave the player, and the
// wheel slots those sit in. Both stay here for the session and never reach the Backpack's look, so
// the profile never names an emote the wallet does not hold.
// Pure, so the bridge's tests can check it without the scene runtime.
import { itemUrn } from './urns'

let owned: string[] = []
const slots = new Map<number, string>()

// The engine reports item urns in lower case; a slot is asked for by whatever the page holds.
const key = (urn: string): string => itemUrn(urn).toLowerCase()

/** The emote urns in the engine's `/own_emote` reply; none when the text is not that reply. */
export function ownedInReply(reply: string): string[] {
  let body: unknown
  try {
    body = JSON.parse(reply)
  } catch {
    return []
  }
  const emotes = (body as { emotes?: unknown } | null)?.emotes
  return typeof emotes === 'string' ? emotes.split(',').filter((urn) => urn !== '') : []
}

/** Take the engine's list. A slot whose emote is no longer on it is freed. */
export function setDebugEmotes(urns: readonly string[]): void {
  owned = [...new Set(urns.map(key))]
  for (const [slot, urn] of slots) if (!owned.includes(urn)) slots.delete(slot)
}

/** The emotes `/own_emote` gave the player, as item urns. */
export function debugEmotes(): readonly string[] {
  return owned
}

export function isDebugEmote(urn: string): boolean {
  return urn !== '' && owned.includes(key(urn))
}

/** Put a debug emote in a wheel slot. It leaves the slot it was in. */
export function placeDebugEmote(slot: number, urn: string): void {
  const emote = key(urn)
  for (const [at, held] of slots) if (held === emote) slots.delete(at)
  slots.set(slot, emote)
}

/** Take the debug emote out of a wheel slot. False when the slot held none. */
export function clearDebugSlot(slot: number): boolean {
  return slots.delete(slot)
}

/** The wheel as this client shows it: the look's slots (`slotByItem`, item urn to slot) with the
 *  debug emotes over them. An emote of the look that sits under a debug one has no slot here. */
export function withDebugSlots(slotByItem: ReadonlyMap<string, number>): Map<string, number> {
  const shown = new Map([...slotByItem].filter(([, slot]) => !slots.has(slot)))
  for (const [slot, urn] of slots) shown.set(urn, slot)
  return shown
}
