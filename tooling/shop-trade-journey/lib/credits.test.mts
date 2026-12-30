import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { cents, centsDown, centsIn, creditsOf, creditsProblem, endOf, heldOrSpent, issued, released, settledOrBack, splitOff, startsFrom, type Cents, type CreditsPurchase } from "./credits.mts";

const ready = { authorizeEnabled: true, ready: true, chainId: 80002, contract: AMOY_CREDITS_MANAGER };

describe("creditsProblem", () => {
  it("is null when the site signs Credits for dcl-one's manager and its index is ready", () => assert.equal(creditsProblem(ready), null));
  it("reads the contract whatever its case", () => assert.equal(creditsProblem({ ...ready, contract: AMOY_CREDITS_MANAGER.toUpperCase().replace("0X", "0x") }), null));
  for (const [why, status, says] of [
    ["no contract", { ...ready, contract: null }, /no Credits contract/],
    ["another contract", { ...ready, contract: `0x${"1".repeat(40)}` }, /not dcl-one's on Amoy/],
    ["another chain", { ...ready, chainId: 137 }, /on chain 137/],
    ["no signer", { ...ready, authorizeEnabled: false }, /signs no Credits/],
    ["an index behind", { ...ready, ready: false }, /catching up/],
  ] as const) {
    it(`names ${why}`, () => assert.match(creditsProblem(status) ?? "", says));
  }
});

describe("an amount of Credits", () => {
  it("is a whole number of cents, and nothing else is one", () => {
    assert.deepEqual([0, 6, 12.3].map(cents), [0, 60, 123]);
    for (const no of [NaN, Infinity, -1, 0.05]) assert.throws(() => cents(no), /no amount of Credits/);
  });
  it("is read from the site only when it says one", async (t) => {
    let available: unknown;
    t.mock.method(globalThis, "fetch", async () => Response.json({ available }));
    const read = (says: unknown) => ((available = says), creditsOf(`0x${"11".repeat(32)}`, "0xAA", "https://testnet.example.com"));
    assert.deepEqual([await read("12.3"), await read("0")], [12.3, 0]);
    for (const says of ["", "—", null, "NaN", undefined]) await assert.rejects(read(says), /the site says that it has/);
  });
});

describe("what a wallet's Credits went down by", () => {
  it("is in whole cents, also between two balances with hundredths", () => {
    assert.deepEqual([[100.05, 94.05], [20, 14], [7, 7], [14, 20]].map(([had, left]) => centsDown(had!, left!)), [60, 60, 0, -60]);
    for (const [had, left] of [[20, 13.95], [NaN, 14], [20, NaN]]) assert.throws(() => centsDown(had!, left!), /no amount of Credits/);
  });
});

describe("the Credits of a purchase that goes on", () => {
  const before = { free: 1000, held: 0 };
  it("are read as free and on hold, and a site that says neither is no zero", () => {
    assert.deepEqual([centsIn({ usd: { balanceCents: 940, held: { cents: 60 } } }), centsIn({ usd: { balanceCents: 940, held: null } }), centsIn({ usd: { balanceCents: 940 } })], [{ free: 940, held: 60 }, { free: 940, held: 0 }, { free: 940, held: 0 }]);
    for (const no of [null, {}, { usd: {} }, { usd: { balanceCents: "940" } }, { usd: { balanceCents: 940, held: {} } }]) assert.throws(() => centsIn(no), /doesn't say how many/);
  });
  it("are on hold, or already spent", () => {
    assert.match(heldOrSpent(before, { free: 940, held: 60 }, 6, false), /^6 Credits are on hold/);
    assert.match(heldOrSpent(before, { free: 940, held: 0 }, 6, true), /already spent/);
    for (const now of [before, { free: 1000, held: 60 }, { free: 940, held: 30 }, { free: 930, held: 70 }]) assert.throws(() => heldOrSpent(before, now, 6, false), /with a price of 6 Credits/);
  });
  it("fail when the site shows no hold for a purchase that goes on, or keeps one that ended", () => {
    assert.throws(() => heldOrSpent(before, { free: 940, held: 0 }, 6, false), /0 are on hold, for a purchase that goes on/);
    assert.throws(() => heldOrSpent(before, { free: 940, held: 60 }, 6, true), /6 are on hold, for a purchase that ended/);
  });
  it("are free of the hold once it ended, spent or back", () => {
    assert.deepEqual([released(before, { free: 940, held: 0 }, 6, true), released(before, before, 6, false)], [true, true]);
    assert.deepEqual([released(before, { free: 940, held: 60 }, 6, true), released(before, { free: 940, held: 60 }, 6, false), released(before, { free: 940, held: 0 }, 6, false), released(before, before, 6, true)], [false, false, false, false]);
  });
});

describe("a purchase that starts while an older one is on hold", () => {
  // 100.05 Credits, 10 of them on hold for an older purchase, which is spent or given back while this one waits.
  const [older, item, salt, hash] = [{ free: 900, held: 100 }, { contract: "0xAA", itemId: "1" }, `0x${"0a".repeat(32)}`, `0x${"12".repeat(32)}`] as const;
  const line = (status: CreditsPurchase["status"]): CreditsPurchase => ({ id: "1", salt, contractAddress: "0xaa", itemId: "1", status, txHash: status === "SETTLED" ? hash : null });
  for (const [what, clean, balance] of [["is spent", { free: 900, held: 0 }, 90.05], ["is given back", { free: 1000, held: 0 }, 100.05]] as const) {
    it(`counts from what is left once the older one ${what}`, async () => {
      const [cents, credits]: [Cents[], number[]] = [[older, clean], [balance]];
      const start = () => startsFrom(async () => cents.shift()!, async () => credits.shift()!);
      assert.equal(await start(), undefined);
      assert.equal(credits.length, 1, "the balance was read while something was on hold");
      const { before, had } = (await start())!;
      assert.deepEqual([before, had], [clean, balance]);
      const [spent, back] = [balance - 6, balance];
      assert.match(settledOrBack([line("SETTLED")], item, [{ hash }], { had, left: spent, price: 6 }), /^Spent/);
      assert.match(settledOrBack([line("EXPIRED")], item, [], { had, left: back, price: 6 }), /^Back/);
      assert.throws(() => settledOrBack([line("SETTLED")], item, [{ hash }], { had, left: spent - 10, price: 6 }), /at a price of 6/);
    });
  }
});

describe("the switch for Credits and MANA together", () => {
  it("is on only when the site says so, and one that can't be read isn't off", async (t) => {
    let answer: () => Response;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, "https://testnet.example.com/internal/feature-flags?variants=1");
      return answer();
    });
    const read = (flags: unknown) => ((answer = () => Response.json({ flags })), splitOff("https://testnet.example.com"));
    assert.equal(await read({ "dapps-shop-credits-mana-split": true }), null);
    for (const flags of [{}, { "dapps-shop-credits-mana-split": false }]) assert.match((await read(flags)) ?? "", /which is off there/);
    await assert.rejects(read(undefined), /could not be read/);
    answer = () => new Response("", { status: 502 });
    await assert.rejects(splitOff("https://testnet.example.com"), /answered 502/);
  });
});

