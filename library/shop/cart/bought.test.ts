import { describe, expect, it } from "vitest";

import { BOOK, storeMint, wearableResale, web2 } from "../payment/fixtures";
import { removeBoughtToken } from "./bought";
import { partitionCart } from "./partition";
import { type CartStorage, createCartStore } from "./store";

const resale = wearableResale(web2());
if (resale.asset.token.kind !== "token") throw new Error("the resale fixture sells a token");
const TOKEN = { chainId: resale.asset.chainId, contractAddress: resale.asset.contract, tokenId: resale.asset.token.tokenId };

/** One browser's storage, which its tabs share. */
function browser(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** A tab with `account`'s cart, as `storage` keeps it. */
function tab(storage: CartStorage | null, account: string = BOOK.buyer) {
  const cart = createCartStore({ storage: () => storage });
  cart.scopeTo(account);
  return cart;
}

/** A buyer's cart holding a creator's item and the resale, saved before resales were bought from their page. */
function saved(storage: CartStorage | null = null, account: string = BOOK.buyer) {
  const cart = tab(storage, account);
  const mint = storeMint(web2());
  const item = cart.add({ asset: mint.asset, display: { name: "Hat" }, seen: mint });
  const token = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" }, seen: resale });
  return { cart, item: item.id, token: token.id, ids: () => cart.getSnapshot().lines.map((l) => l.id) };
}

describe("removeBoughtToken", () => {
  it("takes the token off the cart whatever listing it was saved from, and leaves the rest", () => {
    const { cart, item, ids } = saved();
    cart.add({ asset: resale.asset, listing: { orderId: "order-9" }, display: { name: "Jacket" } });
    removeBoughtToken(cart, BOOK.buyer, { ...TOKEN, contractAddress: TOKEN.contractAddress.toUpperCase().replace("0X", "0x") });
    expect(ids()).toEqual([item]);
  });

  it.each([
    ["on another network", { chainId: 1 }],
    ["another token of the collection", { tokenId: "999" }],
    ["one it can't name", { contractAddress: "not an address" }],
  ])("leaves the cart as it was for %s", (_, other) => {
    const { cart, item, token, ids } = saved();
    removeBoughtToken(cart, BOOK.buyer, { ...TOKEN, ...other });
    expect(ids()).toEqual([item, token]);
  });

  it.each([
    ["another account's, signed in before the purchase confirmed", BOOK.reseller],
    ["a visitor's", null],
  ])("leaves %s cart as it was, and the buyer's too", (_, signedIn) => {
    const storage = browser();
    const { cart, ids } = saved(storage);
    const kept = ids();
    cart.scopeTo(signedIn);
    const theirs = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" } }).id;
    removeBoughtToken(cart, BOOK.buyer, TOKEN);
    expect(ids()).toEqual([theirs]);
    expect(tab(storage).getSnapshot().lines.map((l) => l.id)).toEqual(kept);
  });

  it("takes it off the buyer's cart however its address is written, and off none for no buyer", () => {
    const { cart, item, token, ids } = saved();
    removeBoughtToken(cart, null, TOKEN);
    expect(ids()).toEqual([item, token]);
    removeBoughtToken(cart, BOOK.buyer.toUpperCase().replace("0X", "0x"), TOKEN);
    expect(ids()).toEqual([item]);
  });

  describe.each(["this page", "another tab"])("with the cart's own checkout in %s", (where) => {
    it.each([
      ["authorizing", true],
      ["submitted", true],
      ["confirmed", true],
      ["failed", false],
    ] as const)("%s: the line stays only while its purchase has it to follow", (status, stays) => {
      const storage = browser();
      const { cart: page, item, token } = saved(storage);
      // Open since before the checkout started, so it holds none of it.
      const buying = where === "this page" ? page : tab(storage);
      const lines = buying.getSnapshot().lines.map((line) => ({ line: { ...line, method: "mana" as const }, offer: line.seen }));
      const groups = partitionCart(lines, { kind: "web3", address: BOOK.buyer } as never, { creditsBalance: 0 as never, report: () => {} }).groups;
      const keyId = buying.startCheckout(groups).groups.find((g) => g.lineIds.includes(token))!.keyId;
      buying.dispatch(keyId, { type: "authorize" });
      if (status === "failed") buying.dispatch(keyId, { type: "failed", failure: { kind: "rejected", message: "Declined" } });
      if (status === "submitted" || status === "confirmed") buying.dispatch(keyId, { type: "submit" });
      if (status === "confirmed") buying.dispatch(keyId, { type: "confirmed" });
      removeBoughtToken(page, BOOK.buyer, TOKEN);
      const left = stays ? [item, token] : [item];
      expect(page.getSnapshot().lines.map((l) => l.id)).toEqual(left);
      // What a reload finds: the checkout, with every line it still follows.
      const reloaded = tab(storage).getSnapshot();
      expect(reloaded.lines.map((l) => l.id)).toEqual(left);
      expect(reloaded.checkout!.groups.find((g) => g.keyId === keyId)!.status).toBe(status);
    });
  });
});
