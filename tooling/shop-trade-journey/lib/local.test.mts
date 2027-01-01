import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anyCopy } from "./local-offers.mts";
import { lastOf } from "./staged.mts";
import type { Person } from "./scenarios.mts";
import { CASES, localPaidCases, localShopCases } from "./cases.mts";
import { withRentalClock } from "./cases-ethereum.mts";
import { enterAccount, leaveAccount } from "./actor.mts";
import { cartItems } from "./cases-cart.mts";
import { browseRarity, filteredCatalogue } from "./cases-browse.mts";
import { relayAcceptance } from "./cases-trade.mts";
import { grantsOf } from "./credits.mts";
import { clientAt, rpcNodes, walletTransport } from "./funding.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { accountOf, flowsOf, tierOf } from "./levels.mts";
import { onPaper } from "./scenarios.mts";

it("requires a successful relay receipt and no transaction or POL from the seller", () => {
  const before = { nonce: 1, pol: 100n, sent: 0, requests: 2, relays: 0 };
  const after = { ...before, requests: 3, relays: 1 };
  const receipt = { status: "success", gasUsed: 750n, from: AMOY.marketplace };
  assert.match(relayAcceptance(AMOY.mana, before, after, receipt), /750/);
  for (const change of [{ nonce: 2 }, { pol: 99n }, { sent: 1 }, { requests: 2 }, { requests: 4 }, { relays: 0 }, { relays: 2 }]) {
    assert.throws(() => relayAcceptance(AMOY.mana, before, { ...after, ...change }, receipt));
  }
  assert.throws(() => relayAcceptance(AMOY.mana, before, after, { ...receipt, from: AMOY.mana }));
  assert.throws(() => relayAcceptance(AMOY.mana, before, after, { ...receipt, status: "reverted" }));
  assert.match(relayAcceptance(AMOY.mana, before, { ...before, requests: 4, relays: 2 }, receipt, 2), /750/);
  assert.throws(() => relayAcceptance(AMOY.mana, before, after, receipt, 2));
});

