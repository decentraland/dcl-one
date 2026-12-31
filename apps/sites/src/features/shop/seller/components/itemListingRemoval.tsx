// The cancellation of a creator's own item listing, for the dialogs that take it down (`RemoveItemListing.tsx`) or replace it
// at another price (`PrimaryListModal.tsx`): the listing read and matched as the dialog opens, and only that one cancelled.

import { useEffect, useState, type ReactNode } from "react";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { AttemptEndedError, type Exit } from "@shop/checkout/chain/attempts";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { friendlyError, relayThrottleText } from "@shop/checkout/lib/errors";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { SIGNATURES_ABI, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { gasTokenSymbol, type ChainId } from "@shop/model/chain";
import type { ReviewToken } from "@shop/model/review";
import { payOffer, type PayOffer } from "../../market/components/payFee";
import { CancelRejectedText, type Block, type DialogAsset } from "../../market/components/tokenDialog";
import { retryOf } from "../../market/components/tryAgain";
import { callRejected, MetaTransactionError } from "../../market/lib/metaTx";
import { SIGN_IN_CHANGED } from "../../market/lib/paidCall";
import { endOf, readReceipt, type TxLook } from "../../market/components/useTxWatch";
import { readContract } from "../../market/lib/rpc";
import { cancelTrade, onChainTrade, type CancelMode, type Trade } from "../../market/lib/trades";
import { bounded, declined, earlierUntold, failureFor, isTxPending, READ_TIMEOUT_MS, WalletAccountChangedError, type WaitOptions } from "../../market/lib/tx";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { ItemListingChangedError, ItemListingGoneError, prepareItemRemoval, type ListedItem } from "../lib/itemListing";

export type Prepared = { kind: "reading" } | { kind: "ready"; trade: Trade; signedIn: () => boolean } | { kind: "unread" } | { kind: "changed" } | { kind: "gone" };

/** `item` null reads nothing. Reads the listing for `account` as the dialog opens, and again when `again` moves or it was answered under another sign-in. */
export function usePreparedRemoval(item: ListedItem | null, account: string | null, inApp: boolean, again: number): Prepared {
  const [prepared, setPrepared] = useState<Prepared>({ kind: "reading" });
  const [reread, setReread] = useState(0);
  const { contractAddress, itemId, tradeId } = item ?? { contractAddress: "", itemId: "", tradeId: "" };
  useEffect(() => {
    if (!account || !tradeId) return;
    let current = true;
    const signedIn = inApp ? signedInAs(account) : () => true;
    setPrepared({ kind: "reading" });
    prepareItemRemoval({ contractAddress, itemId, tradeId }, account, inApp).then(
      (trade) => {
        if (!current) return;
        if (signedIn()) setPrepared({ kind: "ready", trade, signedIn });
        else setReread((n) => n + 1);
      },
      (error: unknown) => {
        if (!current) return;
        if (!signedIn()) setReread((n) => n + 1);
        else setPrepared({ kind: error instanceof ItemListingGoneError ? "gone" : error instanceof ItemListingChangedError ? "changed" : "unread" });
      },
    );
    return () => {
      current = false;
    };
  }, [account, inApp, contractAddress, itemId, tradeId, again, reread]);
  return prepared;
}

/** Why the listing read can't be taken down, or null while it can. */
export function unreadyBlock(prepared: Prepared, tryAgain: ReactNode): Block | null {
  if (prepared.kind === "gone") return { text: "This listing is already gone." };
  if (prepared.kind === "changed") return { text: "This listing has changed. Open the item again to see how it is now." };
  return prepared.kind === "unread" ? { text: "We couldn't verify your active listings.", action: tryAgain } : null;
}

/** Cancels `trade` as it was read, and hands back its transaction. An in-app signer signs that cancellation alone. */
export async function cancelItemListing(opts: { provider: Eip1193Provider; account: string; inApp: boolean; trade: Trade; review: ReviewToken; mode: Exclude<CancelMode, "auto">; wait?: WaitOptions; onAnswered?: () => void }): Promise<string> {
  const { trade, review, mode, wait } = opts;
  const own = opts.account.toLowerCase();
  const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  if (!venue) throw new ItemListingChangedError();
  const signs = opts.inApp
    ? intentProvider(opts.provider, confirmIntent({ kind: "tradeCancel", account: own, chainId: trade.chainId, venue: venue.address, trade: onChainTrade(trade, own) as unknown as OnChainTrade }), () => review.live())
    : opts.provider;
  return guardStep(signs, (to) => cancelTrade({ ...to, review, trade, mode, wait }), opts.onAnswered);
}

/**
 * How a cancellation that didn't end well stands. `pays`: the relay sent nothing, and the creator's wallet may, for the fee.
 * `warned`: an earlier one may still run, and this one goes only if its owner chooses to try again. `untold`: an earlier one
 * may have taken it down.
 */
export type RemovalFailure = { kind: "pays"; offer: PayOffer } | { kind: "warned"; exit: Exit } | { kind: "pending"; txHash: string } | { kind: "unknown"; wait?: string } | { kind: "error"; message: ReactNode; retry: boolean; untold?: boolean };

export function removalFailure(thrown: unknown, asset: DialogAsset, chainId: ChainId, inApp: boolean): RemovalFailure {
  const error = failureFor(thrown, inApp);
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  const exit = retryOf(error);
  if (exit) return { kind: "warned", exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait };
  if (error instanceof AttemptEndedError || earlierUntold(error)) return { kind: "error", retry: true, untold: true, message: error.message };
  const failed = (message: ReactNode): RemovalFailure => ({ kind: "error", retry: true, message });
  const throttle = relayThrottleText(error);
  if (throttle) return failed(throttle);
  // Paying for a call the network would reject would lose the fee.
  if (callRejected(error)) return failed(<CancelRejectedText token={asset} />);
  const offer = inApp ? null : payOffer(error);
  if (offer) return { kind: "pays", offer };
  if (error instanceof MetaTransactionError) return failed("Removing it with no network fee isn't available right now.");
  if (inApp && error instanceof WalletAccountChangedError) return failed(SIGN_IN_CHANGED);
  if (declined(error)) return failed("The request was cancelled.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(chainId)} for the network fee.`);
  return failed(friendlyError(error, "Try again in a moment.", { inApp }));
}

/** How long a cancellation with no known end may still be sent and run: more than the relay takes to give one up. */
const REMOVAL_MAY_RUN_MS = 4 * 60_000;

/** Whether the marketplace says that `trade` was cancelled. Null when that can't be read. */
async function cancelledOnChain(trade: Trade, account: string): Promise<boolean | null> {
  const chainId = trade.chainId as ChainId;
  const keys = tradeSignatureKeys(onChainTrade(trade, account.toLowerCase()) as unknown as OnChainTrade, trade.contract, chainId);
  const reads = await Promise.allSettled(keys.map((key) => bounded(readContract({ chainId, address: trade.contract, abi: SIGNATURES_ABI, functionName: "cancelledSignatures", args: [key] }), READ_TIMEOUT_MS)));
  if (reads.some((read) => read.status === "fulfilled" && read.value === true)) return true;
  return reads.length && reads.every((read) => read.status === "fulfilled" && read.value === false) ? false : null;
}

/** Whether `trade` is down whatever the last try to cancel it said: an earlier one may have landed first. */
export const isDown = async (trade: Trade, account: string): Promise<boolean> => (await cancelledOnChain(trade, account)) === true;

/**
 * One look at whether a cancellation of `trade`, with no known end after `forMs`, took it down (`useTxWatch`). `dropped`: it is
 * still live, and the relay no longer sends it. One in the network by then may yet land: the next try finds it with `isDown`.
 */
export async function lookAtRemoval(trade: Trade, account: string, forMs: number, txHash?: string): Promise<TxLook> {
  const cancelled = await cancelledOnChain(trade, account);
  if (cancelled) return "confirmed";
  const end = txHash ? endOf(await readReceipt(trade.chainId as ChainId, txHash).catch(() => null)) : "waiting";
  if (end !== "waiting") return end;
  return cancelled === false && forMs >= REMOVAL_MAY_RUN_MS ? "dropped" : "waiting";
}
