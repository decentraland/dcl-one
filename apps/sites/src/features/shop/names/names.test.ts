// @vitest-environment jsdom
import "../test-setup";
import { toFunctionSelector, type Abi, type AbiFunction } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { subscribeEndedCredits } from "@shop/credits/endedCredits";
import { spentCredits, subscribeSpentCredits } from "@shop/credits/spentCredits";

import { isIapMode, resetIapModeCache } from "@dcl/one-ui/apps/shop/iap";
import { reviewAttempt } from "@shop/model/review";
import { erc20Abi, rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { fakeWallet, pollCountedWait, stubClient } from "../land/testkit";
import { CHAIN } from "@shop/model/chain";
import { manaUsdRate, usdCents } from "@shop/model/money";
import { parseNameLabel } from "@shop/model/asset";
import { presentPayment } from "@shop/payment/present";
import { RATE, web2, web3, SIGNED_OUT, BOOK } from "@shop/payment/fixtures";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import {
  buildNameUseCreditsArgs,
  checkNameAvailability,
  controllerAbi,
  CreditsManagerMismatchError,
  creditsChainFor,
  creditsUndecided,
  fetchNameCreditRoute,
  idToSalt,
  NameCreditsClosedError,
  NameNotRegisteredError,
  NameRouteCostTooHighError,
  nameTokenIdOf,
  NameTakenError,
  pollAcrossNameStatus,
  registerNameWithEthereumMana,
  registerNameWithUsdCredits,
  walletUseCreditsSubmitter,
  registrarAbi,
  resetNameApprovalsForTests,
  routeCredit,
  sanitizeNameInput,
  sizeNameUsdCents,
  useCreditsAbi,
  validateName,
  InsufficientManaError,
  NAME_PRICE_WEI,
} from "./names";
import { interimNameOffer, NameAlreadyRegisteredError, serverNameOffer } from "./offer";
import { fetchBannedNames, fetchNameResales, type NameResaleQuery } from "@shop/names/api";
import type { ShopClient } from "@shop/api/shop";
import { listsTransport } from "./reads";
import { encodePurchaseOffer } from "@shop/model/wire";
import { nameRegistration } from "@shop/payment/fixtures";
import { resetSentForTests } from "@shop/market/lib/sent";
import { setRpcTransport } from "../market/lib/rpc";
import { APPROVAL_REVERTED } from "../market/lib/tx";

const MAINNET = LAND_NETWORKS[CHAIN.ETHEREUM]!;
const BUYER = "0x0000000000000000000000000000000000000b0b";

describe("the NAME browse query", () => {
  const browse = async (range: Partial<NameResaleQuery>) => {
    const queries: Record<string, unknown>[] = [];
    const client = {
      market: {
        nfts: async (query: Record<string, unknown>) => {
          queries.push(query);
          return { data: [], total: 0 };
        },
      },
    } as unknown as ShopClient;
    const q: NameResaleQuery = { search: "", sort: "cheapest", onlyOnSale: false, minPrice: "", maxPrice: "", page: 1, ...range };
    await fetchNameResales(q, { client });
    return queries[0]!;
  };

  it("sends the price range in MANA as typed, the unit /v1/nfts reads", async () => {
    expect(await browse({ minPrice: " 10 ", maxPrice: "12.5" })).toMatchObject({ category: "ens", minPrice: "10", maxPrice: "12.5", isOnSale: true });
    expect(await browse({ minPrice: "0.000000000000000001" })).toMatchObject({ minPrice: "0.000000000000000001" });
    const unbounded = await browse({ minPrice: "0", maxPrice: "abc" });
    expect(unbounded).not.toHaveProperty("minPrice");
    expect(unbounded).not.toHaveProperty("maxPrice");
    expect(unbounded).not.toHaveProperty("isOnSale");
  });
});

describe("NAME input", () => {
  it("validates 2-15 ASCII letters or digits, reporting the most specific problem", () => {
    expect(validateName("Nacho")).toEqual({ ok: true });
    expect(validateName("")).toEqual({ ok: false, reason: "empty" });
    expect(validateName("a")).toEqual({ ok: false, reason: "too-short" });
    expect(validateName("a".repeat(16))).toEqual({ ok: false, reason: "too-long" });
    expect(validateName("ná")).toEqual({ ok: false, reason: "invalid-chars" });
    expect(validateName("two words")).toEqual({ ok: false, reason: "has-spaces" });
  });

  it("sanitizes keystrokes to what can be registered", () => {
    expect(sanitizeNameInput("Na ch-o!😀1234567890123")).toBe("Nacho1234567890");
  });

  it("derives the registrar token id as keccak256(lower(label)) (tests/fixtures/shop/chain-reads.json)", () => {
    expect(BigInt(nameTokenIdOf("Nacho")).toString(16)).toBe("2d3e1ff5ca46ab8fa2142019c7bd004b3a220beed1ab6c87214975beec275ceb");
  });

  it("sizes a NAME at 100 MANA of USD, rounded up", () => {
    expect(sizeNameUsdCents(RATE)).toBe(5000);
    expect(sizeNameUsdCents(manaUsdRate(33_333_333n, 8)!)).toBe(3334);
  });
});

describe("availability and the credit route", () => {
  it("asks the configured network's registrar", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: [{ abi: registrarAbi, name: "available", answer: ([name]) => name !== "taken" }] });
    const reader = { chainId: 1, call: (to: string, data: `0x${string}`) => wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<`0x${string}`> };
    expect(await checkNameAvailability("free", { reader, chainId: 1 })).toBe("available");
    expect(await checkNameAvailability("taken", { reader, chainId: 1 })).toBe("taken");
  });

  it("fetches the signed route from /shop-api/v1/names/credit-route and names the two refusals", async () => {
    const route = { externalCall: { target: "0x1", selector: "0x12345678", data: "0x", expiresAt: 1, salt: "0x01" }, customExternalCallSignature: "0x", quoteId: "q", estimatedRouteDuration: 60, fromChainId: "137", toChainId: "1" };
    const ok = stubClient({ "GET /shop-api/v1/names/credit-route": { body: route } });
    expect(await fetchNameCreditRoute("Nacho", { client: ok })).toEqual(route);
    const q = new URL(ok.requests[0]!.url).searchParams;
    expect([q.get("name"), q.get("chainId"), q.get("provider")]).toEqual(["Nacho", "137", "across"]);
    expect(ok.requests[0]!.signed).toBe(true);
    const cost = stubClient({ "GET /shop-api/v1/names/credit-route": { status: 503, body: { error: "x", code: "ROUTE_COST_TOO_HIGH" } } });
    await expect(fetchNameCreditRoute("Nacho", { client: cost })).rejects.toBeInstanceOf(NameRouteCostTooHighError);
    const closed = stubClient({ "GET /shop-api/v1/names/credit-route": { status: 404, body: { error: "Name registration is not enabled", code: "NAMES_DISABLED" } } });
    await expect(fetchNameCreditRoute("Nacho", { client: closed })).rejects.toBeInstanceOf(NameCreditsClosedError);
  });

  it("builds the useCredits call: the credit pays, the route is the operation, 100 MANA credited", () => {
    const credit = { id: "0xab", amount: "102000000000000000000", availableAmount: "102000000000000000000", expiresAt: 1700000000, signature: "0xsig", contract: "0xcm" };
    const route = { externalCall: { target: "0xt", selector: "0x11223344", data: "0xdd", expiresAt: 5, salt: "0x02" }, customExternalCallSignature: "0xc5", quoteId: "q", estimatedRouteDuration: 1, fromChainId: "137", toChainId: "1" };
    const args = buildNameUseCreditsArgs(credit, route);
    expect(args).toMatchObject({ maxCreditedValue: "100000000000000000000", maxUncreditedValue: "0", creditsSignatures: ["0xsig"] });
    expect(args.credits[0]!.salt).toBe(idToSalt("0xab"));
    expect(buildNameUseCreditsArgs({ ...credit, availableAmount: "60000000000000000000" }, route).maxUncreditedValue).toBe("40000000000000000000");
    expect(useCreditsAbi[0].name).toBe("useCredits");
    expect(creditsChainFor(CHAIN.SEPOLIA)).toBe(CHAIN.AMOY);
  });
});

