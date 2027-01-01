// The MANA an account's offers on one network may take, and the one approval they share. An offer is paid when it is
// accepted, out of the marketplace's allowance, and approving sets that allowance rather than adding to it. So an
// approval for a new offer alone would leave the account's other open offers short: it has to cover all of them.
// The dialog shows these terms before the buyer sends the offer; the write asks for exactly what was shown, or stops.

import { encodeFunctionData } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { pageLocks } from "@web-core/web-lock";
import { shopClient } from "@play/shop/api";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { parseManaWei, type ManaWei } from "@shop/model/money";
import { fetchOpenBidsOf, type Bid } from "@shop/market/lib/api";
import { ERC20_ABI, latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import { typedDataSnapshot } from "@shop/market/lib/intentProvider";
import { ADDRESS, isRecord, lower } from "@shop/market/lib/intentParts";
import { readManaAllowance } from "../lib/mana";
import { bounded, chainSalt, READ_TIMEOUT_MS } from "../lib/tx";
import { isOfferCancelled, offerKey } from "../store/cancelledOffers";

const MAX_UINT256 = (1n << 256n) - 1n;

/** What a new offer's approval rests on, as it was read and shown. */
export type OfferTerms = Readonly<{
  account: string;
  chainId: ChainId;
  /** The marketplace the offers are signed for, which takes the MANA. */
  spender: string;
  /** What the account's open offers there take if all of them are accepted, the new one aside. */
  open: ManaWei;
  /** What the marketplace may already take. */
  allowance: bigint;
}>;

/** The account's open offers couldn't be read. Nothing was asked of the wallet. */
export class OffersUnreadError extends Error {
  override name = "OffersUnreadError";
  constructor() {
    super("We couldn't check your other offers, so the offer wasn't sent. Try again in a moment.");
  }
}

/** The offers or the allowance are no longer the ones the buyer was shown. Nothing was asked of the wallet. */
export class OfferTermsChangedError extends Error {
  override name = "OfferTermsChangedError";
  constructor() {
    super("Your open offers or your MANA authorization changed, so nothing was sent. Check the amounts and send the offer again.");
  }
}

/** Another offer that draws on the same allowance is still going out. Nothing was asked of the wallet. */
export class OfferUnderWayError extends Error {
  override name = "OfferUnderWayError";
  constructor() {
    super("Another of your offers is still being sent, so this one wasn't sent. It may be in another tab, or still waiting for you to confirm it. Finish that one, then send this offer.");
  }
}

/** The browser can't tell whether another offer is going out. Nothing was asked of the wallet. */
export class OfferLockUnavailableError extends Error {
  override name = "OfferLockUnavailableError";
  constructor() {
    super("We couldn't make sure your offers go out one at a time, so this one wasn't sent. Reload the page and try again, or use another browser.");
  }
}

/**
 * Runs `send` as the only offer of this browser's tabs that draws on the allowance in `scope`: two at once would each miss
 * the other, not published yet, and leave the allowance short of both. One that finds another under way is refused rather
 * than left waiting, since the other may sit at its wallet's prompt. Without Web Locks nothing is sent, as Ethereum's
 * purchases do (`ethereum/lock.ts`).
 */
export async function oneOfferAtATime<T>({ account, chainId, spender }: Pick<OfferTerms, "account" | "chainId" | "spender">, send: () => Promise<T>): Promise<T> {
  const locks = pageLocks();
  if (!locks) throw new OfferLockUnavailableError();
  let answered = false;
  try {
    return (await locks.request(`dcl:shop:offer:${chainId}:${spender.toLowerCase()}:${account.toLowerCase()}`, { ifAvailable: true }, (lock) => {
      answered = true;
      if (!lock) throw new OfferUnderWayError();
      return send();
    })) as T;
  } catch (error) {
    throw answered ? error : new OfferLockUnavailableError();
  }
}

/** The new offer and the open ones together; null for a total no approval can carry (nothing, or all of 256 bits). */
export function offerTotal(terms: Pick<OfferTerms, "open">, priceWei: bigint): ManaWei | null {
  const total = terms.open + priceWei;
  return priceWei > 0n && total < MAX_UINT256 ? (total as ManaWei) : null;
}

const isAddress = (value: unknown): value is string => typeof value === "string" && ADDRESS.test(value);
/** The last moment a date can hold, in milliseconds. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/**
 * What one of `account`'s open bids takes from `spender`'s allowance: nothing for a legacy bid (another contract holds its
 * own), a stored one priced in dollars, or one on another chain or marketplace. The rows are the server's, so each field is checked as it came: it throws on
 * one that isn't an open bid of the account, that is neither a trade nor a legacy bid, or whose terms can't be told. The
 * server's clock says which are open: a bid this device's clock has past its date still counts.
 */
function takes(bid: Bid, { account, chainId, spender }: Pick<OfferTerms, "account" | "chainId" | "spender">): bigint {
  if (lower(bid.bidder) !== account || bid.status !== "open" || !Number.isSafeInteger(bid.chainId)) throw new Error("Not an open bid of this account.");
  if (bid.tradeId === undefined) {
    if (!isAddress(bid.bidAddress) || bid.tradeContractAddress !== undefined) throw new Error("Not a legacy bid.");
    return 0n;
  }
  if (typeof bid.tradeId !== "string" || bid.tradeId.trim() === "" || !isAddress(bid.tradeContractAddress) || bid.bidAddress !== undefined) throw new Error("Not a trade.");
  if (bid.chainId !== chainId || lower(bid.tradeContractAddress) !== spender.toLowerCase()) return 0n;
  // Cancelled on the chain, and the server doesn't know yet.
  if (isOfferCancelled(offerKey(bid))) return 0n;
  // Priced in dollars: this Shop doesn't accept it, so it asks for no allowance.
  if (bid.priceInUsd) return 0n;
  const price = parseManaWei(bid.price);
  if (price === null || price <= 0n) throw new Error("A bid without its price.");
  if (!Number.isSafeInteger(bid.expiresAt) || bid.expiresAt <= 0 || bid.expiresAt > MAX_DATE_MS) throw new Error("A bid without its date.");
  return price;
}

/** The MANA `account`'s open offers take from `spender`, every one of them read within `ms` in all. */
export async function readOpenOffers(scope: Pick<OfferTerms, "account" | "chainId" | "spender">, ms = READ_TIMEOUT_MS): Promise<ManaWei> {
  const stop = new AbortController();
  try {
    const open = await bounded(fetchOpenBidsOf(shopClient(), scope.account, isPolygon(scope.chainId) ? "MATIC" : "ETHEREUM", stop.signal), ms);
    const total = open.reduce((sum, bid) => sum + takes(bid, scope), 0n);
    if (total >= MAX_UINT256) throw new Error("More than any approval can carry.");
    return total as ManaWei;
  } catch {
    throw new OffersUnreadError();
  } finally {
    // Out of time: the pages left aren't asked for.
    stop.abort();
  }
}

/** The terms a new offer by `account` on `chainId` goes out under, for the dialog to show. */
export async function readOfferTerms(account: string, chainId: ChainId): Promise<OfferTerms> {
  const scope = { account: account.toLowerCase(), chainId, spender: latestOffChainMarketplace(chainId).address };
  const [open, allowance] = await Promise.all([readOpenOffers(scope), bounded(readManaAllowance(chainId, scope.account, scope.spender), READ_TIMEOUT_MS)]);
  return Object.freeze({ ...scope, open, allowance });
}

/**
 * `provider` for the approval alone: it answers which account it is on, and signs MANA's relayed approve of exactly
 * `amount` for the terms' spender, from the terms' account, which is what the buyer was shown. Anything else is refused.
 * An in-app wallet signs approvals without asking, so this is what holds it. `paid`: the wallet sends that same approve
 * itself instead, once its owner chose to pay the fee.
 */
export function approvingOnly(provider: Eip1193Provider, { account, chainId, spender }: OfferTerms, amount: bigint, paid = false): Eip1193Provider {
  const call = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender as `0x${string}`, amount] });
  const shown = (params: unknown): boolean => {
    const [from, data] = (Array.isArray(params) ? params : []) as unknown[];
    const typed = typedDataSnapshot(data);
    if (!isRecord(typed) || typed.primaryType !== "MetaTransaction" || !isRecord(typed.domain) || !isRecord(typed.message)) return false;
    return (
      lower(from) === account &&
      lower(typed.message.from) === account &&
      lower(typed.domain.verifyingContract) === manaToken(chainId).address &&
      lower(typed.domain.salt) === chainSalt(chainId) &&
      lower(typed.message.functionSignature) === call
    );
  };
  const sent = (params: unknown): boolean => {
    const [tx] = (Array.isArray(params) ? params : []) as unknown[];
    return isRecord(tx) && lower(tx.from) === account && lower(tx.to) === manaToken(chainId).address && lower(tx.data) === call && tx.value === undefined;
  };
  const allowed = ({ method, params }: { method: string; params?: unknown }): boolean => {
    if (method === "eth_accounts") return true;
    if (!paid) return method === "eth_signTypedData_v4" && shown(params);
    return method === "eth_chainId" || method === "eth_getTransactionByHash" || (method === "eth_sendTransaction" && sent(params));
  };
  return {
    ...provider,
    request: async (args) => {
      if (allowed(args)) return provider.request(args);
      throw new Error("This isn't the approval you were shown, so nothing was signed.");
    },
  };
}
