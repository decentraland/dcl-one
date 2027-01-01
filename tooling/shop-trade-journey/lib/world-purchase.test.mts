import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { AMOY } from "./places.mts";
import { onPaper } from "./scenarios.mts";
import { checkLine, sameCredits, storeItem, type Card, worldGuard, interceptPayments, proveBlock } from "./world-guard.mts";

const row = { category: "wearable", contractAddress: AMOY.mana, itemId: "4", name: "Hat", priceCredits: 5, manaWei: "250",
  available: 2, listingType: "primary", acquisition: "store", chainId: AMOY.chain.id };
const card: Card = { name: "Hat", credits: 5, itemId: "4", contract: AMOY.mana, price: "0.00000000000000025" };
test("the selected card must have one matching primary Store listing on Amoy", () => {
  assert.deepEqual(storeItem([row], "wearable", "Hat", 5), card);
  for (const change of [{ category: "emote" }, { chainId: 1 }, { listingType: "secondary" }, { acquisition: "trade" }, { available: 0 },
    { priceCredits: 6 }, { name: "Cap" }, { tradeId: "other" }, { manaWei: "0" }])
    assert.equal(storeItem([{ ...row, ...change }], "wearable", "Hat", 5), undefined);
  assert.equal(storeItem([row, { ...row, itemId: "5" }], "wearable", "Hat", 5), undefined);
});

test("only the chosen item at the price on screen can receive a simulated credit", () => {
  const item = { contractAddress: card.contract, itemId: card.itemId, usdPriceCents: 49 };
  assert.doesNotThrow(() => checkLine(card, { items: [item] }));
  for (const change of [{ usdPriceCents: 39 }, { creditsCents: 10 }, { itemId: "8" }, { tradeId: "other" }, { name: "other" }, { contractAddress: "" }])
    assert.throws(() => checkLine(card, { items: [{ ...item, ...change }] }));
  assert.throws(() => checkLine(card, { items: [item, item] }));
  assert.throws(() => checkLine(card, null));
});

