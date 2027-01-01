// The credits whose purchase this browser ended without buying: it gave them back (credits/credits `cancelUsdIntents`), and
// the node keeps them on hold until they expire. What the node lists as on hold doesn't say which those are: a purchase sent
// and still confirming is listed the same way. For display only, and always against the node's own list.

import type { HeldCredits } from "./credits";

const ended = new Set<string>();
const listeners = new Set<(ids: readonly string[]) => void>();

/** Takes note that the purchases paid with these credits ended here. Never throws, whatever a listener does. */
export function noteEndedCredits(creditIds: readonly string[]): void {
  const added = creditIds.map((id) => id.toLowerCase()).filter((id) => !ended.has(id));
  if (added.length === 0) return;
  for (const id of added) ended.add(id);
  for (const listener of listeners) {
    try {
      listener(added);
    } catch {
      // The others still hear of it.
    }
  }
}

/** Hears the ids of each purchase that ends here. */
export function subscribeEndedCredits(listener: (ids: readonly string[]) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What comes back to the buyer on its own: the whole Credits, and from how many purchases. */
export type ReturningCredits = { credits: number; purchases: number };

/**
 * Of what the node has on hold (`held`, without the purchases seen to go through), the part of purchases that ended without
 * buying: those of `endedIds`. Null when there is none. One still under way, sent, or whose answer was lost is not counted.
 */
export function returningCredits(held: Pick<HeldCredits, "credits" | "purchases"> | undefined, endedIds: ReadonlySet<string>): ReturningCredits | null {
  const back = (held?.purchases ?? []).filter((p) => p.salt !== null && endedIds.has(p.salt.toLowerCase()));
  const credits = Math.min(held?.credits ?? 0, back.reduce((sum, p) => sum + p.credits, 0));
  return credits > 0 ? { credits, purchases: back.length } : null;
}
