import assert from "node:assert/strict";
import { test } from "node:test";
import { maxUint256, parseEther } from "viem";
import { CASES } from "./cases.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { onPaper } from "./scenarios.mts";
import { worldRun } from "./cases-world.mts";
import { type Card } from "./world-guard.mts";
import { STORE } from "./stops.mts";
import { mayBuy, checkStore, checkApproval, checkMana, paymentGate } from "./world-settlement.mts";

const buyer = SEPOLIA.mana;
const card: Card = { name: "Hat", itemId: "4", price: "1", contract: SEPOLIA.marketplace, credits: 3,
  trade: { id: "sale", signer: AMOY.mana, signature: "0xaa", currency: "MANA", beneficiary: AMOY.marketplace } };
for (const id of ["IW-02", "IW-21"] as const) test(id + " skips a worn copy before spending, including hidden and numbered copies", async () => {
  const { urnOf } = await import("./world-browse.mts");
  const { purchaseCandidate } = await import("./world-paid.mts");
  const urn = urnOf(card);
  const look = (selected: string[], drawn: string[]) => [{ kind: "preview", selected: { wearables: selected },
    rendered: { processed: true, wearables: drawn.map(urn => ({ urn })) } }];
  assert.equal(purchaseCandidate(id, card, look([urn], [urn])), false);
  assert.equal(purchaseCandidate(id, card, look([urn.toUpperCase() + ":7"], [])), false);
  assert.equal(purchaseCandidate(id, card, look([], [urn])), false);
  assert.equal(purchaseCandidate(id, card, look([urn + "1"], [])), true);
  for (const inside of [urn, urn.toUpperCase() + ":7"]) assert.equal(purchaseCandidate(id, card, [], ["wave", inside]), false);
  assert.equal(purchaseCandidate(id, card, [], ["wave", urn + "1"]), true);
});

const by = { from: buyer, chain: AMOY.chain.id };
const what = "to act with a signature";

test("only four individually named world cases can submit, with separate held steps", () => {
  const paid = CASES.filter(s => s.inWorld && s.sends);
  assert.deepEqual(paid.map(s => s.id).sort(), ["IW-02", "IW-03", "IW-21", "IW-22"]);
  for (const s of paid) {
    assert.throws(() => worldRun([s], ["all"], false, false));
    assert.throws(() => worldRun([s], [s.id], true, false));
    worldRun([s], [s.id], true, false, true);
    worldRun([s], [s.id], false, false);
    assert.ok(onPaper(s).every(step => !step.asks && !step.stops));
    assert.ok(onPaper(s).some(step => /Cancel/.test(step.name)));
    assert.equal(onPaper(s, true).filter(step => step.asks).length, 1);
    assert.match(onPaper(s, true).at(-1)!.name, /preview/);
  }
});

test("a missing permission blocks before Buy except on the verified fork", () => {
  const one = parseEther("1");
  assert.throws(() => mayBuy("IW-02", card, one, one - 1n, 0, false), /permission/);
  assert.equal(mayBuy("IW-02", card, one, one, 0, false), false);
  assert.equal(mayBuy("IW-03", card, one, 0n, 0, true), true);
  assert.throws(() => mayBuy("IW-02", card, one - 1n, 0n, 0, true), /balance/);
  assert.throws(() => mayBuy("IW-03", { ...card, price: "1.01" }, one * 2n, one * 2n, 0, true));
  assert.throws(() => mayBuy("IW-21", card, one, one, 29, true), /balance/);
  assert.throws(() => mayBuy("IW-22", { ...card, credits: 4 }, one, one, 60, true));
  assert.equal(mayBuy("IW-21", card, 0n, 0n, 30, false), false);
});

test("only a missing local permission can ask for the exact MANA approval", () => {
  const ask = { what, by, contract: AMOY.mana, call: { name: "approve", args: [AMOY.marketplace, maxUint256] } };
  checkApproval(ask, buyer, true);
  assert.throws(() => checkApproval(ask, buyer, false));
  for (const other of [{ by: { ...by, chain: SEPOLIA.chain.id } }, { contract: SEPOLIA.mana }, { what: "direct" },
    { call: { name: "approve", args: [buyer, maxUint256] } }, { call: { name: "approve", args: [AMOY.marketplace, 1n] } }])
    assert.throws(() => checkApproval({ ...ask, ...other }, buyer, true));
});