describe("Across fill", () => {
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body));
  it("keeps 'filled' with an unreported outcome apart from success", async () => {
    expect(await pollAcrossNameStatus("0xo", { fetchImpl: answer({ status: "filled", fillTx: "0xd" }), maxAttempts: 1 })).toEqual({ status: "filled", destinationTxHash: "0xd", actionsSucceeded: null });
    expect(await pollAcrossNameStatus("0xo", { fetchImpl: answer({ status: "refunded" }), maxAttempts: 1 })).toEqual({ status: "refunded", destinationTxHash: null, actionsSucceeded: false });
    expect(await pollAcrossNameStatus("0xo", { fetchImpl: answer({ status: "pending" }), maxAttempts: 2, intervalMs: 0 })).toMatchObject({ status: "pending" });
  });
});

const ROUTE = { externalCall: { target: "0x000000000000000000000000000000000000e0e0", selector: "0x11223344", data: "0xdd", expiresAt: 5, salt: "0x02" }, customExternalCallSignature: "0xc5", quoteId: "q", estimatedRouteDuration: 1, fromChainId: "137", toChainId: "1", provider: "across" as const };
const CREDIT = { id: `0x${"ab".repeat(32)}`, amount: "102000000000000000000", availableAmount: "102000000000000000000", expiresAt: 1700000000, signature: "0x5151", contract: requireContracts(CHAIN.POLYGON).creditsManager!.address as string };

const { signature: _withheld, ...UNSIGNED } = CREDIT;

/** As the node answers: the authorization's credit unsigned, and the route carrying it signed. */
function creditsServer(opts: { authorize?: { status?: number; body: unknown }; route?: unknown } = {}) {
  return stubClient({
    "GET /shop-api/v1/names/credit-route": { body: opts.route ?? { ...ROUTE, credit: CREDIT } },
    "POST /shop-api/v1/credit-authorizations": opts.authorize ?? { body: { credit: UNSIGNED, maxCreditedValue: "102000000000000000000", usdCents: 5000, oracleRate: "1" } },
    "POST /shop-api/v1/credit-authorizations/cancel": { body: { released: 1, retired: 0, spendableAtSeconds: null } },
    "POST /shop-api/v1/credit-authorizations/submitted": { body: { recorded: 1 } },
  });
}

describe("the NAME's credit, signed only with its route", () => {
  it("takes the signed credit from the route when it is the one authorized", () => {
    expect(routeCredit(UNSIGNED, { ...ROUTE, credit: CREDIT })).toEqual(CREDIT);
  });

  it.each([
    ["no credit", undefined],
    ["another credit", { ...CREDIT, id: `0x${"cd".repeat(32)}` }],
    ["another value", { ...CREDIT, amount: "1" }],
    ["another manager", { ...CREDIT, contract: "0x000000000000000000000000000000000000beef" }],
    ["no signature", UNSIGNED],
  ])("refuses a route with %s", (_, credit) => {
    expect(() => routeCredit(UNSIGNED, { ...ROUTE, credit } as never)).toThrow(/without its credit/);
  });

  it("sends nothing when the route comes without its credit", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    const client = creditsServer({ route: ROUTE });
    await expect(
      registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client, wait: pollCountedWait(20) }),
    ).rejects.toThrow();
    expect(wallet.sent).toEqual([]);
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(true);
  });
});

