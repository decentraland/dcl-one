// from: marketplace@f3956826:webapp/src/modules/order/sagas.ts (EXECUTE_ORDER), webapp/src/modules/order/utils.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
//
// Buying a listed token (a resale, LAND, an estate or a NAME resale) is MANA only. Upstream let this saga
// pay with credits (useCreditsMarketplace / useCreditsLegacyMarketplace) and refused only estates; here
// there is no credits parameter at all, so no caller can route a resale through the CreditsManager (the
// inventory's forbidden credit path for EXECUTE_ORDER). The buyer allows the marketplace the MANA, then
// accepts the signed trade, or executes the legacy on-chain order.

import { encodeFunctionData } from "viem";
import type { Exit } from "@shop/checkout/chain/attempts";
import { whileFree } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { tryingAgain } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { ReviewEndedError, type ReviewToken } from "@shop/model/review";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { chainLabel, chainName, type ChainId, isPolygon } from "@shop/model/chain";
import { withCapHeadroom, type ManaWei } from "@shop/model/money";
import type { Order } from "@shop/market/lib/api";
import { LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, marketplaceForTrade, orderBook } from "@shop/market/lib/contracts";
import { orderIdOf } from "@shop/market/lib/sendIntent";
import { asEarlier, attemptReads } from "../lib/attempts";
import { ensureManaAllowance } from "../lib/mana";
import { MIN_RELAYED_SALE_WEI, readNonce, sendMetaTransaction } from "../lib/metaTx";
import { refuseReported, ReportedTokenError } from "../lib/reported";
import { acceptTrade, ListingMismatchError, plainListing, postingWith, TRADE_ASSET, type Trade } from "../lib/trades";
import { bounded, declined, ListingEndedError, READ_TIMEOUT_MS, SellerPermissionOffError, SellerPermissionUnreadError, sendCall, waitForMined, waitForReceipt, walletAccount, WalletAccountChangedError, walletSilent, type WaitOptions } from "../lib/tx";
import { refuseEndedOrder, refuseEndedTrade } from "./listingEnded";
import { guardStep } from "./outcome";
import { cancelOrderCall, removedOrder } from "./ownListing";
import { orderSellerPermission, requireSellable, tradeSellerPermission, type OrderFound } from "./sellerPermission";

/**
 * `checking`: whether the marketplace may already take the MANA, with nothing asked of the wallet yet. `approving` comes only
 * when it may not. `clearing`: an earlier allowance that falls short goes to zero first, on Ethereum alone. `confirming`: the
 * wallet is asked for the purchase, once every check before it passed.
 */
export type OrderPhase = "checking" | "clearing" | "approving" | "confirming" | "pending";

/** The phase of each thing an approval asks of the wallet. */
const APPROVAL_PHASE = { clear: "clearing", approve: "approving" } as const;

/**
 * How much MANA the marketplace may take for a trade: the MANA leg exactly, or for a USD-pegged order the
 * server's current MANA quote with the upstream cap headroom (the contract converts at the oracle rate at
 * settlement, so the allowance must not fall short of a small move).
 */
export function manaAllowanceFor(trade: Trade, quote: ManaWei | null, headroomPct = 105): bigint {
  const leg = plainListing(trade)?.price;
  if (!leg) throw new Error("This listing has no MANA price.");
  if (leg.assetType === TRADE_ASSET.ERC20) return BigInt(leg.amount);
  if (quote === null) throw new Error("The MANA price is unavailable right now. Try again in a moment.");
  const capped = withCapHeadroom(quote, headroomPct);
  if (capped === null) throw new Error("The MANA price is out of range.");
  return capped;
}

/**
 * `account`, the one that confirmed the purchase, once the wallet is on it (read within the read bound): on another one
 * nothing is asked. The approval and the sale are both bound to it, so a wallet that moves between them sends no sale.
 */
async function buyerOf({ provider, account, wait }: { provider: Eip1193Provider; account: string; wait?: WaitOptions }): Promise<string> {
  const buyer = await bounded(walletAccount(provider), wait?.readTimeoutMs ?? READ_TIMEOUT_MS);
  if (buyer !== account.toLowerCase()) throw new WalletAccountChangedError();
  return buyer;
}

/**
 * A sale that stopped before the wallet was asked for it, or that the buyer declined there, once this purchase's own approval
 * had gone out: it says so, as that approval stands. Anything else is as it was: the wallet may have had the sale.
 */
