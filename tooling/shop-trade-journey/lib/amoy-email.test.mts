import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amoyCase, claimAmoy, limits } from "./amoy-limits.mts";
import { CASES } from "./cases.mts";

test("only one explicitly named Amoy email case can claim a paid attempt", () => {
  assert.equal(Object.keys(limits).length, 15);
  for (const id of Object.keys(limits)) {
    assert.ok(CASES.find(s => s.id === id && s.email && !s.on));
    assert.equal(amoyCase([id], {}, true), id);
    assert.equal(amoyCase([id], {}, false), undefined);
    assert.throws(() => amoyCase([id, id], {}, true));
    assert.throws(() => amoyCase([id], { tier: "full" }, true));
  }
  assert.equal(amoyCase(["all"], {}, true), undefined);
  const dir = mkdtempSync(join(tmpdir(), "amoy-"));
  try {
    const start = (id: string, login = "test+amoy@example.invalid") => claimAmoy(id, login, dir);
    assert.throws(() => start("UC-01i", "test+buyer@example.invalid"));
    assert.throws(() => start("UC-31c"));
    start("UC-01i").settled();
    assert.throws(() => start("UC-01i"));
    start("UC-07h");
    assert.throws(() => start("UC-11g"), /locked/);
  } finally { rmSync(dir, { recursive: true }); }
});

import { TYPES } from "./staged.mts";
import { decodeFunctionData, hashTypedData, encodeAbiParameters, encodeEventTopics, erc20Abi, erc721Abi, encodeFunctionData, keccak256, maxUint256, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { setupTrade, shownByShop } from "./amoy-book.mts";
import { amoyGuard, relayReply, reservation, routes } from "./amoy-guard.mts";
import { contracts, draft, envelope, exactCall, judge, one, relayData, storeCall } from "./amoy-intent.mts";
import { monitor, validate, type Pins } from "./amoy-chain.mts";
import { amoyPlan } from "./amoy-run.mts";
import { actionPath } from "./amoy-routes.mts";
import { CALLS } from "./asked.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { STORE } from "./stops.mts";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainClient } from "./funding.mts";

const origin = "https://shop.invalid";
const account = toHex(10, { size: 20 });
const other = toHex(11, { size: 20 });
const hash = toHex(12, { size: 32 });
const signature = ("0x" + "23".repeat(64) + "1b") as Hex;
const code = keccak256("0x12");
function pins(id = "UC-01i"): Pins {
  return {
    id, account, other, origin, token: "1", collection: toHex(13, { size: 20 }), items: ["0"],
    nonces: { mana: 0, market: 0, collection: 0, store: 0, credits: 0 }, commit: "a".repeat(40),
    orderHash: hash, relay: toHex(14, { size: 20 }), marketIndex: 0, signerIndex: 0, otherIndex: 0,
    code: { mana: code, market: code, collection: code, store: code, credits: code },
    manaWei: String(5n * one), nativeWei: "0", freeCents: 0, storeWei: "0", marketWei: "0", store: false, market: false, operator: false,
  };
}
const request = (typedData: object) => ({ from: account, token: "session", kind: "typedData", chainId: 80002, typedData });
const approval = async (t: Pins) => envelope(t, "mana", await exactCall(t, "store", "0x"), false);
const success = async () => ({ status: 200, body: { ok: true, txHash: hash } });
const signed = async () => ({ status: 200, body: { signature } });

function fixture(t = pins()) {
  const events: string[] = [];
  const chain = {
    check: async () => {}, mints: [],
    receipt: async () => { events.push("receipt"); return { status: "success", gas: "1", costWei: "2", manaSpentWei: "0", nonces: t.nonces, tokensMoved: 0 }; },
  };
  const gate = amoyGuard(t, "session", chain, (_, value) => { if (value.hash) events.push("saved"); }, () => {}, () => {}, async () => true);
  return { gate, events };
}

test("all paid plans bound relay calls and quote the 70 gwei cost", () => {
  for (const [id, cap] of Object.entries(limits)) {
    assert.ok(cap.gas > 0 && cap.calls > 0 && cap.calls <= 2);
    assert.equal(cap.forecast, BigInt(cap.gas) * 70_000_000_000n);
    assert.equal(amoyPlan(id).testPacks, Number(["UC-04e", "UC-07k"].includes(id)));
  }
  assert.equal(amoyPlan("UC-02b").gas, 780_000);
  assert.equal(amoyPlan("UC-07k").gas, 1_000_000);
  assert.equal(amoyPlan("UC-07k").polAt70Gwei, "0.07");
});

test("no forecast falls short of the gas that relayed calls took", () => {
  const took = { "UC-04e": 553_378, "UC-07h": 593_990, "UC-13f": 112_465, "UC-14c": 113_195, "UC-15c": 95_255, "UC-18c": 466_793, "UC-20e": 173_278, "UC-21f": 60_420 };
  for (const [id, gas] of Object.entries(took)) assert.ok(limits[id].gas >= gas && limits[id].gas < gas * 1.45, id);
});

test("rejects a wrong chain, account, contract, spender, permission, method, nonce or session before calling the signer", async () => {
  const t = pins();
  const data = await approval(t);
  const good = request(data);
  const call = (spender: Hex, amount: bigint) => request(envelope(t, "mana",
    encodeFunctionData({ abi: CALLS, functionName: "approve", args: [spender, amount] }), false));
  const typed = (data: object) => ({ ...good, typedData: data });
  for (const bad of [
    ...[1, 137, 11155111].map(chainId => ({ ...good, chainId })),
    ...[1, 137, 11155111].map(id => typed({ ...data, domain: { ...data.domain, salt: toHex(id, { size: 32 }) } })),
    { ...good, from: other }, { ...good, token: "another" }, { ...good, extra: true }, { ...good, kind: "message" },
    typed({ ...data, domain: { ...data.domain, verifyingContract: SEPOLIA.mana } }),
    typed({ ...data, message: { ...data.message, nonce: "1" } }),
    typed({ ...data, types: {} }), typed({ ...data, primaryType: "Other" }),
    call(AMOY.marketplace, maxUint256), call(STORE, 1n), call(other, maxUint256),
    request(envelope(t, "store", storeCall(t), false)),
  ]) {
    const { gate } = fixture(t);
    gate.arm();
    let asked = false;
    await assert.rejects(gate.post(routes.sign, bad, async () => { asked = true; return signed(); }));
    assert.equal(asked, false);
    await assert.rejects(gate.post(routes.sign, good, signed));
  }
});

test("binds the transfer, Store items, collection grant and offer exactly", async () => {
  for (const change of [{ other: account }, { token: "2" }, { collection: other }]) {
    const t = pins("UC-20e");
    const data = await exactCall({ ...t, ...change }, "transfer", "0x");
    await assert.rejects(judge(t, "transfer", request(envelope({ ...t, ...change }, "collection", data, false)), "session"));
  }
  const t = pins("UC-13f");
  const grant = await exactCall(t, "collection", "0x");
  await assert.rejects(judge(t, "collection", request(envelope({ ...t, collection: other }, "collection", grant, false)), "session"));
  const cart = { ...pins("UC-07h"), items: ["0", "1"] };
  for (const change of [{ items: ["0", "0"] }, { items: ["1"] }, { account: other }])
    await assert.rejects(judge(cart, "buy", request(envelope(cart, "store", storeCall({ ...cart, ...change }), false)), "session"));
  const offer = pins("UC-16h");
  const { typed, post, times } = draft(offer, "offer", String(Math.floor(Date.now() / 1000)), hash);
  const actual = await judge(offer, "offer", request(typed), "session");
  actual.publication!(signature, post(signature, times));
  assert.throws(() => actual.publication!(signature, { ...post(signature, times), chainId: 1 }));
  for (const change of [{ sent: [] }, { checks: { ...typed.message.checks, expiration: "1" } },
    { received: [{ ...typed.message.received[0], beneficiary: other }] }, { sent: [{ ...typed.message.sent[0], value: "2" }] }])
    await assert.rejects(judge(offer, "offer", request({ ...typed, message: { ...typed.message, ...change } }), "session"));
});

async function ready() {
  const t = pins();
  const { gate, events } = fixture(t);
  gate.arm();
  const first = request(await approval(t));
  await gate.post(routes.sign, first, signed);
  const data = relayData(account, await exactCall(t, "store", "0x"), signature, false);
  return { gate, events, first, post: { transactionData: { from: account, params: [AMOY.mana, data] } } };
}

test("a lost or unclear reply never permits the next signature or a repeated POST", async () => {
  for (const send of [async () => { throw new Error(); }, async () => ({ status: 504, body: { txHash: hash } }),
    async () => ({ status: 200, body: { ok: true } })]) {
    const { gate, post, events } = await ready();
    let released = false;
    await assert.rejects(gate.post(routes.relay, post, send, () => { released = true; }));
    assert.match(gate.reason(), /^(no|unclear) relay reply for store$/);
    assert.ok(!released);
    assert.ok(!events.includes("receipt"));
    await assert.rejects(gate.post(routes.relay, post, success));
    await assert.rejects(gate.post(routes.sign, request(envelope(pins(), "store", storeCall(pins()), false)), signed));
    assert.throws(() => gate.finish());
  }
  for (const body of [{ ok: false }, { ok: true, not_sent: false }, { ok: true, deduplicated: true }, { ok: true, txHash: zeroHash }])
    assert.throws(() => relayReply({ status: 200, body: { txHash: hash, ...body } }));
});

test("a post consumes its exact signer answer once and persists the hash before the receipt", async () => {
  const { gate, events, post } = await ready();
  let calls = 0;
  const send = async () => { calls++; return success(); };
  await gate.post(routes.relay, post, send);
  assert.deepEqual(events, ["saved", "receipt"]);
  await assert.rejects(gate.post(routes.relay, post, send));
  for (const extra of [{ from: other }, { params: [AMOY.mana, "0x01"] }, { params: [other, post.transactionData.params[1]] }]) {
    const next = await ready();
    await assert.rejects(next.gate.post(routes.relay, { transactionData: { ...post.transactionData, ...extra } }, send));
  }
  assert.equal(calls, 1);
});

test("refuses a second request even while the first is outstanding", async () => {
  const { gate, post, first } = await ready();
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const sent = new Promise<void>(resolve => { entered = resolve; });
  const reply = gate.post(routes.relay, post, async () => { entered(); await started; return success(); });
  await sent;
  await assert.rejects(gate.post(routes.sign, first, signed));
  release();
  await assert.rejects(reply);
  assert.throws(() => gate.finish());
});

test("the held credit is one rounded quote with no trade, split, extra item or second hold", async () => {
  const t = { ...pins("UC-02b"), freeCents: 100 };
  const line = { itemId: "0", contractAddress: t.collection, usdPriceCents: 29 };
  const body = { source: "website", shopCheckout: "buy_now", items: [line] };
  reservation(t, body, 30);
  for (const bad of [{ ...line, usdPriceCents: 41 }, { ...line, creditsCents: 10 }, { ...line, tradeId: "trade" }, { ...line, itemId: "1" }])
    assert.throws(() => reservation(t, { ...body, items: [bad] }, 30));
  const { gate } = fixture(t);
  gate.balance({ usd: { balanceCents: 100 } });
  gate.arm();
  gate.price(30);
  let count = 0;
  const send = async () => {
    count++;
    return { status: 200, body: { credit: { id: hash, amount: String(one), availableAmount: String(one),
      expiresAt: Math.floor(Date.now() / 1000) + 300, signature, contract: contracts(t).credits }, maxCreditedValue: String(one), usdCents: 30 } };
  };
  await gate.post(routes.reserve, body, send);
  await assert.rejects(gate.post(routes.reserve, body, send));
  assert.equal(count, 1);
});

test("only one smallest test pack, from zero, and no MANA permission on the card account", async () => {
  const t = { ...pins("UC-04e"), manaWei: "0" };
  for (const change of [{ freeCents: 1 }, { store: true }, { market: true }, { operator: true }, { account: other }])
    assert.throws(() => validate({ ...t, ...change }, t.id, origin));
  const pack = { packId: "credits_usd_5", source: "website" };
  const send = async () => ({ status: 200, body: { orderId: "ord_" + "a".repeat(64), url: "https://checkout.stripe.com/c/pay/cs_test_example" } });
  for (const bad of [false, true]) {
    const { gate } = fixture(t);
    gate.balance({ usd: { balanceCents: 0 } });
    gate.arm();
    gate.price(30);
    if (bad) await assert.rejects(gate.post(routes.pack, { ...pack, quantity: 2 }, send));
    else {
      await gate.post(routes.pack, pack, send);
      const path = "/shop-api/v1/pack-orders/ord_" + "a".repeat(64);
      const result = { status: "credited", creditsGranted: 50, newBalance: 50 };
      assert.throws(() => gate.order(path + "b", result));
      assert.throws(() => gate.order(path, { ...result, creditsGranted: 100 }));
      const back = origin + "/shop/credits?order=" + "ord_" + "a".repeat(64);
      assert.ok(gate.returnsTo(new URL(back)));
      assert.ok(gate.returnsTo(new URL(back.replace("credits", "checkout/complete") + "&source=shop")));
      for (const wrong of [back + "a", back + "&order=other", back + "&order=" + "ord_" + "a".repeat(64),
        back.replace("/shop/", "/shops/"), back.replace("/shop/", "/account/"), back + "&canceled=1",
        back + "&canceled=0&canceled=1", back.replace(origin, "https://other.invalid")])
        assert.ok(!gate.returnsTo(new URL(wrong)));
      gate.order(path, result);
      await assert.rejects(gate.post(routes.pack, pack, send));
    }
  }
  await assert.rejects(judge(t, "store", request(await approval(t)), "session"));
  const dir = mkdtempSync(join(tmpdir(), "card-"));
  try {
    assert.throws(() => claimAmoy(t.id, "test+amoy@example.invalid", dir));
    claimAmoy(t.id, "test+amoy-card@example.invalid", dir).settled();
    assert.throws(() => claimAmoy(t.id, "test+amoy-card@example.invalid", dir));
  } finally { rmSync(dir, { recursive: true }); }
});

test("the relay route is exact", () => {
  const url = new URL(origin + routes.relay);
  assert.equal(actionPath(origin, url, "POST"), routes.relay);
  for (const bad of [url.href + "?a=1", url.href + "/", origin + "/rpc/amoy", "https://other.invalid" + routes.relay])
    assert.equal(actionPath(origin, new URL(bad), "POST"), undefined);
  assert.equal(actionPath(origin, url, "GET"), undefined);
});

test("preflight checks the node, site, nonce, bytecode, funds, gas and permissions", async () => {
  const t = validate(pins(), "UC-01i", origin);
  const rpc = {
    chain: { id: 80002 }, getChainId: async () => 80002, getBalance: async ({ address }: { address: Hex }) => address === account ? 0n : one,
    getTransactionCount: async () => 0, getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
    getGasPrice: async () => 30_000_000_000n, getBlock: async () => ({ baseFeePerGas: 1n }), estimateMaxPriorityFeePerGas: async () => 1n,
    readContract: async ({ functionName }: { functionName: string }) => functionName === "balanceOf" ? BigInt(t.manaWei) :
      functionName === "isApprovedForAll" ? false : 0n,
  };
  const site = { origin, commit: t.commit, payTo: t.relay };
  const check = (node = {}, change = {}, state = {}) => monitor({ ...t, ...state }, { ...rpc, ...node } as unknown as ChainClient,
    70, async () => ({ ...site, ...change })).check();
  await check();
  const prices: bigint[] = [];
  const rehearse = (price: bigint) => monitor(t, { ...rpc, getGasPrice: async () => price } as unknown as ChainClient,
    70, async () => site, undefined, { dry: true, gas: p => prices.push(p) }).check();
  await rehearse(74_000_000_000n);
  assert.deepEqual(prices, [74_000_000_000n]);
  await assert.rejects(rehearse(0n));
  await assert.rejects(rehearse(undefined as never));
  await assert.rejects(check({ getGasPrice: () => 74_000_000_000n }), /gas price/);
  await assert.rejects(check({}, { commit: "wrong" }), /site version/);
  await assert.rejects(check({ getTransactionCount: () => 1 }), /account nonce/);
  await assert.rejects(check({ getBalance: () => 0n }), /relay funds/);
  for (const node of [{ getChainId: () => 137 }, { getTransactionCount: () => 1 }, { getBalance: () => 0n },
    { getGasPrice: () => 70_000_000_001n }, { getCode: () => "0x13" }]) await assert.rejects(check(node));
  for (const change of [{ commit: "wrong" }, { payTo: zeroAddress }]) await assert.rejects(check({}, change));
  for (const state of [{ nonces: { ...t.nonces, mana: 1 } }, { nativeWei: "1" }, { operator: true }, { store: true, storeWei: String(maxUint256) }])
    await assert.rejects(check({}, {}, state));
});

test("receipt reconciliation requires the exact confirmed call, payer, nonce and permissions", async () => {
  const check = async (tx = {}, receipt = {}, advance = true, unanswered = 0, pending = 0) => {
    const t = pins();
    const seen: string[] = [];
    let head = 6n, nonceReads = 0, asked = 0, looked = 0, behind = 0;
    const chain = {
      getBlockNumber: async () => head++, getBlock: async () => ({ number: 7n, hash: code }),
      chain: { id: 80002 }, getChainId: async () => 80002, getBalance: async () => 0n,
      getGasPrice: async () => 1n, getTransactionCount: async () => 0,
      getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
      waitForTransactionReceipt: async () => {
        if (asked++ < unanswered) throw Object.assign(new Error("502"), { name: "HttpRequestError" });
        return { blockNumber: 7n, blockHash: code, status: "success", gasUsed: 2n, effectiveGasPrice: 3n, transactionHash: hash, logs: [], from: t.relay, to: AMOY.mana, ...receipt };
      },
      getTransaction: async () => {
        if (looked++ < unanswered) throw Object.assign(new Error("no answer"), { name: ["TransactionNotFoundError", "HttpRequestError", "TimeoutError"][(looked - 1) % 3] });
        if (behind++ < pending) return { blockNumber: null, blockHash: null };
        return { blockNumber: 7n, blockHash: code, from: t.relay, to: AMOY.mana, hash, input: "0x12", value: 0n, chainId: 80002, ...tx };
      },
      readContract: async ({ functionName, address, args, blockNumber }: { functionName: string; address: Hex; args: Hex[]; blockNumber: bigint }) => {
        assert.equal(blockNumber, 7n);
        if (functionName === "getNonce" && address === AMOY.mana && advance) {
          if (++nonceReads === 1) throw new Error("read failed", { cause: new Error("header not found") });
          return 1n;
        }
        if (functionName === "allowance" && args[1] === STORE) return maxUint256;
        if (functionName === "balanceOf") return BigInt(t.manaWei);
        if (functionName === "isApprovedForAll") return false;
        return 0n;
      },
    };
    const proof = await monitor(t, chain as unknown as ChainClient, 70, async () => { throw new Error("site upgraded"); }, async () => {})
      .receipt(hash, "store", "mana", "0x12", () => seen.push("receipt"));
    assert.deepEqual(seen, ["receipt"]);
    assert.ok(head >= 8n);
    assert.equal(proof.costWei, "6");
    assert.equal(proof.nonces.mana, 1);
    assert.equal(nonceReads, 2);
    assert.deepEqual([asked, looked], [unanswered + 1, unanswered + pending + 1]);
  };
  await check();
  // A read that the endpoint doesn't answer is asked again. One that never answers ends the run, and a wrong answer isn't asked twice.
  await check({}, {}, true, 3);
  // Another node can have the transaction before it has its block.
  await check({}, {}, true, 0, 2);
  await assert.rejects(check({}, {}, true, 1000), { name: "HttpRequestError" });
  for (const change of [{ blockHash: undefined }, { blockHash: hash }, { blockNumber: null }, { from: account }, { input: "0x13" }, { to: other }, { value: 1n }, { chainId: 1 }])
    await assert.rejects(check(change));
  for (const change of [{ blockHash: undefined }, { blockHash: hash }, { transactionHash: zeroHash }, { status: "reverted" }, { gasUsed: 0n }])
    await assert.rejects(check({}, change));
  await assert.rejects(check({}, {}, false));
});

test("context refuses a direct broadcast, redirects, frames and a second tab before forwarding", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  for (const issue of ["direct", "child", "other", "redirect", "tab", "visitor", "extra", "pay", "peer", "wrong-peer"]) {
    const t = pins();
    const { gate } = fixture(t);
    gate.arm();
    let handler!: (route: unknown) => Promise<void>;
    let popup!: () => void;
    let sends = 0, aborted = false, delivered = false;
    const context = {
      on: (_: string, f: () => void) => { popup = f; },
      routeWebSocket() {}, pages: () => [page],
      route: (_: string, f: typeof handler) => { handler = f; },
    };
    const frame = { page: () => page };
    const page = { url: () => origin + "/shop", context: () => context, mainFrame: () => frame };
    await protectAmoy(page as never, t, gate, issue === "visitor");
    if (issue === "tab") popup();
    const peer = "https://peer.decentraland.zone/content/entities/active";
    const target = issue === "peer" ? peer : issue === "wrong-peer" ? peer + "?more" : issue === "direct" ? "/rpc/amoy" : issue === "other" ? "https://other.invalid/internal/thirdweb-sign" :
      issue === "extra" ? routes.sign + "?more" : issue === "pay" ? "/shop-api/v1/pack-orders" : routes.sign;
    const body = issue.endsWith("peer") ? { pointers: ["urn:example"] } : issue === "direct" ? { id: 1, method: "eth_sendRawTransaction", params: ["0x12"], jsonrpc: "2.0" } : request(await approval(t));
    await handler({
      request: () => ({ method: () => "POST", url: () => new URL(target, origin).href,
        frame: () => issue === "child" ? { ...frame } : frame, resourceType: () => "fetch", isNavigationRequest: () => false,
        headers: () => ({ "content-type": "application/json" }), postData: () => JSON.stringify(body) }),
      abort: async () => { aborted = true; }, fulfill: async () => { delivered = true; },
      fetch: async (o: { maxRetries: number; maxRedirects: number }) => {
        sends++;
        assert.equal(o.maxRetries + o.maxRedirects, 0);
        return { status: () => 307 };
      },
    });
    assert.equal(gate.active(), issue === "peer", issue);
    assert.ok(aborted && !delivered);
    assert.equal(sends, issue === "redirect" ? 1 : 0);
  }
});