describe("CLAIM_NAME_WITH_CREDITS: register with credits", () => {
  const fill = (body: unknown) => ({ fetchImpl: async () => new Response(JSON.stringify(body)), maxAttempts: 1, intervalMs: 0 });

  it("preserves the mobile Shop origin across navigation when registering a NAME", async () => {
    const before = window.location.href;
    const client = creditsServer();
    try {
      resetIapModeCache();
      window.history.replaceState(null, "", "/shop?view=mobile-iap");
      expect(isIapMode()).toBe(true);
      window.history.replaceState(null, "", "/shop/names");
      await registerNameWithUsdCredits({
        review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000),
        provider: fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] }),
        client, acrossPoll: fill({ status: "filled", fillTx: "0xfill", actionsSucceeded: true }), wait: pollCountedWait(20),
      });
      const authorize = client.requests.find((r) => r.url.endsWith("/credit-authorizations"))!;
      expect(JSON.parse(authorize.body!)).toEqual({ usdPriceCents: 5000, name: "Nacho", source: "website", shopSurface: "mobile" });
    } finally {
      window.history.replaceState(null, "", before);
      resetIapModeCache();
    }
  });

  it("authorizes the quote for the NAME, submits useCredits to the credit's manager, reports it and follows the fill", async () => {
    // Whoever hears its Credits were spent changes nothing of how it ended.
    onTestFinished(subscribeSpentCredits(() => { throw new Error("listener"); }));
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    const client = creditsServer();
    const stages: string[] = [];
    const out = await registerNameWithUsdCredits({ review: reviewAttempt(),
      name: "Nacho",
      buyer: BUYER,
      creditsCents: usdCents(5000),
      quotedCents: usdCents(5000),
      provider: wallet,
      client,
      acrossPoll: fill({ status: "filled", fillTx: "0xfill", actionsSucceeded: true }),
      wait: pollCountedWait(20),
      onProgress: (s) => stages.push(s),
    });
    expect(out).toEqual({ status: "registered", originTxHash: wallet.sent[0] && expect.any(String), destinationTxHash: "0xfill" });
    expect(stages).toEqual(["preparing", "awaiting-confirmation", "confirming", "registering"]);
    const authorize = client.requests.find((r) => r.url.endsWith("/credit-authorizations"))!;
    expect(JSON.parse(authorize.body!)).toEqual({ usdPriceCents: 5000, name: "Nacho", source: "website" });
    const paths = client.requests.map((r) => new URL(r.url).pathname);
    expect(paths.indexOf("/shop-api/v1/credit-authorizations")).toBeLessThan(paths.indexOf("/shop-api/v1/names/credit-route"));
    const routeRequest = new URL(client.requests.find((r) => r.url.includes("/names/credit-route"))!.url);
    expect(routeRequest.searchParams.get("creditId")).toBe(CREDIT.id);
    expect(wallet.sent[0]).toMatchObject({ to: CREDIT.contract, fn: "useCredits" });
    await vi.waitFor(() => expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/submitted"))).toBe(true), { timeout: 10_000 });
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(false);
    expect(spentCredits(localStorage, BUYER)).toBe(JSON.stringify([CREDIT.id.toLowerCase()]));
  });

  it("releases the reservation when the wallet refuses before anything was sent", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    wallet.reject.add("eth_sendTransaction");
    const client = creditsServer();
    await expect(registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client })).rejects.toMatchObject({ code: 4001 });
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(true);
  });

  it.each([
    ["the wallet refused it", { code: 4001 }, true],
    ["the wallet disconnected, and may have sent it", { code: 4900 }, false],
  ])("says that its Credits come back only when that is known: %s", async (_, code, comesBack) => {
    const ended = vi.fn();
    onTestFinished(subscribeEndedCredits(ended));
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    const submit = () => Promise.reject(Object.assign(new Error("no"), code));
    const error: unknown = await registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client: creditsServer(), submit }).catch((e: unknown) => e);
    expect(error).toMatchObject(code);
    expect(creditsUndecided(error)).toBe(!comesBack);
    expect(ended.mock.calls).toEqual(comesBack ? [[[CREDIT.id]]] : []);
  });

  it.each([
    ["network", { chainId: CHAIN.ETHEREUM, account: BUYER }, "WrongNetworkError"],
    ["account", { chainId: CHAIN.POLYGON, account: `0x${"9".repeat(40)}` }, "AccountChangedError"],
  ])("says that its Credits come back when the wallet is on another %s, which is found before it is asked", async (_, at, name) => {
    const ended = vi.fn();
    onTestFinished(subscribeEndedCredits(ended));
    const wallet = fakeWallet({ ...at, writes: [useCreditsAbi] });
    await expect(registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client: creditsServer(), submit: walletUseCreditsSubmitter(wallet) })).rejects.toMatchObject({ name });
    expect(wallet.sent).toEqual([]);
    expect(ended.mock.calls).toEqual([[[CREDIT.id]]]);
  });

  it("keeps the reservation and reports unconfirmed when the origin transaction has no receipt yet", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi], autoMine: false });
    const client = creditsServer();
    const out = await registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client, wait: pollCountedWait(10) });
    expect(out.status).toBe("unconfirmed");
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(false);
  });

  it.each([
    ["is still crossing", { status: "pending" }],
    ["was filled with no word on its registration", { status: "filled" }],
  ])("keeps the reservation and reports pending once the origin transaction confirmed and the bridge %s", async (_, across) => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    const client = creditsServer();
    const spent = vi.fn();
    const off = subscribeSpentCredits(spent);
    const out = await registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client, acrossPoll: fill(across), wait: pollCountedWait(20) });
    expect(out.status).toBe("pending");
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(false);
    off();
    // Not decided yet: its Credits stay shown as on hold.
    expect(spent).not.toHaveBeenCalled();
  });

  it("never releases a consumed credit when the bridge refunded: NameNotRegisteredError", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, writes: [useCreditsAbi] });
    const client = creditsServer();
    await expect(
      registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client, acrossPoll: fill({ status: "refunded" }), wait: pollCountedWait(20) }),
    ).rejects.toBeInstanceOf(NameNotRegisteredError);
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(false);
  });

  it("stops before submitting when the credit route is closed, and releases the reservation", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON });
    const client = stubClient({
      "POST /shop-api/v1/credit-authorizations": { body: { credit: CREDIT, maxCreditedValue: "102000000000000000000", usdCents: 5000, oracleRate: "1" } },
      "GET /shop-api/v1/names/credit-route": { status: 404, body: { code: "NAMES_DISABLED", error: "Name registration is not enabled" } },
      "POST /shop-api/v1/credit-authorizations/cancel": { body: { released: 1, retired: 0, spendableAtSeconds: null } },
    });
    await expect(registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(5000), quotedCents: usdCents(5000), provider: wallet, client })).rejects.toBeInstanceOf(NameCreditsClosedError);
    expect(client.requests.map((r) => new URL(r.url).pathname)).toEqual(["/shop-api/v1/credit-authorizations", "/shop-api/v1/names/credit-route", "/shop-api/v1/credit-authorizations/cancel"]);
    expect(wallet.sent).toEqual([]);
  });

  it("on the mixed rail approves only the MANA gap and refuses a gap above what was agreed", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [useCreditsAbi] });
    const mixedCredit = { ...CREDIT, amount: "60000000000000000000", availableAmount: "60000000000000000000" };
    const { signature: _mixedWithheld, ...mixedUnsigned } = mixedCredit;
    const mixed = () => creditsServer({ authorize: { body: { credit: mixedUnsigned, maxCreditedValue: "60000000000000000000", usdCents: 3000, oracleRate: "1" } }, route: { ...ROUTE, credit: mixedCredit } });
    const client = mixed();
    await expect(
      registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(3000), quotedCents: usdCents(5000), maxManaWei: 39n * 10n ** 18n, provider: wallet, client }),
    ).rejects.toThrow("moved past what was agreed");
    expect(wallet.sent).toEqual([]);
    const ok = await registerNameWithUsdCredits({ review: reviewAttempt(),
      name: "Nacho",
      buyer: BUYER,
      creditsCents: usdCents(3000),
      quotedCents: usdCents(5000),
      maxManaWei: 40n * 10n ** 18n,
      provider: wallet,
      client: mixed(),
      acrossPoll: fill({ status: "filled", actionsSucceeded: true }),
      wait: pollCountedWait(20),
    });
    expect(ok.status).toBe("registered");
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve", "useCredits"]);
    expect(wallet.sent[0]!.args).toEqual([CREDIT.contract, 40n * 10n ** 18n]);

    // Its approval still confirming is no pending purchase: the credit was never used, so its reservation goes.
    const slow = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [useCreditsAbi], autoMine: false });
    const waiting = mixed();
    await expect(
      registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(3000), quotedCents: usdCents(5000), maxManaWei: 40n * 10n ** 18n, provider: slow, client: waiting, wait: pollCountedWait(5) }),
    ).rejects.toMatchObject({ name: "TxPendingError" });
    expect(slow.sent.map((t) => t.fn)).toEqual(["approve"]);
    expect(waiting.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(true);
  });

  it.each([
    ["credits alone", 5000, "102000000000000000000"],
    ["credits and MANA", 3000, "60000000000000000000"],
  ])("asks nothing of the wallet for a credit of another manager than the Shop's, paying with %s", async (_, cents, amount) => {
    const wallet = fakeWallet({ account: BUYER, chainId: CHAIN.POLYGON, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [useCreditsAbi] });
    const other = { ...CREDIT, amount, availableAmount: amount, contract: "0x000000000000000000000000000000000000c0de" };
    const { signature: _otherWithheld, ...otherUnsigned } = other;
    const client = creditsServer({ authorize: { body: { credit: otherUnsigned, maxCreditedValue: amount, usdCents: cents, oracleRate: "1" } }, route: { ...ROUTE, credit: other } });
    await expect(
      registerNameWithUsdCredits({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, creditsCents: usdCents(cents), quotedCents: usdCents(5000), maxManaWei: 40n * 10n ** 18n, provider: wallet, client, wait: pollCountedWait(20) }),
    ).rejects.toBeInstanceOf(CreditsManagerMismatchError);
    expect(wallet.sent).toEqual([]);
    expect(client.requests.some((r) => r.url.endsWith("/credit-authorizations/cancel"))).toBe(true);
  });
});

