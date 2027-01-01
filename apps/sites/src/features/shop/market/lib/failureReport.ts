// One `mk_action_failed` event per Shop action that ends in a failure the page shows: which flow, and what kind of
// failure, so a part that keeps failing shows up without anyone reporting it. Nothing the error carries leaves the page
// as it is: a wallet's or a relay's message, a name or a code can hold an address, an amount or an email. The event
// sends a category, and a class name, a code and a chain only when they are on a fixed list. Nor does it carry the page:
// its URL can name the item. It is pseudonymous, not anonymous: it goes with the site's session id. A write that stopped
// on purpose is not a failure, and is not reported (`STOPPED_ON_PURPOSE`). Reporting never throws and never changes what
// the user sees.
import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track } from "@/core/lib/telemetry/track";

import { reportTransactionFailed } from "./funnelEvents";
import { declined } from "./tx";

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
  | "make_offer"
  | "rent_land"
  | "list_land_rental"
  | "claim_land"
  | "remove_land_rental";

/** What kind of failure it was. `user_rejected` is the user's own choice, kept apart from the rest. */
export type ShopFailureReason =
  | "user_rejected"
  | "timeout"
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

/** The class names sent as they are. Any other name is sent empty. */
const KNOWN_ERRORS = new Set([
  "AccountChangedError",
  "AllowanceClearedError",
  "ApprovalBusyError",
  "Error",
  "GaslessCancelFailedError",
  "MetaTransactionError",
  "OldListingChangedError",
  "OldListingStandsError",
  "ReadTimeoutError",
  "RelistFailedError",
  "RentalInputError",
  "RentalUnavailableError",
  "ShopApiError",
  "StoreSaveError",
  "TxPendingError",
  "TxRevertedError",
  "TypeError",
  "WalletAccountChangedError",
  "WalletUnreadError",
  "WrongNetworkError",
]);

/** The wallet and JSON-RPC codes sent (EIP-1193, EIP-1474). Any other code is sent empty. */
const KNOWN_CODES = new Set([4001, 4100, 4200, 4900, 4901, 4902, -32000, -32002, -32003, -32005, -32600, -32601, -32602, -32603]);

/** The chains sent: Ethereum, Polygon and their test networks. Any other is 0, as is an action without one. */
const KNOWN_CHAINS = new Set([1, 137, 11155111, 80002]);

/**
 * The wrappers that hold their cause in `original`. A plain `Error` that only puts a failure in the page's words, and an
 * `AllowanceClearedError` (the approval that followed a clearing failed), hold it in the standard `cause` (`causeOf`).
 * This many levels are followed, so a cycle ends.
 */
const WRAPPERS = new Set(["GaslessCancelFailedError", "OldListingStandsError", "RelistFailedError", "StoreSaveError"]);
const CAUSE_HOLDERS = new Set(["Error", "AllowanceClearedError"]);
const MAX_DEPTH = 3;

/**
 * Writes that stopped on purpose: the screen closed or changed before the step (`ReviewEndedError`), or the put-on-sale
 * dialog went back to show the approval its press hadn't shown (`ApprovalNotShownHereError`). Looked for through the
 * causes too, except under `RelistFailedError`: there the old listing is already gone, a real partial failure whatever
 * stopped the relist.
 */
const STOPPED_ON_PURPOSE = new Set(["ReviewEndedError", "ApprovalNotShownHereError"]);