test("the 3D preview's own frames never load and never stop a case, for the account or a visitor", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  const site = "https://wearable-preview.decentraland.zone/?contract=0x1&item=0";
  for (const visitor of [false, true]) for (const [url, live, at = "/shop", child = true, nav = true, method = "GET"] of [
    [site, true], ["/avatar-preview/?mode=wearable", true],
    [site, false, "/shop", false], [site, false, "/shop", true, false], [site, false, "/shop", true, true, "POST"],
    [site, false, "https://other.invalid/shop"], [site.replace("zone", "zone.other.invalid"), false], [site.replace("https", "http"), false],
  ] as [string, boolean, string?, boolean?, boolean?, string?][]) {
    const { gate } = fixture(pins());
    gate.arm();
    let handler!: (route: unknown) => Promise<void>;
    let sends = 0, aborted = false;
    const context = { on() {}, routeWebSocket() {}, pages: () => [page], route: (_: string, f: typeof handler) => { handler = f; } };
    const main = { page: () => page };
    const page = { url: () => new URL(at, origin).href, context: () => context, mainFrame: () => main };
    await protectAmoy(page as never, pins(), gate, visitor);
    await handler({
      request: () => ({ method: () => method, url: () => new URL(url, origin).href, frame: () => child ? { page: () => page } : main,
        resourceType: () => "document", isNavigationRequest: () => nav, headers: () => ({}), postData: () => "{}", postDataBuffer: () => null }),
      abort: async () => { aborted = true; }, fulfill: async () => { sends++; }, fetch: async () => { sends++; },
    });
    assert.equal(gate.active(), live, [url, at, child, nav, method].join(" "));
    assert.ok(aborted && !sends);
  }
});

test("an interrupted offer cannot be replaced with a second publication or a new signer request", async () => {
  const t = pins("UC-16h");
  const { typed, post, times } = draft(t, "offer", String(Math.floor(Date.now() / 1000)), hash);
  const { gate } = fixture(t);
  gate.arm();
  await gate.post(routes.sign, request(typed), signed);
  const send = async () => { throw new Error(); };
  await assert.rejects(gate.post(routes.trade, post(signature, times), send));
  assert.equal(gate.reason(), "no trade publication reply for offer");
  await assert.rejects(gate.post(routes.trade, post(signature, times), success));
  await assert.rejects(gate.post(routes.sign, request(typed), signed));
});

