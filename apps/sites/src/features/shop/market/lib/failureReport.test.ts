import { afterEach, describe, expect, it, vi } from "vitest";

import { ShopApiError } from "@shop/api/client";
import { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { ReadTimeoutError } from "@web-core/bounded";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { track } from "@/core/lib/telemetry/track";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { reportShopFailure, shopFailureReason } from "./failureReport";
import { MetaTransactionError } from "./metaTx";
import { GaslessCancelFailedError } from "./trades";
import { TxPendingError, TxRevertedError, WalletAccountChangedError } from "./tx";

vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/core/lib/telemetry/page-view", () => ({ lookupSession: vi.fn(async () => ({ sid: "sid-example" })) }));

const session = async () => ({ sid: "sid-example" });
const named = (name: string, message = "x") => Object.assign(new Error(message), { name });

describe("when the Shop tells what kind of failure ended an action", () => {
  it.each([
    ["the user declined in the wallet", Object.assign(new Error("User rejected the request."), { code: 4001 }), "user_rejected"],
    ["the transaction reverted", new TxRevertedError(`0x${"a".repeat(64)}`), "tx_reverted"],
    ["the transaction is still pending", new TxPendingError(`0x${"a".repeat(64)}`, "The listing"), "tx_pending"],
    ["the wallet is on another network", new WrongNetworkError(137, 1), "wrong_network"],
    ["the relay refused it before sending", new MetaTransactionError("refused", "relay_disabled", 503, true, {}, true), "relay_refused"],
    ["the relay failed without saying whether it sent", new MetaTransactionError("bad gateway", "http_502", 502), "relay_failed"],
    ["a gasless cancellation the relay refused", new GaslessCancelFailedError(new MetaTransactionError("refused", "relay_disabled", 503, true, {}, true)), "relay_refused"],
    ["the wallet took too long to answer", new ReadTimeoutError(), "wallet_timeout"],
    ["the wallet moved to another account", new WalletAccountChangedError(), "account_changed"],
    ["the listing changed since it was opened", named("OldListingChangedError"), "listing_changed"],
    ["the Shop's API is unavailable", new ShopApiError("Service Unavailable", 503, "/v1/trades"), "service_unavailable"],
    ["the Shop's API refused it", new ShopApiError("Bad Request", 400, "/v1/trades"), "api_error"],
    ["the browser could not reach the network", new TypeError("Failed to fetch"), "network"],
    ["anything else", new Error("boom"), "unknown"],
  ])("should file %s under its category", (_case, error, reason) => {
    expect(shopFailureReason(error)).toBe(reason);
  });
});

describe("when a Shop action fails", () => {
  afterEach(() => {
    vi.mocked(track).mockClear();
  });

  it("should send one mk_action_failed event with the flow and the category, and none of the error's text", async () => {
    const error = Object.assign(new Error("execution reverted for 0x1234567890abcdef1234567890abcdef12345678 paying 15 MANA"), { name: "TxRevertedError", code: -32000 });
    await reportShopFailure({ flow: "put_on_sale", error, chainId: 137, account: "web2" }, session);
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith(
      "mk_action_failed",
      { flow: "put_on_sale", reason: "tx_reverted", error_name: "TxRevertedError", error_code: "-32000", chain_id: 137, account: "web2" },
      { sid: "sid-example", source: "shop" },
    );
    expect(JSON.stringify(vi.mocked(track).mock.calls)).not.toContain("0x1234567890");
  });

  it("should send no class name that isn't one, and no code that isn't a number", async () => {
    const error = Object.assign(new Error("x"), { name: "owner 0xabc said no", code: "0xabc" });
    await reportShopFailure({ flow: "make_offer", error }, session);
    expect(vi.mocked(track).mock.calls[0]?.[1]).toEqual({ flow: "make_offer", reason: "unknown", error_name: "", error_code: "", chain_id: 0, account: "unknown" });
  });

  it("should send nothing without a session, and nothing when the lookup fails", async () => {
    await reportShopFailure({ flow: "issue_copies", error: new Error("x") }, async () => null);
    await reportShopFailure({ flow: "issue_copies", error: new Error("x") }, async () => {
      throw new Error("offline");
    });
    expect(track).not.toHaveBeenCalled();
  });

  it("should send values the telemetry contract accepts", async () => {
    await reportShopFailure({ flow: "import_listings", error: new ReadTimeoutError(), chainId: 137, account: "web3" }, session);
    const [event, props] = vi.mocked(track).mock.calls[0]!;
    expect(validateEventAgainst(generatedContract as TelemetryContract, event, props as Record<string, unknown>)).toEqual([]);
  });
});
