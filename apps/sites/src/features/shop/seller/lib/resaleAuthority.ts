// An email account's resale on the web Shop, behind `dapps-shop-email-trading`: selling a Polygon collection's wearable or
// emote it holds, changing the price of its own listing, taking that listing down, or accepting an offer on it. The node can't tell an email
// account from a browser wallet, so the switch holds where the account signs: its in-app signer signs a resale step (a
// marketplace's permission, the old listing's cancellation, the new listing, an offer's acceptance: `resaleIntent.ts`) only through the web Shop's
// host, which hands it `webShopResale`, and only for the one operation the account's screen reviewed on the press:
//
//  - the screen starts the operation (`reviewResale`): its kind, the account, the chain, the collection and token, the
//    listing it replaces or takes down (its whole cancellation, read and matched before the press) or the offer it takes
//    (its whole acceptance, the same), the new terms (fixed on the press), and whether it showed the permission's disclosure. It is held to the account's in-app sign-in at that moment;
//  - each step's confirmed intent is bound to it (`forResale`), and the signer refuses a resale step that isn't, or that
//    the operation doesn't take, or that differs from it: another collection, token, chain, price, expiry, venue or
//    beneficiary; a permission to anyone but the chain's current marketplace, or one never disclosed; a new listing on
//    an older marketplace, or for more than one use; a cancellation that isn't, byte for byte, the reviewed listing's, an
//    acceptance that isn't the reviewed offer's, or either of a trade whose signature isn't its signer's on its venue; the
//    cancellation of an on-chain order that its book doesn't hold any more as reviewed, or for another turn than the
//    account's next one there. The collection must be one a Decentraland factory deployed, even when only a cancellation
//    is signed;
//  - it holds while the switch is on as this page last read it, the new listing's or the offer's date is still ahead (a
//    removal has none), the sign-in is the same and the screen's review lasts. It is read before the
//    signer is asked, after each of its waits and before its signature is handed back, and the screen reads it again before
//    each hand-over to the relay or the Shop. Once any of them fails, the operation has ended for good.
//
// "Off" is off as this page observed it: a page primed at load keeps the flags it was served until it reloads
// (`remote-flags.ts`), so switching the flag off upstream doesn't stop an open page by itself.

