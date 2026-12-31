import { describe, expect, it } from "vitest";

import { BOOK, SIGNED_OUT, storeMint, wearableResale, web2, web3 } from "../payment/fixtures";
import { offerQuote } from "../model/purchase";
import { prepareResume } from "./machine";
import { partitionCart } from "./partition";
import { createCartStore, type CartStorage, type CartStore } from "./store";

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** The buyer's cart open in one tab of the browser that keeps `storage`. */
function tab(storage: CartStorage): CartStore {
  const store = createCartStore({ storage: () => storage });
  store.scopeTo(BOOK.buyer);
  return store;
}

const add = (store: CartStore, offer = storeMint(web2())) => store.add({ asset: offer.asset, display: { name: "Line" }, seen: offer });
const ids = (store: CartStore) => store.getSnapshot().lines.map((l) => l.id);

function startCheckout(store: CartStore) {
  const priced = store.getSnapshot().lines.map((line) => ({ line: { ...line, method: "credits" as const }, offer: line.seen }));
  return store.startCheckout(partitionCart(priced, web2(), { creditsBalance: 1_000_000 as never, report: () => {} }).groups).groups[0]!.keyId;
}

describe("one cart in two tabs", () => {
  it("an item one takes out isn't put back by the other's checkout", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    const line = add(a);
    const b = tab(storage);
    const keyId = startCheckout(b);
    a.remove(line.id);
    b.dispatch(keyId, { type: "authorize" });
    expect(ids(tab(storage))).toEqual([]);
  });

  it("an edit starts from the lines the other left", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    const bought = add(a);
    const b = tab(storage);
    a.remove(bought.id);
    const kept = add(a, wearableResale(web2()));
    b.setMethod(bought.id, "credits");
    expect(ids(b)).toEqual([kept.id]);
    b.setMethod(kept.id, "mana");
    expect(tab(storage).getSnapshot().lines).toMatchObject([{ id: kept.id, method: "mana" }]);
  });

  it("an item taken out by one stops the other's purchase of it, and of nothing else", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    const gone = add(a);
    const kept = add(a, wearableResale(web2()));
    const b = tab(storage);
    a.remove(gone.id);
    expect(b.syncCheckout([kept.id])).toBe(false);
    expect(b.syncCheckout([gone.id, kept.id])).toBe(true);
    expect(ids(b)).toEqual([kept.id]);
  });

  it("one opened while the other is starting a purchase finds it once sent, and never writes over it", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    const line = add(a);
    const keyId = startCheckout(a);
    a.dispatch(keyId, { type: "authorize" });
    const b = tab(storage);
    expect(b.syncCheckout([line.id])).toBe(false);
    a.dispatch(keyId, { type: "submit" });
    const sent = a.getSnapshot().checkout;
    b.replaceCheckout(prepareResume(b.getSnapshot().checkout!));
    expect(tab(storage).getSnapshot().checkout).toEqual(sent);
    expect(b.syncCheckout([line.id])).toBe(true);
    expect(b.getSnapshot().checkout).toEqual(sent);
    a.dispatch(keyId, { type: "failed", failure: { kind: "rejected", message: "refused" } });
    expect(tab(storage).getSnapshot().checkout!.groups).toMatchObject([{ status: "failed" }]);
  });

  it("a checkout the other started since is taken, and one it closed is left to this page", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    add(a);
    startCheckout(a);
    const b = tab(storage);
    const own = b.getSnapshot().checkout;
    a.replaceCheckout(null);
    b.takeMoved();
    expect(b.getSnapshot().checkout).toBe(own);
    a.dispatch(startCheckout(a), { type: "authorize" });
    b.takeMoved();
    expect(b.getSnapshot().checkout).toEqual(a.getSnapshot().checkout);
    expect(b.getSnapshot().checkout).not.toEqual(own);
  });

  it("a checkout this page couldn't save isn't taken for another's change", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    add(a);
    const keyId = startCheckout(a);
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    a.dispatch(keyId, { type: "authorize" });
    const mine = a.getSnapshot().checkout;
    a.takeMoved();
    expect(a.getSnapshot().checkout).toBe(mine);
  });

  it("a group in flight stays this page's own in the new checkout that keeps it", () => {
    const storage = memoryStorage();
    const a = tab(storage);
    add(a);
    const keyId = startCheckout(a);
    a.dispatch(keyId, { type: "authorize" });
    a.dispatch(keyId, { type: "submit" });
    const kept = a.getSnapshot().checkout!.groups;
    a.replaceCheckout({ ...a.startCheckout([]), id: "another", groups: kept });
    expect(a.checkoutKept()).toBe(true);
    expect(a.syncCheckout()).toBe(false);
    expect(tab(storage).getSnapshot().checkout).toMatchObject({ id: "another", groups: [{ keyId, status: "submitted" }] });
  });
});

it("a line both carts hold keeps the account's quantity and way to pay, and the price the visitor saw, never as a recent one", () => {
  const storage = memoryStorage();
  const store = createCartStore({ storage: () => storage });
  const offer = storeMint(web2());
  const saved = { asset: offer.asset, display: { name: "Line" }, seen: null };
  store.scopeTo(BOOK.buyer);
  const { id } = store.add({ ...saved, quantity: 2 });
  store.setMethod(id, "mana");
  store.scopeTo(null);
  store.add({ ...saved, seen: offer });
  store.scopeTo(BOOK.buyer);
  expect(store.getSnapshot().lines).toMatchObject([{ id, quantity: 2, method: "mana", seen: { ...offer, quotedAt: 0 } }]);
});

it("a line saved to pay in MANA keeps the MANA price it was saved at when the visitor was shown none", () => {
  const storage = memoryStorage();
  const store = createCartStore({ storage: () => storage });
  const own = storeMint(web3());
  const visitor = storeMint(SIGNED_OUT);
  expect([offerQuote(own, "mana"), offerQuote(visitor, "mana")]).toEqual([expect.anything(), null]);
  const line = { asset: own.asset, display: { name: "Line" } };
  store.scopeTo(BOOK.buyer);
  const { id } = store.add({ ...line, seen: own });
  store.setMethod(id, "mana");
  store.scopeTo(null);
  store.add({ ...line, seen: visitor });
  store.scopeTo(BOOK.buyer);
  expect(store.getSnapshot().lines).toMatchObject([{ id, method: "mana", seen: own }]);
});

it("a cart that can't be stored still works, and no other page is taken to have changed it", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  for (const storage of [null, { ...memoryStorage(), setItem: blocked }, { getItem: blocked, setItem: blocked, removeItem: blocked }]) {
    const store = createCartStore({ storage: () => storage });
    store.scopeTo(BOOK.buyer);
    const line = add(store);
    store.setMethod(line.id, "mana");
    expect(store.syncCheckout([line.id])).toBe(false);
    expect(store.getSnapshot().lines).toMatchObject([{ id: line.id, method: "mana" }]);
  }
});
