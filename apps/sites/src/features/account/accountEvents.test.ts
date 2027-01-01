import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

const wallet = vi.hoisted(() => ({ magicSigningKeyFor: vi.fn(), browserWalletRdnsFor: vi.fn(), browserWalletProvider: vi.fn(), detectWallets: vi.fn() }));
vi.mock("@/data/lib/auth/magic-session", () => ({ magicSigningKeyFor: wallet.magicSigningKeyFor }));
vi.mock("@/data/lib/auth/signin-kind", () => ({ browserWalletRdnsFor: wallet.browserWalletRdnsFor }));
vi.mock("@/data/lib/auth/wallet", () => ({ browserWalletProvider: wallet.browserWalletProvider, detectWallets: wallet.detectWallets }));

import * as events from "./accountEvents";
import { ACCOUNT_COPY } from "./copy";

const WALLET = `0x${"ab".repeat(20)}`;
const OTHER = `0x${"cd".repeat(20)}`;
const session = async () => ({ sid: "sid-example", userId: WALLET });
const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));

function stubBrowser(path = "/account/wallets", publicEnv: Record<string, string> = { SEGMENT_WRITE_KEY: "sites-key-example", SHOP_SEGMENT_WRITE_KEY: "shop-key-example" }) {
  const location = { href: `https://sites.example${path}`, pathname: path, search: "" };
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
  vi.stubGlobal("window", { location, __DCL_PUBLIC__: publicEnv });
  vi.stubGlobal("document", { referrer: "", title: "Account" });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0 Safari/537.36", language: "en" });
}

/** The requests that left for Segment, parsed. */
function sent(): Array<Record<string, any>> {
  return fetchMock.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
}

