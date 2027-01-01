import { describe, expect, it } from "vitest";
import { orderCancelledLog } from "../testing";
import { listingOf, liveOrders, removedOrder, showsOnSale, type SellerOrder } from "./ownListing";

const signed = { isOnSale: true, listing: { tradeId: "trade-1", orderId: "order-1" } } as unknown as Parameters<typeof listingOf>[0];
const classic = { isOnSale: true, listing: { tradeId: null, orderId: "order-1" } } as unknown as Parameters<typeof listingOf>[0];

describe("listingOf", () => {
  it("names a signed listing by its trade, and a classic one by its order", () => {
    expect([listingOf(signed), listingOf(classic)]).toEqual([
      { kind: "trade", id: "trade-1" },
      { kind: "order", id: "order-1" },
    ]);
  });

  it("has none for a listing this page saw taken down, while the index still lists it", () => {
    expect(listingOf(signed, (id) => id === "trade-1")).toBeNull();
    expect(listingOf(signed, (id) => id === "trade-2")).toEqual({ kind: "trade", id: "trade-1" });
    expect(listingOf(classic, (id) => id === "order-1")).toBeNull();
    expect(listingOf(classic, (id) => id === "order-2")).toEqual({ kind: "order", id: "order-1" });
  });

  it("has none for a token that isn't on sale", () => {
    expect(listingOf({ ...signed, isOnSale: false })).toBeNull();
  });
});

describe("showsOnSale", () => {
  it.each<[string, string | null, string]>([
    ["a signed listing", "trade-1", "trade-1"],
    ["an on-chain order", null, "order-1"],
    ["an on-chain order whose trade the server gives as empty", "", "order-1"],
  ])("has a token on sale until this page saw it come down: %s", (_, tradeId, id) => {
    const token = { ...signed, listing: { ...signed.listing!, tradeId } };
    expect(showsOnSale(token, () => false)).toBe(true);
    expect(showsOnSale(token, (gone) => gone === "another")).toBe(true);
    expect(showsOnSale(token, (gone) => gone === id)).toBe(false);
  });

  it("keeps on sale a listing with no id, which can't be told from another", () => {
    expect(showsOnSale({ ...signed, listing: { ...signed.listing!, tradeId: null, orderId: "" } }, () => true)).toBe(true);
  });
});

describe("liveOrders", () => {
  it("leaves out what this page saw taken down, by its trade or by its order", () => {
    const [trade, order] = [{ id: "row-1", tradeId: "trade-1" }, { id: "order-1", tradeId: null }] as SellerOrder[];
    expect(liveOrders([trade!, order!], (id) => id === "trade-1")).toEqual([order]);
    expect(liveOrders([trade!, order!], (id) => id === "order-1")).toEqual([trade]);
    expect(liveOrders([trade!, order!], (id) => id === "row-1")).toEqual([trade, order]);
  });
});

describe("removedOrder", () => {
  const BOOK = "0x480a0f4e360e8964e68858dd231c2922f1df45ef";
  const SELLER = `0x${"a1".repeat(20)}`;
  const ID = `0x${"c1".repeat(32)}`;
  const TOKEN = { contractAddress: `0x${"c0".repeat(20)}`, tokenId: "7", chainId: 137 };
  const log = orderCancelledLog(BOOK, ID, SELLER, TOKEN);

  it("names the order a book says it took down", () => {
    expect(removedOrder([log], BOOK, SELLER, TOKEN)).toBe(ID);
    const upper = (address: string) => address.toUpperCase().replace("0X", "0x");
    expect(removedOrder([{ ...log, address: upper(BOOK) }], BOOK, upper(SELLER), { ...TOKEN, contractAddress: upper(TOKEN.contractAddress) })).toBe(ID);
  });

  it("reads past the receipt's other logs", () => {
    const transfer = { address: TOKEN.contractAddress, topics: [`0x${"dd".repeat(32)}` as const], data: "0x" as const };
    expect(removedOrder([transfer, orderCancelledLog(BOOK, `0x${"c2".repeat(32)}`, SELLER, { ...TOKEN, tokenId: "8" }), log], BOOK, SELLER, TOKEN)).toBe(ID);
  });

  it.each([
    ["another contract's", orderCancelledLog(`0x${"ee".repeat(20)}`, ID, SELLER, TOKEN)],
    ["another seller's", orderCancelledLog(BOOK, ID, `0x${"b1".repeat(20)}`, TOKEN)],
    ["another token's", orderCancelledLog(BOOK, ID, SELLER, { ...TOKEN, tokenId: "8" })],
    ["another collection's", orderCancelledLog(BOOK, ID, SELLER, { ...TOKEN, contractAddress: `0x${"c9".repeat(20)}` })],
    ["cut short", { ...log, data: "0x" as const }],
  ])("names none when the only log is %s", (_, other) => {
    expect(removedOrder([other], BOOK, SELLER, TOKEN)).toBeNull();
    expect(removedOrder([], BOOK, SELLER, TOKEN)).toBeNull();
  });
});