function stoppedAfterApproval(e: unknown, approval: string | null): unknown {
  if (approval === null) return e;
  if (e instanceof WalletAccountChangedError) return new WalletAccountChangedError({ approvalSent: true });
  if (e instanceof ReportedTokenError) return new ReportedTokenError({ approvalSent: true });
  if (e instanceof ListingEndedError) return new ListingEndedError({ approvalSent: true });
  if (e instanceof SellerPermissionOffError) return new SellerPermissionOffError({ approvalSent: true });
  if (e instanceof SellerPermissionUnreadError) return new SellerPermissionUnreadError({ approvalSent: true });
  if (declined(e)) {
    return Object.assign(new Error("Your MANA authorization went out, but you then cancelled the purchase in your wallet, so nothing was bought. You can buy again, or turn that authorization off in Settings.", { cause: e }), { approvalSent: true });
  }
  if (e instanceof ReviewEndedError) {
    return Object.assign(new ReviewEndedError("Your MANA authorization went out, but this listing changed or its dialog closed first, so nothing was bought. Review it and buy again."), { approvalSent: true });
  }
  const stopped = (what: string, next: string) =>
    Object.assign(new Error(`Your MANA authorization went out, but your wallet then ${what}, so the purchase stopped before it was sent and nothing was bought. ${next}`, { cause: e }), { approvalSent: true });
  // This page's own class, by identity: a wallet's error with that name may come after it sent the sale.
  if (e instanceof WrongNetworkError) return stopped(`switched to ${chainName(e.current) ?? "another network"}`, `Switch back to ${chainLabel(e.required)} and buy again.`);
  if (walletSilent(e)) return stopped("stopped answering", "Check that your wallet is unlocked, then buy again.");
  return e;
}

/** EXECUTE_ORDER for a signed trade listing: MANA allowance, then `accept([trade])`. */
export async function buyTradeWithMana(opts: {
  provider: Eip1193Provider;
  /** The account that confirmed it: another one on the wallet throws WalletAccountChangedError, unprompted. */
  account: string;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  trade: Trade;
  /** The server's current MANA quote for a USD-pegged listing (a PurchaseOffer's MANA quote). */
  manaQuote?: ManaWei | null;
  /** The token its page shows: the listing has to sell that one. */
  token?: { contractAddress: string; tokenId: string };
  onPhase?: (phase: OrderPhase) => void;
  onSubmitted?: (hash: string) => void;
  wait?: WaitOptions;
}): Promise<string> {
  const marketplace = marketplaceForTrade({ contract: opts.trade.contract, chainId: opts.trade.chainId });
  if (!marketplace) throw new Error("This listing names a contract that is not a marketplace.");
  // Before the allowance: the marketplace takes every leg the trade names, and only one MANA price was shown.
  if (!plainListing(opts.trade, opts.token)) throw new ListingMismatchError();
  const { token, trade } = opts;
  opts.onPhase?.("checking");
  const buyer = await buyerOf(opts);
  // One that ended says so, whatever its seller's permission is.
  const refuseEnded = async () => {
    const sellable = tradeSellerPermission(trade, opts.wait);
    await refuseEndedTrade(trade, buyer, opts.wait?.readTimeoutMs);
    await requireSellable(sellable);
  };
  const approval = await ensureManaAllowance({
    provider: opts.provider,
    review: opts.review,
    chainId: opts.trade.chainId,
    spender: marketplace.address,
    amount: manaAllowanceFor(opts.trade, opts.manaQuote ?? null),
    wait: opts.wait,
    owner: buyer,
    beforeAsk: async () => void (await Promise.all([refuseEnded(), token && refuseReported({ ...token, chainId: trade.chainId })])),
    onStep: (step) => opts.onPhase?.(APPROVAL_PHASE[step]),
  });
  try {
    return await acceptTrade({
      provider: opts.provider,
      review: opts.review,
      trade: opts.trade,
      wait: opts.wait,
      buyer,
      tellsUnread: approval !== null,
      check: refuseEnded,
      onAsk: () => opts.onPhase?.("confirming"),
      onSubmitted: (hash) => {
        opts.onPhase?.("pending");
        opts.onSubmitted?.(hash);
      },
    });
  } catch (e) {
    throw stoppedAfterApproval(e, approval);
  }
}

/**
 * EXECUTE_ORDER for a legacy on-chain order: MANA allowance to the legacy marketplace, then `executeOrder`,
 * or, for an Estate, `safeExecuteOrder` bound to the composition fingerprint the buyer reviewed (upstream
 * OrderService.execute): the registry rejects the sale if the Estate changed since. The venue must be the
 * chain's legacy marketplace: an order naming any other contract is refused before an allowance is asked.
 */
