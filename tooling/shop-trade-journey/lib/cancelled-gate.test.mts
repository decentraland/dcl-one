import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { encodeFunctionData, erc20Abi, maxUint256, parseEther, zeroHash, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import type { Route } from "playwright-core";
import type { Person } from "./scenarios.mts";
import { Waiting } from "./evidence.mts";
import { CANCELLED, listingStopped } from "./cases-cancelled.mts";
import { requireBehind, protectPurchase, cancellationCall, localSettings, purchaseData, singlePurchase, proveFork, verifyFork, verifySeed } from "./cancelled-gate.mts";
import { envelope } from "./polygon-relay.mts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const addr = (n: number) => ("0x" + String(n).padStart(40, "0")) as Hex;
const seller = addr(1), buyer = addr(2), contract = addr(3), relay = addr(4);
const origin = "https://127.0.0.1:8080";
const rpc = "http://127.0.0.1:8545";
const list = (s: string) => ({ E2E_LOCAL_DENY_WALLETS: s, E2E_LOCAL_DENY_WALLETS_SHA256: digest(s) });
const env = { ...list(digest(addr(9))), E2E_LOCAL_SHOP: "1", E2E_REMOTE_ORIGIN: origin, E2E_RPC_AMOY: rpc,
  E2E_RPC_SEPOLIA: rpc, E2E_LOCAL_CANCEL_PORT: "8145", E2E_LOCAL_CANCEL_TOKEN: "x".repeat(32) };
const id = "UC-12g";
const run = localSettings(id, env, seller, buyer);
const price = parseEther("1");
const seed = { caseId: id, seller, buyer, contract, relay, isolated: true, freshWallets: true, feeCapped: true,
  relayRpc: rpc, tradeId: "test-123", priceWei: price.toString(), itemId: "0", tokenId: "1", pinBlock: 12,
  pinHash: zeroHash, lastBlock: 15, foldedBlock: 15, receipt: null };
it("releases rejected helper, fork and seeded listing replies", async t => {
  let opened = 0, released = 0;
  t.mock.method(globalThis, "fetch", async () => {
    opened++;
    return new Response(new ReadableStream({ cancel() { released++; } }), { status: 503 });
  });
  await assert.rejects(run.helper("seed"), /seed/);
  assert.equal(released, 1);
  await assert.rejects(proveFork(run, seed), /refused/);
  assert.ok(opened > 1);
  assert.equal(released, opened);
  const review = CANCELLED.find(s => s.id === id)!.steps({
    sites: run.origin, item: { contract }, gas: true, localPurchase: { seed },
  } as never)[0]!;
  await assert.rejects(review.run({} as never), /seeded listing/);
  assert.equal(released, opened);
});

it("requires a checked private list and excludes either deployed wallet before login", () => {
  for (const change of [{ E2E_ENV_FILE: "" }, { E2E_LOCAL_SHOP: "0" }, list(""), list("x"), list(digest(addr(9)) + "\n"),
    list(digest(seller)), list(digest(buyer)), { E2E_LOCAL_DENY_WALLETS: undefined }, { E2E_LOCAL_DENY_WALLETS_SHA256: undefined },
    { E2E_LOCAL_DENY_WALLETS_SHA256: digest("") }, { E2E_LOCAL_CANCEL_TOKEN: "" }, { E2E_LOCAL_CANCEL_PORT: "0" }])
    assert.throws(() => localSettings(id, { ...env, ...change }, seller, buyer));
  for (const name of ["E2E_RPC_AMOY", "E2E_RPC_SEPOLIA", "E2E_REMOTE_ORIGIN"])
    for (const url of ["https://example.test", "https://127.0.0.1@example.test", "https://localhost", "https://127.1"])
      assert.throws(() => localSettings(id, { ...env, [name]: url }, seller, buyer));
  assert.throws(() => localSettings("UC-12c", env, seller, buyer));
});
it("binds the seed to the local buyer, seller, payer, relay node and listing", () => {
  verifySeed(run, seed, contract, relay);
  for (const change of [{ isolated: false }, { freshWallets: false }, { feeCapped: false }, { seller: buyer }, { buyer: seller },
    { relay: buyer }, { relayRpc: rpc + "0" }, { contract: seller }, { priceWei: "1" }, { caseId: "UC-12h" }, { tokenId: "2" }])
    assert.throws(() => verifySeed(run, { ...seed, ...change }, contract, relay));
});
it("requires the same pinned Anvil and fresh head through the Shop and runner", () => {
  const view = { version: "anvil/test", chain: AMOY.chain.id, pin: zeroHash, height: 16, hash: zeroHash };
  verifyFork(seed, view, view);
  for (const change of [{ version: "geth" }, { chain: 1 }, { pin: "bad" }, { height: 11 }, { height: 17 }, { hash: "bad" }]) {
    assert.throws(() => verifyFork(seed, view, { ...view, ...change }));
    assert.throws(() => verifyFork(seed, { ...view, ...change }, view));
  }
});
const signature = ("0x" + "33".repeat(65)) as Hex;
const asset = { assetType: 3n, contractAddress: contract, value: 1n, beneficiary: seller, extra: "0x" as Hex };
const mana = { ...asset, assetType: 1n, contractAddress: AMOY.mana, value: price };
const trade = { signer: seller, signature, sent: [asset], received: [mana], checks: { uses: 1n, expiration: 5n, effective: 0n,
  salt: zeroHash, allowedRoot: zeroHash, allowedProof: [], externalChecks: [], signerSignatureIndex: 0n, contractSignatureIndex: 0n } };
const cancel = (row = trade) => encodeFunctionData({ abi: CALLS, functionName: "cancelSignature", args: [[row]] });
const call = cancellationCall(seed, signature, cancel());
it("accepts only the exact cancelled listing, for one MANA to A, with delivery to B", () => {
  assert.equal(call, encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{ ...trade, sent: [{ ...asset, beneficiary: buyer }] }]] }));
  for (const change of [{ signer: buyer }, { signature: "0xab" as Hex }, { sent: [asset, asset] }, { sent: [{ ...asset, value: 2n }] },
    { received: [mana, mana] }, { received: [{ ...mana, beneficiary: buyer }] }, { received: [{ ...mana, value: 1n }] }])
    assert.throws(() => cancellationCall(seed, signature, cancel({ ...trade, ...change })));
  const item = { ...asset, value: 0n, assetType: 4n };
  assert.ok(cancellationCall({ ...seed, caseId: "UC-12h", tokenId: null }, signature, cancel({ ...trade, sent: [item] })));
});
const raw = purchaseData(buyer, call, 0n);
const data = envelope(buyer, call, signature, false);
const post = { transactionData: { from: buyer, params: [AMOY.marketplace, data] } };
it("only accepts the local marketplace approval for the exact amount", () => {
  const approve = (spender: Hex, amount: bigint) => encodeFunctionData({
    abi: erc20Abi, functionName: "approve", args: [spender, amount],
  });
  const expected = approve(AMOY.marketplace, maxUint256);
  singlePurchase(buyer, expected, 0n, true).claim(purchaseData(buyer, expected, 0n, true));
  for (const bad of [approve(seller, maxUint256), approve(AMOY.marketplace, maxUint256 - 1n), call])
    assert.throws(() => singlePurchase(buyer, bad, 0n, true), /isolated purchase was refused/);
});
it("consumes the one signature before an asynchronous check and allows only one exact POST", () => {
  const gate = singlePurchase(buyer, call, 0n);
  assert.throws(() => gate.post(post));
  const ok = singlePurchase(buyer, call, 0n);
  ok.claim(raw);
  assert.throws(() => ok.claim(raw));
  const once = singlePurchase(buyer, call, 0n);
  once.claim(raw);
  once.signed(signature);
  once.post(post);
  assert.throws(() => once.post(post));
  for (const wrong of [{ ...post, extra: 1 }, { transactionData: { ...post.transactionData, from: seller } },
    { transactionData: { from: buyer, params: [contract, data] } }, { transactionData: { from: buyer, params: [AMOY.marketplace, call] } }]) {
    const bad = singlePurchase(buyer, call, 0n);
    bad.claim(raw);
    bad.signed(signature);
    assert.throws(() => bad.post(wrong));
    assert.throws(() => bad.post(post));
  }
});
it("refuses changes to the typed domain, chain, types, sender, nonce or call", () => {
  for (const wrong of [{ ...raw, types: {} }, { ...raw, primaryType: "Trade" }, { ...raw, extra: true },
    ...[{ salt: zeroHash }, { name: "" }, { verifyingContract: contract }, { version: "2" }].map(change => ({ ...raw, domain: { ...raw.domain, ...change } })),
    ...[{ from: seller }, { nonce: "1" }, { functionData: cancel() }].map(change => ({ ...raw, message: { ...raw.message, ...change } }))])
    assert.throws(() => singlePurchase(buyer, call, 0n).claim(wrong));
});

