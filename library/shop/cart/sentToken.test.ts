import { describe, expect, it } from "vitest";

import { BOOK, storeMint, wearableResale, web2 } from "../payment/fixtures";
import { removeSentToken } from "./sentToken";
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

/** Starts the cart's own checkout in `cart` and answers the group that pays the resale. */
function startCheckout(cart: ReturnType<typeof tab>, token: string) {
  const lines = cart.getSnapshot().lines.map((line) => ({ line: { ...line, method: "mana" as const }, offer: line.seen }));
  const groups = partitionCart(lines, { kind: "web3", address: BOOK.buyer } as never, { creditsBalance: 0 as never, report: () => {} }).groups;
  return cart.startCheckout(groups).groups.find((g) => g.lineIds.includes(token))!.keyId;
}

const DECLINED = { type: "failed", failure: { kind: "rejected", message: "Declined" } } as const;

describe("removeSentToken", () => {
  it("takes the token off the cart whatever listing it was saved from, and leaves the rest", () => {
    const { cart, item, ids } = saved();
    cart.add({ asset: resale.asset, listing: { orderId: "order-9" }, display: { name: "Jacket" } });
    removeSentToken(cart, BOOK.buyer, { ...TOKEN, contractAddress: TOKEN.contractAddress.toUpperCase().replace("0X", "0x") });
    expect(ids()).toEqual([item]);
  });

  it.each([
    ["on another network", { chainId: 1 }],
    ["another token of the collection", { tokenId: "999" }],
    ["one it can't name", { contractAddress: "not an address" }],
  ])("leaves the cart as it was for %s", (_, other) => {
    const { cart, item, token, ids } = saved();
    removeSentToken(cart, BOOK.buyer, { ...TOKEN, ...other });
    expect(ids()).toEqual([item, token]);
  });

  it.each([
    ["another account's, signed in before the purchase was sent", BOOK.reseller],
    ["a visitor's", null],
  ])("leaves %s cart as it was, and the buyer's too", (_, signedIn) => {
    const storage = browser();
    const { cart, ids } = saved(storage);
    const kept = ids();
    cart.scopeTo(signedIn);
    const theirs = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" } }).id;
    removeSentToken(cart, BOOK.buyer, TOKEN);
    expect(ids()).toEqual([theirs]);
    expect(tab(storage).getSnapshot().lines.map((l) => l.id)).toEqual(kept);
  });

  it("sent while another account was signed in, it leaves the buyer's cart once the buyer is back, and only then", () => {
    const storage = browser();
    const { cart, item, token, ids } = saved(storage);
    cart.scopeTo(BOOK.reseller);
    const theirs = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" } }).id;
    removeSentToken(cart, BOOK.buyer, TOKEN);
    removeSentToken(cart, BOOK.buyer, TOKEN);
    cart.scopeTo(null);
    cart.scopeTo(BOOK.reseller);
    expect(ids()).toEqual([theirs]);
    cart.scopeTo(BOOK.buyer);
    expect(ids()).toEqual([item]);
    expect(tab(storage).getSnapshot().lines.map((l) => l.id)).toEqual([item]);
    // Saved again after that, it stays: it left once, for that purchase.
    cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" }, seen: resale });
    cart.scopeTo(BOOK.reseller);
    cart.scopeTo(BOOK.buyer);
    expect(ids()).toEqual([item, token]);
  });

  it("back while the buyer's own checkout pays for that line, it stays there to follow it", () => {
    const storage = browser();
    const { cart, item, token, ids } = saved(storage);
    cart.scopeTo(BOOK.reseller);
    removeSentToken(cart, BOOK.buyer, TOKEN);
    const other = tab(storage);
    other.dispatch(startCheckout(other, token), { type: "authorize" });
    cart.scopeTo(BOOK.buyer);
    expect(ids()).toEqual([item, token]);
  });

  it("takes it off the buyer's cart however its address is written, and off none for no buyer", () => {
    const { cart, item, token, ids } = saved();
    removeSentToken(cart, null, TOKEN);
    expect(ids()).toEqual([item, token]);
    removeSentToken(cart, BOOK.buyer.toUpperCase().replace("0X", "0x"), TOKEN);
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
      const keyId = startCheckout(buying, token);
      buying.dispatch(keyId, { type: "authorize" });
      if (status === "failed") buying.dispatch(keyId, DECLINED);
      if (status === "submitted" || status === "confirmed") buying.dispatch(keyId, { type: "submit" });
      if (status === "confirmed") buying.dispatch(keyId, { type: "confirmed" });
      removeSentToken(page, BOOK.buyer, TOKEN);
      const left = stays ? [item, token] : [item];
      expect(page.getSnapshot().lines.map((l) => l.id)).toEqual(left);
      // What a reload finds: the checkout, with every line it still follows.
      const reloaded = tab(storage).getSnapshot();
      expect(reloaded.lines.map((l) => l.id)).toEqual(left);
      expect(reloaded.checkout!.groups.find((g) => g.keyId === keyId)!.status).toBe(status);
    });
  });

  describe("opened while another tab was authorizing it", () => {
    type Tab = ReturnType<typeof tab>;
    it.each<[string, (other: Tab, keyId: string) => void, boolean]>([
      ["still authorizing there", () => {}, true],
      ["declined there", (other, keyId) => other.dispatch(keyId, DECLINED), false],
      [
        "declined there twice",
        (other, keyId) => {
          other.dispatch(keyId, DECLINED);
          other.dispatch(keyId, { type: "authorize" });
          other.dispatch(keyId, DECLINED);
        },
        false,
      ],
      [
        "declined there, then authorized again",
        (other, keyId) => {
          other.dispatch(keyId, DECLINED);
          other.dispatch(keyId, { type: "authorize" });
        },
        true,
      ],
      ["sent there", (other, keyId) => other.dispatch(keyId, { type: "submit" }), true],
      ["declined and closed there", (other) => other.replaceCheckout(null), false],
    ])("%s: the line stays only while that purchase may still go through", (_, then, stays) => {
      const storage = browser();
      const { cart: other, item, token } = saved(storage);
      const keyId = startCheckout(other, token);
      other.dispatch(keyId, { type: "authorize" });
      const page = tab(storage);
      then(other, keyId);
      removeSentToken(page, BOOK.buyer, TOKEN);
      expect(tab(storage).getSnapshot().lines.map((l) => l.id)).toEqual(stays ? [item, token] : [item]);
    });

    it("keeps the lines of another purchase it is still authorizing", () => {
      const storage = browser();
      const { cart: other, item, token } = saved(storage);
      const keyId = startCheckout(other, token);
      const rest = other.getSnapshot().checkout!.groups.find((g) => g.keyId !== keyId)!;
      other.dispatch(keyId, { type: "authorize" });
      other.dispatch(rest.keyId, { type: "authorize" });
      const page = tab(storage);
      other.dispatch(keyId, DECLINED);
      expect([...page.linesUnderWay()]).toEqual([item]);
      removeSentToken(page, BOOK.buyer, TOKEN);
      expect(page.getSnapshot().lines.map((l) => l.id)).toEqual([item]);
    });
  });

  // On a clock that stands still, the decline that was saved and the retry that wasn't happen at the same moment.
  describe.each([
    ["later", 1],
    ["at the same moment", 0],
  ])("when the browser can no longer save the cart, and the purchase it saved as declined is retried %s", (_, tick) => {
    type Cart = ReturnType<typeof createCartStore>;
    it.each<[string, (cart: Cart, token: string) => unknown]>([
      ["in the same checkout", () => {}],
      ["in a new checkout", (cart, token) => startCheckout(cart, token)],
      ["in the second new checkout", (cart, token) => (startCheckout(cart, token), startCheckout(cart, token))],
      ["in a new checkout, the declined one closed", (cart, token) => (cart.replaceCheckout(null), startCheckout(cart, token))],
    ])("%s, keeps its line once this page has sent it", (_, restart) => {
      const storage = browser();
      let full = false;
      let clock = 0;
      const unlessFull = <A extends unknown[]>(write: (...args: A) => void) => (...args: A) => {
        if (full) throw new Error("full");
        write(...args);
      };
      const cart = createCartStore({
        storage: () => ({ getItem: storage.getItem, setItem: unlessFull(storage.setItem), removeItem: unlessFull(storage.removeItem) }),
        now: () => (clock += tick),
      });
      cart.scopeTo(BOOK.buyer);
      const token = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" }, seen: resale }).id;
      const keyId = startCheckout(cart, token);
      cart.dispatch(keyId, { type: "authorize" });
      cart.dispatch(keyId, DECLINED);
      full = true;
      restart(cart, token);
      for (const type of ["authorize", "submit"] as const) {
        cart.dispatch(keyId, { type });
        expect([...cart.linesUnderWay()]).toEqual([token]);
      }
      expect(tab(storage).getSnapshot().checkout!.groups[0]!.status).toBe("failed");
      removeSentToken(cart, BOOK.buyer, TOKEN);
      expect(cart.getSnapshot().lines.map((l) => l.id)).toEqual([token]);
    });
  });

  it("keeps a line this page is authorizing when the browser keeps no storage", () => {
    const { cart, item, token, ids } = saved();
    cart.dispatch(startCheckout(cart, token), { type: "authorize" });
    removeSentToken(cart, BOOK.buyer, TOKEN);
    expect(ids()).toEqual([item, token]);
  });
});
