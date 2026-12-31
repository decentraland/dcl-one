import assert from "node:assert/strict";
import { test } from "node:test";
import { dove, jacket } from "./world-choice.mts";
import { findResale } from "./world-browse.mts";
import { missingResult, searchOffset, settleResult, pictureItem, pictured, resultIndex, type Result } from "./world-search.mts";

const art = (contract: string, id: string) => "/contents/urn:decentraland:amoy:collections-v2:" + contract + ":" + id + "/thumbnail";
const target = { name: dove.name, contractAddress: dove.contract, itemId: dove.itemId, rarity: "exotic", priceCredits: 3, creator: "creator" };
const other = { ...target, contractAddress: jacket.contract, rarity: "epic" };
const tile: Result = { name: "Dove", rarity: "exotic", credits: 3, creator: "creator", image: art(dove.contract, "0") };
const first = { ...tile, rarity: "epic", image: art(jacket.contract, "0") };

test("a thumbnail names the contract and whole item id, including an escaped URN", () => {
  assert.deepEqual(pictured([other, target], tile.image), [target]);
  assert.deepEqual(pictured([other], tile.image), []);
  assert.ok(pictureItem(encodeURIComponent(tile.image), dove));
  assert.ok(!pictureItem(art(dove.contract, "01"), dove));
  assert.ok(!pictureItem(first.image, dove));
  assert.ok(!pictureItem("/image?next=" + tile.image, dove));
});

test("Dove can share its name and price, even its rarity, without selecting another item", () => {
  assert.equal(resultIndex([first, tile, first, first, first], [], dove, []), 1);
  assert.equal(resultIndex([{ ...first, rarity: tile.rarity }], [target], dove, ["creator"]), -1);
  assert.equal(resultIndex([first], [other], jacket, []), -1);
  assert.throws(() => resultIndex([tile, tile], [target], dove, []));
});

test("a missing picture needs the same position, rarity, price and creator on the search page", () => {
  const anonymous = { ...tile, image: "" };
  const lookup = (card: Result) => resultIndex([first, card], [other, target], dove, ["creator"]);
  assert.equal(lookup(anonymous), 1);
  for (const change of [{ rarity: "epic" }, { credits: 4 }, { name: "Doves" }, { creator: "other" }])
    assert.equal(lookup({ ...anonymous, ...change }), -1);
  assert.equal(resultIndex([anonymous], [other, target], dove, ["creator"]), -1);
});

test("a card with no Credits price matches the catalogue even when the item is on sale", () => {
  const { priceCredits, ...rest } = target;
  const tileOff = { ...tile, image: "", credits: NaN };
  for (const isOnSale of [true, false, undefined]) for (const priceCredits of [undefined, null, 0]) {
    const row = { ...rest, priceCredits, isOnSale };
    assert.equal(resultIndex([tileOff], [row], dove, ["creator"]), 0);
    for (const mismatch of [{ creator: "someone" }, { rarity: "epic" }, { name: "Other" }, { credits: 3 }])
      assert.equal(resultIndex([{ ...tileOff, ...mismatch }], [row], dove, ["creator"]), -1);
  }
  assert.equal(resultIndex([tileOff], [target], dove, ["creator"]), -1);
  assert.equal(resultIndex([{ ...tileOff, credits: priceCredits }], [{ ...rest, isOnSale: false }], dove, ["creator"]), -1);
});

test("a late picture or late catalogue rows can identify a result", async () => {
  const origin = "https://shop.example";
  for (const endpoint of ["items", "unified"]) {
    const url = origin + "/shop-api/v3/catalog/" + endpoint + "?skip=48&search=dove";
    assert.equal(searchOffset(url, origin, dove.name), 48);
    assert.equal(searchOffset(url, origin, "Other"), undefined);
    assert.equal(searchOffset(url, "https://elsewhere.example", dove.name), undefined);
  }
  const empty = { ...tile, image: "" };
  for (const picture of [true, false]) {
    let calls = 0;
    const i = await settleResult(dove, async () => ({
      tiles: [++calls > 1 && picture ? tile : empty], rows: calls > 1 && !picture ? [target] : [],
    }), async () => ["creator"], 1000);
    assert.equal(i, 0);
    assert.ok(calls > 1);
  }
  await assert.rejects(settleResult(dove, async () => ({ tiles: [first], rows: [target] }), async () => ["creator"], 0), /disagrees/);
});

test("the node can name a resale off the first page, even when search omits it", async () => {
  const row = { ...target, category: "wearable", listingType: "secondary" };
  const lookup = async (type: string, skip: number) => type === "primary" ? [] : skip ? [row] : [{ ...row, itemId: "" }];
  const found = await findResale(lookup, async item => item.name);
  assert.equal(found, dove.name);
  await assert.rejects(findResale(lookup, async item => { throw missingResult(item.name); }), /node lists.*search/i);
  const mixed = await findResale(async (type, skip) => skip ? [] : type === "primary" ?
    [{ ...row, listingType: "primary" }] : [row, { ...row, itemId: "3" }], async item => item.itemId);
  assert.equal(mixed, "3");
  await assert.rejects(findResale(async () => [], async () => 1), /only on resale/);
  await assert.rejects(findResale(lookup, async () => { throw new Error("wrong picture"); }), /wrong picture/);
});
