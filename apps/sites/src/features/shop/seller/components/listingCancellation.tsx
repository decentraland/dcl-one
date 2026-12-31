import { useEffect, useState } from "react";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { orderMarketplaces } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import { isPolygon, type ChainId } from "@shop/model/chain";
import type { ReviewToken } from "@shop/model/review";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { pageLocks } from "@web-core/web-lock";
import { DialogButton, DialogLinkButton } from "../../checkout/components/CheckoutDialog";
import type { Block } from "../../market/components/tokenDialog";
import { endOf, readReceipt, useTxWatch } from "../../market/components/useTxWatch";
import { readContract } from "../../market/lib/rpc";
import { SIGNATURES_ABI, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { onChainTrade } from "../../market/lib/trades";
import { bounded, EarlierMayRunError, isTxPending, OutcomeUnknownError, READ_TIMEOUT_MS, type WaitOptions } from "../../market/lib/tx";
import { cancelLegacyOrder, relayCancelOrder } from "../../market/purchase/executeOrder";
import { guardStep } from "../../market/purchase/outcome";
import { verifyOwnTrade, orderGone, orderRef, type ListingRef, removedOrder, type SellerOrder } from "../../market/purchase/ownListing";
import {
  canRetryCancellation, type CancellationAttempt, cancellationAttempt, CancellationBusy, CancellationUnavailable, endedCancellation, onCancellationUnlock, settleCancellation, useCancellationAttempt, withCancellation,
} from "../../market/store/cancellationAttempts";
import { ListingNotShownError, matchOrder } from "../lib/emailResale";

type Token = { owner: string; chainId: number; contractAddress: string; tokenId: string };
type Target = { key: string; lock: string; listing: ListingRef; market?: string };

// Trade ids already name the signed venue, even when the index is down. On-chain slots belong to a specific book.
export function cancellationTarget(token: Token, listing: ListingRef, market?: string): Target {
  const lock = [token.chainId, token.owner.toLowerCase(), token.contractAddress.toLowerCase(), token.tokenId].join(":");
  const key = JSON.stringify([lock, listing.kind, listing.kind === "order" ? market?.toLowerCase() : null, listing.id]);
  return { key, lock, listing, market };
}

/** Whether this browser knows the listing with that id came down: here, in another tab or before a reload. The index may still have it. */
export function sawRemoved(token: Token, id: string): boolean {
  const targets = [cancellationTarget(token, { kind: "trade", id }), ...orderMarketplaces(token.chainId).map((market) => cancellationTarget(token, { kind: "order", id }, market))];
  return targets.some(({ key }) => endedCancellation(cancellationAttempt(key)));
}

export const inProgress = "A request to remove this listing may still be in progress. Check My items before trying again.";
function unavailable(editing = false) {
  const consequence = editing ? "the price wasn't changed" : "nothing was sent";
  const remedy = pageLocks() ? "Allow site storage and try again." : "Reload the page and try again, or use another browser.";
  return `This browser can't check if a removal is already in progress, so ${consequence}. ${remedy}`;
}

export function cancellationFailure(error: unknown, editing = false): string | undefined {
  if (error instanceof CancellationBusy) return inProgress;
  if (error instanceof CancellationUnavailable) return unavailable(editing);
}

/** The caller runs one guarded cancellation. Never persist or replay the review or its signed payload. */
export function removeOnce(target: Target, send: (onSubmitted: (hash: string) => void, reserveNonce: (nonce: bigint) => void) => Promise<string>, retry?: CancellationAttempt): Promise<string> {
  return withCancellation(target.key, async ({ submitted, release, reserveNonce }) => {
    try {
      return await send(submitted, reserveNonce);
    } catch (error) {
      if (isTxPending(error)) submitted(error.txHash);
      else if (error instanceof EarlierMayRunError || !(error instanceof OutcomeUnknownError)) release();
      throw error;
    }
  }, target.lock, retry);
}

/** The order the account confirmed was gone already, and its cancellation took down another one of the same token. */
export class OtherOrderRemovedError extends Error {
  override name = "OtherOrderRemovedError";
}

/**
 * Takes an on-chain order down, once (`removeOnce`): through the relay, or from the wallet with `direct`. The call names only the token, so it counts as the
 * order's removal only when the receipt names that order. `provider`: an email account's is bound to this cancellation as
 * confirmed. `onAnswered`: it signed it. Its book is read again before each request: another order there since isn't the one confirmed.
 */
export function removeOrderOnce(target: Target, provider: Eip1193Provider, step: { order: SellerOrder; token: Token; review: ReviewToken; direct?: boolean; wait?: WaitOptions }, retry?: CancellationAttempt, onAnswered?: () => void): Promise<string> {
  const { order, token, review, wait } = step;
  const check = async () => {
    if (!(await matchOrder(order, token, order.owner))) throw new ListingNotShownError();
  };
  return removeOnce(target, async (onSubmitted, reserveNonce) => {
    const { hash, removed } = await guardStep(provider, (to) => (step.direct ? cancelLegacyOrder({ provider: to.provider, order, review, wait, check, onSubmitted }) : relayCancelOrder({ ...to, order, review, wait, check, reserveNonce, onSubmitted })), onAnswered);
    if (removed === null) throw new OutcomeUnknownError(undefined, !step.direct);
    if (removed !== step.order.id.toLowerCase()) throw new OtherOrderRemovedError();
    return hash;
  }, retry);
}

export const inactiveListing = "This listing is no longer active. Check My items to see if you still have the item.";

export class RemovalCheckFailed extends Error {}

/** Whether the network says now that `order`, exactly, came down. Throws when that can't be told. */
export const endedNow = (token: Token, order: SellerOrder): Promise<boolean> =>
  bounded(ended(token, cancellationTarget(token, orderRef(order), order.marketplaceAddress), order.marketplaceAddress), READ_TIMEOUT_MS);

/** `venue`: the marketplace a signed listing has to be for, when it is known. */
async function ended(token: Token, { listing, market }: Target, venue?: string) {
  if (listing.kind === "order") {
    if (!market) throw new RemovalCheckFailed();
    return orderGone(market, listing.id, token);
  }
  const trade = await verifyOwnTrade(listing.id, token.owner, token);
  if (!trade || (venue && !sameAddress(trade.contract, venue))) throw new RemovalCheckFailed();
  const keys = tradeSignatureKeys(onChainTrade(trade, token.owner) as unknown as OnChainTrade, trade.contract, token.chainId);
  const reads = await Promise.allSettled(keys.map((key) => readContract({
    chainId: token.chainId as ChainId, address: trade.contract, abi: SIGNATURES_ABI, functionName: "cancelledSignatures", args: [key],
  })));
  if (reads.some((read) => read.status === "fulfilled" && read.value === true)) return true;
  // Polling can wait for another read. A retry needs a definite negative for every key.
  if (!reads.length || reads.some((read) => read.status === "rejected" || read.value !== false)) {
    throw new RemovalCheckFailed();
  }
  return false;
}

/** Recheck the exact attempt both when polling and before a manual retry. A missing order
 * proves only that the listing ended, not that the seller's transaction removed it. */
export async function checkRemoval(token: Token, target: Target, attempt: CancellationAttempt) {
  const receipt = attempt.hash ? await readReceipt(token.chainId as ChainId, attempt.hash).catch(() => null) : null;
  const end = endOf(receipt);
  const { listing, market } = target;
  // An order's cancellation names only its token: the receipt says which order it took down.
  const removed = end === "confirmed" && (listing.kind === "trade" || (!!market && removedOrder(receipt?.logs ?? [], market, token.owner, token) === listing.id.toLowerCase()));
  let outcome: "confirmed" | "inactive" | "reverted";
  if (removed) outcome = "confirmed";
  else if (end === "reverted") outcome = "reverted";
  else {
    if (!await bounded(ended(token, target), READ_TIMEOUT_MS)) return "waiting";
    outcome = listing.kind === "order" ? "inactive" : "confirmed";
  }
  // Even if recording the result fails, a known end must never fall through to a send.
  if (!await settleCancellation(target.key, attempt, outcome, target.lock)) throw new CancellationBusy();
  return outcome === "inactive" ? "confirmed" : outcome;
}

/** A read can end a hold. It never advances a sale or asks the wallet for a signature. */
export function useRemovalBlock(token: Token, target: Target | null, manage?: () => void): (Block & {
  removed?: boolean; retry?: CancellationAttempt;
}) | null {
  const attempt = useCancellationAttempt(target?.key);
  const watching = attempt?.status === "pending" || attempt?.status === "unknown";
  const lock = watching && !manage ? target?.lock : undefined;
  const [available, setAvailable] = useState<string>();
  const id = watching ? attempt.attempt : undefined;
  useEffect(() => {
    if (!lock || !id) return;
    let active = true;
    const check = () => void canRetryCancellation(lock).then((free) => {
      if (active) setAvailable(free ? id : undefined);
    });
    check();
    const unsubscribe = onCancellationUnlock((key) => { if (key === lock) check(); });
    const timer = setInterval(check, 2000);
    return () => { active = false; unsubscribe(); clearInterval(timer); };
  }, [lock, id]);
  const chainId = token.chainId as ChainId;
  useTxWatch(watching && target ? target.key + attempt.attempt + attempt.status : null, async () => {
    if (!target || !watching) return "waiting";
    return checkRemoval(token, target, attempt);
  }, () => { /* The storage notification updates every open dialog. */ });
  if (!target) return null;
  if (attempt?.status === "inactive") return {
    removed: true,
    text: manage ? "The old listing is no longer active. Check My items to see if you still have the item." : inactiveListing,
  };
  if (attempt?.status === "confirmed") return {
    removed: true,
    text: manage ? "The old listing was removed. Check My items to see if this item is listed at a new price." : "This listing was removed. Check My items for any other listings.",
  };
  const url = watching && attempt.hash ? explorerTxUrl(chainId, attempt.hash) : null;
  if (watching) {
    const retry = !manage && available === id && pageLocks() ? attempt : undefined;
    return {
      retry,
      closeLabel: "Close",
      text: retry ? <>{retry.hash
        ? "The network hasn't confirmed the earlier request to remove this listing."
        : "We couldn't tell if an earlier request to remove this listing was sent."} Check My items first. If the item is still for sale, you can try again.
        {!isPolygon(token.chainId) ? " If the earlier request also goes through, you may pay the network fee twice." : null}</> : inProgress,
      action: <>
        {url ? <DialogLinkButton variant="secondary" href={url} target="_blank" rel="noreferrer">View transaction</DialogLinkButton> : null}
        {manage ? <DialogButton variant="primary" onClick={manage}>Manage listings</DialogButton> : null}
      </>,
    };
  }
  if (attempt?.status === "unavailable" || !pageLocks()) return { text: unavailable() };
  return null;
}
