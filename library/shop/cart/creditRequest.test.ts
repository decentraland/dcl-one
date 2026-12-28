import { describe, expect, it } from "vitest";

import { BOOK } from "../payment/fixtures";
import { CREDIT_REQUEST_MS } from "./creditRequest";
import { createCartStore, type CartStorage } from "./store";

const HAT = '[{"usdPriceCents":100,"itemId":"7"}]';

/** The buyer's cart over `data`, at a clock the test sets; each id it makes is new. */
function cart(data = new Map<string, string>(), account: string | null = BOOK.buyer) {
  const clock = { now: 1_000_000 };
  const storage: CartStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  const store = createCartStore({ storage: () => storage, now: () => clock.now });
  store.scopeTo(account);
  const ask = (group = "store", lines = HAT) => store.creditRequest(group, lines, 100, () => `id ${(made += 1)}`);
  return { data, clock, store, ask };
}
let made = 0;

describe("the id a group's credit is asked for under", () => {
  it("stays the same for the same lines until the credit comes back, a reload included", () => {
    const { data, ask } = cart();
    const id = ask();
    expect(ask()).toBe(id);
    const reloaded = cart(data);
    expect(reloaded.ask()).toBe(id);
    reloaded.store.creditAnswered("store");
    expect(data.size).toBe(0);
    expect(reloaded.ask()).not.toBe(id);
  });

  it("is another for other lines, another group or another account", () => {
    const { data, ask } = cart();
    const id = ask();
    expect(ask("marketplace")).not.toBe(id);
    expect(ask()).toBe(id);
    expect(ask("store", HAT.replace("100", "120"))).not.toBe(id);
    expect(cart(data, BOOK.creator).ask()).not.toBe(id);
  });

  it("is another once the credit it may hold has little time left, or the clock was set back", () => {
    const { clock, ask } = cart();
    const id = ask();
    clock.now += CREDIT_REQUEST_MS - 1;
    expect(ask()).toBe(id);
    clock.now += 1;
    const next = ask();
    expect(next).not.toBe(id);
    clock.now -= 1;
    expect(ask()).not.toBe(next);
  });

  it("counts what it charges once, until the credit comes back or the id is no longer asked under", () => {
    const { clock, store, ask } = cart();
    expect(store.creditsAsked()).toBe(0);
    ask();
    ask();
    expect(store.creditsAsked()).toBe(100);
    ask("marketplace");
    expect(store.creditsAsked()).toBe(200);
    store.creditAnswered("store");
    expect(store.creditsAsked()).toBe(100);
    clock.now += CREDIT_REQUEST_MS;
    expect(store.creditsAsked()).toBe(0);
  });

  it("is another each time where nothing can be kept or nobody is signed in, and an unreadable record is replaced", () => {
    const refuse = () => {
      throw new Error("blocked");
    };
    const blocked = createCartStore({ storage: () => ({ getItem: refuse, setItem: refuse, removeItem: refuse }) });
    blocked.scopeTo(BOOK.buyer);
    const ids = ["first", "second"];
    expect(blocked.creditRequest("store", HAT, 100, () => ids.shift()!)).toBe("first");
    expect(blocked.creditRequest("store", HAT, 100, () => ids.shift()!)).toBe("second");
    expect(blocked.creditsAsked()).toBe(0);
    blocked.creditAnswered("store");
    const { data, ask } = cart(new Map([[`dcl-shop-credit-requests:v1:${BOOK.buyer}`, "not JSON"]]));
    expect(ask()).toBe(ask());
    expect(data.size).toBe(1);
    const none = cart(undefined, null);
    expect(none.ask()).not.toBe(none.ask());
    expect(none.data.size).toBe(0);
  });
});
