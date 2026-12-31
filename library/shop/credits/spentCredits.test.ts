import { describe, expect, it, vi } from "vitest";

import { createCartStore, type CartStorage } from "../cart/store";
import type { PurchaseState } from "../model/purchase";
import { decodeUsdBalance } from "./credits";
import { heldWithoutSpent, noteSpentCredits, spentCredits, subscribeSpentCredits } from "./spentCredits";

function memory(): CartStorage {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) };
}
const blocked: CartStorage = {
  getItem: () => { throw new Error("blocked"); },
  setItem: () => { throw new Error("blocked"); },
  removeItem: () => {},
};

/** Two purchases of the same item for the same Credits: only the id tells them apart. */
const held = decodeUsdBalance({
  balanceCents: 500,
  held: {
    cents: 540,
    credits: 54,
    releasesAtSeconds: 900,
    purchases: [
      { salt: "0xAA", credits: 27, releasesAtSeconds: 900, contractAddress: "0xc", itemId: "1" },
      { salt: "0xbb", credits: 27, releasesAtSeconds: 600, contractAddress: "0xc", itemId: "1" },
    ],
  },
}).held!;

describe("what is shown as on hold", () => {
  it("leaves out only the purchase that went through: the other keeps its amount, its count and its time", () => {
    expect(heldWithoutSpent(held, JSON.stringify(["0xaa"]))).toEqual({ credits: 27, releasesAtSeconds: 600, purchases: [held.purchases[1]] });
  });

  it("is nothing once every purchase went through, and all of it while none did", () => {
    expect(heldWithoutSpent(held, JSON.stringify(["0xaa", "0xbb"]))).toBeUndefined();
    expect(heldWithoutSpent(held, JSON.stringify(["0xcc"]))).toBe(held);
    expect(heldWithoutSpent(undefined, "[]")).toBeUndefined();
  });

  it("keeps a purchase the node names no credit for, and gives no time while one of those left has none", () => {
    const nameless = { ...held, purchases: [held.purchases[0]!, { ...held.purchases[1]!, salt: null, releasesAtSeconds: null }] };
    expect(heldWithoutSpent(nameless, JSON.stringify(["0xaa"]))).toMatchObject({ credits: 27, releasesAtSeconds: null });
  });
});

describe("the credits this browser saw spent", () => {
  it("are each account's own, survive a reload, and tell who listens", () => {
    const storage = memory();
    const heard = vi.fn();
    const off = subscribeSpentCredits(heard);
    noteSpentCredits(storage, "0xReload", ["0xAA"]);
    off();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(storage.getItem("dcl-shop-spent-credits:v1:0xreload")).toBe('["0xaa"]');
    expect(spentCredits(storage, "0xRELOAD")).toBe('["0xaa"]');
    expect(spentCredits(storage, "0xother")).toBe("[]");
    expect(spentCredits(storage, null)).toBe("[]");
  });

  it("keep another tab's, and only the newest", () => {
    const storage = memory();
    storage.setItem("dcl-shop-spent-credits:v1:0xtabs", '["0xother-tab"]');
    noteSpentCredits(storage, "0xtabs", ["0xmine"]);
    expect(JSON.parse(spentCredits(storage, "0xtabs"))).toEqual(["0xother-tab", "0xmine"]);
    noteSpentCredits(storage, "0xtabs", Array.from({ length: 60 }, (_, i) => `0x${i}`));
    expect(JSON.parse(storage.getItem("dcl-shop-spent-credits:v1:0xtabs")!)).toHaveLength(50);
  });

  it("lose none of another tab's when an older tab notes one more", () => {
    const storage = memory();
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `0x${from + i}`);
    noteSpentCredits(storage, "0xstale", ids(1, 50));
    storage.setItem("dcl-shop-spent-credits:v1:0xstale", JSON.stringify(ids(51, 100)));
    noteSpentCredits(storage, "0xstale", ["0x101"]);
    expect(JSON.parse(storage.getItem("dcl-shop-spent-credits:v1:0xstale")!)).toEqual(ids(52, 101));
    expect(JSON.parse(spentCredits(storage, "0xstale"))).toEqual(ids(52, 101));
  });

  it("reach every listener though one throws, and ids that aren't ids are left out", () => {
    const heard = vi.fn();
    const offs = [subscribeSpentCredits(() => { throw new Error("listener"); }), subscribeSpentCredits(heard)];
    expect(() => noteSpentCredits(memory(), "0xthrows", ["0xaa", 7, null] as unknown as string[])).not.toThrow();
    expect(heard).toHaveBeenCalledTimes(1);
    for (const off of offs) off();
    expect(() => noteSpentCredits(memory(), "0xthrows", "0xaa" as unknown as string[])).not.toThrow();
  });

  it("are known to the page alone where storage is blocked or unreadable, and noting them never throws", () => {
    expect(() => noteSpentCredits(blocked, "0xblocked", ["0xaa"])).not.toThrow();
    expect(spentCredits(blocked, "0xblocked")).toBe('["0xaa"]');
    const broken = memory();
    broken.setItem("dcl-shop-spent-credits:v1:0xbroken", "{");
    expect(spentCredits(broken, "0xbroken")).toBe("[]");
  });
});

describe("a checkout", () => {
  const ACCOUNT = "0xbuyer";
  function sent(creditIds: string[]) {
    const onSpent = vi.fn();
    const store = createCartStore({ storage: () => null, onSpent });
    store.scopeTo(ACCOUNT);
    const group = { keyId: "g", key: {}, lineIds: [], status: "authorizing", creditIds: [], txHash: null, failure: null, updatedAt: 0, attempts: 1 };
    store.replaceCheckout({ id: "c", account: ACCOUNT, createdAt: 0, groups: [group] } as unknown as PurchaseState);
    if (creditIds.length) store.dispatch("g", { type: "authorized", creditIds });
    store.dispatch("g", { type: "submit" });
    store.dispatch("g", { type: "hash", txHash: "0xhash" });
    store.dispatch("g", { type: "observed" });
    expect(onSpent).not.toHaveBeenCalled();
    return { store, onSpent };
  }

  it("tells its credits once its purchase is confirmed, not when it is sent", () => {
    const { store, onSpent } = sent(["0xaa"]);
    store.dispatch("g", { type: "confirmed" });
    expect(onSpent.mock.calls).toEqual([[ACCOUNT, ["0xaa"]]]);
  });

  it("stays confirmed though the one it tells throws", () => {
    const { store, onSpent } = sent(["0xaa"]);
    onSpent.mockImplementation(() => { throw new Error("told"); });
    expect(store.dispatch("g", { type: "confirmed" }).groups[0]!.status).toBe("confirmed");
  });

  it("tells nothing of a purchase that reverted, nor of one paid without Credits", () => {
    const reverted = sent(["0xaa"]);
    reverted.store.dispatch("g", { type: "failed", failure: { kind: "reverted", message: "" } });
    expect(reverted.onSpent).not.toHaveBeenCalled();
    const mana = sent([]);
    mana.store.dispatch("g", { type: "confirmed" });
    expect(mana.onSpent).not.toHaveBeenCalled();
  });
});