test("card and listing dependencies block before any signing", () => {
  for (const id of ["UC-14c", "UC-15c", "UC-18c"]) {
    const t = pins(id);
    assert.throws(() => validate(t, id, origin));
    validate({ ...t, operator: true }, id, origin);
  }
  assert.throws(() => validate({ ...pins("UC-07k"), items: ["0", "1"], freeCents: 1 }, "UC-07k", origin));
  assert.throws(() => validate(pins("UC-01i"), "UC-07k", origin));
  assert.throws(() => validate(pins("UC-01i"), "UC-01i", "https://other.invalid"));
});

test("a single purchase completes only with its checked approval then Store call", async () => {
  const { gate, post, events } = await ready();
  await gate.post(routes.relay, post, success);
  const t = pins();
  const data = storeCall(t);
  await gate.post(routes.sign, request(envelope(t, "store", data, false)), signed);
  await gate.post(routes.relay, { transactionData: { from: account, params: [STORE, relayData(account, data, signature, false)] } },
    async () => ({ status: 200, body: { ok: true, txHash: toHex(17, { size: 32 }) } }));
  gate.finish();
  assert.deepEqual(events, ["saved", "receipt", "saved", "receipt"]);
  assert.ok(!gate.active());
});

test("the receipt alone cannot authorize an unknown next action or release a failed save", async () => {
  const t = pins();
  let paid = false;
  const gate = amoyGuard(t, "session", {
    check: async () => {}, mints: [], receipt: async () => { paid = true; throw new Error(); },
  }, () => { throw new Error(); }, () => {}, () => {}, async () => true);
  gate.arm();
  await gate.post(routes.sign, request(await approval(t)), signed);
  const { post } = await ready();
  await assert.rejects(gate.post(routes.relay, post, success));
  assert.ok(!gate.active() && !paid);
  await assert.rejects(gate.post(routes.sign, request(await approval(t)), signed));
});

test("a rehearsal checks the first request and can never send or claim", async () => {
  const { rehearse, noPending } = await import("./amoy-limits.mts");
  assert.ok(rehearse(["--rehearse", "UC-01i"]));
  for (const extra of ["--spend-gas", "--plan", "UC-01i", "all"]) assert.throws(() => rehearse(["--rehearse", "UC-01i", extra]));
  assert.throws(() => rehearse(["--rehearse", "UC-31c"]));
  const dir = mkdtempSync(join(tmpdir(), "dry-"));
  try {
    noPending(dir);
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(dir), []);
    claimAmoy("UC-01i", "test+amoy@example.invalid", dir);
    assert.throws(() => noPending(dir));
  } finally { rmSync(dir, { recursive: true }); }
  let sends = 0;
  for (const path of Object.values(routes)) {
    const t = path === routes.pack ? { ...pins("UC-04e"), manaWei: "0" } :
      path === routes.reserve ? { ...pins("UC-02b"), freeCents: 90 } : pins();
    for (const valid of [true, false]) {
      const gate = amoyGuard(t, "session", { check: async () => {}, mints: [], receipt: async () => { throw new Error(); } },
        () => {}, () => {}, () => {}, undefined, { dry: true });
      const credits = limits[t.id].credits;
      if (credits) { gate.balance({ usd: { balanceCents: t.freeCents } }); gate.price(30); }
      gate.arm();
      const body = !valid ? {} : path === routes.pack ? { packId: "credits_usd_5", source: "website" } :
        path === routes.reserve ? { source: "website", shopCheckout: "buy_now",
          items: [{ contractAddress: t.collection, itemId: "0", usdPriceCents: 30 }] } : request(await approval(t));
      await assert.rejects(gate.post(path, body, async () => { sends++; return signed(); }));
      assert.equal(gate.held(), valid && [routes.sign, routes.pack, routes.reserve].includes(path));
      assert.ok(!gate.active());
    }
  }
  assert.equal(sends, 0);
});

