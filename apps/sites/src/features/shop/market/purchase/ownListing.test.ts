import { describe, expect, it } from "vitest";
import { listingOf } from "./ownListing";

const signed = { isOnSale: true, listing: { tradeId: "trade-1", orderId: "order-1" } } as unknown as Parameters<typeof listingOf>[0];
const classic = { isOnSale: true, listing: { tradeId: null, orderId: "order-1" } } as unknown as Parameters<typeof listingOf>[0];

describe("listingOf", () => {
  it("names a signed listing by its trade, and a classic one by its order", () => {
    expect([listingOf(signed), listingOf(classic)]).toEqual([
      { kind: "trade", id: "trade-1" },
      { kind: "order", id: "order-1" },
    ]);
  });

  it("has none for a signed listing this page saw cancelled, while the index still lists it", () => {
    expect(listingOf(signed, (id) => id === "trade-1")).toBeNull();
    expect(listingOf(signed, (id) => id === "trade-2")).toEqual({ kind: "trade", id: "trade-1" });
    expect(listingOf(classic, () => true)).toEqual({ kind: "order", id: "order-1" });
  });

  it("has none for a token that isn't on sale", () => {
    expect(listingOf({ ...signed, isOnSale: false })).toBeNull();
  });
});