describe("Shop cases on the local copies", () => {
  it("uses the same filters for a server-rendered page and its next page", async t => {
    const offsets: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const { pathname, searchParams: q } = new URL(url);
      assert.equal(pathname, "/shop-api/v3/catalog/items");
      assert.deepEqual(["network", "category", "rarity", "first", "sortBy", "isOnSale"].map(k => q.get(k)), ["MATIC", "wearable", "epic", "48", "newest", null]);
      offsets.push(q.get("skip")!);
      return Response.json({ total: 49, data: [] });
    });
    for (const n of [0, 1]) assert.equal((await filteredCatalogue("https://shop.example", n)).total, 49);
    assert.deepEqual(offsets, ["0", "48"]);
  });
  it("finds a rarity with a second page and blocks if none has enough results", async t => {
    let available = true;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const q = new URL(url).searchParams;
      return Response.json({ total: available && q.get("rarity") === "rare" ? 52 : 18, data: [] });
    });
    assert.equal(await browseRarity("https://shop.example"), "rare");
    available = false;
    await assert.rejects(browseRarity("https://shop.example"), /49/);
  });
  it("picks stocked Store lines with Credits-only guest quotes and skips refusals and trade listings", async t => {
    const contract = AMOY.mana;
    const row = (itemId: string, available: number, tradeId?: string) => ({
      contractAddress: contract, itemId, priceCurrency: "MANA", price: String(10n ** 18n), available, tradeId,
    });
    const data = [row("0", 1), row("1", 50, "listing"), row("2", 16), row("2", 16), row("3", 15), row("4", 18), row("5", 21)];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/items?")) return Response.json({ data });
      assert.ok(url.endsWith("/purchase-offers"));
      const { lines } = JSON.parse(String(init?.body));
      return Response.json({ offers: lines.map(({ asset }: { asset: { token: { itemId: string } } }) => asset.token.itemId === "5" ? { error: "payment_rule_refused" } : ({
        asset, eligibility: { allowed: asset.token.itemId === "4" ? ["mana"] : ["credits"] },
        settlement: [{ method: "credits", key: { method: "credits" } }],
      })) });
    });
    const get = (stock: number[]) => cartItems("https://shop.example", contract, stock, 10n ** 18n);
    assert.deepEqual((await get([16, 15])).map(x => x.itemId), ["2", "3"]);
    await assert.rejects(get([16, 16]), /Store/);
  });
  it("keeps the previous wallet locked through navigation until that wallet signs in again", async () => {
    const make = (address: string) => ({
      address, locked: false, async request() { return this.locked ? [] : [this.address]; },
    });
    const first = make(AMOY.mana), second = make(SEPOLIA.mana);
    let active = first;
    const signIn = { or: () => signIn, first: () => signIn, waitFor: async () => {}, isVisible: async () => true };
    const tab = {
      wallet: first, useWallet(next: typeof first) { active = next; },
      page: { evaluate: async () => {}, goto: async () => {}, waitForLoadState: async () => {}, getByRole: () => signIn },
    };
    const enter = (wallet: typeof first) => enterAccount(tab as never, { wallet } as never, "https://shop.example", { shot: async () => {} } as never);
    await leaveAccount(tab as never, tab as never);
    await tab.page.goto();
    assert.deepEqual(await active.request(), []);
    await enter(second);
    assert.deepEqual(await active.request(), [second.address]);
    assert.deepEqual(await first.request(), []);
    await leaveAccount(tab as never, { wallet: second } as never);
    await enter(first);
    assert.deepEqual(await active.request(), [first.address]);
    assert.deepEqual(await second.request(), []);
  });
  it("does not press Sign in again on a restored account", async () => {
    const wallet = { address: AMOY.mana, request: async () => [AMOY.mana] };
    const tab = {
      wallet, useWallet() {}, page: {
        goto: async () => {}, waitForLoadState: async () => {},
        getByRole: () => ({ first: () => ({ isVisible: async () => true }) }),
      },
    };
    await enterAccount(tab as never, tab as never, "https://shop.example", { shot: async () => {} } as never);
    wallet.request = async () => [SEPOLIA.mana];
    await assert.rejects(enterAccount(tab as never, tab as never, "https://shop.example", { shot: async () => {} } as never), /wallet/);
  });
  it("keeps the two email reviews available without Anvil and out of paid selections", async () => {
    const reviews = CASES.filter(s => s.id === "UC-02h" || s.id === "UC-16i");
    assert.equal(reviews.length, 2);
    const remote = rpcNodes({ E2E_RPC_AMOY: "https://rpc.example/amoy", E2E_RPC_SEPOLIA: "https://rpc.example/sepolia" });
    assert.equal(await localShopCases(reviews, remote, false), reviews);
    for (const review of reviews) {
      assert.equal(review.sends, undefined);
      assert.equal(review.pending, undefined);
      assert.equal(!!review.secondEmail, review.id === "UC-16i");
      assert.ok(onPaper(review).every(step => !step.stops && !step.asks && !step.blocked));
    }
  });
  it("separates item offers from token offers with the same number in the API and at cancellation", () => {
    const item = { contract: AMOY.mana, itemId: "2" };
    const bid = { id: "one", contractAddress: item.contract, itemId: "2", bidder: SEPOLIA.mana, price: String(10n ** 18n) };
    assert.ok(anyCopy(bid, item, SEPOLIA.mana, "1"));
    for (const change of [{ tokenId: "2" }, { itemId: "1" }, { bidder: AMOY.mana }, { price: "1" }, { contractAddress: AMOY.marketplace }])
      assert.ok(!anyCopy({ ...bid, ...change }, item, SEPOLIA.mana, "1"));
    const trade = (assetType: bigint) => ({
      message: { sent: [], received: [{ assetType, value: 2n, contractAddress: item.contract }] },
    });
    const any = trade(4n), copy = trade(3n);
    const bidder = { wallet: { signed: [any, copy] } } as unknown as Person;
    assert.equal(lastOf(bidder, item)?.trade, any);
    assert.equal(lastOf(bidder, { contract: item.contract, tokenId: "2" })?.trade, copy);
  });
  it("offers the four completions only to the configured local Shop with both Anvil chains", async t => {
    const ids = ["UC-08g", "UC-16c", "UC-43a", "UC-44a"];
    const pick = (rows: typeof CASES) => rows.filter(s => ids.includes(s.id));
    const nodes = rpcNodes({ E2E_RPC_AMOY: "http://127.0.0.1:8545", E2E_RPC_SEPOLIA: "http://localhost:8546" });
    let bad = "";
    for (const { chain } of Object.values(nodes)) t.mock.method(chain, "request", async ({ method }: { method: string }) => {
      if (bad === method) throw new Error("unavailable");
      return method === "eth_chainId" ? bad === "chain" ? 1 : chain.chain.id : bad === "client" ? "other" : "anvil/v1.0";
    });
    const local = "https://127.0.0.1:4123";
    const remote = "https://shop.example";
    const unchanged = (cases: typeof CASES) => {
      assert.equal(cases, CASES);
      assert.deepEqual(cases.filter(s => s.sends), CASES.filter(s => s.sends));
      assert.deepEqual(pick(cases.filter(s => s.sends)), []);
    };
    unchanged(await localPaidCases(nodes, false, local, local));
    unchanged(await localPaidCases(nodes, true, remote, remote));
    for (const place of [AMOY, SEPOLIA]) {
      const rpc = "https://rpc.example";
      const other = { chain: clientAt(place, rpc), rpc };
      unchanged(await localPaidCases({ ...nodes, [place.name]: other }, true, local, local));
    }
    assert.equal(await localPaidCases(nodes, true, local, local + "4"), CASES);
    assert.equal(await localPaidCases(nodes, true, local, undefined), CASES);
    assert.equal(await localPaidCases({ ...nodes, Amoy: { ...nodes.Amoy, rpc: remote } }, true, local, local), CASES);
    for (bad of ["chain", "client", "eth_chainId", "web3_clientVersion"]) unchanged(await localPaidCases(nodes, true, local, local));
    bad = "";
    for (const id of ["UC-12g", "UC-12h", "UC-12y", "UC-12z"]) {
      const row = CASES.find(s => s.id === id)!;
      assert.ok(row.localOnly && row.unfilmed && !row.sends && row.pending);
      assert.equal(tierOf(row), "critical");
      assert.deepEqual(Object.keys(row.roles), ["b"]);
      const selected = await localPaidCases(nodes, true, local, local, id);
      assert.deepEqual(selected.filter(s => s.id.startsWith("UC-12") && !CASES.find(r => r.id === s.id)!.sends && s.sends).map(s => s.id), [id]);
      assert.equal(selected.find(s => s.id === id)!.pending, undefined);
      assert.equal(await localPaidCases(nodes, true, remote, remote, id), CASES);
    }
    const catalogue = await localPaidCases(nodes, true, local, local);
    catalogue.forEach((s, i) => {
      if (s.id === "UC-18n") {
        assert.equal(s.sends, "alone");
        assert.ok(s.localOnly && s.polygonFirst && s.pending);
        assert.ok(CASES[i]?.pending && !CASES[i]?.sends);
      } else if (!ids.includes(s.id)) assert.equal(s, CASES[i]);
    });
    const paid = pick(catalogue);
    assert.deepEqual(paid.map(s => s.id), ids);
    assert.ok(paid.every(s => s.localOnly && s.sends));
    for (const s of paid) {
      assert.deepEqual(onPaper(s).map(x => x.name), onPaper(CASES.find(row => row.id === s.id)!).map(x => x.name));
      const steps = onPaper(s, true);
      assert.ok(steps.every(step => !step.blocked));
      const names = steps.map(step => step.name).join(" ");
      if (s.id === "UC-08g") {
        assert.match(names, /3 MANA/);
        assert.match(names, /My items/);
        assert.equal(s.needs!(1n).a, 3n);
      } else {
        assert.match(names, /A sees B's offer/);
        assert.match(names, /B cancels/);
      }
    }
    for (const s of pick(CASES)) {
      assert.equal(s.sends, undefined);
      assert.ok(onPaper(s).at(-1)?.stops);
    }
  });
  it("only enables local cases for an opted-in Anvil run", async (t) => {
    const nodes = rpcNodes({ E2E_RPC_AMOY: "http://localhost:8545", E2E_RPC_SEPOLIA: "http://localhost:8546" });
    const { chain } = nodes.Amoy;
    t.mock.method(nodes.Sepolia.chain, "request", async () => "anvil/v1.0");
    const calls = t.mock.method(chain, "request", async () => "anvil/v1.0");
    const rows = CASES.filter((s) => s.localOnly);
    const blocked = await localShopCases(rows, nodes, false);
    assert.ok(blocked.length);
    assert.equal(calls.mock.callCount(), 0);
    for (const s of blocked) {
      assert.equal(s.mayBeFreed, undefined);
      assert.match((await s.pending!("", { gas: true, a: "0xa", b: "0xb" }))!, /local Shop/);
    }
    assert.equal(await localShopCases(rows, nodes, true), rows);
    assert.equal(calls.mock.callCount(), 1);
    const remote = clientAt(AMOY, "https://rpc.example");
    for (const network of ["Amoy", "Sepolia"] as const) {
      for (const mismatch of [{ ...nodes[network], rpc: "http://localhost:9999" }, { chain: remote, rpc: remote.transport.url! }]) {
        const skipped = await localShopCases(rows, { ...nodes, [network]: mismatch }, true);
        for (const s of skipped) assert.match((await s.pending!("", { gas: true, a: "0xa", b: "0xb" }))!, /local Shop/);
      }
    }
  });

  it("uses each network's configured RPC for both reads and wallet submissions", async (t) => {
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body));
      seen.push(`${new URL(url).origin} ${method}`);
      return Response.json({ jsonrpc: "2.0", id, result: "anvil/v1.0" });
    });
    const nodes = rpcNodes({ E2E_RPC_AMOY: "http://localhost:8501", E2E_RPC_SEPOLIA: "http://localhost:8502" });
    for (const p of [AMOY, SEPOLIA]) {
      await nodes[p.name].chain.request({ method: "web3_clientVersion" });
      await walletTransport(nodes)(p.chain.id)({ chain: p.chain }).request({ method: "eth_sendRawTransaction", params: ["0x"] });
    }
    assert.deepEqual(seen, ["http://localhost:8501 web3_clientVersion", "http://localhost:8501 eth_sendRawTransaction",
      "http://localhost:8502 web3_clientVersion", "http://localhost:8502 eth_sendRawTransaction"]);
  });

  it("keeps the guard path, refuses redirects and verifies Sepolia before a rental", async (t) => {
    const endpoint = "http://127.0.0.1:8502/guard/sepolia";
    const nodes = rpcNodes({ E2E_RPC_SEPOLIA: endpoint });
    const claim = CASES.find((s) => s.id === "UC-30d")!;
    let network = "0x1";
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body));
      seen.push([url, init.redirect, method].join(" "));
      return Response.json({ jsonrpc: "2.0", id, result: method === "eth_chainId" ? network : "anvil/v1.0" });
    });
    const probe = () => withRentalClock(claim, nodes.Sepolia.chain, true);
    assert.equal(await probe(), claim);
    network = "0xaa36a7";
    assert.equal((await probe()).mayBeFreed, true);
    await walletTransport(nodes)(SEPOLIA.chain.id)({ chain: SEPOLIA.chain }).request({ method: "eth_chainId" });
    assert.deepEqual(seen, ["web3_clientVersion", "eth_chainId", "web3_clientVersion", "eth_chainId", "eth_chainId"].map((m) => endpoint + " error " + m));
  });

  it("only reads counts from the loopback fixture and never follows a redirect", async (t) => {
    const seen: string[] = [];
    let body: unknown = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      seen.push([init.method, url, init.redirect].join(" "));
      return Response.json(body);
    });
    for (const port of [undefined, "0", "9000@elsewhere", "65536", "1234/other"]) assert.equal(await grantsOf(port, "A"), null);
    assert.deepEqual(seen, []);
    assert.equal(await grantsOf("9001", "B"), 0);
    body = 2;
    assert.equal(await grantsOf("9001", "A"), 2);
    assert.deepEqual(seen, ["GET http://127.0.0.1:9001/grants/B error", "GET http://127.0.0.1:9001/grants/A error"]);
    for (body of [null, {}, "2", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(await grantsOf("9001", "A"), null);
    t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
    assert.equal(await grantsOf("9001", "A"), null);
  });

  for (const [id, flow, tier] of [
    ["35f", "browse", "full"],
    ["07l", "cart", "critical"],
    ["07m", "cart", "happy"],
    ["08f", "cart credits", "critical"],
    ["08g", "cart credits", "critical"],
    ["08h", "cart", "critical"],
    ["14d", "sell", "critical"],
    ["20g", "transfer", "critical"],
    ["02h", "buy credits", "critical"],
    ["09h", "credits", "critical"],
    ["16i", "offers", "critical"],
  ] as const) it(`places UC-${id} in its group with the right account and site`, () => {
    const found = CASES.find((s) => s.id === "UC-" + id);
    assert.ok(found);
    assert.deepEqual([flowsOf(found).join(" "), tierOf(found)], [flow, tier]);
    if (id === "02h" || id === "16i") assert.equal(accountOf(found), "email");
    if (["08h", "09h", "20g"].includes(id)) assert.ok(found.localOnly);
    else {
      assert.equal(found.localOnly, undefined);
      assert.equal(found.sends, undefined);
    }
    assert.match(found.title, /: [a-z]/);
    if (id === "08h" || id === "20g") assert.ok(onPaper(found).every((s) => s.blocked));
    assert.ok(onPaper(found, !!found.sends).every((s) => !s.blocked));
  });
});