test("releases a saved hash before the receipt but holds the next signature behind it", async () => {
  const t = pins();
  let unblock!: () => void;
  const wait = new Promise<void>(r => { unblock = r; });
  let released = false, saved = false, next = false;
  const gate = amoyGuard(t, "session", { check: async () => {}, mints: [], receipt: async () => {
    assert.ok(saved && released);
    await wait;
    return { status: "success", gas: "1", costWei: "1", manaSpentWei: "0", nonces: t.nonces, tokensMoved: 0 };
  } }, (_, data) => { if (data.hash) saved = true; }, () => {}, () => {}, async () => true);
  gate.arm();
  await gate.post(routes.sign, request(await approval(t)), signed);
  const { post } = await ready();
  const first = gate.post(routes.relay, post, success, () => { released = saved; });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(released);
  const second = gate.post(routes.sign, request(envelope(t, "store", storeCall(t), false)), async () => {
    next = true;
    return signed();
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(next, false);
  unblock();
  await Promise.all([first, second]);
  assert.ok(next);
});

test("the test checkout ignores background hosts only, with live and unrelated sessions refused first", async () => {
  const { stripeRequest } = await import("./amoy-routes.mts");
  const order = new URL("https://checkout.stripe.com/c/pay/cs_test_one");
  const background = new URL("https://challenge.invalid/background");
  assert.equal(stripeRequest(order, background, false, ""), "abort");
  assert.equal(stripeRequest(order, new URL("https://js.stripe.com/a"), false, ""), "forward");
  for (const value of ["pk_live_test", "cs_live_other", "cs_test_two", "sk%5Flive%5Ftest"])
    assert.throws(() => stripeRequest(order, background, false, value));
  assert.throws(() => stripeRequest(order, background, true, ""));
  assert.throws(() => stripeRequest(order, order, false, ""));
});

test("the report saves only checked Shop pictures and separates a missing view from unknown payment", async () => {
  const { amoyReport, viewFailure } = await import("./amoy-report.mts");
  const dir = mkdtempSync(join(tmpdir(), "pictures-"));
  const { readFileSync, readdirSync } = await import("node:fs");
  try {
    const history = amoyReport(dir, "UC-01i", origin, false);
    const { runInNewContext } = await import("node:vm");
    const waits: number[] = [];
    const readiness: boolean[] = [];
    const page = (path: string, safe: boolean, after = path) => ({
      waitForFunction: async (ready: () => boolean, _arg: unknown, opts: { timeout: number }) => {
        waits.push(opts.timeout);
        const image = (top: number, visible = true) => ({
          complete: false, checkVisibility: () => visible,
          getBoundingClientRect: () => ({ top, left: 0, bottom: top + 50, right: 50, height: 50, width: 50 }),
        });
        const card = image(100);
        const document = { images: [card, image(1000), image(50, false)] };
        const check = () => runInNewContext("(" + ready + ")()", { document, innerHeight: 600, innerWidth: 800 });
        readiness.push(check());
        card.complete = true;
        readiness.push(check());
        throw new Error("thumbnail is slow");
      },
      url: () => path, frames: () => [{ evaluate: () => Promise.resolve(safe) }],
      evaluate: () => Promise.resolve(safe),
      screenshot: async () => { path = after; return Buffer.from("safe"); },
    }) as never;
    for (const path of ["/auth/login", "/shop/settings", "/shop/my-items", "/shop/account", "/shop/settings/security",
      "https://checkout.stripe.com/c/pay/cs_test_one"]) await history.photo(page(new URL(path, origin).href, true), "A");
    const shop = origin + "/shop/overview";
    await history.photo(page(shop, false), "A");
    await history.photo(page(shop, true, origin + "/shop/settings"), "A");
    assert.ok(!readdirSync(dir).some(f => f.endsWith(".png")));
    await history.pageStopped(page(shop, true), "reading the pack");
    await history.photo(page(shop, true), "Visitor");
    const saved = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    assert.deepEqual(waits, [5000, 5000, 5000]);
    assert.deepEqual(readiness, [false, true, false, true, false, true]);
    assert.ok(saved.steps[0].notes.includes("Stopped while reading the pack."));
    assert.deepEqual(saved.steps[0].shots.map((s: {window: string}) => s.window), ["A", "Visitor"]);
    assert.ok(saved.planned.length > 1 && readdirSync(dir).includes("report.html"));
    assert.equal(viewFailure(true, true), "visitor result missing");
    assert.equal(viewFailure(false, true), "reconcile");
  } finally { rmSync(dir, { recursive: true }); }
});

test("the last relay call cannot pass before reconciliation or after a failed receipt", async () => {
  for (const fail of [true, false]) {
    const t = pins("UC-21f");
    const data = await exactCall(t, "revoke", "0x");
    let done!: () => void;
    const wait = new Promise<void>(r => { done = r; });
    const gate = amoyGuard(t, "session", { check: async () => {}, mints: [], receipt: async () => {
      await wait;
      if (fail) throw new Error("private diagnostic");
      return { status: "success", gas: "1", costWei: "1", manaSpentWei: "0", nonces: t.nonces, tokensMoved: 0 };
    } }, () => {}, () => {}, () => {}, async () => true);
    gate.arm();
    await gate.post(routes.sign, request(envelope(t, "mana", data, false)), signed);
    let shown = false;
    const last = gate.post(routes.relay, { transactionData: { from: account, params: [AMOY.mana, relayData(account, data, signature, false)] } },
      success, () => { shown = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(shown);
    assert.throws(() => gate.finish());
    done();
    if (fail) {
      await assert.rejects(last);
      assert.throws(() => gate.finish());
      assert.equal(gate.reason(), "receipt for revoke");
    } else {
      await last;
      gate.finish();
    }
  }
});

test("a stale node has a bounded read budget", async () => {
  const { caughtUp } = await import("./amoy-chain.mts");
  let reads = 0;
  await assert.rejects(caughtUp(10n, async () => { reads++; return 9n; }, async () => {}), /receipt block/);
  assert.equal(reads, 31);
});

test("each paid plan records its steps in order, and rehearsal reports are held", async () => {
  const { amoyReport } = await import("./amoy-report.mts");
  const { outcome } = await import("./report.mts");
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  try {
    for (const [id, cap] of Object.entries(limits)) {
      const history = amoyReport(dir, id, origin, false);
      if (id === "UC-11g" || id === "UC-18c") history.begin("setup");
      if (id === "UC-04e" || id === "UC-07k") history.begin("pack");
      for (const action of cap.actions) {
        history.begin(action);
        if (action !== "revoke" && (action === "offer" || action === cap.actions.at(-1))) history.begin("view-" + action);
      }
      if (cap.credits) history.begin("held");
      history.finish("passed", "settled");
      assert.equal(outcome(history.run), "passed");
      assert.deepEqual(history.run.steps.map(s => s.name), history.run.planned.map(s => s.name));
      const dry = amoyReport(dir, id, origin, true);
      dry.finish("held", "preflight");
      assert.equal(outcome(dry.run), "held");
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("browser interception never forwards a rehearsal and drops unknown checkout frames without opening other orders", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  for (const kind of ["dry", "challenge", "live", "navigation", "wrong order", "redirect", "other host"]) {
    const dry = kind === "dry";
    const card = !dry && kind !== "other host";
    const t = card ? { ...pins("UC-04e"), manaWei: "0" } : pins();
    const gate = amoyGuard(t, "session", { check: async () => {}, mints: [], receipt: async () => { throw new Error(); } },
      () => {}, () => {}, () => {}, undefined, { dry });
    if (card) { gate.balance({ usd: { balanceCents: 0 } }); gate.price(30); }
    gate.arm();
    const checkout = "https://checkout.stripe.com/c/pay/cs_test_one";
    if (card) await gate.post(routes.pack, { packId: "credits_usd_5", source: "website" }, async () =>
      ({ status: 201, body: { orderId: "ord_" + "b".repeat(64), url: checkout } }));
    let intercept!: (route: unknown) => Promise<void>;
    let aborted = false, calls = 0;
    const context = { on() {}, routeWebSocket() {}, pages: () => [page],
      route: (_: string, handler: typeof intercept) => { intercept = handler; } };
    const main = { page: () => page };
    const page = { url: () => card ? checkout : origin + "/shop", context: () => context, mainFrame: () => main };
    await protectAmoy(page as never, t, gate);
    const nav = kind === "navigation" || kind === "wrong order";
    const url = dry ? origin + routes.sign : kind === "wrong order" ? origin + "/shop/credits?order=other" :
      kind === "redirect" ? "https://js.stripe.com/file" : "https://unknown.invalid/path?secret=hidden";
    const body = dry ? JSON.stringify(request(await approval(t))) : kind === "live" ? "pk_live_example" : "{}";
    await intercept({
      request: () => ({ method: () => nav ? "GET" : "POST", url: () => url, frame: () => nav || !card ? main : { ...main },
        resourceType: () => "fetch", isNavigationRequest: () => nav, headers: () => ({ "content-type": "application/json" }), postData: () => body, postDataBuffer: () => Buffer.from(body) }),
      fetch: async () => { calls++; return { status: () => 302 }; },
      abort: async () => { aborted = true; },
    });
    assert.ok(aborted);
    assert.equal(gate.active(), kind === "challenge");
    assert.equal(gate.held(), dry);
    assert.equal(calls, kind === "redirect" ? 1 : 0);
    if (kind === "other host") assert.equal(gate.reason(), "unknown request to unknown.invalid");
  }
});

test("checkout checks raw and encoded IDs even with malformed escapes or binary payloads", async () => {
  const { stripeRequest } = await import("./amoy-routes.mts");
  const order = new URL("https://checkout.stripe.com/c/pay/cs_test_one");
  const asset = new URL("https://js.stripe.com/a");
  const unknown = new URL("https://unknown.invalid/background");
  for (const data of ['{"zoom":"100%"}', Buffer.from([255, 0, 37, 128, 37, 70, 70])]) {
    assert.equal(stripeRequest(order, asset, false, data), "forward");
    assert.equal(stripeRequest(order, unknown, false, data), "abort");
    for (const id of ["cs_test_two", "sk_live_x", "cs%5Ftest%5Ftwo", "pk%5Flive%5Fx"]) {
      assert.throws(() => stripeRequest(order, new URL(asset.href + "?id=" + id), false, data), /checkout/);
      assert.throws(() => stripeRequest(order, unknown, false, Buffer.concat([Buffer.from(data), Buffer.from(id)])), /checkout/);
    }
  }
  assert.throws(() => stripeRequest(order, asset, false, "cs_test_o%6Ee"), /checkout/);
});

test("a refusal is visible on the last report step and keeps the case outcome", async () => {
  const { amoyReport } = await import("./amoy-report.mts");
  const { outcome } = await import("./report.mts");
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "refusal-"));
  try {
    for (const state of ["blocked", "reconcile", "held"]) {
      const report = amoyReport(dir, "UC-01i", origin, state === "held");
      report.begin("store");
      report.finish(state, "Store permission");
      const saved = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
      assert.equal(saved.steps[0].ok, true);
      assert.equal(saved.steps[1].ok, false);
      assert.equal(outcome(saved), state === "reconcile" ? "failed" : state);
      assert.equal(saved.steps[1][state === "held" ? "detail" : "error"], "Store permission");
      const html = readFileSync(join(dir, "report.html"), "utf8");
      const label = state === "blocked" ? "Blocked" : state === "held" ? "Stopped before sending" : "Failed";
      assert.equal(html.match(/data-step="2\.[^"]*" data-result="([^"]+)"/)?.[1], label);
      saved.steps[0].ok = false;
      assert.equal(outcome(saved), "failed");
      assert.match(html, /Store permission/);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("head and state share one retry budget and a mismatched state never retries", async () => {
  const { caughtUp } = await import("./amoy-chain.mts");
  const { Refused } = await import("./amoy-limits.mts");
  let pauses = 0, calls = 0;
  const { verify } = await caughtUp(7n, async () => pauses < 29 ? 6n : 7n, async () => { pauses++; });
  await assert.rejects(verify(async () => { calls++; throw new Error("block not found"); }), /receipt block unavailable/);
  assert.deepEqual({ pauses, calls }, { pauses: 30, calls: 2 });

  const fresh = await caughtUp(7n, async () => 7n, async () => { pauses++; });
  for (const error of [new Refused("account nonce"), new Error("contract reverted")])
    await assert.rejects(fresh.verify(async () => { throw error; }), error);
  assert.equal(pauses, 30);
});

const synthetic = ("0x" + "00".repeat(64) + "1b") as Hex;
function marketCall(t: Pins, action: "accept" | "withdraw" | "remove", beneficiary = account) {
  const bid = action !== "remove";
  const signer = action === "accept" ? other : account;
  const nft = { assetType: 3n, contractAddress: t.collection, value: BigInt(t.token), extra: "0x" as const };
  const money = { assetType: 1n, contractAddress: AMOY.mana, value: one, extra: "0x" as const };
  const now = BigInt(Math.floor(Date.now() / 1000));
  const trade = { signer, signature: synthetic,
    checks: { uses: 1n, effective: now - 1n, expiration: now + 3600n, salt: hash, contractSignatureIndex: 0n,
      signerSignatureIndex: 0n, allowedRoot: zeroHash, externalChecks: [], allowedProof: [] },
    sent: [{ ...(bid ? money : nft), beneficiary }], received: [{ ...(bid ? nft : money), beneficiary: signer }] };
  return encodeFunctionData({ abi: CALLS, functionName: action === "accept" ? "accept" : "cancelSignature", args: [[trade]] });
}

test("V3 acceptance, removal and withdrawal bind the stored trade and the beneficiary", async () => {
  for (const [action, id] of [["accept", "UC-18c"], ["remove", "UC-14c"], ["withdraw", "UC-17c"]] as const) {
    const t = { ...pins(id), orderHash: keccak256(synthetic) };
    const sign = (data: Hex) => judge(t, action, request(envelope(t, "market", data, false)), "session", undefined,
      async ({ address }) => address.toLowerCase() === (action === "accept" ? other : account));
    const data = marketCall(t, action);
    await assert.rejects(judge(t, action, request(envelope(t, "market", data, false)), "session"));
    assert.equal((await sign(data)).data, data);
    await assert.rejects(sign(marketCall(t, action, other)));
    t.orderHash = hash;
    await assert.rejects(sign(data));
  }
});

test("reprice waits for the exact cancellation at the receipt block and rechecks it before release", async () => {
  for (const mode of ["live", "different block", "missing block", "confirmed", "digest", "lost later"]) {
    const t = { ...pins("UC-14c"), orderHash: keccak256(synthetic), operator: true };
    const data = marketCall(t, "remove");
    const input = relayData(account, data, signature, true);
    const decoded = decodeFunctionData({ abi: CALLS, data });
    assert.equal(decoded.functionName, "cancelSignature");
    const digest = hashTypedData({
      domain: { name: AMOY.signsAs, version: "1.0.0", verifyingContract: AMOY.marketplace, salt: toHex(80002, { size: 32 }) },
      types: TYPES, primaryType: "Trade", message: decoded.args[0][0],
    });
    const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }],
      [account, mode === "digest" ? digest : t.orderHash]));
    let mined = false, signatures = 0, open: string | undefined = "original";
    const blocks: bigint[] = [];
    const tx = { from: t.relay, to: AMOY.marketplace, blockNumber: 7n, blockHash: code };
    const rpc = {
      getBlockNumber: async () => 8n, chain: { id: 80002 }, getChainId: async () => 80002,
      getBlock: async () => ({ number: 7n, hash: mode === "different block" ? hash : mode === "missing block" ? undefined : code, baseFeePerGas: 1n }),
      getGasPrice: async () => 1n, estimateMaxPriorityFeePerGas: async () => 1n, getTransactionCount: async () => 0,
      getBalance: async ({ address }: { address: Hex }) => address === account ? 0n : one,
      getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
      waitForTransactionReceipt: async () => {
        mined = true;
        return { ...tx, status: "success", gasUsed: 2n, effectiveGasPrice: 3n, transactionHash: hash, logs: [] };
      },
      getTransaction: async () => ({ ...tx, hash, input, chainId: 80002, value: 0n }),
      readContract: async ({ functionName, address, args, blockNumber }: { functionName: string; address: Hex; args: Hex[]; blockNumber: bigint }) => {
        if (functionName === "ownerOf") return account;
        if (functionName === "balanceOf") return 5n * one;
        if (functionName === "isApprovedForAll") return true;
        if (functionName === "getNonce" && address === AMOY.marketplace && mined) return 1n;
        if (functionName === "cancelledSignatures") {
          blocks.push(blockNumber);
          return mode !== "live" && (mode !== "lost later" || blockNumber === 7n) && args[0] === key;
        }
        return 0n;
      },
    };
    const chain = monitor(t, rpc as unknown as ChainClient, 70, async () => ({ origin, commit: t.commit, payTo: t.relay }));
    const gate = amoyGuard(t, "session", chain, () => {}, id => { open = id; }, () => {}, async () => true);
    gate.arm();
    const ask = async () => { signatures++; return signed(); };
    await gate.post(routes.sign, request(envelope(t, "market", data, false)), ask);
    const post = gate.post(routes.relay, { transactionData: { from: account, params: [AMOY.marketplace, input] } }, success);
    const next = () => gate.post(routes.sign, request(draft(t, "reprice", String(Math.floor(Date.now() / 1000)), hash).typed), ask);
    if (mode === "confirmed" || mode === "digest" || mode === "lost later") {
      await post;
      assert.ok(blocks.includes(7n));
      if (mode !== "lost later") {
        await next();
        await chain.check(false);
        assert.equal(signatures, 2);
      } else {
        await assert.rejects(chain.check(false));
        await assert.rejects(next());
        assert.equal(signatures, 1);
      }
      assert.ok(blocks.includes(8n));
    } else {
      await assert.rejects(post);
      await assert.rejects(next());
      assert.equal(signatures, 1);
      assert.equal(open, "original");
    }
  }
});

test("a deferred transaction lookup gets only the remainder of the receipt deadline", async context => {
  let now = 0, lookups = 0;
  context.mock.method(performance, "now", () => now);
  const chain = {
    waitForTransactionReceipt: async () => ({ blockNumber: 7n, blockHash: code }),
    getBlockNumber: async () => { now = 29_990; return 7n; },
    getTransaction: async () => {
      lookups++;
      await new Promise(resolve => setTimeout(resolve, 75));
      throw new Error("transport timeout");
    },
  };
  await assert.rejects(monitor(pins(), chain as unknown as ChainClient).receipt(hash, "store", "mana", "0x12", () => {}),
    /receipt block unavailable/);
  assert.equal(lookups, 1);
});

test("persistent evidence failure prints the known hash once and never releases a relay answer", async context => {
  const messages: string[] = [];
  context.mock.method(console, "error", (...parts: string[]) => messages.push(parts.join(" ")));
  for (const reply of [await success(), { status: 504, body: { message: "private transaction " + hash } }]) {
    messages.length = 0;
    let releases = 0, signs = 0;
    const { amoyReport } = await import("./amoy-report.mts");
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    const history = amoyReport(dir, "UC-01i", origin, false);
    rmSync(dir, { recursive: true });
    const t = pins();
    const gate = amoyGuard(t, "session", {
      check: async () => {}, mints: [], receipt: async () => assert.fail(),
    }, history.save, () => {}, () => {}, async () => true);
    gate.arm();
    const { post, first } = await ready();
    const ask = () => gate.post(routes.sign, first, async () => { signs++; return signed(); });
    await ask();
    await assert.rejects(gate.post(routes.relay, post, async () => reply, () => { releases++; }));
    assert.deepEqual(messages, ["Reconcile the relay transaction. Report write failed. " + hash]);
    assert.ok(history.failedWrite());
    assert.throws(() => history.finish("reconcile", "reconcile"));
    await assert.rejects(ask());
    assert.deepEqual({ releases, signs }, { releases: 0, signs: 1 });
    assert.match(gate.reason(), /reconcile/);
  }
});

test("only verified settlement can turn a failure into a page result", async () => {
  const { settlement } = await import("./amoy-run.mts");
  for (const error of ["final owner mismatch", "unavailable balance", "wrong debit"]) {
    await assert.rejects(settlement(async () => { throw new Error(error); }, () => {}, "visitor"), new RegExp(error));
  }
  await assert.rejects(settlement(async () => {}, () => { throw new Error("guard stopped"); }, "page"));
  assert.equal(await settlement(async () => {}, () => {}, "visitor"), "visitor result missing");
  assert.equal(await settlement(async () => {}, () => {}, "page"), "payment settled, page check failed");
  assert.equal(await settlement(async () => {}, () => {}), "passed");
});

test("the Amoy account needs readable zero balances on both mainnets before payment", async () => {
  const { amoyMainnets } = await import("./amoy-run.mts");
  const env = { E2E_RPC_MAINNET: "https://eth.invalid", E2E_RPC_POLYGON: "https://polygon.invalid" };
  for (const bad of ["none", "wrong network", "unavailable", "native", "token"]) {
    let calls = 0;
    const run = amoyMainnets(account, env, async (url, method, params) => {
      const polygon = url === env.E2E_RPC_POLYGON;
      if (method === "eth_chainId") return polygon && bad !== "wrong network" ? "0x89" : "0x1";
      if (method === "eth_getBalance") return bad === "native" ? "0x1" : "0x0";
      calls++;
      assert.equal(method, "eth_call");
      assert.ok(JSON.stringify(params).includes(account.slice(2)));
      if (bad === "unavailable") throw new Error();
      return polygon && bad === "token" ? hash : zeroHash;
    });
    if (bad === "none") { await run; assert.equal(calls, 5); }
    else await assert.rejects(run, /mainnet/);
  }
});

test("web Credits check waits for the loaded balance on both views and skips earlier holds and older sites", async () => {
  const { heldNote, checksHeld } = await import("./amoy-pages.mts");
  for (const id of ["UC-02b", "UC-04e", "UC-07j", "UC-07k"]) assert.ok(checksHeld(id));
  for (const id of ["IW-21", "UC-32h", "UC-01i"]) assert.ok(!checksHeld(id));
  for (const where of ["absent", "first", "reload", "older", "pending"]) {
    let reloads = 0, loaded = 0;
    const page = {
      getByTestId: (id: string) => ({
        first() { return this; },
        waitFor: async () => { assert.equal(id, "navbar-credits"); loaded++; },
        count: async () => {
          assert.equal(id, "held-credits");
          assert.equal(loaded, reloads + 1);
          return Number(where === (reloads ? "reload" : "first"));
        },
      }),
      reload: async () => { reloads++; },
    };
    const seen = await heldNote(page as never, where !== "older", where === "pending");
    const skipped = where === "older" || where === "pending";
    assert.equal(reloads, skipped ? 0 : 1);
    assert.equal(seen.failed, where === "first" || where === "reload");
    assert.equal(seen.skipped, skipped);
    if (skipped) assert.match(seen.note, /not checked/);
  }
  const { gate } = fixture({ ...pins("UC-02b"), freeCents: 100 });
  gate.balance({ usd: { balanceCents: 90, held: { cents: 10 } } });
  gate.balance({ usd: { balanceCents: 100 } });
  gate.arm();
  assert.ok(gate.earlierHold());
});

test("Credits settle once for the exact order, held balance and debit, including both test pack returns", async () => {
  for (const id of ["UC-02b", "UC-07j", "UC-04e", "UC-07k"]) {
    const card = id === "UC-04e" || id === "UC-07k", cart = id.startsWith("UC-07");
    const t = { ...pins(id), manaWei: "0", freeCents: card ? 0 : 100, items: cart ? ["0", "1"] : ["0"] };
    const events: string[] = [];
    let input: Hex = "0x";
    const tx = { from: t.relay, to: contracts(t).credits, blockNumber: 7n, blockHash: code };
    const tokens = t.items.map(id => (BigInt(id) << 216n) + 1n);
    const rpc = {
      getBlockNumber: async () => 8n, chain: { id: 80002 }, getChainId: async () => 80002,
      getBlock: async () => ({ number: 7n, hash: code }), getTransactionCount: async () => 0,
      getBalance: async () => 0n, getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
      getTransaction: async () => ({ ...tx, hash, input, chainId: 80002, value: 0n }),
      waitForTransactionReceipt: async () => {
        events.push("receipt");
        const logs = tokens.map(tokenId => ({ address: t.collection, data: "0x", transactionHash: hash, blockNumber: 7n,
          topics: encodeEventTopics({ abi: erc721Abi, eventName: "Transfer", args: { from: zeroAddress, to: account, tokenId } }) }));
        return { ...tx, status: "success", gasUsed: 2n, effectiveGasPrice: 3n, transactionHash: hash, logs };
      },
      readContract: async ({ functionName, address }: { functionName: string; address: Hex }) => {
        if (functionName === "ownerOf") return account;
        if (functionName === "isApprovedForAll") return false;
        return functionName === "getNonce" && address === tx.to ? 1n : 0n;
      },
    };
    const chain = monitor(t, rpc as unknown as ChainClient);
    const gate = amoyGuard(t, "session", { ...chain, check: async () => {} }, (_, update) => {
      if (update.hash) events.push("saved");
    }, () => {}, () => {}, async () => true);
    const balance = (balanceCents: number, held = 0) => gate.balance({ usd: { balanceCents, held: { cents: held } } });
    balance(t.freeCents);
    gate.arm();
    const cents = 30 * t.items.length;
    gate.price(cents);
    if (card) {
      const orderId = "ord_" + "b".repeat(64);
      await gate.post(routes.pack, { packId: "credits_usd_5", source: "website" }, async () =>
        ({ status: 201, body: { orderId, url: "https://checkout.stripe.com/c/pay/cs_test_one" } }));
      const home = new URL(origin + (cart ? "/shop/cart" : "/shop/credits") + "?order=" + orderId);
      assert.equal(gate.returnsTo(home), true);
      assert.equal(gate.returnsTo(new URL(home.href + "a")), false);
      const credited = { status: "credited", creditsGranted: 50, newBalance: 50 };
      assert.throws(() => gate.order(routes.pack + "/other", credited));
      gate.order(routes.pack + "/" + orderId, credited);
      balance(500);
    }
    const value = one * BigInt(t.items.length);
    const expires = Math.floor(Date.now() / 1000) + 300;
    const body = { source: "website", shopCheckout: cart ? "cart" : "buy_now",
      items: t.items.map(itemId => ({ contractAddress: t.collection, itemId, usdPriceCents: 29 })) };
    await gate.post(routes.reserve, body, async () => ({ status: 201, body: {
      credit: { id: hash, amount: String(value), availableAmount: String(value), contract: contracts(t).credits, signature: synthetic, expiresAt: expires },
      maxCreditedValue: String(value), usdCents: cents,
    } }));
    const buy = encodeFunctionData({ abi: CALLS, functionName: "buy", args: [t.items.map(item => ({
      collection: t.collection, ids: [BigInt(item)], prices: [one], beneficiaries: [account],
    }))] });
    const data = encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{
      credits: [{ value, expiresAt: BigInt(expires), salt: hash }], creditsSignatures: [synthetic],
      externalCall: { target: STORE, selector: buy.slice(0, 10) as Hex, data: ("0x" + buy.slice(10)) as Hex,
        expiresAt: BigInt(expires - 300 + 86400), salt: code },
      customExternalCallSignature: "0x", maxUncreditedValue: 0n, maxCreditedValue: value,
    }] });
    await gate.post(routes.sign, request(envelope(t, "credits", data, false)), signed);
    input = relayData(account, data, signature, true);
    await gate.post(routes.relay, { transactionData: { from: account, params: [contracts(t).credits, input] } }, success);
    await chain.check(false);
    assert.deepEqual(chain.mints, tokens.map(String));
    await gate.post(routes.submitted, { salts: [hash], txHash: hash }, async () => ({ status: 200, body: {} }));
    const after = (card ? 500 : 100) - cents;
    balance(after, cents);
    assert.throws(() => gate.finish());
    balance(after - 10);
    assert.throws(() => gate.finish());
    balance(after);
    gate.finish();
    assert.deepEqual(events, ["saved", "receipt"]);
  }
});

test("the order click can finish before the reply binds the card page", async () => {
  const { act } = await import("./amoy-pages.mts");
  const { protectAmoy } = await import("./amoy-routes.mts");
  for (const id of ["UC-04e", "UC-07k"]) for (const mode of ["slow", "refused", "held"]) {
    const cart = id === "UC-07k";
    const t = { ...pins(id), manaWei: "0", items: cart ? ["0", "1"] : ["0"] };
    const events: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const gate = amoyGuard(t, "session", { check: async () => { if (mode !== "slow") await slow; }, mints: [], receipt: async () => assert.fail() },
      () => {}, () => {}, () => {}, undefined, { dry: mode === "held" });
    gate.balance({ usd: { balanceCents: 0 } });
    let handle!: (route: unknown) => Promise<void>;
    let reply: Promise<void> | undefined;
    let url = origin + "/shop";
    const checkout = "https://checkout.stripe.com/c/pay/cs_test_example";
    const context = { on() {}, routeWebSocket() {}, pages: () => [page],
      route: (_: string, handler: typeof handle) => { handle = handler; } };
    const main = { page: () => page };
    const element = (testId: string) => ({
      first() { return this; }, nth() { return this; }, count: async () => 2, waitFor: async () => {},
      innerText: async () => testId.endsWith("insufficient") ? "You need to buy 3 Credits" : "50 Credits",
      click: async () => {
        if (testId !== (cart ? "cart-checkout-topup" : "buy-modal-topup")) return;
        events.push("click");
        reply = handle({
          request: () => ({ method: () => "POST", frame: () => main, url: () => origin + routes.pack, isNavigationRequest: () => false,
            headers: () => ({ "content-type": "application/json" }), postData: () => JSON.stringify({ packId: "credits_usd_5", source: "website" }) }),
          fetch: async () => {
            if (mode === "slow") await slow;
            events.push("reply");
            return { status: () => mode === "refused" ? 403 : 201, json: async () => ({ orderId: "ord_" + "b".repeat(64), url: checkout }) };
          },
          abort: async () => { events.push("abort"); },
          fulfill: async () => { url = checkout; events.push("delivered"); },
        });
      },
    });
    const page = {
      url: () => url, context: () => context, mainFrame: () => main,
      video: () => { events.push("binding"); return null; },
      goto: async (target: string) => { url = target; },
      locator: element, getByRole: element, getByTestId: element,
      frames: () => { if (!events.includes("card page")) events.push("card page"); throw new Error("stop at the empty test form"); },
    };
    await protectAmoy(page as never, t, gate);
    let ended = false;
    const stages: string[] = [];
    const acting = act(page as never, t, gate, async () => {}, async () => {}, async () => {}, name => stages.push(name))
      .catch(() => {}).finally(() => { ended = true; });
    await new Promise(resolve => setImmediate(resolve));
    try {
      assert.deepEqual(events, ["click"]);
      assert.deepEqual(stages.slice(-3), ["opening the purchase", "reading the pack", "waiting for the test checkout"]);
      assert.equal(ended, false, "still waiting for the order decision");
    } finally { release(); }
    await Promise.all([acting, reply]);
    assert.deepEqual(events, mode === "slow" ? ["click", "reply", "binding", "delivered", "card page"] :
      mode === "held" ? ["click", "abort"] : ["click", "reply", "abort"]);
    assert.equal(gate.held(), mode === "held");
  }
});

test("a rehearsal waits for the current judgment even if the page throws first", async () => {
  const { rehearsal } = await import("./amoy-run.mts");
  let release!: () => void, sent = false;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const t = pins();
  const gate = amoyGuard(t, "session", { check: async () => {}, mints: [], receipt: async () => assert.fail() },
    () => {}, () => {}, () => {}, undefined, { dry: true, before: async () => slow });
  gate.arm();
  const judging = gate.post(routes.sign, request(await approval(t)), async () => { sent = true; return signed(); }).catch(() => {});
  let done = false;
  const result = rehearsal(Promise.reject(new Error("page ended")), gate).finally(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  release();
  await Promise.all([judging, result]);
  assert.ok(gate.held() && !sent);
});

test("an order without a checkout binding stops at the deadline", async () => {
  const { gate } = fixture({ ...pins("UC-04e"), manaWei: "0" });
  gate.balance({ usd: { balanceCents: 0 } });
  gate.arm();
  gate.price(30);
  await gate.post(routes.pack, { packId: "credits_usd_5", source: "website" }, async () =>
    ({ status: 201, body: { orderId: "ord_" + "b".repeat(64), url: "https://checkout.stripe.com/c/pay/cs_test_one" } }));
  await assert.rejects(gate.waitForCheckout(10));
  assert.equal(gate.reason(), "test checkout timed out");
  assert.throws(() => gate.bound());
});

test("both windows load only public item thumbnails without browser headers, cookies or redirects", async t => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(init);
    return new Response("image", { headers: { "content-type": "image/png", "set-cookie": "ignore" } });
  });
  const image = (zone: string, chain: string) =>
    `https://peer.decentraland.${zone}/lambdas/collections/contents/urn:decentraland:${chain}:collections-v2:${pins().collection}:0/thumbnail`;
  const amoy = image("zone", "amoy");
  for (const visitor of [false, true]) {
    const { gate } = fixture();
    let handle!: (route: unknown) => Promise<void>;
    const context = { on() {}, routeWebSocket() {}, route: (_: string, fn: typeof handle) => { handle = fn; } };
    const main = { page: () => page };
    const page = { context: () => context, mainFrame: () => main, url: () => origin + "/shop/overview" };
    await protectAmoy(page as never, pins(), gate, visitor);
    let forwards = 0;
    async function read(url: string, resource = "image") {
      let result: unknown;
      await handle({
        request: () => ({ method: () => "GET", frame: () => main, url: () => url, isNavigationRequest: () => false,
          resourceType: () => resource, headers: () => ({ authorization: "private", cookie: "private" }) }),
        abort: async () => {}, fetch: async () => { forwards++; },
        fulfill: async (value: unknown) => { result = value; },
      });
      return result;
    }
    for (const url of [amoy, image("org", "matic")])
      assert.deepEqual(await read(url), { status: 200, contentType: "image/png", body: Buffer.from("image") });
    for (const url of [amoy + "?id=1", image("org", "amoy"), image("invalid", "amoy"), amoy + "/other"])
      assert.equal(await read(url), undefined);
    assert.equal(await read(amoy, "fetch"), undefined);
    assert.equal(forwards, 0);
    assert.ok(gate.active());
  }
  assert.equal(calls.length, 4);
  for (const init of calls) {
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers, undefined);
  }
});