test("the Store only accepts the reviewed items once at 1 MANA each for A", () => {
  const items = [card, { ...card, itemId: "5" }];
  const one = parseEther("1");
  const line = { collection: card.contract, ids: [4n, 5n], prices: [one, one], beneficiaries: [buyer, buyer] };
  const buy = (l: typeof line) => ({ what, by, contract: STORE, call: { name: "buy", args: [[l]] } });
  checkStore(buy(line), buyer, items);
  checkStore(buy({ ...line, ids: [4n], prices: [one], beneficiaries: [buyer] }), buyer, [card]);
  for (const change of [{ prices: [one, one, one] }, { prices: [one - 1n, one + 1n] }, { ids: [4n, 4n] },
    { collection: AMOY.mana }, { beneficiaries: [buyer, AMOY.marketplace] }])
    assert.throws(() => checkStore(buy({ ...line, ...change }), buyer, items));
  for (const change of [{ what: "pay the gas" }, { by: { ...by, chain: SEPOLIA.chain.id } }, { by: { ...by, from: AMOY.mana } },
    { contract: AMOY.mana }, { call: { name: "approve", args: [STORE, maxUint256] } }])
    assert.throws(() => checkStore({ ...buy(line), ...change }, buyer, items));
  const site = "https://shop.example";
  const gate = paymentGate(site, buyer);
  const post = { transactionData: { from: buyer, params: [STORE, "0xaa"] } };
  const url = site + "/transactions-api/v1/transactions";
  gate.startStore();
  assert.throws(() => gate.startStore());
  assert.throws(() => gate.take(url, post));
  gate.queue({ to: STORE, data: "0xaa", nonce: 0n, call: "0x" });
  assert.throws(() => gate.take(url, { transactionData: { from: buyer, params: [STORE, "0xbb"] } }));
  assert.equal(gate.take(url, post), "relay");
  assert.ok(gate.complete());
  assert.throws(() => gate.take(url, post));
});

test("one signed sale, exact price, item, buyer and beneficiary", () => {
  const item = { assetType: 4, contractAddress: card.contract, value: 4n, beneficiary: buyer };
  const fee = { assetType: 1, contractAddress: AMOY.mana, value: parseEther("1"), beneficiary: AMOY.marketplace };
  const sale = { ...card.trade!, sent: [item], received: [fee] };
  const ask = { what, by, contract: AMOY.marketplace, call: { name: "accept", args: [[sale]] } };
  checkMana(ask, buyer, card, "IW-02");
  for (const other of [{ sent: [{ ...item, beneficiary: AMOY.mana }] }, { signature: "0xbb" },
    { received: [{ ...fee, value: fee.value + 1n }] }, { received: [{ ...fee, beneficiary: buyer }] }])
    assert.throws(() => checkMana({ ...ask, call: { name: "accept", args: [[{ ...sale, ...other }]] } }, buyer, card, "IW-02"));
  assert.throws(() => checkMana(ask, buyer, { ...card, price: "2" }, "IW-02"));
});