test("the signature must take the selected listing for A with the same credit and no MANA", async () => {
  const { encodeFunctionData, parseEther, toHex } = await import("viem");
  const { CALLS } = await import("./asked.mts");
  const { AMOY_CREDITS_MANAGER } = await import("./contracts.mts");
  const { checkPurchase } = await import("./world-guard.mts");
  const buyer = AMOY.marketplace, seller = AMOY_CREDITS_MANAGER;
  const signature = toHex(1, { size: 65 }), salt = toHex(2, { size: 32 }), value = parseEther("0.5");
  const sold: Card = { ...card, price: "0.5", trade: { id: "listing", signature, currency: "dollars", signer: seller, beneficiary: seller } };
  const make = (to = buyer, price = value, id = 4n) => {
    const data = encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{
      signer: seller, signature, checks: { uses: 1n, expiration: 0n, effective: 0n, salt, contractSignatureIndex: 0n,
        signerSignatureIndex: 0n, allowedRoot: salt, allowedProof: [], externalChecks: [] },
      sent: [{ assetType: 4n, contractAddress: card.contract, value: id, beneficiary: to, extra: "0x" }],
      received: [{ assetType: 2n, contractAddress: AMOY.mana, value: price, beneficiary: seller, extra: "0x" }],
    }]] } as never);
    return { what: "to pay with Credits, with a signature", by: { chain: AMOY.chain.id, from: buyer }, contract: AMOY_CREDITS_MANAGER,
      credits: [{ salt, value, expires: 10n, signature, most: value, cents: 50, items: ["something else"] }],
      call: { name: "useCredits", args: [{ credits: [{ salt, value, expiresAt: 10n }], creditsSignatures: [signature],
        maxUncreditedValue: 0n, maxCreditedValue: value, customExternalCallSignature: "0x",
        externalCall: { target: AMOY.marketplace, selector: data.slice(0, 10), data: "0x" + data.slice(10) } }] } };
  };
  checkPurchase(make(), buyer, sold);
  const again = make();
  again.credits.push({ ...again.credits[0]! });
  checkPurchase(again, buyer, sold);
  for (const changed of [{ salt: toHex(3, { size: 32 }) }, { signature: toHex(3, { size: 65 }) }]) {
    const two = make();
    two.credits.push({ ...two.credits[0]!, ...changed });
    assert.throws(() => checkPurchase(two, buyer, sold));
  }
  assert.throws(() => checkPurchase({ ...make(), credits: [] }, buyer, sold));
  const { checkCredits } = await import("./world-settlement.mts");
  const full = make(buyer, parseEther("0.3"));
  const capped = { ...sold, credits: 3, price: "0.3" };
  const reservation = full.credits[0]!;
  reservation.cents = 30;
  checkCredits(full, buyer, capped, "IW-21", reservation);
  assert.throws(() => checkCredits(full, buyer, sold, "IW-21", reservation));
  assert.throws(() => checkCredits(full, buyer, capped, "IW-21", { ...reservation, salt: "other" }));
  assert.throws(() => checkCredits(full, buyer, capped, "IW-21"));
  assert.throws(() => checkCredits(full, buyer, capped, "IW-02", reservation));
  full.call.args[0]!.maxUncreditedValue = 1n;
  assert.throws(() => checkCredits(full, buyer, capped, "IW-21", reservation));
  for (const bad of [make(seller), make(buyer, value + 1n), make(buyer, value, 5n)]) assert.throws(() => checkPurchase(bad, buyer, sold));
  const paid = make();
  paid.call.args[0]!.maxUncreditedValue = 1n;
  assert.throws(() => checkPurchase(paid, buyer, sold));
  const other = make();
  other.credits[0]!.cents++;
  assert.throws(() => checkPurchase(other, buyer, sold));
  assert.throws(() => checkPurchase(make(), seller, sold));
  const item = { contractAddress: card.contract, itemId: card.itemId, tradeId: "listing", usdPriceCents: 50 };
  checkLine(sold, { items: [item] });
  assert.throws(() => checkLine(sold, { items: [{ ...item, tradeId: "other" }] }));
});

test("ownership uses both collection and item and a failed read never means unowned", async t => {
  const { copies, comparePack } = await import("./world-balance.mts");
  let reply: unknown = { total: 1 };
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const query = new URL(input).searchParams;
    assert.equal(query.get("owner"), AMOY.marketplace.toLowerCase());
    assert.equal(query.get("contractAddress"), card.contract);
    assert.equal(query.get("itemId"), card.itemId);
    return Response.json(reply);
  });
  const get = () => copies("https://example.test", AMOY.marketplace, card);
  assert.equal(await get(), 1);
  reply = { total: 0 };
  assert.equal(await get(), 0);
  reply = {};
  await assert.rejects(get());
  comparePack(["Blue Hat", "Blue Hat x2"], ["Blue Hat x2", "Blue Hat"]);
  assert.throws(() => comparePack(["Blue Hat"], ["Blue Hat", "Hat"]));
  assert.throws(() => comparePack(["Hat"], ["Hat x2"]));
});

test("the top-up names the item and says the exact shortfall before showing the packs", async () => {
  const { missingCredits } = await import("./world-balance.mts");
  assert.equal(missingCredits("You will need to buy 5 Credits to purchase this item.", 90, 85), 5);
  for (const text of ["Buy 5 Credits", "You will need to buy 4 Credits to purchase this item.", "You will need to buy 5 Credits to purchase these items."])
    assert.throws(() => missingCredits(text, 90, 85));
});