test("a cancelled anonymous quote does not lose the signed session's MANA quote or disclose its contents", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  const { amoyReport } = await import("./amoy-report.mts");
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "amoy-"));
  try {
    const t = pins();
    const history = amoyReport(dir, t.id, origin, true);
    const { gate } = fixture(t);
    let handle!: (route: unknown) => Promise<void>;
    let failed!: (req: unknown) => void;
    const context = {
      on(event: string, callback: typeof failed) { if (event === "requestfailed") failed = callback; },
      routeWebSocket() {}, route: (_: string, fn: typeof handle) => { handle = fn; },
    };
    const main = { page: () => page };
    const page = { context: () => context, mainFrame: () => main, url: () => origin + "/shop/item/0" };
    await protectAmoy(page as never, t, gate, false, history.readFailed);
    const asset = { chainId: 80002, contract: t.collection, token: { kind: "item", itemId: "0" } };
    const postData = JSON.stringify({ lines: [{ asset, listing: { acquisition: "store" }, quantity: 1 }] });
    const amount = String(one), token = AMOY.mana, quotedAt = Date.now();
    const bytes = Buffer.from(JSON.stringify({ quotedAt, offers: [{
      asset, kind: "wearable", sale: "primaryMint", bundle: false, quotedAt, available: 2,
      eligibility: { allowed: ["mana"], reasons: [], default: "mana", guidance: null },
      quotes: [{ method: "mana", amount }], unavailable: [],
      settlement: [{ method: "mana", key: { method: "mana", chainId: 80002, contract: STORE, call: { kind: "storeBuy" } } }],
      mana: { chainId: 80002, venue: STORE, token, amount, nativeGasRequired: false,
        allowance: { token, spender: STORE, amount }, approval: null, call: { to: STORE, data: storeCall(t) },
        gas: { estimate: 200000, source: "static", gasPriceWei: null, feeWei: null, detail: null },
        balances: { wallet: account, mana: t.manaWei, native: "0" }, checks: [], executable: true,
        freshness: { source: "collections", ready: true, verdict: null }, fingerprint: null },
    }] }));
    const path = "/shop-api/v1/purchase-offers";
    const { signedHeaders } = await import("./signed.mts");
    const { generatePrivateKey } = await import("viem/accounts");
    const headers = await signedHeaders(generatePrivateKey(), "POST", "/v1/purchase-offers", quotedAt, { walletKind: "web2" });
    let forwards = 0;
    async function read(mode: string, status = 200, target = path) {
      const req = {
        method: () => target.startsWith(path) ? "POST" : "GET", frame: () => main, url: () => origin + target,
        isNavigationRequest: () => false, resourceType: () => "fetch", postData: () => postData,
        headers: () => mode === "cancel" ? {} : headers,
      };
      const response = { status: () => status, ok: () => status === 200, body: async () => bytes };
      let delivered: unknown;
      await handle({
        request: () => req, abort: async () => {},
        fetch: async (options: unknown) => {
          forwards++;
          if (mode === "timeout") throw new Error("private");
          if (mode === "signed") assert.deepEqual(options, { maxRedirects: 0, maxRetries: 0, timeout: 60000, postData });
          return response;
        },
        fulfill: async (result: unknown) => {
          if (mode === "cancel") throw new Error("private");
          delivered = result;
        },
      });
      if (mode === "cancel" || mode === "page failed") failed?.(req);
      return { delivered, response };
    }
    await read("cancel");
    const { delivered, response } = await read("signed");
    assert.deepEqual(delivered, { response });
    assert.equal((delivered as { response: unknown }).response, response);
    assert.deepEqual(await (delivered as { response: typeof response }).response.body(), bytes);
    await read("timeout");
    await read("page failed");
    await read("unavailable", 503, "/shop-api/v2/contracts/" + account + "/items?private");
    assert.ok(gate.active());
    await read("denied", 200, path + "?private");
    assert.equal(forwards, 5);
    assert.ok(!gate.active());
    history.finish("blocked", "refused");
    const saved = readFileSync(join(dir, "run.json"), "utf8");
    const notes: string[] = JSON.parse(saved).steps[0].notes;
    assert.deepEqual(notes.map(note => note.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, "")), [
      "purchase-offers — no answer", "purchase-offers — no answer", "purchase-offers — no answer",
      "contracts — HTTP 503", "purchase-offers — stopped by the guard",
    ]);
    for (const secret of [account, t.collection, headers["x-identity-auth-chain-2"], "private", "x-identity", "storeBuy"])
      assert.ok(!saved.includes(secret));
  } finally { rmSync(dir, { recursive: true }); }
});