test("the receipt must mint exactly one matching copy and grant only the correct spender on the fork", async () => {
  const { checkedReceipt } = await import("./world-paid.mts");
  const { encodeAbiParameters, encodeEventTopics, erc20Abi, erc721Abi, toHex, zeroAddress } = await import("viem");
  const first = toHex(1, { size: 32 }), second = toHex(2, { size: 32 });
  const approve = (spender = AMOY.marketplace, value = maxUint256) => ({ transactionHash: first, logs: [{
    address: AMOY.mana, transactionHash: first, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Approval", args: { owner: buyer, spender } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  }] });
  const transfer = { address: card.contract, transactionHash: second, data: "0x", topics: encodeEventTopics({
    abi: erc721Abi, eventName: "Transfer", args: { from: zeroAddress, to: buyer, tokenId: (4n << 216n) + 1n },
  }) };
  const mint = { transactionHash: second, logs: [transfer] };
  assert.equal(checkedReceipt([approve(), mint] as never, card, buyer, true).length, 1);
  assert.equal(checkedReceipt([mint] as never, card, buyer, false).length, 1);
  for (const bad of [[approve(buyer), mint], [approve(AMOY.marketplace, 1n), mint], [approve(), { ...mint, logs: [transfer, transfer] }], [mint]])
    assert.throws(() => checkedReceipt(bad as never, card, buyer, true));
});

test("only the chosen emote playing in the preview counts", async () => {
  const { playing } = await import("./world-paid.mts");
  const { urnOf } = await import("./world-browse.mts");
  const preview = { kind: "preview", selected: { wearables: [] }, rendered: null, emote: { urn: urnOf(card) } };
  const idle = { ...preview, emote: null };
  assert.ok(playing([idle, preview], card));
  assert.ok(playing([{ ...idle, upperBodyEmote: preview.emote }, idle, idle], card));
  assert.ok(!playing([idle, { ...preview, kind: "player" }, idle], card));
  assert.ok(playing([preview], card));
  assert.ok(!playing([{ ...preview, kind: "player" }], card));
  assert.ok(!playing([preview], { ...card, itemId: "5" }));
});

test("the payment gate only admits one matching reservation and one checked relay envelope", () => {
  const site = "https://shop.example";
  const batch = site + "/shop-api/v1/credit-authorizations/batch";
  const line = { source: "client", shopSurface: "in_world", items: [{ contractAddress: card.contract, itemId: "4", tradeId: "sale", usdPriceCents: 30 }] };
  const gate = paymentGate(site, buyer);
  assert.throws(() => gate.take(batch, line));
  gate.start("IW-21", card, false);
  assert.throws(() => gate.take(batch + "?again", line));
  assert.throws(() => gate.take(batch, { items: [...line.items, ...line.items] }));
  gate.take(batch, line);
  assert.throws(() => gate.take(batch, line));
  const relay = site + "/transactions-api/v1/transactions";
  const post = { transactionData: { from: buyer, params: [AMOY.marketplace, "0xaa"] } };
  assert.throws(() => gate.take(relay, post));
  gate.queue({ to: AMOY.marketplace, data: "0xaa", nonce: 0n, call: "0x" });
  assert.throws(() => gate.take(relay, { ...post, extra: true }));
  gate.take(relay, post);
  assert.throws(() => gate.take(relay, post));
  assert.throws(() => gate.queue({ to: AMOY.marketplace, data: "0xaa", nonce: 1n, call: "0x" }));
});

test("one new copy is required even if A already owned two and the index lags", async () => {
  const { oneMoreCopy } = await import("./world-paid.mts");
  const check = (before: number, ...counts: number[]) => oneMoreCopy({
    note() {},
    async wait<T>(label: string, probe: () => Promise<T | undefined>) {
      while (counts.length) {
        const value = await probe();
        if (value !== undefined) return value;
      }
      throw new Error(label);
    },
  }, before, async () => counts.shift()!);
  assert.match(await check(0, 1), /0 before Buy.*1/);
  assert.match(await check(2, 2, 3), /2 before Buy.*3/);
  await assert.rejects(check(2, 2, 2), /from 2 to 3/);
  await assert.rejects(check(2, 4), /had 2.*has 4/);
  await assert.rejects(check(2, 1), /had 2.*has 1/);
});

test("selects an unowned card first, uses a known copy as fallback and stops on an unreadable count", async t => {
  const { copies } = await import("./world-balance.mts");
  const { selectItem } = await import("./world-purchase.mts");
  const { findPaidItem } = await import("./world-paid.mts");
  const sites = "https://shop.example";
  const selected: string[] = [], searches: string[] = [];
  let totals: (number | undefined)[] = [2, 0];
  const rows = ["Hat", "Gloves"].map((name, i) => ({ name, category: "wearable", contractAddress: card.contract,
    itemId: String(i), priceCredits: 3, manaWei: parseEther("1").toString(), available: 2, listingType: "primary",
    acquisition: "store", chainId: AMOY.chain.id }));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const n = new URL(url).searchParams.get("itemId");
    return Response.json({ total: totals[Number(n)] });
  });
  const control = {
    first: () => control, last: () => control, or: () => control, filter: () => control, waitFor: async () => {},
    getByTitle: () => control, getByRole: () => control, getByText: () => control, locator: () => control,
    isVisible: async () => false, getAttribute: async () => "3 Credits",
    all: async () => rows.map(row => ({ locator: () => ({ textContent: async () => row.name, click: async () => selected.push(row.name) }),
      getByTitle: () => control, evaluate: async () => "" })),
  };
  const choose = () => selectItem(control as never, sites, async () => rows, "wearable", () => true,
    async item => await copies(sites, buyer, item) ? "fallback" : true);
  const search = async (term: string) => { searches.push(term); };
  assert.equal((await findPaidItem("IW-02", choose, search)).card.name, "Gloves");
  totals = [2, 1];
  assert.equal((await choose()).card.name, "Hat");
  totals = [2, undefined];
  await assert.rejects(findPaidItem("IW-02", choose, search), /number of copies/);
  assert.deepEqual(selected, ["Gloves", "Hat"]);
  assert.deepEqual(searches, []);
  const { Waiting } = await import("./evidence.mts");
  totals = [0, 1];
  const missing = async () => {
    if (searches.length < 2) throw new Waiting("No eligible item");
    return choose();
  };
  await assert.rejects(findPaidItem("IW-03", missing, search), Waiting);
  assert.equal((await findPaidItem("IW-02", missing, search)).card.name, "Hat");
  assert.deepEqual(searches, ["Hat", "Boxing Gloves"]);
});

test("IW-02 searches past two settled grids without Credits titles and stops on a broken grid or response", async () => {
  const { selectItem } = await import("./world-purchase.mts");
  const { findPaidItem } = await import("./world-paid.mts");
  const { eligible } = await import("./world-settlement.mts");
  const searches: string[] = [], selected: string[] = [];
  let busy = false, missing = false;
  const page = () => {
    const term = searches.at(-1);
    const store = term === "Boxing Gloves";
    return Array.from({ length: 18 }, (_, i) => ({
      name: store && !i ? term : (term ?? "Wearable") + " " + i,
      title: store && !i ? "3 Credits" : i % 2 ? "1 MANA" : "",
      category: "wearable", contractAddress: card.contract, itemId: String(i), chainId: AMOY.chain.id,
      priceCredits: store && !i ? 3 : 0, manaWei: parseEther("1").toString(), available: 2,
      acquisition: store && !i ? "store" : "resale", listingType: store && !i ? "primary" : "resale",
    }));
  };
  const button = { waitFor: async () => {} };
  const panel = { filter: () => panel, getByTitle: () => ({ first: () => button }), getByRole: () => button };
  function grid(selector: string, title?: RegExp) {
    const items = page().filter(item => !title || title.test(item.title));
    return {
      first() { return this; }, or() { return this; },
      async waitFor() {
        if (!items.length || (busy && selector.includes('aria-busy="false"'))) throw new Error("Grid timed out");
      },
      filter: ({ has }: { has: RegExp }) => grid(selector, has),
      all: async () => items.map(item => ({
        locator: () => ({ textContent: async () => item.name, click: async () => selected.push(item.name) }),
        getByTitle: () => ({ last: () => ({ getAttribute: async () => item.title }) }),
        evaluate: async () => "",
      })),
    };
  }
  const hud = {
    getByTitle: (title: RegExp) => title,
    getByRole: () => ({
      locator: (selector: string) => selector === "aside" ? panel : grid(selector),
      getByText: () => ({ isVisible: async () => false }),
    }),
  };
  const choose = () => selectItem(hud as never, "https://shop.example", async () => missing ? [] : page(),
    "wearable", () => true, candidate => eligible("IW-02", candidate));
  const search = async (term: string) => { searches.push(term); };
  assert.equal((await findPaidItem("IW-02", choose, search)).card.name, "Boxing Gloves");
  assert.deepEqual(searches, ["Hat", "Boxing Gloves"]);
  searches.length = 0;
  missing = true;
  await assert.rejects(findPaidItem("IW-02", choose, search), /No matching catalogue response/);
  missing = false;
  busy = true;
  await assert.rejects(findPaidItem("IW-02", choose, search), /Grid timed out/);
  assert.deepEqual(searches, []);
  assert.deepEqual(selected, ["Boxing Gloves"]);
});

test("the same one-Credit emote on the older marketplace is still refused", async t => {
  const { cardFor } = await import("./world-guard.mts");
  const { AMOY_TRADE_CONTRACTS } = await import("./contracts.mts");
  const row = { category: "emote", contractAddress: card.contract, itemId: card.itemId, name: "Wave", priceCredits: 1,
    available: 2, listingType: "primary", acquisition: "trade", chainId: AMOY.chain.id, tradeId: "sale" };
  let contract: string = AMOY_TRADE_CONTRACTS[2]!;
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: {
    id: row.tradeId, contract, signer: buyer, signature: "0xaa", chainId: row.chainId,
    sent: [{ assetType: 4, contractAddress: row.contractAddress, itemId: row.itemId }],
    received: [{ assetType: 1, contractAddress: AMOY.mana, amount: parseEther("1").toString(), beneficiary: buyer }],
  } }));
  assert.equal(await cardFor("https://shop.example", row), undefined);
  contract = AMOY.marketplace;
  assert.equal((await cardFor("https://shop.example", row))?.trade?.id, row.tradeId);
});

