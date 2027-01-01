// from: marketplace@f3956826:webapp/src/modules/bid/sagas.ts, webapp/src/modules/bid/utils.ts,
//       webapp/src/modules/bid/actions.ts (PLACE_BID, ACCEPT_BID, CANCEL_BID, ARCHIVE_BID, UNARCHIVE_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
//
// Bids are MANA only (SHOP.md: every secondary sale, and an offer on a token is one). A bid is a signed
// off-chain trade the owner accepts on the marketplace; a legacy bid (no trade id) lives on the old Bid
// contract, accepted by sending the token to it and cancelled there. No credit, top-up or credits+MANA
// option exists anywhere in this module.

import { sameAddress } from "@shop/model/address";
import { liveWhile, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { encodeFunctionData } from "viem";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { parseManaWei, type ManaWei } from "@shop/model/money";
import { collectionV2, LEGACY_ACCEPT_BID_ABI, LEGACY_BID, LEGACY_BID_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI, marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, frozenCopy, intentProvider, type ConfirmedIntent } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import type { SigningIntent } from "@shop/market/lib/signingIntent";
import { isContractSignature, ZERO_ADDRESS } from "@shop/market/lib/intentParts";
import type { Bid } from "@shop/market/lib/api";
import type { EthereumAction } from "@shop/market/lib/ethereumActions";
import { ensureManaAllowance, readManaAllowance, readManaBalance } from "../lib/mana";
import { MIN_RELAYED_SALE_WEI, sendMetaTransaction } from "../lib/metaTx";
import { acceptTrade, cancelTrade, createBidTrade, ensureApproval, fetchTrade, onChainTrade, postingWith, postTrade, relayAcceptTrade, signedBySigner, TRADE_ASSET, TradeNotFoundError, type CancelMode, type Trade } from "../lib/trades";
import { readSince } from "../lib/readSince";
import { refuseReported } from "../lib/reported";
import { readContract } from "../lib/rpc";
import { bounded, isTxPending, OutcomeUnknownError, READ_TIMEOUT_MS, sendCall, waitForReceipt, walletAccount, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { minedThrough } from "@web-core/shop-rpc";
import type { ReviewedOffer } from "../../seller/lib/resaleAuthority";
import { offerEnd, refuseMovedToken } from "./listingEnded";
import { guardStep } from "./outcome";
import { approvingOnly, offerTotal, OfferTermsChangedError, oneOfferAtATime, readOpenOffers, type OfferTerms } from "./offerAllowance";

export type BidTarget = { contractAddress: string; chainId: ChainId } & ({ tokenId: string } | { itemId: string });

/** The progress a bid placement reports, so the page can say which wallet prompt is which. */
/** `clearing`: an earlier MANA allowance that falls short goes to zero first, on Ethereum alone. */
export type BidPhase = "clearing" | "approving" | "signing" | "publishing";

export const DEFAULT_BID_DAYS = 30;
/** On Ethereum ending an offer before its date costs a network fee, so it lasts less unless the buyer says otherwise. */
export const DEFAULT_ETHEREUM_BID_DAYS = 7;

/** marketplace `isBidTrade`: an off-chain bid carries its trade id. */
export function isBidTrade(bid: Bid): boolean {
  return typeof bid.tradeId === "string" && bid.tradeId.length > 0;
}

/** What an offer and its approval are sent with. */
type BidApproval = {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  /** The bidder who confirmed it: a wallet on another account approves and signs nothing. The wallet's own when absent. */
  account?: string;
  target: BidTarget;
  priceWei: bigint;
  /** What the bidder was shown of the approval before sending this; on Polygon no bid goes out without it. */
  terms: OfferTerms | null;
  /** On Polygon, its bidder chose to send the approval from the wallet and pay the fee. */
  paid?: boolean;
  onPhase?: (phase: BidPhase) => void;
  wait?: WaitOptions;
};

/**
 * Lets the marketplace take the MANA this bid needs, then runs `then`. On Polygon the approval covers the bidder's other
 * open bids too, and is exactly what `terms` showed: when the open bids, or whether an approval is needed, are no longer
 * as shown, it throws with nothing asked of the wallet (`offerAllowance.ts`), as it does while another bid on that
 * allowance is going out. There an approval whose answer was lost throws `OutcomeUnknownError`. Elsewhere it is this bid's
 * MANA alone. `approved`: the bidder already authorized it in a step of its own, so one that falls short now throws instead
 * of asking again.
 */
async function withApproval<T>(opts: BidApproval & { approved?: boolean }, then: () => Promise<T>): Promise<T> {
  const { chainId } = opts.target;
  const spender = latestOffChainMarketplace(chainId).address;
  const { target } = opts;
  // An offer for any copy of an item names no token to look at.
  const beforeAsk = "tokenId" in target ? () => refuseReported(target) : undefined;
  const approval = { review: opts.review, chainId, spender, wait: opts.wait, beforeAsk };
  if (!isPolygon(chainId)) {
    if (!opts.approved) opts.onPhase?.("approving");
    await ensureManaAllowance({
      ...approval,
      provider: opts.provider,
      owner: opts.account,
      amount: opts.priceWei,
      onShort: () => {
        if (opts.approved) throw new OfferTermsChangedError();
      },
      onStep: (step) => opts.onPhase?.(step === "clear" ? "clearing" : "approving"),
    });
    return then();
  }
  const { terms } = opts;
  const amount = terms && offerTotal(terms, opts.priceWei);
  if (!terms || amount === null || terms.chainId !== chainId || terms.spender !== spender) throw new OfferTermsChangedError();
  // Alone from the read of the open bids until `then` is done.
  return oneOfferAtATime(terms, async () => {
    await guardStep(approvingOnly(opts.provider, terms, amount, opts.paid), (to) =>
      ensureManaAllowance({
        ...approval,
        ...to,
        paid: opts.paid,
        owner: terms.account,
        amount,
        before: async () => {
          if ((await readOpenOffers(terms, opts.wait?.readTimeoutMs)) !== terms.open) throw new OfferTermsChangedError();
        },
        onShort: () => {
          // It covered them all when it was shown, so no approval was announced.
          if (opts.approved || terms.allowance >= amount) throw new OfferTermsChangedError();
          opts.onPhase?.("approving");
        },
      }),
    );
    return then();
  });
}

/** The approval of a bid as a step of its own, for a bidder who signs the bid in the next one. */
export function approveBid(opts: BidApproval): Promise<void> {
  return withApproval(opts, async () => {});
}

/**
 * PLACE_BID: allow the marketplace to take the MANA when the bid is accepted (`withApproval`), sign the bid trade, post it.
 * Returns the stored trade.
 */
export async function placeBid(opts: BidApproval & {
  expiresAtMs: number;
  fingerprint?: string;
  /** Its MANA was authorized by `approveBid`: nothing more is approved here. */
  approved?: boolean;
}): Promise<Trade> {
  return withApproval(opts, async () => {
    opts.onPhase?.("signing");
    const trade = await createBidTrade({
      provider: opts.provider,
      review: opts.review,
      account: opts.account,
      asset: opts.target,
      priceWei: opts.priceWei,
      expiresAtMs: opts.expiresAtMs,
      fingerprint: opts.fingerprint,
    });
    opts.onPhase?.("publishing");
    return postTrade(trade, { review: opts.review });
  });
}

/** The offer to send isn't the one its owner confirmed. Nothing was asked of the wallet. */
export class OfferMismatchError extends Error {
  override name = "OfferMismatchError";
  constructor() {
    super("This offer isn't the one you confirmed, so nothing was sent. Go back and review it again.");
  }
}

/** What the bidder reads when their offer can't be confirmed as the one they signed. */
export const OFFER_UNCONFIRMED_TEXT = "We couldn't confirm that this is the offer you signed. Refresh to check it again.";

/**
 * The signed offer isn't the one its row shows any more (another amount, date, token or signature under the same id), or
 * can't be shown exactly or checked: found while its cancellation is prepared, before anything is confirmed or asked of the
 * wallet. It doesn't say that nothing was sent: an earlier cancellation may have gone out before the page was reloaded.
 */
export class OfferChangedError extends Error {
  override name = "OfferChangedError";
  constructor() {
    super(OFFER_UNCONFIRMED_TEXT);
  }
}

/**
 * The offer can't be accepted any more: it was withdrawn, taken or expired. Nothing was asked of the wallet. The message is
 * for who cancels it: it doesn't say that nothing was sent, since an earlier cancellation may have closed it.
 */
export class OfferClosedError extends Error {
  override name = "OfferClosedError";
  /** `permissionAnswered`: the wallet signed or sent the Marketplace's permission in this attempt, before the offer ran out. */
  constructor(readonly permissionAnswered = false) {
    super("This offer isn't open any more, so there's nothing left to cancel.");
  }
}

/** The chain has the offer as cancelled already, which the node's index learns later: what its bidder wanted is done. */
export class OfferCancelledError extends OfferClosedError {
  override name = "OfferCancelledError";
}

/**
 * `review`, live only while the offer is open: every write reads it after its own wallet and chain reads, right before the
 * wallet is asked, and again before the relay is handed a signature. `expired` names the end of an open offer, so that the
 * attempt doesn't read as a changed confirmation.
 */
function whileOpen(review: ReviewToken, closed: () => boolean, expired: () => OfferClosedError) {
  return {
    review: liveWhile(review, () => !closed()),
    closing: <T>(run: Promise<T>) =>
      run.catch((e: unknown) => {
        throw e instanceof ReviewEndedError && review.live() && closed() ? expired() : e;
      }),
  };
}

/**
 * The offer sets conditions the Shop doesn't meet: it takes effect later, or only for the accounts or the checks it names.
 * The marketplace would refuse the acceptance after the owner paid for its permission. Nothing was asked of the wallet.
 */
export class OfferConditionsError extends Error {
  override name = "OfferConditionsError";
  constructor() {
    super("This offer has conditions the Shop can't meet, so nothing was sent.");
  }
}

/** The offer starts in a few minutes by this device's clock: the marketplace refuses it until then, so nothing was sent. */
export class OfferNotYetEffectiveError extends Error {
  override name = "OfferNotYetEffectiveError";
  constructor() {
    super("This offer isn't in effect yet, so nothing was sent.");
  }
}

/**
 * Whether `trade` is `bid`, the offer its owner confirmed: the bidder pays its exact price in MANA, once, and gets that one
 * token. The two are read apart, and the marketplace takes whatever the trade says.
 */
function isBidsTrade(trade: Trade, bid: Bid): boolean {
  const [paid, ...morePaid] = trade.sent;
  const [given, ...moreGiven] = trade.received;
  const price = acceptablePrice(bid);
  return (
    trade.id === bid.tradeId &&
    trade.type === "bid" &&
    trade.chainId === bid.chainId &&
    sameAddress(trade.signer, bid.bidder) &&
    !!paid &&
    morePaid.length === 0 &&
    paid.assetType === TRADE_ASSET.ERC20 &&
    sameAddress(paid.contractAddress, manaToken(bid.chainId).address) &&
    price !== null &&
    parseManaWei(paid.amount) === price &&
    !!given &&
    moreGiven.length === 0 &&
    given.assetType === TRADE_ASSET.ERC721 &&
    sameAddress(given.contractAddress, bid.contractAddress) &&
    given.tokenId === bid.tokenId &&
    // What an Estate held when the offer was made: the marketplace refuses it over anything else. Other tokens carry none.
    (given.extra || "0x").toLowerCase() === (bid.fingerprint || "0x").toLowerCase() &&
    // Without one the marketplace gives it to the signer.
    (!given.beneficiary || sameAddress(given.beneficiary, ZERO_ADDRESS) || sameAddress(given.beneficiary, bid.bidder))
  );
}

/** A time in milliseconds as the contracts hold it. */
const wholeSeconds = (ms: number) => Math.floor(ms / 1000);

/**
 * How far ahead of this device's clock an offer's start may be and still be a moment away rather than a condition: the
 * bidder's device dated it, and the two clocks can differ by that much.
 */
export const EFFECTIVE_SKEW_MS = 5 * 60_000;

/**
 * A trade's own conditions that the Shop doesn't meet when it accepts it now: it starts later than clocks differ by, or
 * names who may take it. A start a moment away is `startsSoon`.
 */
function hasOwnConditions(trade: Trade): boolean {
  const { effective, allowedRoot, externalChecks } = trade.checks;
  return !Number.isSafeInteger(effective) || wholeSeconds(effective) > wholeSeconds(Date.now() + EFFECTIVE_SKEW_MS) || !/^(0x)?0*$/i.test(allowedRoot || "0x") || (externalChecks ?? []).length > 0;
}

/** The trade ends when its row says: the contract holds whole seconds, so the two are the same second. */
const endsAsShown = (trade: Trade, bid: Bid): boolean => Number.isSafeInteger(trade.checks.expiration) && wholeSeconds(trade.checks.expiration) === wholeSeconds(bid.expiresAt);

/** What an email account accepts: an offer with no conditions, for one use and with no proof, which its bidder doesn't sign. */
const plainOffer = (trade: Trade): boolean => !hasOwnConditions(trade) && trade.checks.uses === 1 && (trade.checks.allowedProof ?? []).length === 0;

/**
 * The trade starts after this device's now, by no more than clocks differ by. The marketplace refuses it even a second
 * early, and this clock may be the one behind: it is tried again later, never sent now.
 */
const startsSoon = (trade: Trade) => wholeSeconds(trade.checks.effective) > wholeSeconds(Date.now());

/**
 * A legacy bid names itself by an id, and the Bid contract pays what it holds under it: that has to be the bidder, the price,
 * the token and the expiry its owner confirmed, and still open. `OfferClosedError` when the contract holds it no more: it
 * deletes a bid that is cancelled or replaced by its bidder's next one, and every bid on a token that sells. An id it no
 * longer holds gives index 0, where another bid may sit, and a token with no bids left refuses every index.
 */
async function readLegacyBid(bid: Bid, contract: string): Promise<readonly [string, string, bigint, bigint]> {
  if (!bid.blockchainId || !bid.tokenId) throw new OfferMismatchError();
  const read = (functionName: "bidCounterByToken" | "bidIndexByBidId" | "getBidByToken", args: readonly unknown[]) =>
    bounded(readContract({ chainId: bid.chainId, address: contract, abi: LEGACY_BID_ABI, functionName, args }), READ_TIMEOUT_MS);
  const unread = () => new Error("We couldn't check this offer on chain, so nothing was sent. Try again in a moment.");
  let held: readonly [string, string, bigint, bigint];
  try {
    const tokenId = BigInt(bid.tokenId);
    const [count, index] = (await Promise.all([read("bidCounterByToken", [bid.contractAddress, tokenId]), read("bidIndexByBidId", [bid.blockchainId])])) as [bigint, bigint];
    if (index >= count) throw new OfferClosedError();
    held = (await read("getBidByToken", [bid.contractAddress, tokenId, index])) as readonly [string, string, bigint, bigint];
  } catch (error) {
    if (error instanceof OfferClosedError) throw error;
    throw unread();
  }
  if (held[0].toLowerCase() !== bid.blockchainId.toLowerCase()) throw new OfferClosedError();
  return held;
}

async function checkLegacyBid(bid: Bid, contract: string): Promise<void> {
  const [, bidder, price, expiresAt] = await readLegacyBid(bid, contract);
  if (!sameAddress(bidder, bid.bidder) || price !== acceptablePrice(bid)) throw new OfferMismatchError();
  if (expiresAt <= BigInt(wholeSeconds(Date.now()))) throw new OfferClosedError();
  if (!Number.isSafeInteger(bid.expiresAt) || expiresAt !== BigInt(wholeSeconds(bid.expiresAt))) throw new OfferMismatchError();
}

/**
 * What an email account sends on Ethereum to accept `bid` for its `token`: the acceptance of exactly the offer its row shows,
 * with the permission its marketplace needs over the collection. Nothing is asked for an offer that isn't the row's, that its
 * bidder didn't sign, that is the account's own, or that the marketplace would refuse; a legacy one is taken by another contract.
 * `sent`: whether this acceptance went out already. One that did is given back whatever its offer is now, to be followed.
 */
export async function prepareAcceptance(bid: Bid, token: { contractAddress: string; tokenId: string; chainId: number }, account: string, sent?: (accept: Extract<EthereumAction, { name: "acceptOffer" }>) => boolean): Promise<{ accept: Extract<EthereumAction, { name: "acceptOffer" }>; allow: Extract<EthereumAction, { name: "allowSales" }> }> {
  const price = acceptablePrice(bid);
  if (price === null || !isBidTrade(bid) || sameAddress(bid.bidder, account) || !sameAddress(bid.contractAddress, token.contractAddress) || bid.tokenId !== token.tokenId || bid.chainId !== token.chainId) throw new OfferMismatchError();
  const trade = frozenCopy(
    await fetchTrade(bid.tradeId!).catch((e: unknown) => {
      throw e instanceof TradeNotFoundError ? new OfferClosedError() : e;
    }),
  );
  const market = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  if (!market || !sameAddress(market.address, bid.tradeContractAddress) || !isBidsTrade(trade, bid) || !endsAsShown(trade, bid)) throw new OfferMismatchError();
  const [marketplace, owner, contract] = [market.address.toLowerCase(), account.toLowerCase(), token.contractAddress.toLowerCase()];
  const prepared = () => ({
    accept: { name: "acceptOffer" as const, args: { marketplace, token: { contract, tokenId: BigInt(token.tokenId) }, price, trade: onChainTrade(trade, owner) as unknown as OnChainTrade } },
    allow: { name: "allowSales" as const, args: { owner, collection: contract, marketplace } },
  });
  const signed = isContractSignature(trade.signature);
  if (signed && sent?.(prepared().accept)) return prepared();
  if (wholeSeconds(trade.checks.expiration) <= wholeSeconds(Date.now())) throw new OfferClosedError();
  if (!plainOffer(trade)) throw new OfferConditionsError();
  if (startsSoon(trade)) throw new OfferNotYetEffectiveError();
  // One the contract would refuse is found here, before the permission is paid for.
  if (!signed || !(await signedBySigner(trade))) throw new OfferMismatchError();
  return prepared();
}

/** Why a bidder can't pay: it holds less MANA than it offered (`balance`), lets the contract take less (`permission`), or `both`. */
export type BidderShort = "balance" | "permission" | "both";

/** The bidder can't pay the offer now, so accepting it would fail. Nothing more was asked of the wallet. */
export class BidderShortError extends Error {
  override name = "BidderShortError";
  constructor(readonly short: BidderShort) {
    super("The buyer can't pay this offer right now.");
  }
}

/** What the bidder has to pay when an offer is accepted. `spender`: the contract that takes it, by the bidder's permission. */
export type OfferPayment = { chainId: ChainId; bidder: string; spender: string; priceWei: bigint };

/** What `bid`'s bidder has to pay, by its row; null when its price, or the contract that takes it, can't be told. */
export function offerPayment(bid: Bid): OfferPayment | null {
  const priceWei = acceptablePrice(bid);
  const spender = isBidTrade(bid) ? bid.tradeContractAddress : LEGACY_BID[bid.chainId]?.address;
  return priceWei === null || !spender ? null : { chainId: bid.chainId, bidder: bid.bidder, spender, priceWei };
}

/**
 * Why the bidder can't pay now, or null when it can. The MANA it holds and what it lets the contract take are read as of one
 * block, never before the last one in which this page saw a transaction mined. Throws when they can't be read in time.
 */
export async function readBidderShort({ chainId, bidder, spender, priceWei }: OfferPayment, wait?: WaitOptions): Promise<BidderShort | null> {
  const ms = wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  const read = (block?: bigint) => Promise.all([readManaBalance(chainId, bidder, block), readManaAllowance(chainId, bidder, spender, block)]);
  const [held, allowed] = await bounded(readSince(chainId, minedThrough(chainId), read, ms, wait?.sleep), ms);
  if (held < priceWei) return allowed < priceWei ? "both" : "balance";
  return allowed < priceWei ? "permission" : null;
}

/** Throws `BidderShortError` when the bidder can't pay now; a read that fails throws as itself. */
async function checkBidderPays(payment: OfferPayment, wait?: WaitOptions): Promise<void> {
  const short = await readBidderShort(payment, wait);
  if (short) throw new BidderShortError(short);
}

/** The token is on sale, so its listing is removed before an offer for it is accepted. Nothing more was asked of the wallet. */
export class TokenListedError extends Error {
  override name = "TokenListedError";
  constructor() {
    super("This item is on sale. Remove the listing to accept this offer.");
  }
}

/** `approve`: the marketplace may take the collection's tokens. `accept`: the token goes to the bidder. */
export type AcceptStep = "approve" | "accept";

/**
 * ACCEPT_BID: the owner sends the token and receives the bid's MANA. An off-chain bid needs the marketplace
 * approved for the collection first (once); a legacy bid is accepted by transferring the token to the Bid
 * contract with the bid id as data.
 */
export async function acceptBid(opts: {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  bid: Bid;
  /** The token its owner is giving, as the page names it. */
  token: { contractAddress: string; tokenId: string; chainId: number };
  /** The owner who confirmed it: every write is that account's, read again right before it, or is not sent. None, nothing is. */
  account: string;
  /** The token isn't on sale: throws when it is (`TokenListedError`), or can't be told. Read before each of its two writes. */
  checkToken: () => Promise<void>;
  /**
   * Whether the review said that the marketplace's permission is, or may be, asked for. When it didn't, a missing permission
   * throws `ApprovalNotShownError` and nothing is asked: the owner sees what it covers first.
   */
  approvalShown: boolean;
  /** `authorizeAcceptance` gave it a moment ago: a node that doesn't show it yet is asked again before it counts as missing. */
  authorized?: boolean;
  /** Which of its two writes the wallet is about to be asked for: the permission only when it is missing. */
  onStep?: (step: AcceptStep) => void;
  /** The permission went through in this attempt, and stays whatever follows. */
  onPermission?: () => void;
  /** It is missing now, whatever an earlier attempt was given. */
  onPermissionMissing?: () => void;
  onSubmitted?: (hash: string) => void;
  /** Its owner chose to send it from the wallet and pay the fee. Without it, on Polygon only the relay sends it. */
  paid?: boolean;
  wait?: WaitOptions;
}): Promise<string> {
  return sellToOffer(opts);
}

/**
 * The first of an acceptance's two steps, alone: gives the marketplace of `bid` the permission it needs over the collection,
 * after the checks of an acceptance, and accepts nothing. Resolves once the permission is there, given now or before.
 * An offer on the older contract needs none, so it throws `OfferMismatchError`.
 */
export async function authorizeAcceptance(opts: Omit<Parameters<typeof acceptBid>[0], "approvalShown" | "authorized" | "onSubmitted">): Promise<void> {
  await sellToOffer({ ...opts, approvalShown: true }, true);
}

/** `permissionOnly`: ends once the marketplace may take the collection's tokens, with the offer not accepted. */
async function sellToOffer(opts: Parameters<typeof acceptBid>[0], permissionOnly = false): Promise<string> {
  const { bid, token } = opts;
  const checkToken = () => bounded(opts.checkToken(), opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS);
  if (!opts.account) throw new WalletAccountChangedError();
  if (!sameAddress(bid.contractAddress, token.contractAddress) || bid.tokenId !== token.tokenId || bid.chainId !== token.chainId) throw new OfferMismatchError();
  // Nobody can have confirmed a price that can't be read.
  const priceWei = acceptablePrice(bid);
  if (priceWei === null) throw new Error("This offer's price can't be read, so it can't be accepted. Nothing was sent.");
  // The owner pays the network fee of the sale: one that its bidder can't pay fails, and the fee is spent.
  const checkPays = (spender: string) => checkBidderPays({ chainId: bid.chainId, bidder: bid.bidder, spender, priceWei }, opts.wait);
  const relayed = isPolygon(bid.chainId) && !opts.paid;
  // The node's index learns late that the token left. Like the offer's own end, the chain is asked before what the wallet pays for.
  const refuseMoved = () => refuseMovedToken({ ...token, chainId: bid.chainId }, opts.account, opts.wait);
  if (isBidTrade(bid)) {
    // The sign-in the owner confirmed under, taken before anything is read: one that replaced it during a read is another.
    const signedIn = signedInAs(opts.account);
    const trade = await fetchTrade(bid.tradeId!).catch((e: unknown) => {
      throw e instanceof TradeNotFoundError ? new OfferClosedError() : e;
    });
    // Offers signed for an older marketplace are still open: that one takes the token, so that one is approved.
    const marketplace = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
    if (!marketplace || !sameAddress(marketplace.address, bid.tradeContractAddress) || !isBidsTrade(trade, bid)) throw new OfferMismatchError();
    // It may have expired while its owner confirmed it: the approval would be for nothing.
    const { expiration } = trade.checks;
    if (!Number.isSafeInteger(expiration)) throw new OfferMismatchError();
    const closed = () => wholeSeconds(expiration) <= wholeSeconds(Date.now());
    if (closed()) throw new OfferClosedError();
    // The marketplace would refuse it once the permission is paid for.
    if (hasOwnConditions(trade)) throw new OfferConditionsError();
    if (startsSoon(trade)) throw new OfferNotYetEffectiveError();
    // The permission's read and its wait can be long, and so can the wallet's own reads before each prompt. An offer that ran
    // out meanwhile asks for no permission over the collection, and isn't sent, as it would revert.
    let permissionAnswered = false;
    const expired = () => new OfferClosedError(permissionAnswered);
    // The owner's confirmation, under the sign-in it was given with: another one since signs and relays nothing of it.
    const { review, closing } = whileOpen(liveWhile(opts.review, signedIn), closed, expired);
    // Nor does the index know yet of a bidder who withdrew it. Beside the relay neither is asked: it tries the call before it sends it.
    // One that was accepted took the token with it, maybe from another device of its owner: that the token left is said first.
    const stillThere = async () => {
      const kept = refuseMoved();
      const refuseEnded = async () => {
        const end = await offerEnd(trade);
        if (end === "over") await kept;
        if (end) throw expired();
      };
      await Promise.all([kept, refuseEnded()]);
    };
    let askedForPermission = false;
    const ask = () => {
      if (closed()) throw expired();
      askedForPermission = true;
      opts.onStep?.("approve");
    };
    // Before the permission is asked for, or shown to be: the offer may run out while these are read.
    const beforeAsk = async () => {
      const others = async () => {
        await refuseReported(token);
        await checkToken();
        await checkPays(marketplace.address);
      };
      if (relayed) await others();
      else {
        // Side by side, and what ended goes before what the others refuse: a bidder whose offer was accepted may be short of MANA.
        const there = stillThere();
        await Promise.all([there, others().catch((e) => there.then(() => Promise.reject(e)))]);
      }
      if (closed()) throw expired();
    };
    // A permission still confirming, or one whose outcome is unknown, is the permission's step, whether this attempt asked
    // for it or an earlier one did: no acceptance went out.
    const pendingIsThePermission = (e: unknown): never => {
      if ((isTxPending(e) || e instanceof OutcomeUnknownError) && !askedForPermission) opts.onStep?.("approve");
      throw e;
    };
    // The permission as its owner confirmed it: this collection, to the marketplace that takes this offer, by this account.
    const permission = confirmIntent({ kind: "operatorGrant", account: opts.account, chainId: bid.chainId, registry: bid.contractAddress.toLowerCase(), operator: marketplace.address });
    const given = await guardStep(
      intentProvider(opts.provider, permission, () => review.live()),
      (to) => closing(ensureApproval({ ...to, review, contractAddress: bid.contractAddress, chainId: bid.chainId, operator: marketplace, wait: opts.wait, account: opts.account, shown: opts.approvalShown, given: opts.authorized, onMissing: opts.onPermissionMissing, beforeAsk, onAsk: ask, paid: permissionOnly && opts.paid }).catch(pendingIsThePermission)),
      () => void (permissionAnswered = true),
    );
    if (given !== null) opts.onPermission?.();
    // Read again even when the permission was asked for: the token may have been listed while it was given.
    await closing(checkToken());
    if (closed()) throw expired();
    if (permissionOnly) return "";
    await closing(
      checkPays(marketplace.address).catch(async (e) => {
        if (!relayed) await stillThere();
        throw e;
      }),
    );
    if (closed()) throw expired();
    // `sendCall` asks this of whatever the wallet sends; the relayed one is asked here.
    if (relayed) await closing(refuseReported(token));
    opts.onStep?.("accept");
    const sent = { review, trade, onSubmitted: opts.onSubmitted, wait: opts.wait };
    return guardStep(opts.provider, (to) => closing(relayed ? relayAcceptTrade({ ...to, ...sent, account: opts.account, tooLow: priceWei < MIN_RELAYED_SALE_WEI }) : acceptTrade({ provider: to.provider, ...sent, buyer: opts.account, check: stillThere })));
  }
  // The older contract asks for no permission: the one request there is hands the token over.
  if (permissionOnly) throw new OfferMismatchError();
  const owner = opts.account.toLowerCase();
  if ((await bounded(walletAccount(opts.provider), opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS)) !== owner) throw new WalletAccountChangedError();
  // The token is sent to this contract, so it is the one the Shop knows and never another the bid names.
  const bidContract = LEGACY_BID[bid.chainId]?.address;
  if (!bidContract || !bid.tokenId || !bid.blockchainId) throw new Error("This bid cannot be accepted from the Shop: it names no Bid contract or bid id.");
  if (bid.bidAddress && !sameAddress(bid.bidAddress, bidContract)) throw new OfferMismatchError();
  const { tokenId, blockchainId } = bid;
  await checkLegacyBid(bid, bidContract);
  await checkToken();
  await checkPays(bidContract);
  // The Bid contract refuses a bid that ran out while the wallet was read: it isn't sent.
  const legacy = whileOpen(opts.review, () => !Number.isSafeInteger(bid.expiresAt) || wholeSeconds(bid.expiresAt) <= wholeSeconds(Date.now()), () => new OfferClosedError());
  if (relayed) await legacy.closing(refuseReported(token));
  opts.onStep?.("accept");
  return guardStep(opts.provider, async (to) => {
    const call = { abi: LEGACY_ACCEPT_BID_ABI, functionName: "safeTransferFrom", args: [owner, bidContract, BigInt(tokenId), blockchainId] } as const;
    const bound = { review: legacy.review, account: owner, readTimeoutMs: opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS };
    const hash = await legacy.closing(
      relayed
        ? sendMetaTransaction({ provider: to.provider, contract: collectionV2(bid.chainId, bid.contractAddress), kind: "collection", functionData: encodeFunctionData(call as never), fetchImpl: postingWith(to.onPosted), ...bound })
        : sendCall(to.provider, { chainId: bid.chainId, to: bid.contractAddress, ...call, ...bound, check: refuseMoved }),
    );
    opts.onSubmitted?.(hash);
    return waitForReceipt(bid.chainId, hash, "Accepting the bid", opts.wait);
  });
}

/**
 * An offer an email account can't take: made on the older Bid contract or an older marketplace, off Polygon, for an Estate,
 * its own, or signed in a way this page can't check. Nothing was confirmed or signed.
 */
export class OfferUnsupportedError extends Error {
  override name = "OfferUnsupportedError";
  constructor() {
    super("This offer can't be accepted from this account.");
  }
}

/** Whether an email account may take an offer of this kind at all, by its row: a signed one on Polygon's current marketplace. */
export function relayedAccept(bid: Bid): boolean {
  return isBidTrade(bid) && isPolygon(bid.chainId) && sameAddress(bid.tradeContractAddress, latestOffChainMarketplace(bid.chainId).address);
}

/** A signed offer as read and matched to its row, with its trade as the node served it, frozen: what is accepted. */
export type PreparedOffer = { trade: Trade; reviewed: ReviewedOffer };

/**
 * The offer `bid` shows, for `account`, the token's owner, to accept from an email account: read, matched to exactly its row
 * (the bidder, the token, the MANA and the second it ends), signed by its bidder on the chain's current marketplace, open,
 * and free of conditions. That trade is what the account confirms and the only one its in-app wallet accepts. Throws
 * `OfferUnsupportedError`, `OfferClosedError`, `OfferChangedError`, `OfferConditionsError` or `OfferNotYetEffectiveError`,
 * and the read's own error when it can't be read.
 */
export async function prepareOfferAccept(bid: Bid, account: string): Promise<PreparedOffer> {
  if (!relayedAccept(bid) || (bid.fingerprint || "0x") !== "0x" || sameAddress(bid.bidder, account)) throw new OfferUnsupportedError();
  const trade = await fetchTrade(bid.tradeId!).catch((e: unknown) => {
    throw e instanceof TradeNotFoundError ? new OfferClosedError() : e;
  });
  const { checks } = trade;
  if (!sameAddress(trade.contract, bid.tradeContractAddress) || !isBidsTrade(trade, bid)) throw new OfferChangedError();
  if (!endsAsShown(trade, bid)) throw new OfferChangedError();
  if (wholeSeconds(checks.expiration) <= wholeSeconds(Date.now())) throw new OfferClosedError();
  if (!plainOffer(trade)) throw new OfferConditionsError();
  if (startsSoon(trade)) throw new OfferNotYetEffectiveError();
  const kept = frozenCopy(trade);
  if (!(await signedBySigner(kept))) throw new OfferUnsupportedError();
  const onChain = onChainTrade(kept, account.toLowerCase());
  return {
    trade: kept,
    reviewed: {
      venue: kept.contract.toLowerCase(),
      bidder: kept.signer.toLowerCase(),
      priceWei: acceptablePrice(bid)!,
      expiration: onChain.checks.expiration,
      acceptance: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChain]] }),
    },
  };
}

