// The buyer's choice to pay the network fee of a call on the relay's chain that the relay won't carry. The wallet is never
// asked to pay for one that its owner didn't choose here.
import type { Eip1193Provider } from "../../../../../web-core/auth/eip1193";
import { GaslessUnavailableError, isGaslessUnavailable, provedNotSent } from "../chain/metatx";
import { relayRuns } from "../chain/sender";
import { payInstead, type RefusedCall, TOO_LOW_TEXT } from "@shop/checkout/lib/relay-refusal";
import { canPayGasItself } from "@shop/checkout/lib/wallet-kind";
import { assertReviewLive } from "@shop/model/review";
import type { ResolvedLine } from "./cart";
import type { RailContext } from "./rail";

/**
 * What the buyer is asked: `error` says why the relay didn't carry its `call`, the only one that paying for it sends. `lines`:
 * what it buys, at the prices it was confirmed with, for a payment of a cart.
 */
export type FeeRequest = { error: GaslessUnavailableError & { call: RefusedCall }; lines?: readonly ResolvedLine[] };

/** The buyer left it for later: nothing of the call was sent. */
export class FeeDeclinedError extends Error {
  override name = "FeeDeclinedError";
  constructor() {
    super("This payment wasn't sent.");
  }
}

/** The buyer took longer to choose than the node holds the Credits for. */
export class CreditExpiredError extends Error {
  constructor() {
    super("The Credits held for this purchase expired before it was sent, so nothing was bought. Try again.");
    this.name = "CreditExpiredError";
  }
}

/** Asked once the buyer has chosen, right before their wallet is: a call spending expired Credits only costs its fee. */
export function assertCreditsHeld(credits: readonly { expiresAt: number | string }[]): void {
  if (credits.some((c) => Number(c.expiresAt) * 1000 <= Date.now())) throw new CreditExpiredError();
}

/** A sale priced below what the relay takes: nobody signs for it, and waiting doesn't change that. */
export const tooLowToRelay = (): GaslessUnavailableError => new GaslessUnavailableError(TOO_LOW_TEXT, "relayer-rejected", { error: "sale_price_too_low" });

/** Whether paying for it may be offered: nothing was sent, by the relay's own word or because it was never asked, and another way may work. */
export const payable = (e: unknown): e is GaslessUnavailableError =>
  isGaslessUnavailable(e) && (!e.earlierOpen || !!e.call?.exit) && provedNotSent(e) && payInstead({ notSent: true, code: e.refusal?.error, reason: e.detail }) !== null;

/**
 * The wallet that sends `call`, once the relay didn't (`error`). On the relay's chain that is the one its owner chose to pay
 * with (`ctx.payFee`), and without that choice `error` is thrown: the wallet is asked nothing. Off it, no relay runs, and
 * the wallet always sends.
 */
export async function feePayer(ctx: RailContext, call: RefusedCall, error: unknown): Promise<Eip1193Provider> {
  if (!relayRuns(call.chainId, true)) return ctx.provider;
  // One that can't be bought any more says so, whatever the relay did.
  await ctx.check?.();
  if (!payable(error) || ctx.relayOnly || !ctx.payFee || !canPayGasItself(ctx.walletKind)) throw error;
  // Its page may have gone while the relay answered: nobody is left to choose.
  assertReviewLive(ctx.review);
  const payer = await ctx.payFee({ error: Object.assign(error, { call: { ...call, signIn: call.signIn ?? ctx.review.signIn } }) });
  // The choice may have been open for long.
  assertReviewLive(ctx.review);
  if (!payer) throw new FeeDeclinedError();
  return payer;
}
