// The order in which an email account's offer on Ethereum goes out (market/components/EthereumOffer.tsx): alone among the
// account's purchases and offers from the first step to the post, with what it rests on checked before the approval is
// paid and again before anything is signed. The approval and the fee are the purchase store's; this only says what comes
// after what, so it can be tested without a screen.
import { isShopApiError } from "@shop/api/client";
import type { TradeCreation } from "../lib/trades";
import type { Turn } from "../ethereum/lock";

/** The offer can't go out as it is shown, with what to say. Nothing was signed. */
export class OfferStoppedError extends Error {
  override name = "OfferStoppedError";
}

/** The node answered and refused the offer: it isn't out. `status` is its answer's. */
export class OfferRefusedError extends Error {
  override name = "OfferRefusedError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type EthereumOfferSteps = {
  account: string;
  chainId: number;
  turn: Turn;
  /** Aborts when the dialog closes: nothing is signed or posted after that. What was sent goes on. */
  closed: AbortSignal;
  /** Throws `OfferStoppedError` unless everything the offer rests on is still as it was shown. */
  check(): Promise<void>;
  /** Sends the approval and answers whether it is in place; null when the allowance already covered it. */
  approve: (() => Promise<boolean>) | null;
  /** Reads the allowance again: whether it covers the offer and the open ones now. */
  covered(): Promise<boolean>;
  sign(): Promise<TradeCreation>;
  post(trade: TradeCreation): Promise<unknown>;
};

/**
 * `sent`: the node has it. `stopped`: the approval didn't end in place, and its own screen says why. `unsure`: it was
 * signed and posted, and no answer came: it may be out, and only that same signed offer may be posted again.
 */
export type EthereumOfferEnd = { kind: "sent" } | { kind: "stopped" } | { kind: "unsure"; trade: TradeCreation };

export function sendEthereumOffer({ account, chainId, turn, closed, check, approve, covered, sign, post }: EthereumOfferSteps): Promise<EthereumOfferEnd> {
  return turn(
    account,
    chainId,
    async () => {
      await check();
      // Closed meanwhile, the turn is somebody else's: nothing more is sent.
      closed.throwIfAborted();
      if (approve && !(await approve())) return { kind: "stopped" };
      closed.throwIfAborted();
      // The approval can take minutes: the offers and the allowance are read again, and nothing is signed unless they hold.
      await check();
      closed.throwIfAborted();
      if (!(await covered())) throw new OfferStoppedError("Your MANA authorization changed, so the offer wasn't sent. Check the amounts and send it again.");
      closed.throwIfAborted();
      const trade = await sign();
      closed.throwIfAborted();
      return postOnce(trade, post);
    },
    closed,
  );
}

/** Posts a signed offer. An answer that refuses it throws `OfferRefusedError`; no answer leaves it unsure. */
async function postOnce(trade: TradeCreation, post: EthereumOfferSteps["post"]): Promise<EthereumOfferEnd> {
  try {
    await post(trade);
    return { kind: "sent" };
  } catch (error) {
    if (isShopApiError(error) && error.status >= 400 && error.status < 500) throw new OfferRefusedError(error.message, error.status);
    return { kind: "unsure", trade };
  }
}

/** The node's words for a trade it already has, by its signature (`TradeCreationError::Duplicate`). */
const DUPLICATE_TRADE = "a trade with this signature already exists";

/** The account's open offer on the token, as the node has it: the one that was signed here, another one, or none. */
export type HeldOffer = "this" | "another" | "none";

/**
 * Posts again an offer nobody answered for, unless `held` finds that the first post arrived. Never signs. The node takes one
 * offer of an account on each token, so a 409 says that it has one. By its signature, it is this one, open or ended since.
 * Otherwise `held` says which: another, made elsewhere, stops this one.
 * With none open by then, this one may have arrived and been accepted or cancelled since: nothing says that it wasn't sent.
 */
export function sendAgain({ account, chainId, turn, closed, trade, held, post }: Pick<EthereumOfferSteps, "account" | "chainId" | "turn" | "closed" | "post"> & { trade: TradeCreation; held(): Promise<HeldOffer> }): Promise<EthereumOfferEnd> {
  const another = () => new OfferStoppedError("You have another offer on this, so this one wasn't sent.");
  return turn(
    account,
    chainId,
    async () => {
      const before = await held();
      if (before === "this") return { kind: "sent" };
      if (before === "another") throw another();
      // Closed meanwhile, the turn is somebody else's: it isn't posted behind their back.
      closed.throwIfAborted();
      return postOnce(trade, post).catch(async (error: unknown) => {
        if (!(error instanceof OfferRefusedError) || error.status !== 409) throw error;
        if (error.message === DUPLICATE_TRADE) return { kind: "sent" };
        // Closed meanwhile, nobody waits for the answer.
        closed.throwIfAborted();
        const after = await held();
        if (after === "another") throw another();
        return after === "this" ? { kind: "sent" } : { kind: "unsure", trade };
      });
    },
    closed,
  );
}