/** Whether two reads are the one signed offer: the same acceptance, byte for byte (its salt and signature included). */
export const sameSignedOffer = (a: PreparedOffer, b: PreparedOffer): boolean => a.trade.id === b.trade.id && a.reviewed.venue === b.reviewed.venue && a.reviewed.acceptance === b.reviewed.acceptance;

/**
 * ACCEPT_BID for an email account: the marketplace's permission over the collection when it is missing, then the acceptance
 * of `prepared`, both signed by its in-app wallet and sent by the relay, never by the wallet. The offer and the token are
 * read again before each, only to confirm that they are still the ones reviewed, and so is what the bidder can pay: the
 * permission outlives an offer that can't settle. Failures read as `guardStep` says.
 */
export async function acceptPreparedOffer(opts: {
  provider: Eip1193Provider;
  /** The confirmation, live only while the reviewed operation holds (`resaleHolds`). */
  review: ReviewToken;
  bid: Bid;
  prepared: PreparedOffer;
  account: string;
  /** Binds each confirmed step to the operation the screen reviewed (`forResale`). */
  bind: <I extends SigningIntent>(intent: ConfirmedIntent<I>) => ConfirmedIntent<I>;
  /** The token is still the account's, and isn't on sale: throws when it isn't so, or can't be told. */
  checkToken: () => Promise<void>;
  /** Whether the review said that the permission is, or may be, asked for (`acceptBid`). */
  approvalShown: boolean;
  onStep: (step: AcceptStep) => void;
  /** The permission was given in this attempt: it stays, however the acceptance ends. */
  onPermission: () => void;
  /** It is missing now, whatever an earlier attempt was given. */
  onPermissionMissing?: () => void;
  onSubmitted?: (hash: string) => void;
  wait?: WaitOptions;
}): Promise<string> {
  const { bid, prepared, account, wait } = opts;
  const { trade, reviewed } = prepared;
  const chainId = trade.chainId;
  let permissionGiven = false;
  const closed = () => reviewed.expiration <= BigInt(wholeSeconds(Date.now()));
  const { review, closing } = whileOpen(opts.review, closed, () => new OfferClosedError(permissionGiven));
  const recheck = async () => {
    await opts.checkToken();
    if (!sameSignedOffer(await prepareOfferAccept(bid, account), prepared)) throw new OfferChangedError();
    await checkBidderPays({ chainId, bidder: reviewed.bidder, spender: reviewed.venue, priceWei: reviewed.priceWei }, wait);
  };
  let asked = false;
  const pendingIsThePermission = (e: unknown): never => {
    if ((isTxPending(e) || e instanceof OutcomeUnknownError) && !asked) opts.onStep("approve");
    throw e;
  };
  const marketplace = latestOffChainMarketplace(chainId);
  const permission = opts.bind(confirmIntent({ kind: "operatorGrant", account, chainId, registry: bid.contractAddress.toLowerCase(), operator: marketplace.address }));
  const given = await guardStep(intentProvider(opts.provider, permission, () => review.live()), (to) =>
    closing(
      ensureApproval({
        ...to,
        review,
        contractAddress: bid.contractAddress,
        chainId,
        operator: marketplace,
        wait,
        account,
        shown: opts.approvalShown,
        onMissing: opts.onPermissionMissing,
        beforeAsk: async () => {
          await refuseReported({ chainId, contractAddress: bid.contractAddress, tokenId: String(bid.tokenId) });
          await recheck();
        },
        onAsk: () => {
          asked = true;
          opts.onStep("approve");
        },
      }).catch(pendingIsThePermission),
    ),
  );
  if (given !== null) {
    permissionGiven = true;
    opts.onPermission();
  }
  // Read again even when the permission was held: the acceptance is the last thing signed.
  await closing(bounded(recheck(), wait?.readTimeoutMs ?? READ_TIMEOUT_MS));
  opts.onStep("accept");
  const acceptance = opts.bind(confirmIntent({ kind: "offerAccept", account: account.toLowerCase(), chainId, venue: reviewed.venue, trade: onChainTrade(trade, account.toLowerCase()) as unknown as OnChainTrade }));
  return guardStep(intentProvider(opts.provider, acceptance, () => review.live()), (to) => closing(relayAcceptTrade({ ...to, review, trade, account, wait, onSubmitted: opts.onSubmitted })));
}