test("only the exact Amoy listing and owner reads reach the Shop", async () => {
  const { requestKind } = await import("./email-gate.mts");
  const kind = (url: string, method = "GET", id = "amoy-relay") =>
    requestKind(new URL(url), origin, method, undefined, id, "fetch");
  for (const path of ["/shop-api/v3/catalog/unified", "/shop-api/v1/owners"]) {
    const url = origin + path;
    assert.equal(kind(url), "public");
    assert.equal(kind(url + "?first=5&contractAddress=" + pins().collection + "&itemId=0"), "public");
    for (const other of [url + "/", url + "/top", url + "-other", "https://other.invalid" + path, url + "#fragment"])
      assert.equal(kind(other), "deny");
    for (const method of ["HEAD", "POST", "PUT", "DELETE"]) assert.equal(kind(url, method), "deny");
    for (const id of ["login", "UC-43h"]) assert.equal(kind(url, "GET", id), "deny");
  }
});

test("blocked Shop reads have fixed names in the report without the item, address or query", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  const { amoyReport } = await import("./amoy-report.mts");
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "amoy-"));
  try {
    const history = amoyReport(dir, "UC-01i", origin, true);
    for (const visitor of [false, true]) {
      const { gate } = fixture();
      let handle!: (route: unknown) => Promise<void>;
      const context = { on() {}, routeWebSocket() {}, route: (_: string, fn: typeof handle) => { handle = fn; } };
      const main = { page: () => page };
      const page = { context: () => context, mainFrame: () => main, url: () => origin + "/shop/item/0" };
      await protectAmoy(page as never, pins(), gate, visitor, history.readFailed);
      const sent: string[] = [], blocked: string[] = [];
      const allowed = ["/shop-api/v3/catalog/unified", "/shop-api/v1/owners"];
      const refused = ["/camera-reel/api/wearables/private-item/images", "/internal/creators-speed-probe",
        "/shop-api/v3/catalog/importable", "/shop-api/v3/catalog/trending", "/shop-api/v1/owners/top", "/shop-api/v1/users/" + account + "/purchases",
        "/shop-api/v1/private-label"];
      for (const path of [...allowed, ...refused]) {
        const req = { method: () => "GET", frame: () => main, url: () => origin + path + "?private-query=" + account,
          resourceType: () => "fetch", isNavigationRequest: () => false };
        await handle({
          request: () => req, abort: async () => { blocked.push(path); },
          fetch: async () => { sent.push(path); return { status: () => 503, ok: () => false }; },
          fulfill: async () => {},
        });
      }
      assert.deepEqual(sent, allowed);
      assert.deepEqual(blocked, refused);
      assert.ok(gate.active());
    }
    history.finish("blocked", "page unavailable");
    const saved = readFileSync(join(dir, "run.json"), "utf8");
    const notes: string[] = JSON.parse(saved).steps[0].notes;
    const expected = ["unified — HTTP 503", "owners — HTTP 503",
      ...["camera-reel", "creators-speed-probe", "importable", "trending", "owners/top", "purchases", "other Shop read"]
        .map(name => name + " — stopped by the guard")];
    assert.deepEqual(notes.map(note => note.slice(note.indexOf(" ") + 1)), [...expected, ...expected]);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.match(html, /importable — stopped by the guard/);
    for (const secret of [account, "private-item", "private-query", "private-label"])
      assert.ok(!saved.includes(secret) && !html.includes(secret));
  } finally { rmSync(dir, { recursive: true }); }
});