describe("CLAIM_NAME: register with MANA on Ethereum", () => {
  let restoreRpc: () => void;
  beforeEach(() => {
    resetNameApprovalsForTests();
    resetSentForTests();
    // The Shop's node answers nothing unless a test makes it the wallet's.
    restoreRpc = setRpcTransport(async () => Promise.reject(new Error("the node is down")));
  });
  afterEach(() => restoreRpc());

  const controllerReads = (over: { price?: bigint; token?: string; available?: boolean; balance?: bigint; allowance?: bigint; owner?: string } = {}) => [
    { abi: controllerAbi, name: "PRICE", answer: () => over.price ?? NAME_PRICE_WEI },
    { abi: controllerAbi, name: "acceptedToken", answer: () => over.token ?? MAINNET.mana },
    { abi: controllerAbi, name: "registrar", answer: () => MAINNET.nameRegistrar },
    { abi: registrarAbi, name: "available", answer: () => over.available ?? true },
    { abi: registrarAbi, name: "ownerOf", answer: () => over.owner ?? BUYER },
    { abi: erc20Abi, name: "balanceOf", answer: () => over.balance ?? 500n * 10n ** 18n },
    { abi: erc20Abi, name: "allowance", answer: () => over.allowance ?? 0n },
  ];

  it("approves 100 MANA to the controller, registers to the buyer and verifies ownership", async () => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads(), writes: [controllerAbi] });
    const out = await registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(20) });
    expect(out).toMatchObject({ status: "registered", tokenId: nameTokenIdOf("Nacho") });
    expect(wallet.sent.map((t) => [t.to, t.fn])).toEqual([
      [MAINNET.mana, "approve"],
      [MAINNET.nameController, "register"],
    ]);
    expect(wallet.sent[0]!.args).toEqual([MAINNET.nameController, NAME_PRICE_WEI]);
    expect(wallet.sent[1]!.args).toEqual(["Nacho", BUYER]);
  });

  it("refuses a wallet session that cannot pay Ethereum gas, a taken NAME, a short balance and a changed controller", async () => {
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads() });
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web2", chainId: 1 })).rejects.toThrow("cannot pay its own gas");
    sessionStorage.clear();
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ available: false }) }), sessionKind: "web3", chainId: 1 })).rejects.toBeInstanceOf(NameTakenError);
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ balance: 99n }) }), sessionKind: "web3", chainId: 1 })).rejects.toBeInstanceOf(InsufficientManaError);
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ price: 1n }) }), sessionKind: "web3", chainId: 1 })).rejects.toThrow("configuration has changed");
  });

  it("keeps the approved grant but sends no registration after the buyer closes the review", async () => {
    sessionStorage.clear();
    const review = reviewAttempt();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads(), writes: [controllerAbi] });
    await expect(registerNameWithEthereumMana({
      name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, review,
      wait: pollCountedWait(20),
      onProgress: (stage) => { if (stage === "approving") review.revoke(); },
    })).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(wallet.sent.map((tx) => tx.fn)).toEqual(["approve"]);
  });

  it("clears an allowance that is set but short before approving, as Ethereum's MANA asks", async () => {
    sessionStorage.clear();
    const stages: string[] = [];
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ allowance: NAME_PRICE_WEI - 1n }), writes: [controllerAbi] });
    await registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(20), onProgress: (stage) => stages.push(stage) });
    expect(wallet.sent.map((t) => [t.to, t.fn, ...t.args])).toEqual([
      [MAINNET.mana, "approve", MAINNET.nameController, 0n],
      [MAINNET.mana, "approve", MAINNET.nameController, NAME_PRICE_WEI],
      [MAINNET.nameController, "register", "Nacho", BUYER],
    ]);
    expect(stages).toEqual(["preparing", "clearing", "awaiting-confirmation", "approving", "awaiting-confirmation", "confirming"]);
  });

  it("asks for no approval when the allowance covers the price, whatever it is", async () => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ allowance: NAME_PRICE_WEI + 1n }), writes: [controllerAbi] });
    await registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(20) });
    expect(wallet.sent.map((t) => t.fn)).toEqual(["register"]);
  });

  it("approves nothing until the clearing confirms, nor once the buyer closed the review meanwhile", async () => {
    sessionStorage.clear();
    const short = () => ({ account: BUYER, chainId: 1, reads: controllerReads({ allowance: 1n }), writes: [controllerAbi] });
    const buy = (wallet: ReturnType<typeof fakeWallet>, review = reviewAttempt()) =>
      registerNameWithEthereumMana({ review, name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) });
    const unmined = fakeWallet({ ...short(), autoMine: false });
    await expect(buy(unmined)).rejects.toMatchObject({ name: "TxPendingError" });
    expect(unmined.sent.map((t) => t.args[1])).toEqual([0n]);

    // Another page: this one doesn't know of that clearing.
    resetNameApprovalsForTests();
    const review = reviewAttempt();
    const closed = fakeWallet(short());
    const ask = closed.request.bind(closed);
    // Closed as the clearing confirms.
    closed.request = async (req) => {
      const answer = await ask(req);
      if (req.method === "eth_getTransactionReceipt" && answer) review.revoke();
      return answer;
    };
    await expect(buy(closed, review)).rejects.toMatchObject({ name: "AllowanceClearedError", cause: { name: "ReviewEndedError" } });
    expect(closed.sent.map((t) => t.args[1])).toEqual([0n]);
  });

  describe("while an earlier approval or clearing hasn't ended", () => {
    const register = (wallet: ReturnType<typeof fakeWallet>, name = "Nacho") =>
      registerNameWithEthereumMana({ review: reviewAttempt(), name, buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) });
    /** A wallet whose transactions stay without a receipt until `mine`, with an allowance the test moves. */
    const slow = (allowance: bigint) => {
      const chain = { allowance };
      const reads = controllerReads().map((r) => (r.name === "allowance" ? { ...r, answer: () => chain.allowance } : r));
      const wallet = fakeWallet({ account: BUYER, chainId: 1, reads, writes: [controllerAbi], autoMine: false });
      const mine = (status: 0 | 1 = 1) => {
        for (const hash of wallet.receipts.keys()) wallet.receipts.set(hash, status);
      };
      return { wallet, chain, mine };
    };
    beforeEach(() => sessionStorage.clear());

    it.each([
      ["approval", 0n, "approve"],
      ["clearing", 1n, "clear"],
    ] as const)("asks the wallet for nothing again, also for another NAME, and answers with the %s's hash", async (_, allowance, step) => {
      const { wallet } = slow(allowance);
      const first = await register(wallet).catch((e: unknown) => e);
      expect(first).toMatchObject({ name: "TxPendingError", step, txHash: [...wallet.receipts.keys()][0] });
      await expect(register(wallet, "Other")).rejects.toMatchObject({ name: "TxPendingError", step, txHash: (first as { txHash: string }).txHash });
      expect(wallet.sent).toHaveLength(1);
    });

    it("asks for a new one once it has a receipt, also a bad one", async () => {
      const { wallet, mine } = slow(0n);
      await register(wallet).catch(() => {});
      mine(0);
      await register(wallet).catch(() => {});
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve", "approve"]);
    });

    it("goes on by what is allowed when the wallet sent it again under another hash", async () => {
      const { wallet, chain } = slow(1n);
      await register(wallet).catch(() => {});
      // The clearing landed under a hash this page never saw, and then the approval did.
      chain.allowance = 0n;
      await expect(register(wallet)).rejects.toMatchObject({ step: "approve" });
      chain.allowance = NAME_PRICE_WEI;
      expect(await register(wallet)).toMatchObject({ status: "unconfirmed" });
      expect(wallet.sent.map((t) => [t.fn, t.args[1]])).toEqual([["approve", 0n], ["approve", NAME_PRICE_WEI], ["register", BUYER]]);
      // Spent by that one: the next NAME's approval isn't held back by the one that landed.
      chain.allowance = 0n;
      await expect(register(wallet, "Other")).rejects.toMatchObject({ step: "approve" });
      expect(wallet.sent).toHaveLength(4);
    });
  });

  describe("once the wallet replaced a transaction at its nonce", () => {
    /**
     * A wallet over a chain of its own: each transaction takes the next nonce and waits for `mine`, which runs the oldest
     * one, or for `cancel`, which runs an empty one in its place, so the node forgets it. `sender`: who sends them, when
     * it isn't the buyer.
     */
    const chain = (allowance: bigint, sender = BUYER) => {
      const state = { allowance, owner: null as string | null, mined: 0n };
      const reads = controllerReads().map((r) =>
        r.name === "allowance" ? { ...r, answer: () => state.allowance } : r.name === "available" ? { ...r, answer: () => state.owner === null } : r.name === "ownerOf" ? { ...r, answer: () => state.owner ?? OTHER_BUYER } : r,
      );
      const wallet = fakeWallet({ account: BUYER, chainId: 1, reads, writes: [controllerAbi], autoMine: false });
      const nonces = new Map<string, bigint>();
      const gone = new Set<string>();
      const ask = wallet.request.bind(wallet);
      wallet.request = async (req) => {
        const [first] = (req.params ?? []) as string[];
        if (req.method === "eth_getTransactionByHash") return nonces.has(first!) && !gone.has(first!) ? { hash: first, from: sender, nonce: `0x${nonces.get(first!)!.toString(16)}` } : null;
        if (req.method === "eth_blockNumber") return "0x10";
        // The buyer's own count, when another account sends for it, is far past the sender's.
        if (req.method === "eth_getTransactionCount") return first === sender ? `0x${state.mined.toString(16)}` : "0x64";
        const answer = await ask(req);
        if (req.method === "eth_sendTransaction") nonces.set(answer as string, BigInt(nonces.size));
        return answer;
      };
      restoreRpc();
      restoreRpc = setRpcTransport(async (_chain, method, params) => wallet.request({ method, params }));
      const last = () => [...nonces.keys()].at(-1)!;
      return {
        wallet,
        state,
        cancel: () => {
          state.mined += 1n;
          gone.add(last());
        },
        mine: () => {
          state.mined += 1n;
          wallet.receipts.set(last(), 1);
        },
      };
    };
    const OTHER_BUYER = "0x0000000000000000000000000000000000000c0c";
    const register = (wallet: ReturnType<typeof fakeWallet>) =>
      registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) });
    const stored = () => sessionStorage.getItem(`dcl-shop-name-register:v1:${BUYER}:nacho`);
    beforeEach(() => sessionStorage.clear());

    it.each([["approval", 0n, "approve"], ["clearing", 1n, "clear"]] as const)("asks for a new %s after one it cancelled", async (_, allowance, step) => {
      const { wallet, cancel } = chain(allowance);
      await expect(register(wallet)).rejects.toMatchObject({ step });
      cancel();
      await expect(register(wallet)).rejects.toMatchObject({ step });
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve", "approve"]);
      expect(wallet.sent[1]!.args).toEqual(wallet.sent[0]!.args);
    });

    it("asks for no new approval when the wallet was on another chain only for its nonce count", async () => {
      const { wallet, state } = chain(0n);
      const first = await register(wallet).catch((e: unknown) => e);
      expect(first).toMatchObject({ step: "approve" });
      const ask = wallet.request.bind(wallet);
      let away = 0;
      wallet.request = async (req) => {
        if (req.method !== "eth_getTransactionCount") return ask(req);
        away += 1;
        wallet.emit("chainChanged", "0x89");
        state.mined = 1n;
        const count = await ask(req);
        state.mined = 0n;
        wallet.emit("chainChanged", "0x1");
        return count;
      };
      await expect(register(wallet)).rejects.toMatchObject({ step: "approve", txHash: (first as { txHash: string }).txHash });
      expect(away).toBe(1);
      expect(wallet.sent).toHaveLength(1);
    });

    it("sends a new registration after one it cancelled, also once the page was reloaded", async () => {
      const { wallet, cancel } = chain(NAME_PRICE_WEI);
      expect(await register(wallet)).toMatchObject({ status: "unconfirmed" });
      expect(stored()).toMatch(/^0x[0-9a-f]{64}:0$/);
      cancel();
      // A reload: only what the tab stores is left, and the node forgot the cancelled one.
      resetSentForTests();
      expect(await register(wallet)).toMatchObject({ status: "unconfirmed" });
      expect(wallet.sent.map((t) => t.fn)).toEqual(["register", "register"]);
      expect(stored()).toMatch(/:1$/);
    });

    it("keeps the nonce with the registration also when the node only tells it while it waits", async () => {
      const { wallet } = chain(NAME_PRICE_WEI);
      const ask = wallet.request.bind(wallet);
      let asked = 0;
      wallet.request = async (req) => (req.method === "eth_getTransactionByHash" && ++asked <= 2 ? null : ask(req));
      await register(wallet);
      expect(stored()).toMatch(/^0x[0-9a-f]{64}:0$/);
    });

    it("keeps no nonce of a registration its bundler sent, and follows it after a reload", async () => {
      const { wallet } = chain(NAME_PRICE_WEI, OTHER_BUYER);
      const first = await register(wallet);
      expect(stored()).toBe(first.originTxHash);
      resetSentForTests();
      expect(await register(wallet)).toEqual({ status: "unconfirmed", originTxHash: first.originTxHash });
      expect(wallet.sent).toHaveLength(1);
    });

    it("takes the NAME as bought when the wallet sent the registration again under another hash", async () => {
      const { wallet, state, cancel } = chain(NAME_PRICE_WEI);
      const first = await register(wallet);
      cancel();
      state.owner = BUYER;
      expect(await register(wallet)).toEqual({ status: "registered", originTxHash: first.originTxHash, tokenId: nameTokenIdOf("Nacho") });
      expect(wallet.sent).toHaveLength(1);
      expect(stored()).toBeNull();
    });

    it("follows a registration kept with no nonce, and one whose result can't be read", async () => {
      const { wallet, cancel } = chain(NAME_PRICE_WEI);
      const first = await register(wallet);
      sessionStorage.setItem(`dcl-shop-name-register:v1:${BUYER}:nacho`, first.originTxHash);
      cancel();
      resetSentForTests();
      expect(await register(wallet)).toEqual({ status: "unconfirmed", originTxHash: first.originTxHash });
      sessionStorage.setItem(`dcl-shop-name-register:v1:${BUYER}:nacho`, `${first.originTxHash}:0`);
      restoreRpc();
      restoreRpc = setRpcTransport(async () => Promise.reject(new Error("the node is down")));
      expect(await register(wallet)).toEqual({ status: "unconfirmed", originTxHash: first.originTxHash });
      expect(wallet.sent).toHaveLength(1);
    });

    it.each(["PRICE", "balanceOf", "allowance"])("asks for no second approval when the first confirms as the next try reads %s", async (read) => {
      const { wallet, state, mine } = chain(0n);
      await expect(register(wallet)).rejects.toMatchObject({ step: "approve" });
      const ask = wallet.request.bind(wallet);
      const selector = toFunctionSelector(([...controllerAbi, ...erc20Abi] as Abi).find((f) => f.type === "function" && f.name === read) as AbiFunction);
      let confirmed = false;
      wallet.request = async (req) => {
        const answer = await ask(req);
        // Right after this read is answered, with what it said before.
        if (!confirmed && req.method === "eth_call" && (req.params as { data: string }[])[0]!.data.startsWith(selector)) {
          confirmed = true;
          mine();
          state.allowance = NAME_PRICE_WEI;
        }
        return answer;
      };
      await register(wallet).catch(() => {});
      expect(confirmed).toBe(true);
      expect(wallet.sent.filter((t) => t.fn === "approve")).toHaveLength(1);
    });
  });

  it("says that nothing was bought when the approval reverts", async () => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads(), writes: [controllerAbi] });
    const ask = wallet.request.bind(wallet);
    wallet.request = async (req) => (req.method === "eth_getTransactionReceipt" ? { status: "0x0" } : ask(req));
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) })).rejects.toThrow(APPROVAL_REVERTED);
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
  });

  it.each([
    ["the approval after a clearing: the earlier allowance is gone", 1n, 1, { name: "AllowanceClearedError", cause: { code: 4001 } }],
    ["the clearing itself: the wallet's own refusal", 1n, 0, { code: 4001 }],
    ["the approval with nothing to clear: the wallet's own refusal", 0n, 0, { code: 4001 }],
  ])("says what is left once the wallet declines %s", async (_, allowance, confirmed, error) => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ allowance }), writes: [controllerAbi] });
    const ask = wallet.request.bind(wallet);
    wallet.request = async (req) => {
      if (req.method === "eth_sendTransaction" && wallet.sent.length === confirmed) wallet.reject.add("eth_sendTransaction");
      return ask(req);
    };
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) })).rejects.toMatchObject(error);
  });

  it("says as the wallet did a registration declined after a clearing and its approval", async () => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ allowance: 1n }), writes: [controllerAbi] });
    const ask = wallet.request.bind(wallet);
    wallet.request = async (req) => {
      if (req.method === "eth_sendTransaction" && wallet.sent.length === 2) wallet.reject.add("eth_sendTransaction");
      return ask(req);
    };
    await expect(registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) })).rejects.toMatchObject({ code: 4001 });
    expect(wallet.sent.map((t) => t.args[1])).toEqual([0n, NAME_PRICE_WEI]);
  });

  it("follows the same registration on a retry instead of paying twice", async () => {
    sessionStorage.clear();
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: controllerReads({ allowance: NAME_PRICE_WEI }), writes: [controllerAbi], autoMine: false });
    const first = await registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) });
    const hash = [...wallet.receipts.keys()][0]!;
    expect(first).toEqual({ status: "unconfirmed", originTxHash: hash });
    wallet.receipts.set(hash, 1);
    const out = await registerNameWithEthereumMana({ review: reviewAttempt(), name: "Nacho", buyer: BUYER, provider: wallet, sessionKind: "web3", chainId: 1, wait: pollCountedWait(5) });
    expect(out.originTxHash).toBe(hash);
    expect(wallet.sent.filter((t) => t.fn === "register")).toHaveLength(1);
  });
});