export async function executeLegacyOrder(opts: {
  provider: Eip1193Provider;
  /** The account that confirmed it: another one on the wallet throws WalletAccountChangedError, unprompted. */
  account: string;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  order: Pick<Order, "contractAddress" | "tokenId" | "price" | "chainId" | "marketplaceAddress"> & Partial<Pick<Order, "id">>;
  /** The order the buyer's review found on chain, if it did: this purchase takes no other. */
  found?: OrderFound;
  /** An Estate's registry fingerprint, read when the buyer reviewed it. */
  fingerprint?: `0x${string}`;
  onPhase?: (phase: OrderPhase) => void;
  /** On Polygon, which of the two what fails from here on is of: said before anything holds the approval back. */
  onStep?: (step: "approval" | "sale") => void;
  onSubmitted?: (hash: string) => void;
  /**
   * On Polygon, the step its buyer chose to send from the wallet and pay the fee for. Every other one goes through the relay,
   * which throws a `MetaTransactionError` when it sent nothing, and an `OutcomeUnknownError` when it can't tell.
   */
  paid?: "approval" | "sale";
  /** On Polygon, the retry of the purchase its buyer chose after reading that an earlier one may still go through: `review` is the approval's. */
  again?: Exit;
  wait?: WaitOptions;
}): Promise<string> {
  const chainId = opts.order.chainId as ChainId;
  const legacy = LEGACY_MARKETPLACE[chainId];
  const named = opts.order.marketplaceAddress?.toLowerCase();
  if (!legacy || (named && named !== legacy.address.toLowerCase()) || !opts.order.tokenId) throw new Error("This order cannot be executed from the Shop.");
  const { contractAddress, tokenId } = opts.order;
  const venue = legacy.address;
  const price = BigInt(opts.order.price);
  opts.onPhase?.("checking");
  const buyer = await buyerOf(opts);
  const reviewed = { chainId, marketplace: venue, contractAddress, tokenId, price };
  const found = opts.found ?? {};
  // A review that found no order says nothing of which one the buyer saw.
  if (opts.found && !opts.found.id && orderIdOf(opts.order.id) === null) throw new SellerPermissionUnreadError();
  const refuseEnded = async () => {
    const sellable = orderSellerPermission({ ...reviewed, id: opts.order.id, found }, opts.wait);
    await refuseEndedOrder({ ...reviewed, fingerprint: opts.fingerprint }, opts.wait?.readTimeoutMs);
    await requireSellable(sellable);
  };
  const mayBuy = async () => void (await Promise.all([refuseEnded(), refuseReported({ chainId, contractAddress, tokenId })]));
  const relays = isPolygon(chainId);
  const assetId = BigInt(opts.order.tokenId);
  const call = opts.fingerprint
    ? { abi: LEGACY_MARKETPLACE_ABI, functionName: "safeExecuteOrder", args: [contractAddress, assetId, price, opts.fingerprint] }
    : { abi: LEGACY_MARKETPLACE_ABI, functionName: "executeOrder", args: [contractAddress, assetId, price] };
  const data = encodeFunctionData(call as never);
  const purchase = { chainId, from: buyer, to: venue, data };
  const saleReview = tryingAgain(opts.review, opts.again);
  // Its marketplace's own id, whichever told it: the call names only the token and the price.
  const orderId = () => orderIdOf(opts.order.id) ?? found.id;
  const allow = (to: { provider: Eip1193Provider; onPosted?: () => void }) =>
    ensureManaAllowance({
      ...to,
      review: opts.review,
      chainId,
      spender: venue,
      amount: price,
      wait: opts.wait,
      owner: buyer,
      paid: opts.paid === "approval",
      beforeAsk: mayBuy,
      // An earlier purchase that may still run would spend an approval given for this one, so none is asked for beside it
      // unless its buyer chose to try that same purchase again.
      ...(relays && {
        during: <T,>(ask: () => Promise<T>) =>
          whileFree(purchase, attemptReads(purchase), saleReview, () => {
            opts.onStep?.("approval");
            return ask();
          }, orderId()).catch(asEarlier),
      }),
      onStep: (step) => opts.onPhase?.(APPROVAL_PHASE[step]),
    });
  const approval = await (relays ? guardStep(opts.provider, allow) : allow({ provider: opts.provider }));
  if (relays) opts.onStep?.("sale");
  // The sale goes from the buyer the approval was made for, or not at all.
  // Read again by the send itself, after its network and account reads: the approval may have waited on the wallet.
  const bound = { account: buyer, readTimeoutMs: opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS, review: saleReview, tellsUnread: approval !== null, check: refuseEnded, onAsk: () => opts.onPhase?.("confirming") };
  let hash: string;
  try {
    // The relay takes no sale this low. Its approval, which the sale needs, went first.
    const tooLow = price < MIN_RELAYED_SALE_WEI;
    if (relays && opts.paid !== "sale" && tooLow) opts.onPhase?.("checking");
    const pay = (provider: Eip1193Provider) => sendCall(provider, { chainId, to: venue, ...call, ...bound, reviewed: orderId() });
    const relay = (to: { provider: Eip1193Provider; onPosted: () => void }) =>
      sendMetaTransaction({
        provider: to.provider,
        contract: legacy,
        kind: "collection",
        functionData: data,
        account: buyer,
        readTimeoutMs: bound.readTimeoutMs,
        review: saleReview,
        reviewed: orderId(),
        tooLow,
        beforeSign: async () => {
          await mayBuy();
          if (!tooLow) bound.onAsk();
        },
        beforePost: mayBuy,
        fetchImpl: postingWith(to.onPosted),
      });
    hash = await (!relays ? pay(opts.provider) : guardStep(opts.provider, (to) => (opts.paid === "sale" ? pay(to.provider) : relay(to))));
  } catch (e) {
    throw stoppedAfterApproval(e, approval);
  }
  opts.onPhase?.("pending");
  opts.onSubmitted?.(hash);
  return waitForReceipt(chainId, hash, "The purchase", opts.wait);
}

