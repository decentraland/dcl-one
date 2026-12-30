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