import { REMOTE_FLAG, remoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { recoverTypedDataAddress, type Hex } from "viem";

import type { EmailTradeOp } from "@shop/market/access-rule";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, orderBook } from "@shop/market/lib/contracts";
import type { ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { ASSET_TYPE } from "@shop/market/lib/intentParts";
import { signedTradeTypedData, type IntentClass, type ResaleStep } from "@shop/market/lib/resaleIntent";
import type { SigningIntent } from "@shop/market/lib/signingIntent";
import { isPolygon, type ChainId } from "@shop/model/chain";

import type { ResaleAuthority } from "@/data/lib/auth/shop-wallet";
import { managedSignIn, sameSignIn, type ManagedSignIn } from "@/data/lib/auth/typed-data";
import { WalletError } from "@/data/lib/auth/wallet";

import { readNonce } from "../../market/lib/metaTx";
import { bounded, READ_TIMEOUT_MS } from "../../market/lib/tx";
import { openOrder } from "../../market/purchase/ownListing";

/** The listing an operation replaces or takes down, as read and matched before the press. */
export type ReviewedListing = {
  /** The marketplace it is on, lowercase: any deployed one it was signed for, or the book of an on-chain order. */
  venue: string;
  /** An on-chain order's id; none for a signed listing. */
  order?: string;
  /** In wei: of MANA, or of dollars when `usdPegged`. A listing that replaces it is in MANA either way. */
  priceWei: bigint;
  usdPegged: boolean;
  /** Its expiry as signed, in seconds; an order's as its book holds it. */
  expiration: bigint;
  /** The marketplace call that cancels it, encoded: the whole signed trade, salt and signature included; an order's names its token. */
  cancellation: Hex;
};

/** The offer an operation accepts, as read and matched before the press. */
export type ReviewedOffer = {
  /** The marketplace it was signed on, lowercase: the chain's current one. */
  venue: string;
  /** Who made it, and gets the token. */
  bidder: string;
  priceWei: bigint;
  /** Its expiry as signed, in seconds. */
  expiration: bigint;
  /** The marketplace call that accepts it for the account, encoded: the whole signed trade, salt and signature included. */
  acceptance: Hex;
};

/** What the account's screen reviewed on the press. */
export type ResaleReview = {
  op: EmailTradeOp;
  account: string;
  chainId: ChainId;
  contract: string;
  tokenId: bigint;
  /** The screen showed the marketplace's permission (its operator, the whole collection, until revoked). */
  disclosed: boolean;
  /** The listing replaced (editPrice) or taken down (removeListing). */
  current: ReviewedListing | null;
  /** The new listing (sell, editPrice). */
  next: { priceWei: bigint; expiresAtMs: number } | null;
  /** The offer taken (acceptOffer). */
  offer?: ReviewedOffer | null;
};

/** The steps an operation takes: a sale the permission and the listing; a new price those and the old listing's cancellation; a removal that cancellation; an offer the permission and its acceptance. */
function stepsOf(op: EmailTradeOp): readonly ResaleStep[] {
  switch (op) {
    case "sell":
      return ["grant", "list"];
    case "editPrice":
      return ["grant", "cancel", "list"];
    case "acceptOffer":
      return ["grant", "accept"];
    default:
      return ["cancel"];
  }
}

/** Why an operation ended: the switch went off, its new listing's or its offer's date passed, or its sign-in or the screen's review ended. */
export type ResaleEnd = "off" | "date" | "review";

type Held = { review: Readonly<ResaleReview>; signIn: ManagedSignIn; live: () => boolean; ended: ResaleEnd | null };

// Keyed by object: nothing reading a review or an intent finds them.
const operations = new WeakMap<object, Held>();
const boundTo = new WeakMap<object, Held>();

const OFF = "Selling from this account isn't available right now. Nothing was signed.";
const DATE_PASSED = "The listing's date has passed. Nothing was signed.";
const OFFER_ENDED = "The offer has expired. Nothing was signed.";
const refuse = (message = "This isn't what you confirmed, so nothing was signed."): never => {
  throw new WalletError(message, 4100);
};

/** Whether a listing until `expiresAtMs` is still open at `now`, in the whole seconds the marketplace holds. */
export const dateAhead = (expiresAtMs: number, now: number): boolean => Math.floor(expiresAtMs / 1000) > Math.floor(now / 1000);

/** Whether this page lets an email account trade now: the switch as this page last read it (unread is off). */
export function emailTradingNow(): boolean {
  return remoteFlag(REMOTE_FLAG.emailTrading);
}

/**
 * Starts the operation the account's screen reviewed, on the press, held to `live` (the screen's review) and to the
 * account's in-app sign-in now. Null when this page can't start one: the switch off, no in-app sign-in, a chain or terms
 * outside what an email account may do.
 */
export function reviewResale(review: ResaleReview, live: () => boolean): object | null {
  const signIn = managedSignIn(review.account);
  if (!emailTradingNow() || signIn === null || !isPolygon(review.chainId)) return null;
  // Each operation names exactly what it reviewed: the listing it takes down, the new one, the offer it takes.
  if ((review.op === "sell" || review.op === "editPrice") !== (review.next !== null)) return null;
  if ((review.op === "editPrice" || review.op === "removeListing") !== (review.current !== null)) return null;
  if ((review.op === "acceptOffer") !== !!review.offer) return null;
  const key = Object.freeze({});
  const frozen = Object.freeze({ ...review, account: review.account.toLowerCase(), contract: review.contract.toLowerCase(), current: review.current && Object.freeze({ ...review.current, venue: review.current.venue.toLowerCase() }), next: review.next && Object.freeze({ ...review.next }), offer: review.offer ? Object.freeze({ ...review.offer, venue: review.offer.venue.toLowerCase(), bidder: review.offer.bidder.toLowerCase() }) : null });
  operations.set(key, { review: frozen, signIn, live, ended: null });
  return key;
}

/** Binds a step's confirmed intent to the operation `key` started: the in-app signer signs a resale step only so bound. */
export function forResale<I extends SigningIntent>(confirmed: ConfirmedIntent<I>, key: object): ConfirmedIntent<I> {
  const held = operations.get(key);
  if (!held) throw new Error("No reviewed operation to bind this to.");
  if (boundTo.has(confirmed)) throw new Error("This intent is already bound.");
  boundTo.set(confirmed, held);
  return confirmed;
}

/** Whether the operation `key` started still holds: the switch on, its date ahead, the same sign-in, the review alive. Once not, never again. */
export function resaleHolds(key: object): boolean {
  const held = operations.get(key);
  return !!held && holds(held);
}

/** Why the operation `key` started ended, for good; null while it holds. */
export function resaleEnded(key: object): ResaleEnd | null {
  const held = operations.get(key);
  if (!held) return "review";
  holds(held);
  return held.ended;
}

function holds(held: Held): boolean {
  if (held.ended) return false;
  const { next, offer, account } = held.review;
  const until = next ? next.expiresAtMs : offer ? Number(offer.expiration) * 1000 : null;
  if (!emailTradingNow()) held.ended = "off";
  else if (until !== null && !dateAhead(until, Date.now())) held.ended = "date";
  else if (!sameSignIn(managedSignIn(account), held.signIn) || !held.live()) held.ended = "review";
  return held.ended === null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function checkStep(held: Held, intent: SigningIntent, typed: unknown, step: Extract<IntentClass, { kind: "resale" }>): void {
  const { review } = held;
  if (!stepsOf(review.op).includes(step.step)) refuse();
  if (!same(intent.account, review.account) || step.chainId !== review.chainId || step.contract !== review.contract) refuse();
  if (step.tokenId !== null && step.tokenId !== review.tokenId) refuse();
  switch (intent.kind) {
    case "operatorGrant":
      // The permission, as disclosed: to the chain's current marketplace.
      if (!review.disclosed || !same(intent.operator, latestOffChainMarketplace(review.chainId).address)) refuse();
      return;
    case "listing": {
      const next = review.next;
      // A new listing: on the chain's current marketplace, one use, the exact MANA pressed paid to the seller, until
      // the date pressed (`holds` reads that it is still ahead).
      const domain = (typed as { domain?: { verifyingContract?: unknown } }).domain;
      if (!next || typeof domain?.verifyingContract !== "string" || !same(domain.verifyingContract, latestOffChainMarketplace(review.chainId).address)) refuse();
      if (intent.asset.kind !== "token" || (intent.asset.extra ?? "0x") !== "0x" || intent.uses !== 1) refuse();
      if (intent.price.kind !== "mana" || intent.price.wei <= 0n || intent.price.wei !== next!.priceWei || !same(intent.beneficiary, review.account)) refuse();
      if (intent.expiresAtMs !== next!.expiresAtMs) refuse();
      const expiration = (typed as { message?: { checks?: { expiration?: unknown } } }).message?.checks?.expiration;
      if (Number(expiration) !== Math.floor(next!.expiresAtMs / 1000)) refuse();
      return;
    }
    case "tradeCancel": {
      const current = review.current;
      const { trade } = intent;
      const [take] = trade.received;
      // The listing as read and matched: on its own venue, its signer's, at its price and currency to the seller, to its expiry.
      if (!current || !same(intent.venue, current.venue) || !same(trade.signer, review.account)) refuse();
      if (!take || take.value !== current!.priceWei || BigInt(take.assetType) !== (current!.usdPegged ? ASSET_TYPE.USD_PEGGED_MANA : ASSET_TYPE.ERC20) || !same(take.beneficiary, review.account) || trade.checks.expiration !== current!.expiration) refuse();
      // And that listing alone: the call to sign is the reviewed one, its salt and signature included.
      const call = (typed as { message?: { functionData?: unknown } }).message?.functionData;
      if (typeof call !== "string" || call.toLowerCase() !== current!.cancellation.toLowerCase()) refuse();
      return;
    }
    case "orderCancel": {
      const { current } = review;
      // The token's order on the reviewed book. Which order that is, the call doesn't say: `orderStands` reads it.
      if (!current?.order || !same(intent.venue, current.venue)) refuse();
      const call = (typed as { message?: { functionSignature?: unknown } }).message?.functionSignature;
      if (typeof call !== "string" || call.toLowerCase() !== current!.cancellation.toLowerCase()) refuse();
      return;
    }
    case "offerAccept": {
      const { offer } = review;
      const { trade } = intent;
      const [paid] = trade.sent;
      // The offer as read and matched, on the chain's current marketplace: the only one an email account gives its permission.
      if (!offer || !same(intent.venue, offer.venue) || !same(offer.venue, latestOffChainMarketplace(review.chainId).address) || !same(trade.signer, offer.bidder)) refuse();
      if (!paid || paid.value !== offer!.priceWei || !same(paid.beneficiary, review.account) || trade.checks.expiration !== offer!.expiration) refuse();
      // And that offer alone: the call to sign is the reviewed one, its salt and signature included.
      const call = (typed as { message?: { functionData?: unknown } }).message?.functionData;
      if (typeof call !== "string" || call.toLowerCase() !== offer!.acceptance.toLowerCase()) refuse();
      return;
    }
    default:
      refuse();
  }
}

// The collections a factory confirmed, for the page's life; a failed lookup is not remembered.
const proven = new Set<string>();

async function proveCollection(chainId: ChainId, contract: string): Promise<void> {
  const key = `${chainId}:${contract}`;
  if (proven.has(key)) return;
  const { isDecentralandCollection, trustedRpc } = await import("@/data/lib/creators/chain/collectionFactories");
  let found: boolean;
  try {
    found = await isDecentralandCollection(contract, chainId, trustedRpc());
  } catch {
    refuse("The in-app wallet couldn't check this collection. Try again.");
  }
  if (!found!) refuse("The in-app wallet signs only for Decentraland's contracts.");
  proven.add(key);
}

/** Whether a cancellation's or an acceptance's trade carries its signer's signature on the venue it names. */
async function signedOnVenue(intent: Extract<SigningIntent, { kind: "tradeCancel" | "offerAccept" }>): Promise<boolean> {
  const venue = deployedOffChainMarketplaces(intent.chainId).find((m) => same(m.address, intent.venue));
  if (!venue) return false;
  try {
    const typed = signedTradeTypedData(intent.trade, venue);
    const recovered = await recoverTypedDataAddress({ ...typed, signature: intent.trade.signature } as Parameters<typeof recoverTypedDataAddress>[0]);
    return same(recovered, intent.trade.signer);
  } catch {
    return false;
  }
}

/**
 * Whether the book still holds the reviewed order, at its price and until its date: the call would take down whichever it
 * holds. It must also be signed for the account's turn in that book now: for a later one, it could still run after this order.
 */
async function orderStands({ current, account, chainId, contract, tokenId }: ResaleReview, typed: unknown): Promise<boolean> {
  try {
    const signedFor = (typed as { message: { nonce: string | number | bigint } }).message.nonce;
    const [open, turn] = await Promise.all([
      openOrder(current!.venue, current!.order!, account, { chainId, contractAddress: contract, tokenId: String(tokenId) }),
      bounded(readNonce(orderBook(chainId, current!.venue)!, account), READ_TIMEOUT_MS),
    ]);
    return open !== null && open.price === current!.priceWei && open.expiry === current!.expiration && BigInt(signedFor) === turn;
  } catch {
    return refuse("The in-app wallet couldn't check this listing. Try again.");
  }
}

/**
 * The web Shop's resale gate for the in-app signer (`managedShopProvider`): refuses unless `intent` is a step of the
 * operation its screen reviewed and still holds, and answers the predicate the signer reads until its signature is
 * handed back.
 */
export const webShopResale: ResaleAuthority = async (account, intent, typed, step) => {
  const held = boundTo.get(intent);
  if (!held || !same(held.review.account, account)) return refuse();
  const ended = () => refuse(held.ended !== "date" ? OFF : held.review.offer ? OFFER_ENDED : DATE_PASSED);
  if (!holds(held)) return ended();
  checkStep(held, intent, typed, step);
  await proveCollection(held.review.chainId, held.review.contract);
  if ((intent.kind === "tradeCancel" || intent.kind === "offerAccept") && !(await signedOnVenue(intent))) refuse();
  if (intent.kind === "orderCancel" && !(await orderStands(held.review, typed))) refuse();
  const predicate = () => holds(held);
  if (!predicate()) ended();
  return predicate;
};