describe("the NAME registration offer", () => {
  const label = parseNameLabel("Nacho")!;
  const available = (free: boolean) => {
    const wallet = fakeWallet({ account: BUYER, chainId: 1, reads: [{ abi: registrarAbi, name: "available", answer: () => free }] });
    return { chainId: 1, call: (to: string, data: `0x${string}`) => wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<`0x${string}`> };
  };
  const quoting = (credits: string | null) => stubClient({ "POST /shop-api/v1/credit-quotes": { body: { items: [], amounts: [credits] } } });

  it("presents credits first and default, MANA (the registrar, on Ethereum) second for a web3 wallet", async () => {
    const offer = await interimNameOffer({ client: quoting("500"), reader: available(true), chainId: 1 })(label, web3(), new AbortController().signal);
    const view = presentPayment(offer, web3(), { report: () => {} });
    expect(view.inconsistencies).toEqual([]);
    expect(view.primary).toBe("credits");
    expect(view.options.map((o) => o.method)).toEqual(["credits", "mana"]);
    expect(view.options[0]!.quote).toEqual({ method: "credits", quoted: 5000 });
    expect(view.options[1]!.quote).toEqual({ method: "mana", amount: NAME_PRICE_WEI });
    expect(offer.settlement.find((s) => s.method === "mana")?.key).toMatchObject({ chainId: 1, contract: MAINNET.nameController });
  });

  it("offers a web2 or signed-out buyer credits only, and never MANA", async () => {
    for (const session of [web2(), SIGNED_OUT]) {
      const offer = await interimNameOffer({ client: quoting("500"), reader: available(true), chainId: 1 })(label, session, new AbortController().signal);
      expect(presentPayment(offer, session, { report: () => {} }).options.map((o) => o.method)).toEqual(["credits"]);
    }
  });

  it("keeps credits as the main action with an explanation when the credits price is unavailable", async () => {
    const offer = await interimNameOffer({ client: quoting(null), reader: available(true), chainId: 1 })(label, web3(), new AbortController().signal);
    const view = presentPayment(offer, web3(), { report: () => {} });
    expect(view.inconsistencies).toEqual([]);
    expect(view.primary).toBe("credits");
    expect(view.options[0]!.state).toEqual({ kind: "unavailable", missing: "manaUsdRate" });
    expect(view.options[1]!.state.kind).toBe("ready");
  });

  it("refuses to present a registration for a NAME that exists", async () => {
    await expect(interimNameOffer({ client: quoting("500"), reader: available(false), chainId: 1 })(label, web3(), new AbortController().signal)).rejects.toBeInstanceOf(NameAlreadyRegisteredError);
  });

  it("decodes the server's offer when the quote route answers", async () => {
    const wire = encodePurchaseOffer(nameRegistration(web3(BOOK.buyer)));
    const offer = await serverNameOffer(async () => wire)(label, web3(), new AbortController().signal);
    expect(offer.sale).toBe("primaryNameRegistration");
  });
});