/** A field of a thrown value, or undefined when reading it throws (a getter can). */
function field(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

const nameOf = (e: unknown): string => {
  const name = field(e, "name");
  return typeof name === "string" ? name : "";
};

const httpStatus = (e: unknown): number | null => {
  const status = field(e, "status");
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
};

/** The failure a wrapper holds, or undefined when it holds none. */
function causeOf(error: unknown): unknown {
  const name = nameOf(error);
  if (WRAPPERS.has(name)) return field(error, "original");
  return CAUSE_HOLDERS.has(name) ? field(error, "cause") : undefined;
}

function reasonAt(error: unknown, depth: number): ShopFailureReason {
  if (declined(error)) return "user_rejected";
  const cause = depth < MAX_DEPTH ? causeOf(error) : undefined;
  if (cause !== undefined) return reasonAt(cause, depth + 1);
  switch (nameOf(error)) {
    case "TxRevertedError":
      return "tx_reverted";
    case "TxPendingError":
      return "tx_pending";
    case "WrongNetworkError":
      return "wrong_network";
    case "MetaTransactionError":
      // Only the relay's word that nothing was broadcast is a refusal; any other answer may have sent it.
      return field(error, "notSent") === true ? "relay_refused" : "relay_failed";
    case "ReadTimeoutError":
      // A wallet's or the chain's read that did not answer in time.
      return "timeout";
    case "WalletAccountChangedError":
    case "AccountChangedError":
      return "account_changed";
    case "OldListingChangedError":
    // The rental listing changed or ended before the tenant's transaction.
    case "RentalUnavailableError":
      return "listing_changed";
    case "ShopApiError":
      // A request that never reached the node: the client gives it no HTTP status and the code `network`.
      if (field(error, "status") === 0 && field(error, "code") === "network") return "network";
      return httpStatus(error) === 503 ? "service_unavailable" : "api_error";
    case "TypeError": {
      const message = field(error, "message");
      // "Failed to fetch" (Chrome), "NetworkError…" (Firefox), "Load failed" (Safari).
      return typeof message === "string" && /fetch|network|load failed/i.test(message) ? "network" : "unknown";
    }
  }
  return "unknown";
}

export function stoppedOnPurpose(error: unknown, depth = 0): boolean {
  const name = nameOf(error);
  if (STOPPED_ON_PURPOSE.has(name)) return true;
  if (name === "RelistFailedError" || depth >= MAX_DEPTH) return false;
  const cause = causeOf(error);
  return cause !== undefined && stoppedOnPurpose(cause, depth + 1);
}

/** The category of a failure, from its class, its flags and its status. */
export function shopFailureReason(error: unknown): ShopFailureReason {
  try {
    return reasonAt(error, 0);
  } catch {
    return "unknown";
  }
}

/** The error's own code, when it is a known wallet code or, for the Shop's API, an HTTP status; otherwise empty. */
function ownCode(error: unknown): string {
  if (nameOf(error) === "ShopApiError") {
    const status = httpStatus(error);
    return status === null ? "" : String(status);
  }
  const code = field(error, "code");
  return typeof code === "number" && KNOWN_CODES.has(code) ? String(code) : "";
}

/** The first such code on the error or the failures it holds. */
function codeOf(error: unknown, depth = 0): string {
  const own = ownCode(error);
  if (own || depth >= MAX_DEPTH) return own;
  const cause = causeOf(error);
  return cause === undefined ? "" : codeOf(cause, depth + 1);
}

export type ShopFailure = { flow: ShopFlow; error: unknown; chainId?: number; account?: ShopAccountKind };

/** The event's properties: each one from a fixed list or empty. */
export function failureProperties(failure: ShopFailure) {
  const name = nameOf(failure.error);
  return {
    flow: failure.flow,
    reason: shopFailureReason(failure.error),
    error_name: KNOWN_ERRORS.has(name) ? name : "",
    error_code: codeOf(failure.error),
    chain_id: typeof failure.chainId === "number" && KNOWN_CHAINS.has(failure.chainId) ? failure.chainId : 0,
    account: failure.account ?? "unknown",
  };
}

type Session = () => Promise<{ sid: string } | null>;

/**
 * Sends one event for a failure, to the Shop's Segment source, once the visitor's session is known, with no page
 * context. Callers don't wait for it (`void`); it resolves whatever happens and never throws.
 */
export async function reportShopFailure(failure: ShopFailure, session: Session = lookupSession): Promise<void> {
  try {
    if (stoppedOnPurpose(failure.error)) return;
    const props = failureProperties(failure);
    const found = await session();
    if (found) track("mk_action_failed", props, { sid: found.sid, source: "shop", minimalContext: true });
    if (found && props.reason === "tx_reverted") void reportTransactionFailed(session);
  } catch {
    // A report that can't be made is dropped: the page has already told the user.
  }
}
