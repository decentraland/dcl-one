// One `mk_action_failed` event per Shop action that ends in a failure the page shows: which flow, and what kind of
// failure, so a part that keeps failing shows up without anyone reporting it. The error's own text never leaves the
// page: a wallet's or a relay's message can carry an address, an amount or an email. Only the error's class name, a
// numeric code and the chain go with the category.
import { isShopApiError } from "@shop/api/client";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";

import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track } from "@/core/lib/telemetry/track";

import { MetaTransactionError } from "./metaTx";
import { declined, isTxPending, isTxReverted } from "./tx";

/** The Shop action that failed: the screen's own name for what the user was doing. */
export type ShopFlow =
  | "put_on_sale"
  | "issue_copies"
  | "creator_discount"
  | "end_sale"
  | "import_listings"
  | "store_settings"
  | "list_save"
  | "list_delete"
  | "save_to_list"
  | "make_offer";

/** What kind of failure it was. `user_rejected` is the user's own choice, kept apart from the rest. */
export type ShopFailureReason =
  | "user_rejected"
  | "wallet_timeout"
  | "wrong_network"
  | "account_changed"
  | "relay_refused"
  | "relay_failed"
  | "tx_reverted"
  | "tx_pending"
  | "listing_changed"
  | "service_unavailable"
  | "api_error"
  | "network"
  | "unknown";

/** Whether the account signs with its own browser wallet (web3) or the in-app one (web2). */
export type ShopAccountKind = "web3" | "web2" | "unknown";

const nameOf = (e: unknown): string => {
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : "";
};

/** The cause a wrapper carries (a gasless cancellation keeps the relay's answer as `original`). */
const causeOf = (e: unknown): unknown => (e as { original?: unknown } | null)?.original;

/** The category of a failure, from its class, its code and its status, never from its text. */
export function shopFailureReason(error: unknown): ShopFailureReason {
  if (declined(error)) return "user_rejected";
  const cause = causeOf(error);
  if (cause !== undefined && nameOf(error) === "GaslessCancelFailedError") return shopFailureReason(cause);
  if (isTxReverted(error)) return "tx_reverted";
  if (isTxPending(error)) return "tx_pending";
  if (isWrongNetworkError(error)) return "wrong_network";
  if (error instanceof MetaTransactionError) return error.notSent || error.refused ? "relay_refused" : "relay_failed";
  switch (nameOf(error)) {
    case "ReadTimeoutError":
      return "wallet_timeout";
    case "WalletAccountChangedError":
      return "account_changed";
    case "OldListingChangedError":
      return "listing_changed";
  }
  if (isShopApiError(error)) return error.status === 503 ? "service_unavailable" : "api_error";
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return "network";
  return "unknown";
}

/** A code worth grouping by: a wallet's numeric code or the API's HTTP status, as text; empty when there is none. */
function codeOf(error: unknown): string {
  if (isShopApiError(error)) return String(error.status);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" && Number.isFinite(code) ? String(code) : "";
}

/** A class name to group by, only when it reads as one: never a free text. */
function errorName(error: unknown): string {
  const name = nameOf(error);
  return /^[A-Za-z][A-Za-z0-9]{0,59}$/.test(name) ? name : "";
}

export type ShopFailure = { flow: ShopFlow; error: unknown; chainId?: number; account?: ShopAccountKind };

type Session = () => Promise<{ sid: string } | null>;

/**
 * Sends one event for a failure, to the Shop's Segment source, once the visitor's session is known. Callers don't wait
 * for it (`void`); it never throws.
 */
export function reportShopFailure(failure: ShopFailure, session: Session = lookupSession): Promise<void> {
  const props = {
    flow: failure.flow,
    reason: shopFailureReason(failure.error),
    error_name: errorName(failure.error),
    error_code: codeOf(failure.error),
    chain_id: failure.chainId ?? 0,
    account: failure.account ?? "unknown",
  };
  return session()
    .then((found) => {
      if (found) track("mk_action_failed", props, { sid: found.sid, source: "shop" });
    })
    .catch(() => {});
}