describe("the offer seam", () => {
  it("asks the host's offer source for the registrar token and the label, and reads null as registered", async () => {
    const { seamNameOffer } = await import("./offer");
    const { missingOfferRoute } = await import("@shop/checkout/offer-source");
    expect(seamNameOffer(missingOfferRoute)).toBeNull();
    const label = parseNameLabel("Nacho")!;
    const asked: unknown[] = [];
    const source = seamNameOffer(async (queries) => {
      asked.push(...queries);
      return { [queries[0]!.key]: nameRegistration(web3()) };
    }, 1)!;
    const offer = await source(label, web3(), new AbortController().signal);
    expect(offer.sale).toBe("primaryNameRegistration");
    expect(asked[0]).toMatchObject({ nullOnlyFor: "nameTaken", listing: { name: "Nacho" }, asset: { chainId: 1, contract: MAINNET.nameRegistrar, token: { kind: "token", tokenId: nameTokenIdOf("Nacho") } } });
    const taken = seamNameOffer(async (queries) => ({ [queries[0]!.key]: null }), 1)!;
    await expect(taken(label, web3(), new AbortController().signal)).rejects.toBeInstanceOf(NameAlreadyRegisteredError);
  });
});

describe("an error answer from a read", () => {
  // A body whose release is seen: an unread one would hold its connection.
  const errorAnswer = (status: number) => {
    const released = { value: false };
    const body = new ReadableStream({ cancel: () => void (released.value = true) });
    return { released, answer: async () => new Response(body, { status }) };
  };

  it("releases the bridge's body and reads it as still pending", async () => {
    const { released, answer } = errorAnswer(503);
    expect(await pollAcrossNameStatus("0xo", { fetchImpl: answer, maxAttempts: 1 })).toMatchObject({ status: "pending" });
    expect(released.value).toBe(true);
  });

  it("releases the banned-names list's body before failing", async () => {
    const { released, answer } = errorAnswer(503);
    await expect(fetchBannedNames({ base: "https://peer.example", transport: listsTransport(answer) })).rejects.toThrow("503");
    expect(released.value).toBe(true);
  });

  it("keeps the status as the error when the body's stream already failed", async () => {
    // An errored stream refuses its release: that refusal mustn't replace the answer's status.
    const broken = async () => new Response(new ReadableStream({ start: (c) => c.error(new Error("stream broke")) }), { status: 503 });
    await expect(fetchBannedNames({ base: "https://peer.example", transport: listsTransport(broken) })).rejects.toThrow("503");
    const reader = rpcReader(CHAIN.SEPOLIA, { base: "https://peer.example", fetchImpl: broken });
    await expect(reader.call("0x0000000000000000000000000000000000000001", "0x")).rejects.toThrow("503");
  });

  it("releases the chain reader's body before failing", async () => {
    const { released, answer } = errorAnswer(502);
    const reader = rpcReader(CHAIN.SEPOLIA, { base: "https://peer.example", fetchImpl: answer });
    await expect(reader.call("0x0000000000000000000000000000000000000001", "0x")).rejects.toThrow("502");
    expect(released.value).toBe(true);
  });
});

