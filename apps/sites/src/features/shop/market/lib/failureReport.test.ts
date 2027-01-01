import { afterEach, describe, expect, it, vi } from "vitest";

import { createShopApi, ShopApiError } from "@shop/api/client";
import { ENDPOINTS } from "@shop/api/endpoints";
import { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { ReadTimeoutError } from "@web-core/bounded";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { track } from "@/core/lib/telemetry/track";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { OldListingChangedError, RelistFailedError } from "../../seller/lib/import";
import { StoreSaveError } from "../../seller/lib/store";
import { ReviewEndedError } from "@shop/model/review";
import { failureProperties, reportShopFailure, shopFailureReason } from "./failureReport";
import { MetaTransactionError } from "./metaTx";
import { OldListingStandsError } from "../../seller/components/PrimaryListModal";
import { GaslessCancelFailedError } from "./trades";
import { TxPendingError, TxRevertedError, WalletAccountChangedError } from "./tx";
import { AccountChangedError, ApprovalBusyError } from "@dcl/one-ui/apps/shop/land/evm";
import { AllowanceClearedError } from "@shop/market/lib/allowance";
import { RentalInputError, RentalUnavailableError } from "../../land/rentals";

vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/core/lib/telemetry/page-view", () => ({ lookupSession: vi.fn(async () => ({ sid: "sid-example" })) }));

const session = async () => ({ sid: "sid-example" });
const ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
const refused = () => new MetaTransactionError("refused", "relay_disabled", 503, true, {}, true);
const walletDecline = () => Object.assign(new Error("declined"), { code: 4001 });
/** A wrapper whose cause can't be read: reading `original` throws. */
const hostileWrapper = () => {
  const wrapper = new GaslessCancelFailedError(undefined);
  Object.defineProperty(wrapper, "original", {
    get() {
      throw new Error("no");
    },
  });
  return wrapper;
};

describe("when the Shop tells what kind of failure ended an action", () => {
  it.each([
    ["the user declined in the wallet", Object.assign(new Error("User rejected the request."), { code: 4001 }), "user_rejected"],
    ["the transaction reverted", new TxRevertedError(`0x${"a".repeat(64)}`), "tx_reverted"],
    ["the transaction is still pending", new TxPendingError(`0x${"a".repeat(64)}`, "The listing"), "tx_pending"],
    ["the wallet is on another network", new WrongNetworkError(137, 1), "wrong_network"],
    ["the relay refused it before sending", refused(), "relay_refused"],
    ["the relay failed without saying whether it sent", new MetaTransactionError("bad gateway", "http_502", 502), "relay_failed"],
    ["the relay refused it without saying nothing was sent", new MetaTransactionError("refused", "relay_error", 500, true), "relay_failed"],
    ["a gasless cancellation the relay refused", new GaslessCancelFailedError(refused()), "relay_refused"],
    ["a relist that failed after the cancellation, by its cause", new RelistFailedError(new ReadTimeoutError()), "timeout"],
    ["a price change whose old listing stands, by its cause", new OldListingStandsError(walletDecline()), "user_rejected"],
    ["a store save the creator declined in the wallet, by its cause", new StoreSaveError(Object.assign(new Error("User rejected the request."), { code: 4001 })), "user_rejected"],
    ["a store save the network didn't answer, by its cause", new StoreSaveError(new ReadTimeoutError()), "timeout"],
    ["the wallet or the chain took too long to answer", new ReadTimeoutError(), "timeout"],
    ["the wallet moved to another account", new WalletAccountChangedError(), "account_changed"],
    ["the listing changed since it was opened", new OldListingChangedError(), "listing_changed"],
    ["a LAND write whose wallet moved to another account", new AccountChangedError(ADDRESS, null), "account_changed"],
    ["a rental listing that ended before the tenant's transaction", new RentalUnavailableError("gone"), "listing_changed"],
    ["an approval declined after its clearing, by its cause", new AllowanceClearedError(walletDecline()), "user_rejected"],
    ["an approval that reverted after its clearing, by its cause", new AllowanceClearedError(new TxRevertedError(`0x${"a".repeat(64)}`)), "tx_reverted"],
    ["an approval another one on this page held back", new ApprovalBusyError(), "unknown"],
    ["a rental the page refused before sending", new RentalInputError("bad"), "unknown"],
    ["the Shop's API is unavailable", new ShopApiError("Service Unavailable", 503, "/v1/trades"), "service_unavailable"],
    ["the Shop's API refused it", new ShopApiError("Bad Request", 400, "/v1/trades"), "api_error"],
    ["a request that never reached the node", new ShopApiError("Shop request failed: Failed to fetch", 0, "/v1/lists", null, "network"), "network"],
    ["a decline the page put in its own words, by its cause", new Error("You declined the offer in your wallet.", { cause: walletDecline() }), "user_rejected"],
    ["an outage the page put in its own words, by its cause", new Error("Discounts are not available right now.", { cause: new ShopApiError("Service Unavailable", 503, "/v1/coupons") }), "service_unavailable"],
    ["the browser could not reach the network", new TypeError("Failed to fetch"), "network"],
    ["Safari could not reach the network", new TypeError("Load failed"), "network"],
    ["anything else", new Error("boom"), "unknown"],
    ["a thrown string", "boom", "unknown"],
    ["nothing at all", undefined, "unknown"],
  ])("should file %s under its category", (_case, error, reason) => {
    expect(shopFailureReason(error)).toBe(reason);
  });

  it("should end on a wrapper that holds itself, and on getters that throw", () => {
    const cyclic = new GaslessCancelFailedError(undefined);
    Object.defineProperty(cyclic, "original", { value: cyclic });
    expect(shopFailureReason(cyclic)).toBe("unknown");
    expect(shopFailureReason(hostileWrapper())).toBe("unknown");
    const selfCaused = new Error("x");
    Object.defineProperty(selfCaused, "cause", { value: selfCaused });
    expect(shopFailureReason(selfCaused)).toBe("unknown");
    expect(failureProperties({ flow: "make_offer", error: selfCaused }).error_code).toBe("");
    const hostileCause = new Error("x");
    Object.defineProperty(hostileCause, "cause", {
      get() {
        throw new Error("no");
      },
    });
    expect(shopFailureReason(hostileCause)).toBe("unknown");
    expect(failureProperties({ flow: "make_offer", error: hostileCause }).error_code).toBe("");
    const nameless = {};
    Object.defineProperty(nameless, "name", {
      get() {
        throw new Error("no");
      },
    });
    expect(shopFailureReason(nameless)).toBe("unknown");
  });

  it("should file a request the transport couldn't send under the network", async () => {
    const api = createShopApi({
      base: "https://node.test",
      mode: "canonical",
      signer: null,
      transport: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const error = await api.request(ENDPOINTS.catalogShop).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failureProperties({ flow: "list_save", error })).toMatchObject({ reason: "network", error_name: "ShopApiError", error_code: "" });
  });
});

describe("what a failure's event carries", () => {
  it("should send a known class name, a known wallet code or HTTP status, and a known chain", () => {
    expect(failureProperties({ flow: "put_on_sale", error: Object.assign(new TxRevertedError(`0x${"a".repeat(64)}`), { code: -32000 }), chainId: 137, account: "web2" })).toEqual({
      flow: "put_on_sale",
      reason: "tx_reverted",
      error_name: "TxRevertedError",
      error_code: "-32000",
      chain_id: 137,
      account: "web2",
    });
    expect(failureProperties({ flow: "make_offer", error: new ShopApiError("x", 409, "/v1/bids"), chainId: 1 })).toMatchObject({ error_name: "ShopApiError", error_code: "409", chain_id: 1 });
  });

  it("should send the code of the failure a reworded error holds", () => {
    expect(failureProperties({ flow: "make_offer", error: new Error("x", { cause: walletDecline() }) })).toMatchObject({ reason: "user_rejected", error_name: "Error", error_code: "4001" });
    expect(failureProperties({ flow: "creator_discount", error: new Error("x", { cause: new ShopApiError("x", 503, "/v1/coupons") }) })).toMatchObject({
      reason: "service_unavailable",
      error_name: "Error",
      error_code: "503",
    });
  });

  it.each([
    ["a class-shaped name that isn't the Shop's", { name: "OwnerAlice", code: 4001.5 }],
    ["a name holding an address", { name: `Owner${ADDRESS}`, code: 12345 }],
    ["a name holding an email", { name: "owner@example.com", code: "4001" }],
    ["an amount as a code", { name: "Error", code: 1500000000000000000 }],
    ["a code with a fraction", { name: "Error", code: 12345.25 }],
    ["an API error whose status is an email", { name: "ShopApiError", status: "owner@example.com" }],
    ["an API error whose status is out of range", { name: "ShopApiError", status: 4242 }],
    ["an API error whose status is a number in text", { name: "ShopApiError", status: "503" }],
    ["a reworded error whose cause holds an email", { name: "Error", cause: { name: "owner@example.com", code: "owner@example.com", status: "owner@example.com" } }],
  ])("should send nothing of %s, nor of a chain it doesn't know", (_case, error) => {
    const props = failureProperties({ flow: "issue_copies", error, chainId: 4242 });
    expect(props.error_code).toBe("");
    expect(props.chain_id).toBe(0);
    const sent = JSON.stringify(props);
    for (const leak of ["0x1234", "owner@", "Alice", "12345", "4242", "1500000000000000000"]) expect(sent).not.toContain(leak);
  });

  it.each([
    ["Ethereum", 1],
    ["Polygon", 137],
    ["Sepolia", 11155111],
    ["Amoy", 80002],
  ])("should send %s's chain id", (_name, chainId) => {
    expect(failureProperties({ flow: "put_on_sale", error: new Error("x"), chainId }).chain_id).toBe(chainId);
  });
});

describe("when a Shop action fails", () => {
  afterEach(() => {
    vi.mocked(track).mockClear();
  });

  it("should send one mk_action_failed event to the Shop source, with no page context and none of the error's text", async () => {
    const error = Object.assign(new Error(`execution reverted for ${ADDRESS} paying 15 MANA`), { name: "TxRevertedError", code: -32000 });
    await reportShopFailure({ flow: "put_on_sale", error, chainId: 137, account: "web2" }, session);
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith(
      "mk_action_failed",
      { flow: "put_on_sale", reason: "tx_reverted", error_name: "TxRevertedError", error_code: "-32000", chain_id: 137, account: "web2" },
      { sid: "sid-example", source: "shop", minimalContext: true },
    );
    expect(JSON.stringify(vi.mocked(track).mock.calls)).not.toContain("0x1234");
  });

  it("should send nothing, and never throw, without a session or when the lookup fails or throws at once", async () => {
    await expect(reportShopFailure({ flow: "issue_copies", error: new Error("x") }, async () => null)).resolves.toBeUndefined();
    await expect(
      reportShopFailure({ flow: "issue_copies", error: new Error("x") }, async () => {
        throw new Error("offline");
      }),
    ).resolves.toBeUndefined();
    await expect(
      reportShopFailure({ flow: "issue_copies", error: new Error("x") }, () => {
        throw new Error("thrown before any promise");
      }),
    ).resolves.toBeUndefined();
    expect(track).not.toHaveBeenCalled();
  });

  it("should never throw when the error fights back or the send itself breaks", async () => {
    await expect(reportShopFailure({ flow: "import_listings", error: hostileWrapper() }, session)).resolves.toBeUndefined();
    vi.mocked(track).mockImplementationOnce(() => {
      throw new Error("track broke");
    });
    await expect(reportShopFailure({ flow: "import_listings", error: new Error("x") }, session)).resolves.toBeUndefined();
  });

  it("should report nothing, and look up no session, for a write stopped on purpose, wrapped or not", async () => {
    const lookups = vi.fn(session);
    await reportShopFailure({ flow: "make_offer", error: new ReviewEndedError() }, lookups);
    await reportShopFailure({ flow: "import_listings", error: new GaslessCancelFailedError(new ReviewEndedError()), chainId: 137, account: "web2" }, lookups);
    await reportShopFailure({ flow: "store_settings", error: new StoreSaveError(new ReviewEndedError()) }, lookups);
    await reportShopFailure({ flow: "make_offer", error: new Error("x", { cause: new ReviewEndedError() }) }, lookups);
    await reportShopFailure({ flow: "put_on_sale", error: Object.assign(new Error("x"), { name: "ApprovalNotShownHereError" }) }, lookups);
    // The tenant closed the rental's review after its earlier allowance was cleared.
    await reportShopFailure({ flow: "rent_land", error: new AllowanceClearedError(new ReviewEndedError()), chainId: 1 }, lookups);
    expect(lookups).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it("should still report a wrapped relay failure, and a relist that failed after the old listing came down", async () => {
    await reportShopFailure({ flow: "import_listings", error: new GaslessCancelFailedError(new MetaTransactionError("bad gateway", "http_502", 502)), chainId: 137 }, session);
    await reportShopFailure({ flow: "import_listings", error: new RelistFailedError(new ReviewEndedError()), chainId: 137 }, session);
    expect(vi.mocked(track).mock.calls.map(([, props]) => (props as { reason: string; error_name: string }).error_name)).toEqual(["GaslessCancelFailedError", "RelistFailedError"]);
  });

  it("should name a store save failure by its class, and file it by its cause", async () => {
    await reportShopFailure({ flow: "store_settings", error: new StoreSaveError(Object.assign(new Error("x"), { code: 4001 })) }, session);
    expect(vi.mocked(track).mock.calls[0]?.[1]).toMatchObject({ flow: "store_settings", reason: "user_rejected", error_name: "StoreSaveError" });
  });

  it("should send values the telemetry contract accepts", async () => {
    await reportShopFailure({ flow: "import_listings", error: new ReadTimeoutError(), chainId: 137, account: "web3" }, session);
    const [event, props] = vi.mocked(track).mock.calls[0]!;
    expect(validateEventAgainst(generatedContract as TelemetryContract, event, props as Record<string, unknown>)).toEqual([]);
  });

  it("should report a rental whose listing expired after its earlier allowance was cleared, as a changed listing", async () => {
    await reportShopFailure({ flow: "rent_land", error: new AllowanceClearedError(new RentalUnavailableError("expired")), chainId: 1, account: "web3" }, session);
    expect(vi.mocked(track).mock.calls[0]?.[1]).toMatchObject({ flow: "rent_land", reason: "listing_changed", error_name: "AllowanceClearedError" });
  });

  it.each(["rent_land", "list_land_rental", "claim_land", "remove_land_rental"] as const)("should send a LAND failure of %s by its class, which the contract accepts", async (flow) => {
    await reportShopFailure({ flow, error: new AllowanceClearedError(walletDecline()), chainId: 1, account: "web3" }, session);
    const [event, props] = vi.mocked(track).mock.calls[0]!;
    expect(props).toMatchObject({ flow, reason: "user_rejected", error_name: "AllowanceClearedError", error_code: "4001", chain_id: 1 });
    expect(validateEventAgainst(generatedContract as TelemetryContract, event, props as Record<string, unknown>)).toEqual([]);
  });
});