it("distinguishes a fresh approval from an existing permission and repeats an indexed result", () => {
  const before = "This item is no longer available, so nothing was bought.";
  const after = "Your MANA is authorized, but this item is no longer available, so nothing was bought.";
  assert.ok(listingStopped(before) && !listingStopped(after));
  assert.ok(listingStopped(after, true) && !listingStopped(before, true));
  assert.throws(() => listingStopped("This item is no longer available."), Waiting);
  assert.throws(() => requireBehind(seed, 15n, 16n), /Trade index 15, folded 15, cancellation 15, chain 16/);
  assert.throws(() => requireBehind({ ...seed, lastBlock: 14 }, 15n, 16n), Waiting);
  requireBehind(seed, 16n, 16n);
});

it("cuts redirects, duplicate POSTs, another host, a frame and raw broadcasts across the context", async () => {
  for (const mode of ["success", "redirect", "lost", "host", "frame", "raw", "other", "second tab", "closed", "changed fork"]) {
    let handler!: (route: Route) => Promise<void>;
    let tabs = 1, fetches = 0, fulfilled = 0;
    const frame = {}, page = { url: () => origin, isClosed: () => false, mainFrame: () => frame };
    const context = { on() {}, pages: () => Array(tabs).fill(page), routeWebSocket() {},
      route(_: string, fn: typeof handler) { handler = fn; } };
    const wallet = { holds: true, chainId: () => AMOY.chain.id, address: buyer } as Person["wallet"];
    const cut: string[] = [], relayed: Promise<unknown>[] = [];
    const lock = await protectPurchase({ context, page, wallet, address: buyer, cut, relayed } as unknown as Person, run);
    if (mode === "success") {
      const held = await protectPurchase({ context: { ...context, route() {} }, page, wallet, address: buyer, cut, relayed: [] } as unknown as Person,
        localSettings("UC-12i", env, seller, buyer));
      assert.throws(() => held.arm(call, 0n, async () => {}));
      assert.equal(wallet.localPurchase, undefined);
    }
    lock.arm(call, 0n, async () => { if (mode === "changed fork") throw new Error(); });
    const sign = () => wallet.localPurchase!.beforeSign(raw);
    if (mode === "second tab") tabs++;
    if (mode === "closed") lock.close();
    if (["second tab", "closed", "changed fork"].includes(mode)) {
      await assert.rejects(sign());
      assert.equal(lock.state.signed, false);
      continue;
    }
    await sign();
    wallet.localPurchase!.signed(signature);
    const url = (mode === "host" ? "https://example.test" : origin) +
      (mode === "raw" ? "/rpc/amoy" : mode === "other" ? "/other" : "/transactions-api/v1/transactions");
    const body = mode === "raw" ? { method: "eth_sendRawTransaction" } : post;
    const attempt = () => handler({
      request: () => ({ method: () => "POST", url: () => url, headers: () => ({ "content-type": "application/json" }),
        frame: () => mode === "frame" ? {} : frame, postData: () => JSON.stringify(body), postDataJSON: () => body }),
      fetch: async (o: { maxRedirects: number; maxRetries: number }) => {
        assert.equal(o.maxRedirects, 0);
        assert.equal(o.maxRetries, 0);
        fetches++;
        if (mode === "lost") throw new Error("socket hang up");
        return { status: () => mode === "redirect" ? 307 : 400, json: async () => ({ not_sent: true, message: signature }) };
      },
      abort: async () => {}, fulfill: async () => { fulfilled++; },
    } as unknown as Route);
    await attempt();
    assert.deepEqual(await Promise.all(relayed.map(x => Promise.race([x, new Promise(done => setImmediate(done, "still waiting"))]))),
      ["success", "redirect", "lost"].includes(mode) ? [null] : []);
    if (mode === "success") {
      assert.equal(cut.length, 0);
      assert.match(lock.state.answer, /400, not_sent=true/);
      assert.ok(!JSON.stringify(lock.state).includes(signature));
      await attempt();
      assert.equal(lock.state.duplicates, 1);
      assert.deepEqual(cut, ["The Shop sent the purchase to the relay twice"]);
    }
    assert.ok(cut.length);
    assert.equal(fetches, ["success", "redirect", "lost"].includes(mode) ? 1 : 0);
    assert.equal(fulfilled, mode === "success" ? 1 : 0);
  }
});