const contract = generatedContract as unknown as TelemetryContract;

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  stubBrowser();
});
afterEach(() => {
  restoreTrackedUser();
  events.resetAccountReportsForTests();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** What each message sent besides the story id, by event name in the order sent. */
function sentEvents(): Array<[string, Record<string, unknown>]> {
  return sent().map((message) => {
    const { story: _story, ...own } = message.properties;
    return [message.event, own];
  });
}

const ORDER = { id: "o-1", network: "polygon" as const };
const ENDED = { ...ORDER, amount: 40, txHash: "0xhash-example" };
const PURCHASE = { id: "o-1", amount: 40, network: "MATIC", gateway: "transak", txHash: "0xhash-example" };

describe("when an Account page reports what the member did", () => {
  it.each([
    ["Open BUY MANA modal", () => events.reportBuyManaOpened(session), {}],
    ["Delete Account Request", () => events.reportDeleteAccountRequest(session).succeeded(), {}],
    ["Delete Account Success", () => events.reportDeleteAccountRequest(session).succeeded(), {}],
    ["Delete Account Failure", () => events.reportDeleteAccountRequest(session).failed(new Error(ACCOUNT_COPY.magicDeletion.rateLimited)), { error: ACCOUNT_COPY.magicDeletion.rateLimited }],
  ])("should send %s to the Sites source as the contract has it, with the wallet only as userId", async (name, report, properties) => {
    await report();
    const body = sent().find((message) => message.event === name);
    expect(body).toMatchObject({ type: "track", event: name, writeKey: "sites-key-example", anonymousId: "sid-example", userId: WALLET });
    const { story: _story, ...own } = body!.properties;
    expect(own).toEqual(properties);
    expect(validateEventAgainst(contract, name, body!.properties)).toEqual([]);
    expect(JSON.stringify(body!.properties)).not.toContain(WALLET);
  });

  it("should send the request before how the deletion ended", async () => {
    const report = events.reportDeleteAccountRequest(session);
    await report.failed(new Error(ACCOUNT_COPY.magicDeletion.failed));
    expect(sent().map((message) => message.event)).toEqual(["Delete Account Request", "Delete Account Failure"]);
  });

  it("should not send the text of an error the page did not word", async () => {
    await events.reportDeleteAccountRequest(session).failed(new Error(`Magic RPC failed for ${WALLET}`));
    await events.reportDeleteAccountRequest(session).failed("not an error");
    const failures = sent().filter((message) => message.event === "Delete Account Failure");
    expect(failures.map((message) => message.properties.error)).toEqual(["Unknown error", "Unknown error"]);
  });

  it("should keep the account on the deletion's outcome once the sign-out that follows it has started", async () => {
    const report = events.reportDeleteAccountRequest(session);
    await Promise.resolve();
    dropTrackedUser();
    await report.succeeded();
    expect(sent().find((message) => message.event === "Delete Account Success")).toMatchObject({ userId: WALLET });
  });

  it("should leave the account out while a sign-out is in progress", async () => {
    dropTrackedUser();
    await events.reportBuyManaOpened(session);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).not.toHaveProperty("userId");
  });

  it("should send nothing and not throw when there is no session or its lookup fails", async () => {
    await events.reportBuyManaOpened(async () => null);
    await events.reportDeleteAccountRequest(() => Promise.reject(new Error("offline"))).succeeded();
    expect(sent()).toEqual([]);
  });
});

describe("when the top bar's account menu is used on an Account page", () => {
  it("should send the menu's opening with a new id each time", async () => {
    await events.reportMenuOpened(session);
    await events.reportMenuOpened(session);
    const ids = sentEvents().map(([name, properties]) => (name === "Unified Dropdown Menu Display" ? properties.track_uuid : null));
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it.each([
    ["profile", "/profile"],
    ["my_assets", "/shop/my-items"],
    ["account", "/account"],
    ["marketplace_authorizations", "/shop/settings"],
  ] as const)("should send the %s link's click once, with the opening's id", async (option, url) => {
    await events.reportMenuOpened(session);
    const opening = sent()[0]!.properties.track_uuid;
    await events.reportMenuOptionClicked(option, url, session);
    expect(sentEvents().slice(1)).toEqual([["Unified Dropdown Menu Item Click", { type: option, url, track_uuid: opening }]]);
  });

  it("should send a click made before any opening without an opening's id", async () => {
    await events.reportMenuOptionClicked("profile", "/profile", session);
    expect(sentEvents()).toEqual([["Unified Dropdown Menu Item Click", { type: "profile", url: "/profile" }]]);
  });

  it.each([
    ["ethereum", "ETHEREUM"],
    ["polygon", "MATIC"],
  ] as const)("should send a click on the %s balance with its network", async (network, sentAs) => {
    await events.reportMenuBalanceClicked(network, session);
    expect(sentEvents()).toEqual([["Unified Dropdown Menu Balance Click", { network: sentAs }]]);
  });

  it("should send Sign in without an account", async () => {
    await events.reportMenuSignIn(async () => ({ sid: "sid-example" }));
    expect(sentEvents()).toEqual([["Unified Dropdown Menu Item Click", { type: "sign_in" }]]);
    expect(sent()[0]).not.toHaveProperty("userId");
  });

  it("should send the sign-out with the account, then sign out once", async () => {
    vi.useFakeTimers();
    const signOut = vi.fn();
    events.reportMenuSignOutThen(signOut, session);
    expect(signOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentEvents()).toEqual([
      ["Unified Dropdown Menu Item Click", { type: "sign_out" }],
      ["Unified Dropdown Menu Sign Out", {}],
    ]);
    expect(sent().every((message) => message.userId === WALLET)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signOut).toHaveBeenCalledOnce();
  });

  it("should sign out after a second when the session does not answer", async () => {
    vi.useFakeTimers();
    const signOut = vi.fn();
    events.reportMenuSignOutThen(signOut, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(999);
    expect(signOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signOut).toHaveBeenCalledOnce();
    expect(sent()).toEqual([]);
  });

  it("should send every menu event to the Sites source as the contract has it, with the wallet only as userId", async () => {
    vi.useFakeTimers();
    await events.reportMenuOpened(session);
    await events.reportMenuOptionClicked("profile", "/profile", session);
    await events.reportMenuOptionClicked("my_assets", "/shop/my-items", session);
    await events.reportMenuOptionClicked("account", "/account", session);
    await events.reportMenuOptionClicked("marketplace_authorizations", "/shop/settings", session);
    await events.reportMenuBalanceClicked("polygon", session);
    await events.reportMenuSignIn(session);
    events.reportMenuSignOutThen(() => {}, session);
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(sent().map((message) => message.event))).toEqual(new Set(["Unified Dropdown Menu Display", "Unified Dropdown Menu Item Click", "Unified Dropdown Menu Balance Click", "Unified Dropdown Menu Sign Out"]));
    for (const message of sent()) {
      expect(message).toMatchObject({ type: "track", writeKey: "sites-key-example", anonymousId: "sid-example", userId: WALLET });
      expect(validateEventAgainst(contract, message.event, message.properties)).toEqual([]);
      expect(JSON.stringify(message.properties)).not.toContain(WALLET);
    }
  });
});

describe("when the Account pages know the signed-in wallet", () => {
  it("should send Connect Wallet once per account, with what is known of the wallet and no address", async () => {
    await events.reportWalletConnected({ providerType: "magic" }, session);
    await events.reportWalletConnected({ providerType: "magic" }, session);
    await events.reportWalletConnected({ walletName: "Example Wallet", chainId: 137 }, async () => ({ sid: "sid-example", userId: OTHER }));
    await events.reportWalletConnected({}, async () => ({ sid: "sid-example", userId: `0x${"ef".repeat(20)}` }));
    expect(sentEvents()).toEqual([
      ["Connect Wallet", { providerType: "magic" }],
      ["Connect Wallet", { walletName: "Example Wallet", chainId: 137 }],
      ["Connect Wallet", {}],
    ]);
    for (const message of sent()) expect(validateEventAgainst(contract, message.event, message.properties)).toEqual([]);
    expect(sent()[0]).toMatchObject({ writeKey: "sites-key-example", userId: WALLET });
    expect(JSON.stringify(sent().map((message) => message.properties))).not.toMatch(/0x(ab|cd){20}/);
  });

  it("should send nothing while nobody is signed in", async () => {
    await events.reportWalletConnected({}, async () => ({ sid: "sid-example" }));
    expect(sent()).toEqual([]);
  });
});

describe("when the signed-in wallet is read from the browser", () => {
  const announce = (request: (args: { method: string }) => Promise<unknown>) => {
    wallet.browserWalletRdnsFor.mockReturnValue("wallet.example");
    wallet.browserWalletProvider.mockReturnValue({ request });
    wallet.detectWallets.mockReturnValue([{ rdns: "wallet.example", name: "Example Wallet" }]);
  };

  it("should name only Magic for a Magic sign-in", async () => {
    wallet.magicSigningKeyFor.mockReturnValue("key-example");
    expect(await events.connectedWallet(WALLET)).toEqual({ providerType: "magic" });
    expect(wallet.browserWalletProvider).not.toHaveBeenCalled();
  });

  it("should give the announced name and the network of a wallet that is on this account", async () => {
    announce(async ({ method }) => (method === "eth_accounts" ? [WALLET.toUpperCase().replace("0X", "0x")] : "0x89"));
    expect(await events.connectedWallet(WALLET)).toEqual({ walletName: "Example Wallet", chainId: 137 });
  });

  it("should leave the network out while the wallet is on another account", async () => {
    announce(async ({ method }) => (method === "eth_accounts" ? [OTHER] : "0x1"));
    expect(await events.connectedWallet(WALLET)).toEqual({ walletName: "Example Wallet" });
  });

  it("should leave the name out of a wallet that announced none", async () => {
    announce(async ({ method }) => (method === "eth_accounts" ? [WALLET] : "0x1"));
    wallet.browserWalletRdnsFor.mockReturnValue("injected");
    wallet.detectWallets.mockReturnValue([{ rdns: "injected", name: "Browser wallet" }]);
    expect(await events.connectedWallet(WALLET)).toEqual({ chainId: 1 });
  });

  it.each([
    ["no sign-in with a browser wallet was recorded", () => wallet.browserWalletRdnsFor.mockReturnValue(null)],
    ["the recorded wallet is not in this browser", () => wallet.browserWalletProvider.mockReturnValue(null)],
    ["the wallet answers its network with nothing usable", () => announce(async ({ method }) => (method === "eth_accounts" ? [WALLET] : "nope"))],
  ])("should give nothing when %s", async (_case, arrange) => {
    announce(async () => []);
    arrange();
    expect(await events.connectedWallet(WALLET)).toEqual({});
  });
});

describe("when MANA is bought by card on an Account page", () => {
  it("should send the order's start once", async () => {
    await events.reportManaPurchaseStarted(ORDER, session);
    await events.reportManaPurchaseStarted(ORDER, session);
    expect(sentEvents()).toEqual([["Purchase Started", { id: "o-1", network: "MATIC", status: "pending", gateway: "transak" }]]);
  });

  it.each([
    ["completed", "Purchase Complete", "complete"],
    ["failed", "Purchase Failed", "failed"],
    ["cancelled", "Purchase Cancelled", "cancelled"],
    ["refunded", "Purchase Refunded", "refunded"],
  ])("should send an order that %s as %s, once, as the contract has it", async (outcome, name, status) => {
    await events.reportManaPurchaseEnded(outcome, ENDED, session);
    await events.reportManaPurchaseEnded(outcome, ENDED, session);
    expect(sentEvents()).toEqual([[name, { ...PURCHASE, status }]]);
    expect(sent()[0]).toMatchObject({ writeKey: "sites-key-example", userId: WALLET });
    expect(validateEventAgainst(contract, name, sent()[0]!.properties)).toEqual([]);
    expect(JSON.stringify(sent()[0]!.properties)).not.toContain(WALLET);
  });

  it.each(["pending", "untracked", "unconfirmed", "none"])("should send nothing for an order that is %s, and still send its end later", async (outcome) => {
    await events.reportManaPurchaseEnded(outcome, ENDED, session);
    expect(sent()).toEqual([]);
    await events.reportManaPurchaseEnded("failed", { ...ENDED, amount: null, txHash: null }, session);
    expect(sentEvents()).toEqual([["Purchase Failed", { id: "o-1", amount: null, network: "MATIC", gateway: "transak", txHash: null, status: "failed" }]]);
  });
});

describe("when the same reports are made away from the Account pages", () => {
  it.each(["/shop/my-items", "/", "/accounts", "/events"])("should send nothing on %s, and sign out at once", async (path) => {
    stubBrowser(path);
    const signOut = vi.fn();
    await events.reportMenuOpened(session);
    await events.reportMenuOptionClicked("my_assets", "/shop/my-items", session);
    await events.reportMenuBalanceClicked("ethereum", session);
    await events.reportMenuSignIn(session);
    events.reportMenuSignOutThen(signOut, session);
    await events.reportWalletConnected({ providerType: "magic" }, session);
    await events.reportManaPurchaseStarted(ORDER, session);
    await events.reportManaPurchaseEnded("completed", ENDED, session);
    expect(signOut).toHaveBeenCalledOnce();
    expect(sent()).toEqual([]);
  });

  it("should still send a click whose link has already left the Account pages when the session answers", async () => {
    let answer!: (found: { sid: string; userId: string }) => void;
    const slow = () => new Promise<{ sid: string; userId: string }>((resolve) => (answer = resolve));
    const report = events.reportMenuOptionClicked("my_assets", "/shop/my-items", slow);
    stubBrowser("/shop/my-items");
    answer({ sid: "sid-example", userId: WALLET });
    await report;
    expect(sent().map((message) => message.event)).toEqual(["Unified Dropdown Menu Item Click"]);
  });

  it("should not count an end seen on a Shop page as already sent", async () => {
    stubBrowser("/shop/overview");
    await events.reportManaPurchaseEnded("completed", ENDED, session);
    stubBrowser("/account/wallets");
    await events.reportManaPurchaseEnded("completed", ENDED, session);
    expect(sent().map((message) => message.event)).toEqual(["Purchase Complete"]);
  });
});
