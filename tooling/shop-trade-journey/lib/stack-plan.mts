function step<A extends string>(actor: "a" | "b", action: A, cap: bigint, packed = false) {
  return Object.freeze({ actor, action, cap, packed });
}

// Measured on the local fork: the relay's largest request plus 5%, rounded up to the next 10,000. The README has the numbers.
const itemsCap = 110_000n, manaCap = 120_000n, cancelCap = 120_000n, transferCap = 200_000n, cartCap = 600_000n;
const storeOffCap = 100_000n, marketOffCap = 80_000n, itemsOffCap = 90_000n;
const purchase = Object.freeze([step("b", "store", 130_000n), step("b", "buy", 460_000n)]);
const resale = Object.freeze([step("a", "listing", 0n), step("b", "resale", 450_000n, true)]);
const bid = Object.freeze([step("b", "offer", 0n), step("a", "accept", 450_000n, true)]);
const firstListing = Object.freeze([step("b", "permit-items", itemsCap), step("b", "listing", 0n)]);
const firstOffer = Object.freeze([step("a", "permit-mana", manaCap), step("a", "offer", 0n)]);
const reprice = Object.freeze([step("a", "listing", 0n), step("a", "remove", cancelCap, true), step("a", "reprice", 0n)]);
const removal = Object.freeze([step("a", "listing", 0n), step("a", "remove", cancelCap, true)]);
const handover = Object.freeze([step("a", "transfer", transferCap)]);
const cart = Object.freeze([step("a", "buy", cartCap)]);
const creditItem = Object.freeze([step("a", "credits", 530_000n, true)]), creditCart = Object.freeze([step("a", "credits", 730_000n, true)]);
const revocation = Object.freeze([step("a", "revoke-store", storeOffCap), step("a", "revoke-market", marketOffCap), step("a", "revoke-items", itemsOffCap)]);
// The first cap is provisional. It follows the rule above once the local proof has measured the call.
const firstSale = Object.freeze([step("a", "open-sales", 130_000n), step("a", "sell-new", 0n)]);
const withdrawal = Object.freeze([step("b", "offer", 0n), step("b", "withdraw", cancelCap, true)]);

// `trades` is the exact number that the Shop's book holds at the end, and `publications` how often the indexes are
// published. `permitted`: setup gives both marketplace permissions, or neither. `seller` holds the token.
// A case without a trade ends "given", with the token moved to the other person, "bought", with new copies
// from the Store, or "revoked", with every permission that setup gave turned off.
export type End = "open" | "sold" | "cancelled" | "given" | "bought" | "revoked" | "credited";
function trade(seller: "a" | "b", permitted: boolean, trades: 0 | 1 | 2, publications: 1 | 2 | 3, end: End) {
  return Object.freeze({ seller, buyer: seller === "a" ? "b" as const : "a" as const, permitted, trades, publications, end });
}
export const tradeCases = Object.freeze({
  "UC-02a": trade("b", false, 0, 1, "credited"),
  "UC-07b": trade("b", false, 0, 1, "bought"),
  "UC-07e": trade("b", false, 0, 1, "credited"),
  "UC-11b": trade("a", true, 1, 2, "sold"),
  "UC-13a": trade("b", false, 1, 1, "open"),
  "UC-14a": trade("a", true, 2, 3, "open"),
  "UC-15a": trade("a", true, 1, 2, "cancelled"),
  "UC-16a": trade("b", false, 1, 1, "open"),
  "UC-17a": trade("a", true, 1, 2, "cancelled"),
  "UC-18a": trade("a", true, 1, 2, "sold"),
  "UC-20a": trade("a", false, 0, 1, "given"),
  "UC-21a": trade("a", false, 0, 1, "revoked"),
  "UC-22a": trade("a", false, 1, 1, "open"),
});
export type TradeId = keyof typeof tradeCases;
export const isTrade = (id: string | undefined): id is TradeId => id !== undefined && Object.hasOwn(tradeCases, id);

/** The sale that a case needs before its browser opens. The run makes it with that sale's own guard. */
export const saleFor = (id: string | undefined): TradeId | undefined => id === "UC-34a" ? "UC-18a" : undefined;

/** Whether a step signs a trade for the Shop's book. Every other one is a call that the relay sends. */
export const signsTrade = (action: string) => action === "listing" || action === "offer" || action === "reprice" || action === "sell-new";
/** Whether the case puts a new item of A's own collection on sale. Then A is the creator, and nobody holds a copy. */
export const sellsItem = (id: string) => isTrade(id) && planFor(id).some(part => part.action === "sell-new");
/** What that item costs: 0.2 USD, which the Shop shows as 2 Credits. */
export const salePrice = 2n * 10n ** 17n;
/** Whether the case's page asks for a permission first. */
export const asksPermission = (id: TradeId) => planFor(id).some(part => part.action === "permit-items" || part.action === "permit-mana");
/** How many items the local collection has. The search needs a second one to leave out, and the cart needs two to pay for. */
export const itemsOf = (id: string | undefined) => id === "UC-07b" || id === "UC-07e" || id === "UC-35a" ? 2 : 1;
/** Whether the case's signed trade is an offer for the token, and not its listing. */
export const isOffer = (id: TradeId) => planFor(id).some(part => part.action === "offer");

export function planFor(id: string) {
  switch (id) {
    case "--prove-relay":
    case "UC-01a":
    case "UC-01i": return purchase;
    case "UC-02a": return creditItem;
    case "UC-07b": return cart;
    case "UC-07e": return creditCart;
    case "UC-11b": return resale;
    case "UC-13a": return firstListing;
    case "UC-14a": return reprice;
    case "UC-15a": return removal;
    case "UC-16a": return firstOffer;
    case "UC-17a": return withdrawal;
    case "UC-18a": return bid;
    case "UC-20a": return handover;
    case "UC-21a": return revocation;
    case "UC-22a": return firstSale;
    default: throw Error("Unknown local payment plan");
  }
}

export function storeStep(index: number) {
  const planned = purchase[index];
  if (!planned || planned.actor !== "b") throw Error("Unexpected Store step");
  return planned;
}
