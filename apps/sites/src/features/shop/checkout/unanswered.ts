import { groupInFlight } from "@shop/cart/machine";
import type { GroupProgress } from "@shop/model/purchase";

/** What the page says of a MANA payment that went out and has no transaction to follow. */
export const UNANSWERED_TEXT = {
  /** The signed payment was kept: checking again sends that one, which the contract runs at most once. */
  resend: "We didn't get an answer about this payment. Check again to send the same payment once more. It can only be charged once.",
  /** Kept, in a browser that can't prove no other tab is paying (no Web Locks): checking again only looks. */
  check: "We didn't get an answer about this payment. Check again to see if it went through.",
  /** Nothing of it was kept (a cart from before payments were, or the wallet's own transaction): it is never sent again. */
  unknown: "We can't tell whether this payment went through, and it can't be sent again from here. Check My Items to see if it arrived.",
} as const;

/** Which of these a group is, or null for one that isn't waiting on an answer. `canSendAgain`: the browser has Web Locks. */
export function unanswered(group: GroupProgress | undefined, canSendAgain: boolean): keyof typeof UNANSWERED_TEXT | null {
  if (!group || !groupInFlight(group) || group.txHash || group.key.method !== "mana") return null;
  if (!group.payment) return "unknown";
  return canSendAgain ? "resend" : "check";
}