/**
 * Whether `trade` is the signed offer `bid` shows: its bidder's, at the marketplace it names, paying the MANA it shows for that
 * one token or item on that chain, and nothing else. A stored offer priced in dollars matches on that price. A row whose price can't be read can still be cancelled: its trade is then
 * matched on everything but the amount.
 */
function isOffersTrade(trade: Trade, bid: Bid): boolean {
  const marketplace = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  const [paid, ...morePaid] = trade.sent;
  const [given, ...moreGiven] = trade.received;
  const shown = signedPrice(bid);
  const pays =
    !!paid &&
    morePaid.length === 0 &&
    paid.assetType === priceAsset(bid) &&
    // The marketplace charges a price in dollars in MANA whatever address it was signed with; a cancellation keeps it as signed.
    (bid.priceInUsd || sameAddress(paid.contractAddress, manaToken(bid.chainId).address)) &&
    (shown === null || parseManaWei(paid.amount) === shown);
  const gets =
    !!given &&
    moreGiven.length === 0 &&
    sameAddress(given.contractAddress, bid.contractAddress) &&
    (bid.tokenId ? given.assetType === TRADE_ASSET.ERC721 && given.tokenId === bid.tokenId : given.assetType === TRADE_ASSET.COLLECTION_ITEM && given.itemId === bid.itemId);
  return (
    trade.id === bid.tradeId &&
    trade.type === "bid" &&
    trade.chainId === bid.chainId &&
    !!marketplace &&
    sameAddress(marketplace.address, bid.tradeContractAddress) &&
    sameAddress(trade.signer, bid.bidder) &&
    pays &&
    gets
  );
}

