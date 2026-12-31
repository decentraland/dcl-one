import { describe, expect, it } from "vitest";

import { BOOK } from "../payment/fixtures";
import { CREDIT_REQUEST_MS } from "./creditRequest";
import type { CartGroup } from "./partition";
import { createCartStore, type CartStorage } from "./store";

const HAT = '[{"usdPriceCents":100,"itemId":"7"}]';

/** A credits group as the cart holds it: one hat, or `units` of the lines given. */
const groupOf = (keyId = "store", lineIds = ["hat"], units = 1) => ({ keyId, lineIds, units, total: { method: "credits", quoted: 100, charged: 100 } }) as unknown as CartGroup;

/** The buyer's cart over `data`, at a clock the test sets; each id it makes is new. */
function cart(data = new Map<string, string>(), account: string | null = BOOK.buyer) {
  const clock = { now: 1_000_000 };
  const storage: CartStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  const store = createCartStore({ storage: () => storage, now: () => clock.now });
  store.scopeTo(account);
  const request = (keyId = "store", lines = HAT) => store.creditRequest(groupOf(keyId), lines, 100, () => `id ${(made += 1)}`);
  const ask = (keyId?: string, lines?: string) => request(keyId, lines).id;
  return { data, clock, store, request, ask };
}
let made = 0;

describe("the id a group's credit is asked for under", () => {
  it("stays the same for the same lines until the credit comes back, a reload included", () => {
    const { data, ask } = cart();
    const id = ask();
    expect(ask()).toBe(id);
    const reloaded = cart(data);
    expect(reloaded.ask()).toBe(id);
    reloaded.request().forget();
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
    const { clock, store, request, ask } = cart();
    const groups = [groupOf(), groupOf("marketplace")];
    expect(store.creditsAsked(groups)).toBe(0);
    ask();
    ask();
    expect(store.creditsAsked(groups)).toBe(100);
    ask("marketplace");
    expect(store.creditsAsked(groups)).toBe(200);
    request().forget();
    expect(store.creditsAsked(groups)).toBe(100);
    clock.now += CREDIT_REQUEST_MS;
    expect(store.creditsAsked(groups)).toBe(0);
  });

  it("counts nothing for a cart that holds other lines, or more of them", () => {
    const { store, ask } = cart();
    ask();
    expect(store.creditsAsked([groupOf()])).toBe(100);
    for (const other of [groupOf("store", ["coat"]), groupOf("store", ["hat", "coat"], 2), groupOf("store", ["hat"], 2)]) expect(store.creditsAsked([other])).toBe(0);
    expect(store.creditsAsked([])).toBe(0);
  });

  it("is kept when an older request of the same group is answered, as another tab's", () => {
    const { data, request } = cart();
    const older = request();
    const newer = cart(data).request("store", HAT.replace("100", "120"));
    older.forget();
    expect(cart(data).ask("store", HAT.replace("100", "120"))).toBe(newer.id);
  });

  it("is forgotten for the account that asked, also when another is signed in by then", () => {
    const { data, store, request, ask } = cart();
    const asked = request();
    store.scopeTo(BOOK.creator);
    const others = ask();
    asked.forget();
    expect(ask()).toBe(others);
    expect(cart(data).ask()).not.toBe(asked.id);
  });

  it("is another each time where nothing can be kept or nobody is signed in, and an unreadable record is replaced", () => {
    const refuse = () => {
      throw new Error("blocked");
    };
    const blocked = createCartStore({ storage: () => ({ getItem: refuse, setItem: refuse, removeItem: refuse }) });
    blocked.scopeTo(BOOK.buyer);
    const ids = ["first", "second"];
    expect(blocked.creditRequest(groupOf(), HAT, 100, () => ids.shift()!).id).toBe("first");
    const second = blocked.creditRequest(groupOf(), HAT, 100, () => ids.shift()!);
    expect(second.id).toBe("second");
    expect(blocked.creditsAsked([groupOf()])).toBe(0);
    second.forget();
    const { data, ask } = cart(new Map([[`dcl-shop-credit-requests:v1:${BOOK.buyer}`, "not JSON"]]));
    expect(ask()).toBe(ask());
    expect(data.size).toBe(1);
    const none = cart(undefined, null);
    expect(none.ask()).not.toBe(none.ask());
    expect(none.data.size).toBe(0);
  });
});