describe("what a credit was asked for", () => {
  it("is the items of the request, and says when it is anything else", () => {
    const answer = { credit: { id: "0x01", amount: "1", expiresAt: 1, signature: "0x02" }, maxCreditedValue: "1", usdCents: 10 };
    const items = [{ contractAddress: "0xAA", itemId: "1" }, { contractAddress: "0xAA", itemId: "0" }, { contractAddress: "0xAA", itemId: "1", tradeId: "t" }, { name: "any" }];
    assert.deepEqual(issued({ items }, answer).items, ["0xaa:1", "0xaa:0", "something else", "something else"]);
    assert.deepEqual(issued(items[0], answer).items, ["0xaa:1"]);
  });
});

describe("how a purchase with Credits ended", () => {
  const [item, SALT, HASH] = [{ contract: "0xAA", itemId: "1" }, `0x${"0a".repeat(32)}`, `0x${"12".repeat(32)}`] as const;
  const line = (o: Partial<CreditsPurchase> = {}): CreditsPurchase => ({ id: "1", salt: SALT, contractAddress: "0xaa", itemId: "1", status: "SETTLED", txHash: HASH, ...o });
  const [spent, back] = [{ had: 20, left: 14, price: 6 }, { had: 20, left: 20, price: 6 }];
  const minted = [{ hash: HASH }];
  it("is known once nothing of that credit is pending, whatever became of others", () => {
    const other = line({ id: "2", salt: `0x${"0b".repeat(32)}`, status: "EXPIRED" });
    assert.deepEqual([endOf([other], SALT), endOf([other, line({ status: "PENDING" })], SALT), endOf([other, line({ salt: SALT.toUpperCase().replace("0X", "0x") })], SALT)?.length], [undefined, undefined, 1]);
  });
  it("isn't waited for once the site says something else of it", () => assert.equal(endOf([line({ status: undefined as never })], SALT)?.length, 1));
  it("is with the item and without the Credits, or the other way around", () => {
    assert.match(settledOrBack([line()], item, minted, spent), /^Spent: from 20 to 14/);
    assert.match(settledOrBack([line({ status: "EXPIRED", txHash: null })], item, [], back), /^Back: A has its 20 Credits/);
  });
  for (const [what, lines, got, credits, says] of [
    ["another item", [line({ itemId: "2" })], minted, spent, /which was of item 1/],
    ["an item of another collection", [line({ contractAddress: "0xbb" })], minted, spent, /which was of item 1/],
    ["two purchases", [line(), line({ id: "2" })], minted, spent, /which was of item 1/],
    ["a mint in another transaction", [line()], [{ hash: `0x${"34".repeat(32)}` }], spent, /another transaction/],
    ["a mint that the site names no transaction for", [line({ txHash: null })], minted, spent, /another transaction/],
    ["Credits spent and no item", [line()], [], spent, /A got 0 of the item/],
    ["an item and no Credits spent", [line()], minted, back, /went from 20 to 20/],
    ["two of the item", [line()], [...minted, ...minted], spent, /A got 2/],
    ["Credits given back and the item kept", [line({ status: "EXPIRED" })], minted, back, /says EXPIRED, A got 1/],
    ["Credits not given back", [line({ status: "EXPIRED" })], [], spent, /says EXPIRED/],
    ["no status, and nothing moved", [line({ status: undefined as never })], [], back, /“undefined” of this purchase/],
    ["a status that nobody knows, and nothing moved", [line({ status: "RETIRED" as never })], [], back, /“RETIRED” of this purchase/],
    ["a price that can't be read", [line()], minted, { ...spent, price: NaN }, /no amount of Credits/],
    ["a balance that can't be read", [line({ status: "EXPIRED" })], [], { ...back, left: NaN }, /no amount of Credits/],
  ] as const) it(`fails with ${what}`, () => assert.throws(() => settledOrBack([...lines], item, [...got] as never, credits), says));
});