/**
 * Whether `trade` is exactly the signed offer `bid` shows `account`, its bidder: the one amount the row shows, in its
 * currency, the token or item, the date, who gets it and an Estate's fingerprint, at the marketplace the row names,
 * signed by `account` for that marketplace. An email account's in-app wallet cancels only such a trade, as nobody is
 * asked again; unlike `isOffersTrade`, a row whose amount can't be read matches none.
 */
async function isExactOffer(trade: Trade, bid: Bid, account: string): Promise<boolean> {
  const shown = signedPrice(bid);
  const [paid, ...morePaid] = trade.sent;
  const [given, ...moreGiven] = trade.received;
  if (!isOffersTrade(trade, bid) || !sameAddress(trade.signer, account) || shown === null) return false;
  if (!paid || morePaid.length > 0 || paid.assetType !== priceAsset(bid) || parseManaWei(paid.amount) !== shown) return false;
  if (!given || moreGiven.length > 0) return false;
  // What the contract holds is whole seconds: the row's date is the one signed when they are the same second.
  if (!Number.isSafeInteger(trade.checks.expiration) || wholeSeconds(trade.checks.expiration) !== wholeSeconds(bid.expiresAt)) return false;
  // An Estate's offer carries the fingerprint the row shows; any other none.
  const fingerprint = given.assetType === TRADE_ASSET.ERC721 ? bid.fingerprint || "0x" : "0x";
  if ((given.extra || "0x").toLowerCase() !== fingerprint.toLowerCase()) return false;
  // Without a beneficiary the marketplace gives it to the signer.
  if (given.beneficiary && !sameAddress(given.beneficiary, ZERO_ADDRESS) && !sameAddress(given.beneficiary, account)) return false;
  return signedBySigner(trade);
}

