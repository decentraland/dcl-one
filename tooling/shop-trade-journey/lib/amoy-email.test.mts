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

import { encodeFunctionData, keccak256, maxUint256, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { amoyGuard, relayReply, reservation, routes } from "./amoy-guard.mts";
import { contracts, draft, envelope, exactCall, judge, one, relayData, storeCall } from "./amoy-intent.mts";
import { monitor, validate, type Pins } from "./amoy-chain.mts";
import { amoyPlan } from "./amoy-run.mts";
import { actionPath } from "./amoy-routes.mts";
import { CALLS } from "./asked.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { STORE } from "./stops.mts";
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
    manaWei: String(5n * one), nativeWei: "0", freeCents: 0, store: false, market: false, operator: false,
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
  assert.equal(amoyPlan("UC-02b").gas, 677000);
  assert.equal(amoyPlan("UC-07k").gas, 893000);
  assert.equal(amoyPlan("UC-07k").polAt70Gwei, "0.06251");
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
  await assert.rejects(check({}, { commit: "wrong" }), /site version/);
  await assert.rejects(check({ getTransactionCount: () => 1 }), /account nonce/);
  await assert.rejects(check({ getBalance: () => 0n }), /relay funds/);
  for (const node of [{ getChainId: () => 137 }, { getTransactionCount: () => 1 }, { getBalance: () => 0n },
    { getGasPrice: () => 70_000_000_001n }, { getCode: () => "0x13" }]) await assert.rejects(check(node));
  for (const change of [{ commit: "wrong" }, { payTo: zeroAddress }]) await assert.rejects(check({}, change));
  for (const state of [{ nonces: { ...t.nonces, mana: 1 } }, { nativeWei: "1" }, { operator: true }, { store: true }])
    await assert.rejects(check({}, {}, state));
});

test("receipt reconciliation requires the exact confirmed call, payer, nonce and permissions", async () => {
  const check = async (tx = {}, receipt = {}, advance = true) => {
    const t = pins();
    const seen: string[] = [];
    let head = 6n, nonceReads = 0;
    const chain = {
      getBlockNumber: async () => head++,
      chain: { id: 80002 }, getChainId: async () => 80002, getBalance: async () => 0n,
      getGasPrice: async () => 1n, getTransactionCount: async () => 0,
      getCode: async ({ address }: { address: Hex }) => address === account ? undefined : "0x12",
      waitForTransactionReceipt: async () => ({
        blockNumber: 7n, status: "success", gasUsed: 2n, effectiveGasPrice: 3n, transactionHash: hash, logs: [], from: t.relay, to: AMOY.mana, ...receipt,
      }),
      getTransaction: async () => ({ from: t.relay, to: AMOY.mana, hash, input: "0x12", value: 0n, chainId: 80002, ...tx }),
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
  };
  await check();
  for (const change of [{ from: account }, { input: "0x13" }, { to: other }, { value: 1n }, { chainId: 1 }])
    await assert.rejects(check(change));
  for (const change of [{ transactionHash: zeroHash }, { status: "reverted" }, { gasUsed: 0n }])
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

test("an interrupted offer cannot be replaced with a second publication or a new signer request", async () => {
  const t = pins("UC-16h");
  const { typed, post, times } = draft(t, "offer", String(Math.floor(Date.now() / 1000)), hash);
  const { gate } = fixture(t);
  gate.arm();
  await gate.post(routes.sign, request(typed), signed);
  const send = async () => { throw new Error(); };
  await assert.rejects(gate.post(routes.trade, post(signature, times), send));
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
    const page = (path: string, safe: boolean, after = path) => ({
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
    await history.photo(page(shop, true), "A");
    await history.photo(page(shop, true), "Visitor");
    const saved = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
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