test("an item warning explains the stopped purchase without pressing retry or copying page text", async () => {
  const { amoyReport } = await import("./amoy-report.mts");
  const dir = mkdtempSync(join(tmpdir(), "amoy-"));
  try {
    for (const [visible, expected] of [
      ["payment-outage", "The Shop showed a payment or price warning"],
      ["item-error", "The Shop didn't load the item"], ["none", undefined],
    ]) {
      const history = amoyReport(dir, "UC-01i", origin, true);
      const page = { url: () => origin + "/shop/item/0", getByTestId: (id: string) => ({ isVisible: async () => id === visible }) };
      assert.equal(await history.pageStopped(page as never, "opening the purchase"), expected);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("permission pins require the exact decimal allowances for both spenders", () => {
  for (const field of ["storeWei", "marketWei"]) {
    for (const value of [undefined, 0, "00", "-1", "1", String(maxUint256 + 1n)])
      assert.throws(() => validate({ ...pins(), [field]: value }, "UC-01i", origin));
  }
  for (const value of ["0", "1", String(one)]) {
    assert.throws(() => validate({ ...pins("UC-16h"), market: true, marketWei: value }, "UC-16h", origin));
    assert.throws(() => validate({ ...pins("UC-21f"), store: true, storeWei: value }, "UC-21f", origin));
  }
});

for (const resale of [false, true]) {
  const grant = resale ? "market" : "store";
  const action = resale ? "resale" : "buy";
  test(action + " reduces only its own allowance by the exact price and the next case starts from it", async () => {
    const t = pins(resale ? "UC-11g" : "UC-01i");
    const spender = contracts(t)[grant];
    const site = async () => ({ origin, commit: t.commit, payTo: t.relay });
    let block = 7n, head = block, spent = 0n, allowed = maxUint256, waiting = 0, lag = false;
    const tx = () => ({ from: t.relay, to: spent ? spender : AMOY.mana, blockNumber: block, blockHash: code });
    const rpc = {
      getBlockNumber: async () => head++, chain: { id: 80002 }, getChainId: async () => 80002,
      getBlock: async () => ({ number: block, hash: code, baseFeePerGas: 1n }), getTransactionCount: async () => 0,
      getGasPrice: async () => 1n, estimateMaxPriorityFeePerGas: async () => 1n,
      getBalance: async ({ address }: { address: Hex }) => address === account ? 0n : one,
      getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
      getTransaction: async () => ({ ...tx(), hash, input: "0x12", chainId: 80002, value: 0n }),
      waitForTransactionReceipt: async () => {
        const tokens = spent > one ? [2n, (1n << 216n) + 1n] : [1n];
        const logs = spent ? [...tokens.map(tokenId => ({ address: t.collection, data: "0x", transactionHash: hash, blockNumber: block,
          topics: encodeEventTopics({ abi: erc721Abi, eventName: "Transfer",
            args: { from: resale ? other : zeroAddress, to: account, tokenId } }) })),
          { address: AMOY.mana, data: toHex(BigInt(tokens.length) * one, { size: 32 }), transactionHash: hash, blockNumber: block,
            topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: account, to: other } }) }] : [];
        return { ...tx(), logs, status: "success", gasUsed: 2n, effectiveGasPrice: 3n, transactionHash: hash };
      },
      readContract: async ({ functionName, address, args, blockNumber }: {
        functionName: string; address: Hex; args: Hex[]; blockNumber?: bigint;
      }) => {
        if (functionName === "ownerOf") return spent && (!resale || BigInt(args[0]) === 1n) ? account : other;
        if (functionName === "balanceOf") return 5n * one - spent;
        if (functionName === "isApprovedForAll") return args[0] === other;
        if (functionName === "allowance") {
          if (lag) {
            assert.equal(blockNumber, 7n);
            lag = false;
            throw new Error("header not found");
          }
          return args[1] === spender ? allowed : 0n;
        }
        if (functionName === "getNonce" && address === AMOY.mana) return 1n;
        if (functionName === "getNonce" && address === spender && spent) return spent > one ? 2n : 1n;
        return 0n;
      },
    } as unknown as ChainClient;
    const chain = monitor(validate(t, t.id, origin), rpc, 70, site, async () => { waiting++; });
    await chain.receipt(hash, grant, "mana", "0x12", () => {});
    head = 6n;
    lag = true;
    await chain.check();
    assert.equal(waiting, 2);
    block = head = 8n;
    spent = one;
    allowed -= spent;
    const proof = await chain.receipt(hash, action, grant, "0x12", () => {});
    assert.equal(proof.manaSpentWei, String(one));
    assert.equal(t[resale ? "marketWei" : "storeWei"], String(allowed));
    await chain.check(false);
    const id = resale ? "UC-16h" : "UC-07h";
    const next = validate({ ...t, id, items: resale ? ["0"] : ["0", "1"] }, id, origin);
    if (resale) next.token = "2";
    const follow = monitor(next, rpc, 70, site);
    await follow.check();
    for (const wrong of [maxUint256, maxUint256 - one + 1n, maxUint256 - one - 1n, 0n]) {
      allowed = wrong;
      await assert.rejects(follow.check(), /permission/);
    }
    if (!resale) {
      block = head = 9n;
      spent += 2n * one;
      allowed = maxUint256 - spent;
      const cart = await follow.receipt(hash, "buy", "store", "0x12", () => {});
      assert.equal(cart.manaSpentWei, String(2n * one));
      assert.equal(next.storeWei, String(maxUint256 - 3n * one));
    }
  });
}

test("a skipped Credits notice is a note, never a passed check", async () => {
  const { amoyReport } = await import("./amoy-report.mts");
  const { hasHeldFix, heldNote } = await import("./amoy-pages.mts");
  assert.ok(!hasHeldFix("f".repeat(40)));
  const dir = mkdtempSync(join(tmpdir(), "amoy-"));
  try {
    for (const pending of [false, true]) {
      const history = amoyReport(dir, "UC-02b", origin, false);
      history.begin("credits");
      history.begin("view-credits");
      const notice = await heldNote({} as never, pending, pending);
      history.notice(notice);
      history.finish("passed", "settled");
      assert.ok(history.run.steps.at(-1)?.notes.includes(notice.note));
      assert.ok(!history.run.planned.some(s => s.name.includes("on hold")));
      assert.ok(!history.run.steps.some(s => s.name.includes("on hold")));
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("only exact background reads of known mainnet nodes are quietly aborted in the paid window", async () => {
  const { protectAmoy } = await import("./amoy-routes.mts");
  const read = { id: 1, method: "eth_getBalance", params: [account, "latest"], jsonrpc: "2.0" };
  const write = { ...read, method: "eth_sendRawTransaction" };
  const node = "https://rpc.decentraland.org/mainnet";
  for (const [url, body, quiet] of [
    [node, read, true], ["https://rpc.decentraland.org/polygon", [read, read], true],
    ["https://ethereum-rpc.publicnode.com/", read, true], [node + "?x", read, false],
    ["https://other.invalid/mainnet", read, false], [node, [], false], [node, [read, write], false],
    [node, write, false], [node, { ...read, extra: true }, false], [node, { ...read, method: "personal_sign" }, false],
  ] as const) {
    const { gate } = fixture();
    let handle!: (route: unknown) => Promise<void>;
    const context = { on() {}, routeWebSocket() {}, route: (_: string, fn: typeof handle) => { handle = fn; } };
    const main = { page: () => page };
    const page = { context: () => context, mainFrame: () => main, url: () => origin + "/shop" };
    await protectAmoy(page as never, pins(), gate);
    let forwards = 0, aborts = 0;
    await handle({
      request: () => ({ method: () => "POST", frame: () => main, url: () => url, isNavigationRequest: () => false,
        resourceType: () => "fetch", postData: () => JSON.stringify(body) }),
      abort: async () => { aborts++; }, fetch: async () => { forwards++; },
    });
    assert.equal(aborts, 1);
    assert.equal(forwards, 0);
    assert.equal(gate.active(), quiet);
  }
});

/** A window of a paid run, and what its guard does with each request. */
async function guardedPage(t: Pins, at: () => string, gate: ReturnType<typeof amoyGuard>) {
  const { protectAmoy } = await import("./amoy-routes.mts");
  let handle!: (route: unknown) => Promise<void>;
  const context = { on() {}, routeWebSocket() {}, pages: () => [page], close: async () => {},
    route: (_: string, fn: typeof handle) => { handle = fn; } };
  const main = { page: () => page };
  const page = { context: () => context, mainFrame: () => main, url: at, video: () => null };
  const close = await protectAmoy(page as never, t, gate);
  async function ask(url: string, answer: (options: { timeout: number }) => Promise<unknown>, { method = "GET", body = "{}", frame = main as object } = {}) {
    const did = { aborted: false, delivered: false };
    await handle({
      request: () => ({ method: () => method, url: () => url, frame: () => frame === main ? main : { page: () => page }, resourceType: () => "fetch",
        isNavigationRequest: () => false, headers: () => ({ "content-type": "application/json" }), postData: () => body, postDataBuffer: () => Buffer.from(body) }),
      fetch: answer, abort: async () => { did.aborted = true; }, fulfill: async () => { did.delivered = true; },
    });
    return did;
  }
  return { ask, close };
}

test("a paid relay call may take as long as the relay itself, and other requests keep the shorter limit", async () => {
  const { RELAY_MS } = await import("./actor.mts");
  assert.ok(RELAY_MS > (150 * 800) + 5_000 + 60_000);
  const t = pins();
  const { gate } = fixture(t);
  gate.arm();
  const { ask } = await guardedPage(t, () => origin + "/shop/item/0", gate);
  const limits: number[] = [];
  const reply = (body: object) => async ({ timeout }: { timeout: number }) => (limits.push(timeout), { status: () => 200, json: async () => body });
  const typed = await approval(t);
  await ask(origin + routes.sign, reply({ signature }), { method: "POST", body: JSON.stringify(request(typed)) });
  const input = relayData(account, await exactCall(t, "store", "0x"), signature, false);
  await ask(origin + routes.relay, reply({ ok: true, txHash: hash }), { method: "POST",
    body: JSON.stringify({ transactionData: { from: account, params: [AMOY.mana, input] } }) });
  assert.deepEqual(limits, [60_000, RELAY_MS]);
  assert.ok(gate.active());
});

test("closing waits for the relay's answer, also after the page gave up", async () => {
  const { gate } = fixture();
  gate.arm();
  await gate.post(routes.sign, request(await approval(pins())), signed);
  let answer!: (value: Awaited<ReturnType<typeof success>>) => void;
  const input = relayData(account, await exactCall(pins(), "store", "0x"), signature, false);
  const posting = gate.post(routes.relay, { transactionData: { from: account, params: [AMOY.mana, input] } },
    () => new Promise(resolve => { answer = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  let drained = false;
  const draining = gate.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  answer(await success());
  await Promise.all([posting, draining]);
  assert.ok(drained);
});

test("a submission that starts while the windows close never leaves and doesn't change the result", async () => {
  const t = pins();
  const { gate } = fixture(t);
  gate.arm();
  const { ask, close } = await guardedPage(t, () => origin + "/shop/item/0", gate);
  let sent = 0;
  for (const next of [() => gate.close(), close]) {
    await next();
    const late = await ask(origin + routes.sign, async () => { sent++; return { status: () => 200, json: async () => ({ signature }) }; },
      { method: "POST", body: JSON.stringify(request(await approval(t))) });
    assert.deepEqual(late, { aborted: true, delivered: false });
    assert.equal(sent, 0);
    assert.ok(gate.active());
    assert.equal(gate.reason(), "");
  }
});

test("closing waits for the call in flight and refuses the next one", async () => {
  const { gate } = fixture();
  gate.arm();
  await gate.post(routes.sign, request(await approval(pins())), signed);
  let answer!: (value: Awaited<ReturnType<typeof success>>) => void;
  const input = relayData(account, await exactCall(pins(), "store", "0x"), signature, false);
  const posting = gate.post(routes.relay, { transactionData: { from: account, params: [AMOY.mana, input] } },
    () => new Promise(resolve => { answer = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const closed = gate.close();
  answer(await success());
  await Promise.all([posting, closed]);
  await assert.rejects(gate.post(routes.sign, request(await approval(pins())), signed));
  assert.ok(gate.active());
});

test("a lost background request of Stripe's page ends alone, and a redirect still ends the run", async () => {
  const t = { ...pins("UC-04e"), manaWei: "0" };
  const { gate } = fixture(t);
  gate.balance({ usd: { balanceCents: 0 } });
  gate.arm();
  gate.price(30);
  const checkout = "https://checkout.stripe.com/c/pay/cs_test_one";
  await gate.post(routes.pack, { packId: "credits_usd_5", source: "website" }, async () =>
    ({ status: 201, body: { orderId: "ord_" + "b".repeat(64), url: checkout } }));
  const { ask } = await guardedPage(t, () => checkout, gate);
  const lost = await ask("https://m.stripe.com/6", async () => { throw new Error("reset"); }, { method: "POST" });
  assert.deepEqual(lost, { aborted: true, delivered: false });
  assert.ok(gate.active());
  assert.ok((await ask("https://m.stripe.com/6", async () => ({ status: () => 200 }), { method: "POST" })).delivered);
  await ask("https://m.stripe.com/6", async () => ({ status: () => 302 }), { method: "POST" });
  assert.ok(!gate.active());
});

test("a balance read cut by closing the windows leaves the settled purchase alone", async () => {
  for (const closes of [true, false]) {
    const t = pins();
    const { gate } = fixture(t);
    gate.arm();
    const { ask, close } = await guardedPage(t, () => origin + "/shop/item/0", gate);
    let fail!: (error: Error) => void, reading!: () => void;
    const read = new Promise<void>(resolve => { reading = resolve; });
    const asked = ask(origin + "/shop-api/v1/users/" + account + "/credits", async () => ({ status: () => 200, ok: () => true,
      json: () => new Promise((_, reject) => { fail = reject; reading(); }) }));
    await read;
    const closing = closes ? close() : undefined;
    fail(new Error("closed"));
    assert.ok((await asked).aborted);
    await closing;
    assert.equal(gate.active(), closes);
  }
});

test("an empty Credits balance stops the run while its windows are open", async () => {
  const t = pins();
  const { gate } = fixture(t);
  gate.arm();
  const { ask } = await guardedPage(t, () => origin + "/shop/item/0", gate);
  assert.ok((await ask(origin + "/shop-api/v1/users/" + account + "/credits", async () => ({ status: () => 200, ok: () => true, json: async () => null }))).aborted);
  assert.equal(gate.active(), false);
});

test("an item picture from the site itself passes in both email guards", async () => {
  const { requestKind } = await import("./email-gate.mts");
  const picture = origin + "/lambdas/collections/contents/urn:decentraland:amoy:collections-v2:" + pins().collection + ":0/thumbnail";
  for (const id of ["amoy-relay", "UC-43h"]) assert.equal(requestKind(new URL(picture), origin, "GET", undefined, id, "image"), "public");
  assert.equal(requestKind(new URL(picture), origin, "POST", {}, "amoy-relay"), "deny");
  const { gate } = fixture();
  const { ask } = await guardedPage(pins(), () => origin + "/shop", gate);
  assert.ok((await ask(picture, async () => ({ status: () => 200, ok: () => true }))).delivered);
  assert.ok(gate.active());
});

test("a refused request to the Shop never names its host", async () => {
  const t = pins();
  const { gate } = fixture(t);
  const { ask } = await guardedPage(t, () => origin + "/shop", gate);
  await ask(origin + "/unknown", async () => assert.fail(), { method: "POST" });
  assert.equal(gate.reason(), "unknown request to Shop");
});

test("a paid run releases its lock only when it settled or sent nothing", async t => {
  const { runAmoy } = await import("./amoy-run.mts");
  const { existsSync, readdirSync, readFileSync, writeFileSync } = await import("node:fs");
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const debug = ["DEBUG", "PWDEBUG", "NODE_DEBUG"].map(name => [name, process.env[name]] as const);
  for (const [name] of debug) delete process.env[name];
  const id = "UC-21f";
  const signer = privateKeyToAccount(toHex(1, { size: 32 }));
  const from = signer.address.toLowerCase() as Hex;
  try {
    for (const [mode, passes, locked, says] of [
      ["passes", true, false, "passed"],
      ["gas", false, false, "blocked — gas price"],
      ["login", false, false, "blocked — isolated email login"],
      ["gas at login", false, false, "blocked — gas price"],
      ["login of another account", false, false, "blocked — login account"],
      ["login once", true, false, "passed"],
      ["chain silent at login", true, false, "passed"],
      ["page closes, then no check", false, false, "blocked"],
      ["chain silent, then no code", false, false, "blocked — isolated email login"],
      ["lost reply", false, true, "reconcile — no relay reply for revoke"],
      ["wrong balance", false, true, "reconcile"],
      ["stopped while the relay sends", false, true, "reconcile — unexpected request"],
      ["page", false, true, "payment settled, page check failed"],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "amoy-"));
      try {
        const file = join(dir, "case.json"), claimed = join(dir, "claims"), runs = join(dir, "runs");
        writeFileSync(file, JSON.stringify({ ...pins(id), account: from, store: true, storeWei: String(maxUint256) }));
        const chain = {
          mints: [], receipt: async () => ({ status: "success", gas: "1", costWei: "2", manaSpentWei: "0", nonces: pins().nonces, tokensMoved: 0 }),
          check: async (start = true) => {
            const { Refused } = await import("./amoy-limits.mts");
            if (start && (mode === "gas" || mode === "gas at login" && logins)) throw new Refused("gas price");
            if (start && mode.startsWith("chain silent") && logins === 1) throw Object.assign(new Error("502"), { name: "HttpRequestError" });
            if (!start && mode === "wrong balance") throw new Refused("MANA balance");
          },
        };
        const page = () => {
          const context = { on() {}, routeWebSocket() {}, route() {}, addInitScript: async () => {}, close: async () => {}, newPage: async () => window };
          const window = { context: () => context, mainFrame: () => ({}), url: () => origin + "/shop/settings", goto: async () => {}, video: () => null };
          return context;
        };
        let closed = false;
        const parts = {
          launch: async () => ({ newContext: async () => page(), close: async () => { closed = true; } }),
          mainnets: async () => {}, inspectBook: async () => {}, monitor: () => chain, claims: claimed, pause: async () => {},
          act: async (_page: unknown, t: Pins, gate: ReturnType<typeof amoyGuard>, observed: (action: "revoke") => Promise<void>, _photo: unknown, ready: () => Promise<void>) => {
            await ready();
            gate.arm();
            const data = await exactCall(t, "revoke", "0x");
            const typed = envelope(t, "mana", data, false);
            const signature = await signer.signTypedData(typed as never);
            await gate.post(routes.sign, { ...request(typed), from }, async () => ({ status: 200, body: { signature } }));
            const send = { transactionData: { from, params: [AMOY.mana, relayData(from, data, signature, false)] } };
            if (mode === "stopped while the relay sends") {
              await new Promise<void>(sending => void gate.post(routes.relay, send, async () => {
                sending();
                await new Promise(resolve => setTimeout(resolve, 20));
                return success();
              }).catch(() => {}));
              gate.stop();
              throw new Error("stopped");
            }
            await gate.post(routes.relay, send, mode === "lost reply" ? async () => { throw new Error("lost"); } : success);
            if (mode === "page") throw new Error("the page never finished");
            await observed("revoke");
          },
        };
        let logins = 0;
        const login = async (_mail: unknown, check: (address: Hex, session: string) => Promise<void>) => {
          logins++;
          if (mode === "login" || mode === "login once" && logins === 1) throw new Error("no code 123456 for tests+amoy@example.com");
          if (mode === "chain silent, then no code" && logins === 2) throw new Error("no code came to the inbox in 120 s");
          if (mode === "page closes, then no check" && logins === 2) return { address: from, storage: undefined };
          // The browser hides why a request was cut.
          await check(mode === "login of another account" ? zeroAddress : from, "session").catch(() => { throw new Error("the page never got an answer"); });
          if (mode === "page closes, then no check") throw new Error("the page closed");
          return { address: from, storage: undefined };
        };
        const env = { E2E_AMOY_CASE: file, E2E_INBOX_ADDRESS: "tests@example.com", E2E_INBOX_USER: "tests", E2E_INBOX_PASSWORD: "example", E2E_INBOX_HOST: "mail.example.com" };
        const nodes = { Amoy: { rpc: "https://rpc.invalid", chain: {} } };
        const run = () => runAmoy(id, env, origin, nodes as never, runs, 70, login as never, false, parts as never);
        assert.equal(await run(), passes, mode);
        const report = JSON.parse(readFileSync(join(runs, readdirSync(runs)[0]!, "run.json"), "utf8"));
        const last = report.steps.at(-1);
        assert.ok(String(last.error ?? last.notes.at(-1) + " passed").includes(says), mode + ": " + (last.error ?? last.notes.at(-1)));
        assert.equal(existsSync(join(claimed, "amoy-pending")), locked, mode);
        if (mode === "stopped while the relay sends") assert.equal(report.actions.revoke.hash, hash);
        assert.equal(closed, !mode.startsWith("gas") && !["login", "login of another account", "chain silent, then no code", "page closes, then no check"].includes(mode), mode);
        // A failed login is tried once more, and says why without the address or the code. A failed check ends the run.
        assert.equal(logins, mode === "gas" ? 0 : ["login", "login once", "chain silent at login", "chain silent, then no code", "page closes, then no check"].includes(mode) ? 2 : 1, mode);
        assert.equal(JSON.stringify(report).split("Login failed: another error, Error").length - 1, mode === "login" ? 2 : ["login once", "page closes, then no check"].includes(mode) ? 1 : 0, mode);
        assert.equal(JSON.stringify(report).split("Login failed: the check of the account and the chain got no answer").length - 1, Number(mode.startsWith("chain silent")), mode);
        assert.equal(JSON.stringify(report).split("Login failed: the sign-in code did not arrive").length - 1, Number(mode === "chain silent, then no code"), mode);
        assert.ok(!/123456|@example/.test(JSON.stringify(report)), mode);
        // Neither a pass nor a block makes the attempt available again.
        await assert.rejects(run(), mode);
      } finally { rmSync(dir, { recursive: true }); }
    }
  } finally {
    for (const [name, value] of debug) if (value !== undefined) process.env[name] = value;
  }
});

test("the other person's trade is shown by the Shop before its page is opened", async (t) => {
  const id = "00000000-0000-4000-8000-000000000001", pins = { origin: "https://testnet.example.com", collection: zeroAddress, token: "7" } as unknown as Pins;
  const wait = async (listing: boolean, answers: (string | null)[]) => {
    let now = 0, reads = 0;
    const fetched = t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.match(String(url), listing ? /\/v1\/nfts\?/ : /\/v1\/bids\?.*status=open/);
      const shown = answers[Math.min(reads++, answers.length - 1)];
      if (shown === null) return new Response(null, { status: 503 });
      return Response.json({ data: listing ? [{ order: shown ? { tradeId: shown } : undefined }] : { results: shown ? [{ tradeId: shown }] : [] } });
    });
    try { await shownByShop(pins, listing, id, { now: () => now, pause: async ms => void (now += ms) }); }
    finally { fetched.mock.restore(); }
    return reads;
  };
  for (const listing of [true, false]) {
    assert.equal(await wait(listing, [id]), 3);
    // Not there yet, an unanswered read, and a server that is behind another each start the count again.
    assert.equal(await wait(listing, ["", id, null, id, "", id]), 8);
    await assert.rejects(wait(listing, ["another"]), /not shown by the Shop/);
  }
});

test("the other person's trade isn't done until the Shop shows it", async (t) => {
  const key = toHex(1, { size: 32 }), trade = "00000000-0000-4000-8000-000000000001";
  t.mock.method(globalThis, "setTimeout", (done: () => void) => void queueMicrotask(done));
  for (const id of ["UC-11g", "UC-18c"] as const) {
    let reads = 0;
    const tracked: string[] = [];
    const fetched = t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({ ok: true, data: { id: trade } }, { status: 201 });
      const shown = reads++ > 1;
      return Response.json({ data: id === "UC-11g" ? [{ order: shown ? { tradeId: trade } : undefined }] : { results: shown ? [{ tradeId: trade }] : [] } });
    });
    await setupTrade({ ...pins(id), other: privateKeyToAccount(key).address }, { E2E_SELLER_KEY: key, E2E_BUYER_KEY: key }, async () => {}, trade => void tracked.push(trade))();
    fetched.mock.restore();
    assert.deepEqual([tracked, reads], [[trade], 5], id);
  }
});

test("a failed login is named without what the browser quotes", async () => {
  const { loginFailure } = await import("./amoy-run.mts");
  const late = Object.assign(new Error("waiting for tests@example.com 123456"), { name: "TimeoutError" });
  assert.deepEqual([new Error("no code came to the inbox in 120 s"), new Error("email-login-refused"), new Error("the page refuses the address: tests@example.com"), late, "text"].map(loginFailure),
    ["the sign-in code did not arrive", "email-login-refused", "the login page refused the address", "a page took too long", "another error, Error"]);
});

test("a visitor who isn't signed in finds what buys under its own name", async () => {
  const { visitor } = await import("./amoy-pages.mts");
  const sees = (shown: string[], price: string, action: "list" | "reprice" | "remove") => {
    const at = (ids: string[]) => ({
      ids, first() { return this; }, or: (other: { ids: string[] }) => at([...ids, ...other.ids]),
      waitFor: async () => { if (!ids.some(id => shown.includes(id))) throw new Error("timeout"); },
      isVisible: async () => ids.some(id => shown.includes(id)), innerText: async () => price,
    });
    let turns = 0;
    const page = { goto: async () => {}, setDefaultTimeout() {}, waitForTimeout: async () => {}, getByTestId: (id: string) => at([id]),
      locator: (css: string) => at([...css.matchAll(/data-testid="([^"]+)"/g)].map(m => m[1]!)) };
    return visitor(page as never, pins("UC-14c"), action, [], { active: () => turns++ < 2 } as never).then(() => true, () => false);
  };
  for (const buy of ["cta-sign-in", "cta-buy", "cta-buy-now"]) {
    assert.ok(await sees([buy], "1 MANA", "list"), buy);
    assert.ok(await sees([buy], "1.5 MANA", "reprice"), buy);
    assert.ok(!await sees([buy], "1 MANA", "reprice"), buy);
    assert.ok(!await sees([buy, "detail-not-for-sale"], "", "remove"), buy);
  }
  assert.ok(await sees(["detail-not-for-sale"], "", "remove"));
  assert.ok(!await sees(["detail-not-for-sale"], "", "list"));
});

test("UC-01i starts again on an account that was used, while the Store grant is off", () => {
  const used = { ...pins(), nonces: { mana: 2, market: 3, collection: 2, store: 2, credits: 2 }, operator: true, market: true, marketWei: String(2n ** 256n - 1n) };
  assert.ok(validate(used, "UC-01i", origin));
  assert.throws(() => validate({ ...used, store: true, storeWei: String(2n ** 256n - 1n) }, "UC-01i", origin), /Store permission/);
});