/**
 * An email account's cancellation of its signed offer, prepared as its dialog opens, before anything is
 * confirmed: the trade read and matched to exactly the row shown (`isExactOffer`), frozen. That trade is what the account
 * confirms, and the only one its in-app wallet then cancels. Throws `OfferClosedError` when the offer is gone,
 * `OfferChangedError` when it isn't the row's, and the read's own error when it can't be read.
 */
export async function prepareOfferCancel(bid: Bid, account: string): Promise<Trade> {
  if (!isBidTrade(bid)) throw new OfferChangedError();
  const trade = await fetchTrade(bid.tradeId!).catch((e: unknown) => {
    throw e instanceof TradeNotFoundError ? new OfferClosedError() : e;
  });
  if (!(await isExactOffer(trade, bid, account))) throw new OfferChangedError();
  return frozenCopy(trade);
}

/**
 * CANCEL_BID: the bidder's own offer. A signed one's signature is invalidated on the marketplace: `gasless-only` does it
 * through the relay alone, `direct` from the wallet, for its fee. A legacy one is cancelled on the Bid contract, which the
 * relay sends to only on Polygon. Failures read as `guardStep` says.
 */
export async function cancelBid(opts: {
  provider: Eip1193Provider;
  review: ReviewToken;
  bid: Bid;
  mode: CancelMode;
  /** The trade prepared and confirmed (`prepareOfferCancel`): cancelled as it is, never read again in its place. */
  reviewed?: Trade;
  onAnswered?: () => void;
  wait?: WaitOptions;
}): Promise<string> {
  const { bid } = opts;
  const bidder = await bounded(walletAccount(opts.provider), opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS);
  if (bidder !== bid.bidder.toLowerCase()) throw new WalletAccountChangedError();
  if (isBidTrade(bid)) {
    const trade =
      opts.reviewed ??
      (await fetchTrade(bid.tradeId!).catch((e: unknown) => {
        throw e instanceof TradeNotFoundError ? new OfferClosedError() : e;
      }));
    if (!isOffersTrade(trade, bid)) throw new OfferMismatchError();
    // What the wallet pays for asks the chain first, as the index learns late that an offer ended.
    const check = async () => {
      const end = await offerEnd(trade);
      if (end) throw end === "cancelled" ? new OfferCancelledError() : new OfferClosedError();
    };
    return guardStep(opts.provider, (to) => cancelTrade({ ...to, review: opts.review, trade, mode: opts.mode, wait: opts.wait, check }), opts.onAnswered);
  }
  const relayed = opts.mode === "gasless-only";
  if (relayed && !isPolygon(bid.chainId)) throw new OfferMismatchError();
  const venue = LEGACY_BID[bid.chainId];
  if (!venue || !bid.tokenId) throw new OfferMismatchError();
  const bidContract = venue.address;
  if (bid.bidAddress && !sameAddress(bid.bidAddress, bidContract)) throw new OfferMismatchError();
  // The contract cancels whichever offer the bidder holds on the token: it has to be this one now. One that takes its place after
  // this read can't be told apart.
  const [, holder] = await readLegacyBid(bid, bidContract);
  if (!sameAddress(holder, bid.bidder)) throw new OfferMismatchError();
  const { tokenId } = bid;
  return guardStep(opts.provider, async (to) => {
    const call = { abi: LEGACY_BID_ABI, functionName: "cancelBid", args: [bid.contractAddress, BigInt(tokenId)] } as const;
    // Its id on the chain: the row's is the same for the next offer of the same bidder on the token.
    const bound = { review: opts.review, reviewed: bid.blockchainId, account: bidder, readTimeoutMs: opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS };
    const hash = await (relayed
      ? sendMetaTransaction({ provider: to.provider, contract: venue, kind: "collection", functionData: encodeFunctionData(call as never), fetchImpl: postingWith(to.onPosted), ...bound })
      : sendCall(to.provider, { chainId: bid.chainId, to: bidContract, ...call, ...bound }));
    return waitForReceipt(bid.chainId, hash, "Cancelling the bid", opts.wait);
  }, opts.onAnswered);
}