/** marketplace CANCEL_ORDER for a legacy on-chain order (its seller only), sent by the wallet. Answers as `relayCancelOrder` does. */
export async function cancelLegacyOrder(opts: {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  order: Pick<Order, "id" | "owner" | "contractAddress" | "tokenId" | "chainId" | "marketplaceAddress">;
  onSubmitted?: (hash: string) => void;
  /** Its book again, right before the wallet is asked: the call names only the token. Throwing asks nothing. */
  check?: () => Promise<void>;
  wait?: WaitOptions;
}): Promise<{ hash: string; removed: string | null }> {
  const chainId = opts.order.chainId as ChainId;
  const venue = opts.order.marketplaceAddress?.toLowerCase() || LEGACY_MARKETPLACE[chainId]?.address;
  if (!venue || !opts.order.tokenId) throw new Error("This order cannot be cancelled from the Shop.");
  const hash = await sendCall(opts.provider, { review: opts.review,
    reviewed: opts.order.id,
    chainId,
    account: opts.order.owner,
    to: venue,
    abi: LEGACY_MARKETPLACE_ABI,
    functionName: "cancelOrder",
    args: [opts.order.contractAddress, BigInt(opts.order.tokenId)],
    check: opts.check,
  });
  opts.onSubmitted?.(hash);
  const { logs } = await waitForMined(chainId, hash, "The cancellation", opts.wait);
  return { hash, removed: removedOrder(logs, venue, opts.order.owner.toLowerCase(), { chainId, contractAddress: opts.order.contractAddress, tokenId: opts.order.tokenId }) };
}

/**
 * `cancelLegacyOrder` through the relay alone, with no network fee: an email account's wallet sends nothing itself. Answers
 * with the order that the receipt says came down, by its id (null when it names none): the call names only the token.
 * `onPosted`: the relay was handed the signed cancellation, which may land whatever it answers.
 */
export async function relayCancelOrder(opts: {
  provider: Eip1193Provider;
  review: ReviewToken;
  order: { id: string; owner: string; contractAddress: string; tokenId: string | null; chainId: number; marketplaceAddress: string };
  wait?: WaitOptions;
  reserveNonce: (nonce: bigint) => void;
  /** Its book again, before the wallet is asked to sign and before the relay is handed it. Throwing sends nothing. */
  check?: () => Promise<void>;
  onPosted?: () => void;
  onSubmitted?: (hash: string) => void;
}): Promise<{ hash: string; removed: string | null }> {
  const { order, provider, review } = opts;
  const chainId = order.chainId as ChainId;
  const book = isPolygon(chainId) ? orderBook(chainId, order.marketplaceAddress) : null;
  if (!book || order.tokenId === null) throw new Error("This order cannot be cancelled from the Shop.");
  const token = { ...order, tokenId: order.tokenId };
  const account = order.owner.toLowerCase();
  const readTimeoutMs = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  // The nonce is kept with the attempt before anything is signed: one tried again replaces it, and never adds to it.
  const nonce = await bounded(readNonce(book, account), readTimeoutMs);
  opts.reserveNonce(nonce);
  const hash = await sendMetaTransaction({ review, provider, contract: book, kind: "collection", functionData: cancelOrderCall(token), reviewed: order.id, nonce, account, readTimeoutMs, beforeSign: opts.check, beforePost: opts.check, fetchImpl: postingWith(opts.onPosted) });
  opts.onSubmitted?.(hash);
  const { logs } = await waitForMined(chainId, hash, "The cancellation", opts.wait);
  return { hash, removed: removedOrder(logs, book.address, account, token) };
}