test("a refusal explains the cancellation and offers a second review", async () => {
  const { declineText } = await import("./world-balance.mts");
  assert.doesNotThrow(() => declineText("We couldn't complete your purchase this time. The request was cancelled."));
  for (const words of ["The Shop is busy", "We couldn't complete your purchase this time."]) assert.throws(() => declineText(words));
  for (const id of ["IW-06", "IW-07"]) {
    const row = CASES.find(s => s.id === id)!;
    assert.ok(row.inWorld && row.unfilmed && !row.sends);
    assert.deepEqual(flowsOf(row), ["world"]);
    assert.equal(tierOf(row), "critical");
    const steps = onPaper(row);
    assert.ok(steps.every(s => s.actor === "A" && !s.stops));
    assert.equal(steps.filter(s => s.asks).length, id === "IW-07" ? 2 : 0);
    assert.ok(steps.at(-1)?.always);
  }
});

test("a new hold or a different balance fails the check", () => {
  const before = { free: 500, held: 30 };
  assert.doesNotThrow(() => sameCredits(before, { ...before }));
  assert.throws(() => sameCredits(before, { ...before, held: 40 }));
  assert.throws(() => sameCredits(before, { ...before, free: 450 }));
});

test("the in-world purchases stop on a checked request in the single held wallet", () => {
  for (const id of ["IW-04", "IW-05"]) {
    const scenario = CASES.find(s => s.id === id)!;
    assert.ok(scenario.inWorld && scenario.unfilmed && !scenario.sends);
    assert.deepEqual(Object.keys(scenario.roles), ["a"]);
    assert.deepEqual(flowsOf(scenario), ["world"]);
    assert.equal(tierOf(scenario), "happy");
    const steps = onPaper(scenario);
    assert.ok(steps.at(-1)?.stops);
    assert.equal(steps.filter(s => s.stops).length, 1);
    assert.ok(steps.some(s => s.name.includes("Only A's page sees its Credits reserved")));
  }
});

test("the top and game frame see the block before service workers and only a staged batch can be released", async () => {
  const origin = "https://example.test";
  let binding!: (where: unknown, p: unknown) => unknown;
  const top = { url: () => origin + "/play/" };
  const page = { mainFrame: () => top };
  const game = { url: () => origin + "/play/app.html" };
  const wallet = { holds: true, credits: [] };
  const cut: string[] = [];
  const actor = { wallet, page, cut, context: {
    exposeBinding(_: string, cb: typeof binding) { binding = cb; }, addInitScript(fn: unknown) { assert.equal(fn, interceptPayments); },
  } } as unknown as import("./scenarios.mts").Person;
  const guard = await worldGuard(actor, origin);
  const old = globalThis.fetch;
  let forwarded = 0;
  try {
    Object.assign(globalThis, { window: globalThis, location: new URL(origin), fetch: async () => { forwarded++; } });
    interceptPayments(origin);
    for (const frame of [game, top]) {
      Object.assign(globalThis, { __worldPayment: (post: unknown) => binding({ frame, page }, post) });
      await proveBlock({ evaluate: (fn: () => unknown) => fn() } as never);
    }
    const post = (path: string, body: unknown) => fetch(origin + "/shop-api/v1/credit-authorizations/" + path,
      { method: "POST", body: JSON.stringify(body) });
    const batch = { items: [{ contractAddress: card.contract, itemId: card.itemId, usdPriceCents: 50 }], source: "client", shopSurface: "in_world" };
    guard.stage(card);
    const reply = await (await post("batch", batch)).json() as { credit: { id: string } };
    assert.deepEqual(cut, []);
    const release = { salts: [reply.credit.id] };
    await post("cancel", release);
    for (const [path, body] of [["batch", batch], ["submitted", {}], ["cancel", release]] as const) await assert.rejects(post(path, body));
    assert.deepEqual([forwarded, guard.reservations, guard.releases, cut.length], [0, 1, 1, 3]);
    wallet.holds = false;
    await assert.rejects(worldGuard(actor, origin));
  } finally {
    globalThis.fetch = old;
    for (const name of ["window", "location", "__worldPayment"]) Reflect.deleteProperty(globalThis, name);
  }
});