/** marketplace `checkFingerprint`: an estate bid is only valid against the fingerprint it named. */
export function checkFingerprint(bid: Pick<Bid, "fingerprint">, fingerprint: string | undefined): boolean {
  if (fingerprint && bid.fingerprint) return fingerprint === bid.fingerprint;
  return true;
}

/** The bid's MANA, exactly; null for a malformed row, or one priced in dollars (`bidUsd`), which nobody can accept here. */
export function bidPrice(bid: Pick<Bid, "price" | "priceInUsd">): ManaWei | null {
  return bid.priceInUsd ? null : parseManaWei(bid.price);
}

/** The dollars of a stored bid priced in them, in wei; null for any other, or a malformed row. */
export function bidUsd(bid: Pick<Bid, "price" | "priceInUsd">): bigint | null {
  return bid.priceInUsd ? parseManaWei(bid.price) : null;
}

/** The amount its trade signs, in the asset `priceAsset` says. */
const signedPrice = (bid: Bid): bigint | null => parseManaWei(bid.price);
const priceAsset = (bid: Bid) => (bid.priceInUsd ? TRADE_ASSET.USD_PEGGED_MANA : TRADE_ASSET.ERC20);

/** What its owner gets for accepting a bid: null for one whose price can't be read, or is nothing. It can't be accepted. */
export function acceptablePrice(bid: Pick<Bid, "price" | "priceInUsd">): ManaWei | null {
  const price = bidPrice(bid);
  return price !== null && price > 0n ? price : null;
}

/** Whether a bid has expired (`expiresAt` is milliseconds on the wire). */
export function isBidExpired(bid: Pick<Bid, "expiresAt">, now = Date.now()): boolean {
  return bid.expiresAt > 0 && bid.expiresAt <= now;
}