describe("when the relay is too busy for a read", () => {
  const ADDRESS = "0x0000000000000000000000000000000000000001";
  let answers: Response[];
  let released: number;
  let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
  let read: (signal?: AbortSignal) => Promise<string>;

  const busy = (retryAfter?: string) =>
    new Response(new ReadableStream({ cancel: () => void released++ }), { status: 429, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } });
  const served = () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x2a" });

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    released = 0;
    answers = [];
    fetchImpl = vi.fn<typeof fetch>(async () => answers.shift()!);
    const reader = rpcReader(CHAIN.SEPOLIA, { base: "https://peer.example", fetchImpl });
    read = (signal) => reader.call(ADDRESS, "0x", signal);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("and a later try is served", () => {
    beforeEach(() => {
      answers = [busy(), busy(), served()];
    });

    it("should wait longer before each try, release each refused body and answer the read", async () => {
      const answer = read();
      await vi.advanceTimersByTimeAsync(499);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(answer).resolves.toBe("0x2a");
      expect(released).toBe(2);
    });
  });

  describe.each([
    ["seconds", "1", 1_000],
    ["a date", "Thu, 01 Jan 2026 00:00:01 GMT", 1_000],
    ["more than a page waits", "3600", 2_000],
    ["no wait", "0", 500],
    ["nothing readable", "soon", 500],
  ])("and its Retry-After names %s", (_, retryAfter, wait) => {
    beforeEach(() => {
      answers = [busy(retryAfter), served()];
    });

    it(`should try again after ${wait} ms`, async () => {
      const answer = read();
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(answer).resolves.toBe("0x2a");
    });
  });

  describe("and it never stops", () => {
    beforeEach(() => {
      answers = Array.from({ length: 9 }, () => busy());
    });

    it("should fail with the status after three more tries", async () => {
      const failed = expect(read()).rejects.toThrow("The chain reader answered 429");
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    });
  });

  describe("and the read is aborted during the wait", () => {
    let controller: AbortController;

    beforeEach(() => {
      controller = new AbortController();
      answers = [busy(), served()];
    });

    it("should reject at once with the abort's reason and send nothing more", async () => {
      const failed = expect(read(controller.signal)).rejects.toThrow("page closed");
      await vi.advanceTimersByTimeAsync(100);
      controller.abort(new Error("page closed"));
      await failed;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  describe.each([
    ["503 with a wait, full as a whole", () => new Response(null, { status: 503, headers: { "Retry-After": "1" } }), 1_000],
    ["JSON-RPC's limit exceeded, for the node behind it", () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "The relay is busy; retry in a moment" } }), 500],
  ])("and it answers %s", (_, full, wait) => {
    beforeEach(() => {
      answers = [full(), served()];
    });

    it(`should try again after ${wait} ms`, async () => {
      const answer = read();
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(answer).resolves.toBe("0x2a");
    });
  });

  describe("and the node behind it stays full", () => {
    beforeEach(() => {
      answers = Array.from({ length: 9 }, () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "The relay is busy; retry in a moment" } }));
    });

    it("should fail with its message after three more tries", async () => {
      const failed = expect(read()).rejects.toThrow("The relay is busy");
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    });
  });

  describe("and an error about the call answers the next try", () => {
    beforeEach(() => {
      answers = [busy(), Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }), served()];
    });

    it("should fail with that error", async () => {
      const failed = expect(read()).rejects.toThrow("execution reverted");
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });

  describe("and another error answers the next try", () => {
    beforeEach(() => {
      answers = [busy(), new Response(null, { status: 503 }), served()];
    });

    it("should fail with that status", async () => {
      const failed = expect(read()).rejects.toThrow("503");
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });
});