for (const first of ["response", "heading"]) test("a settled old wearable grid cannot finish a search before its " +
  (first === "response" ? "heading" : "listing response"), async () => {
  const { searchSales } = await import("./world-paid.mts");
  const sites = "https://shop.example";
  const input = "Boxing Gloves";
  const row = { name: input, acquisition: "store", priceCredits: 3 };
  const path = sites + "/shop-api/v3/catalog/unified?groupBy=item&category=wearable&onSale=true&skip=0&search=boxing+gloves";
  let heading!: () => void, response!: () => void;
  let status = 200;
  let gridReads = 0, selected = false, filters = false;
  const grid = {
    first: () => grid, or: () => grid,
    async waitFor() { gridReads++; },
  };
  const shop = {
    getByRole(role: string, options: { name: string; checked?: boolean }) {
      if (role === "button") return { click: async () => { filters = !filters; } };
      if (role === "radiogroup") return shop;
      assert.equal(role, "radio");
      assert.equal(options.name, "On sale");
      assert.ok(filters);
      return { click: async () => { selected = true; }, waitFor: async () => assert.equal(options.checked, selected) };
    },
    getByPlaceholder: () => ({
      fill: async (name: string) => { assert.ok(selected && !filters && response); assert.equal(name, input); },
      press: async () => {},
    }),
    getByText: (match: RegExp | string) => typeof match === "string" ? grid : {
      filter: ({ hasText }: { hasText: string }) => ({
        waitFor: () => new Promise<void>(resolve => {
          assert.ok(!match.test("Results for ‘boxing gloves’"));
          assert.ok(match.test("Results for ‘boxing gloves’ (1)"));
          assert.equal(hasText, input);
          heading = resolve;
        }),
      }),
    },
    // The old grid is already visible and reports aria-busy=false throughout the debounce.
    locator: () => grid,
  };
  const hud = {
    getByRole: () => shop,
    page: () => ({ waitForResponse: (matches: (r: { url(): string }) => boolean) => new Promise(resolve => {
      for (const other of [path.replace("unified", "items"), path.replace("boxing+gloves", "hat"),
        path.replace(sites, "https://other.example"), path.replace("wearable", "emote"), path.replace("skip=0", "skip=48"),
        path.replace("onSale=true", "onSale=false"), path.replace("groupBy=item", "groupBy=collection")])
        assert.equal(matches({ url: () => other }), false);
      assert.ok(matches({ url: () => path }));
      response = () => resolve({ ok: () => status === 200, status: () => status, json: async () => ({ data: [row] }) });
    }) }),
  };
  const pending = searchSales(hud as never, sites, input, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gridReads, 0);
  (first === "response" ? response : heading)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gridReads, 0);
  (first === "response" ? heading : response)();
  assert.deepEqual(await pending, [row]);
  assert.equal(gridReads, 1);

  status = 503;
  const failed = searchSales(hud as never, sites, input, false);
  await new Promise(resolve => setImmediate(resolve));
  heading();
  response();
  await assert.rejects(failed, /HTTP 503/);
  assert.equal(gridReads, 1);
});
