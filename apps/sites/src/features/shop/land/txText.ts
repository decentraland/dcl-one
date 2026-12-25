// What a failed or unfinished wallet step tells the buyer. A declined request is an answer, not an
// error; a transaction that may still land is pending, never "failed, try again"; a wrong network
// names both networks. None of these ever points to credits.

import { isShopApiError } from "@shop/api/client";
import { chainLabel } from "@shop/model/chain";
import type { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { isUserRejection, isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { AllowanceClearedError } from "@shop/market/lib/allowance";
import { AccountChangedError, TxPendingError, TxRevertedError } from "@dcl/one-ui/apps/shop/land/evm";
import { ReportedTokenError } from "../market/lib/reported";
import { RentalIndexLagError, RentalInputError, RentedFirstError, RentalUnavailableError } from "./rentals";

export type TxOutcome =
  | { kind: "declined"; text: string }
  | { kind: "pending"; text: string; txHash: string; clears: boolean; allows: bigint | null }
  | { kind: "indexing"; text: string }
  | { kind: "failed"; text: string; retry: boolean };

/** A transaction the network took and reverted. */
export const REVERTED: Extract<TxOutcome, { kind: "failed" }> = { kind: "failed", text: "The network reverted the transaction. Nothing changed; check the details and try again.", retry: true };

export function txOutcome(e: unknown): TxOutcome {
  if (isUserRejection(e)) return { kind: "declined", text: "You declined the request in your wallet. Nothing was sent." };
  if (e instanceof TxPendingError) {
    return { kind: "pending", text: "The transaction was sent and is still confirming. It may take a few minutes; check it on the block explorer before trying again.", txHash: e.txHash, clears: e.clears, allows: e.allows };
  }
  // Confirmed, with nothing to try again: what it changed is what the text says.
  if (e instanceof RentalIndexLagError || e instanceof RentedFirstError) return { kind: "indexing", text: e.message };
  if (isWrongNetworkError(e)) {
    const w = e as WrongNetworkError;
    return { kind: "failed", text: `Your wallet is on ${chainLabel(w.current)}. Switch it to ${chainLabel(w.required)} to continue.`, retry: true };
  }
  if (e instanceof AccountChangedError) return { kind: "failed", text: e.message + " Switch back, or sign in again with the new account.", retry: true };
  if (e instanceof TxRevertedError) return REVERTED;
  if (e instanceof ReportedTokenError || (e instanceof AllowanceClearedError && e.cause instanceof ReportedTokenError)) return { kind: "failed", text: e.message, retry: false };
  if (e instanceof RentalInputError) return { kind: "failed", text: e.message, retry: !(e instanceof RentalUnavailableError) };
  if (isShopApiError(e)) return { kind: "failed", text: e.message, retry: e.status !== 401 };
  return { kind: "failed", text: (e as { message?: string } | null)?.message || "Something went wrong. Please try again.", retry: true };
}