it("intercepts the purchase POST at the context, cancels and returns the refusal without a fetch", async () => {
  let handler!: (route: Route) => Promise<void>;
  const frame = {}, page = { url: () => origin, isClosed: () => false, mainFrame: () => frame };
  const context = { on() {}, pages: () => [page], routeWebSocket() {}, route(_: string, fn: typeof handler) { handler = fn; } };
  const wallet = { holds: true, chainId: () => AMOY.chain.id, address: buyer } as Person["wallet"];
  const cut: string[] = [];
  const lock = await protectPurchase({ context, page, wallet, address: buyer, cut, relayed: [] } as unknown as Person,
    localSettings("UC-12x", env, seller, buyer));
  const events: unknown[] = [];
  lock.arm(call, 0n, async () => {}, {
    approved: async () => { events.push("approval"); },
    cancel: async () => { events.push("cancelled"); },
  });
  await wallet.localPurchase!.beforeSign(raw);
  wallet.localPurchase!.signed(signature);
  const attempt = () => handler({
    request: () => ({ method: () => "POST", url: () => origin + "/transactions-api/v1/transactions",
      headers: () => ({ "content-type": "application/json" }), frame: () => frame, postData: () => JSON.stringify(post) }),
    fetch: async () => { events.push("outbound"); }, abort: async () => { events.push("aborted"); },
    fulfill: async (o: unknown) => { events.push(o); },
  } as unknown as Route);
  await attempt();
  assert.deepEqual(cut, []);
  assert.equal(lock.state.posted, false);
  await attempt();
  assert.deepEqual(events, ["cancelled", { status: 400, json: { ok: false, not_sent: true } }, "aborted"]);
  assert.deepEqual(cut, ["The Shop sent the purchase to the relay twice"]);
});
