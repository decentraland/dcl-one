import assert from "node:assert/strict";
import { test } from "node:test";
import { AMOY } from "./places.mts";
import { linksToItem, type Notice } from "./notifications.mts";
import { listingCard, paysListing } from "./cases-creator.mts";
import type { Made } from "./creator.mts";
import type { Asked } from "./asked.mts";

const creator = "0x" + "a".repeat(40), other = "0x" + "b".repeat(40), contract = "0x" + "c".repeat(40);
const item: Made = { name: "Hat on sale", contract, itemId: "0", category: "wearable", available: 2, listed: true, trade: "one" };
const listing = (signer = creator, assetType = 2, amount = "100000000000000000", beneficiary = creator) => ({
  id: "one", chainId: AMOY.chain.id, contract: AMOY.marketplace, signature: "0x12", signer,
  sent: [{ assetType: 4, contractAddress: contract, itemId: "0" }],
  received: [{ assetType, contractAddress: AMOY.mana, amount, beneficiary }],
});

test("a creator's listing is read only when it is its own, for that many Credits", async t => {
  let sale = listing();
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: sale }));
  const read = () => listingCard("https://shop.example", item, creator, 1);
  assert.equal((await read()).price, "0.1");
  for (const wrong of [listing(other), listing(creator, 1), listing(creator, 2, "200000000000000000"), listing(creator, 2, undefined, other)]) {
    sale = wrong;
    await assert.rejects(read(), /own listing at 1 Credits/);
  }
});

test("nothing is signed before the listing was read, or for another call", () => {
  const asked = { what: "to pay with Credits with a signature", contract, by: { chain: AMOY.chain.id, from: other } } as unknown as Asked;
  assert.throws(() => paysListing(asked, other, undefined, true), /before the listing/);
  const card = { name: item.name, credits: 1, contract, itemId: "0", price: "0.1", trade: { id: "one", signature: "0x12", signer: creator, currency: "dollars" as const, beneficiary: creator } };
  assert.throws(() => paysListing(asked, other, card, true), /The wallet was asked/);
});

test("a sale's notice links to the item or to its copy", () => {
  const n = (link: string) => ({ metadata: { link } }) as Notice;
  assert.ok(linksToItem(n(`https://any.example/contracts/${contract}/items/0`), item));
  assert.ok(!linksToItem(n(`https://any.example/contracts/${contract}/items/10`), item));
  assert.ok(!linksToItem(n(`https://any.example/contracts/${contract}/tokens/0`), item));
});
