import { describe, expect, it } from "vitest";
import type { Bid } from "@catalyst-api/market/Bid";
import type { UnifiedListing } from "@shop/discovery/api";
import type { ClassicOrder } from "@shop/detail/api";
import { activityListings, activityOffers, expiresText } from "./ItemActivity";
import { relativeText } from "../../land/format";

const MANA = 10n ** 18n;
const resale = (tokenId: string, mana: bigint | null, issuedId: string): UnifiedListing =>
  ({ tradeId: `t-${tokenId}`, tokenId, issuedId, seller: "0x1", manaWei: mana == null ? null : String(mana * MANA) }) as unknown as UnifiedListing;
const classic = (tokenId: string, mana: bigint, issuedId: string, expiresAt: number): ClassicOrder => ({ tokenId, issuedId, seller: "0x2", contractAddress: "0xc", priceWei: String(mana * MANA), expiresAt });
const bid = (id: string, mana: bigint, createdAt: number): Bid => ({ id, bidder: "0x3", price: String(mana * MANA), createdAt, expiresAt: createdAt + 1 }) as unknown as Bid;

describe("when the activity lists an item's listings", () => {
  const resales = [resale("1", 20n, "7"), resale("2", 5n, "3"), resale("3", null, "1")];
  const orders = [classic("4", 12n, "9", 1_800_000_000)];

  it("should put the Marketplace's and the classic order book's listings in one list, cheapest first, unpriced last", () => {
    expect(activityListings(resales, orders, "cheapest").map((l) => l.tokenId)).toEqual(["2", "4", "1", "3"]);
  });

  it("should sort them by price downwards, unpriced still last", () => {
    expect(activityListings(resales, orders, "mostExpensive").map((l) => l.tokenId)).toEqual(["1", "4", "2", "3"]);
  });

  it("should sort them by issue number", () => {
    expect(activityListings(resales, orders, "issueNumber").map((l) => l.issuedId)).toEqual(["1", "3", "7", "9"]);
  });

  it("should keep each listing's expiry, and none for a feed row that does not send one", () => {
    const dated = { ...resale("5", 7n, "4"), expiresAt: 1_900_000_000 } as UnifiedListing;
    const rows = activityListings([...resales, dated], orders, "cheapest");
    expect(rows.find((l) => l.tokenId === "4")!.expiresAt).toBe(1_800_000_000);
    expect(rows.find((l) => l.tokenId === "5")!.expiresAt).toBe(1_900_000_000);
    expect(rows.find((l) => l.tokenId === "1")!.expiresAt).toBeNull();
  });
});

describe("when the activity lists an item's offers", () => {
  const bids = [bid("a", 3n, 100), bid("b", 9n, 50), bid("c", 5n, 200)];

  it("should put the highest offer first by default", () => {
    expect(activityOffers(bids, "highest").map((b) => b.id)).toEqual(["b", "c", "a"]);
  });

  it("should put the newest offer first when asked", () => {
    expect(activityOffers(bids, "newest").map((b) => b.id)).toEqual(["c", "a", "b"]);
  });
});

describe("when the activity says when a listing or an offer runs out", () => {
  const NOW = 1_800_000_000_000;
  it("should count days, then hours, then minutes, and say now under a minute", () => {
    expect(expiresText(NOW + 3 * 86_400_000, NOW)).toBe("in 3 days");
    expect(expiresText(NOW + 5 * 3_600_000, NOW)).toBe("in 5 hours");
    expect(expiresText(NOW + 12 * 60_000, NOW)).toBe("in 12 minutes");
    expect(expiresText(NOW + 20_000, NOW)).toBe("now");
  });

  it("should say Expired once the date has passed, and a dash with no date", () => {
    expect(expiresText(NOW - 2 * 86_400_000, NOW)).toBe("Expired");
    expect(expiresText(NOW, NOW)).toBe("Expired");
    expect(expiresText(null, NOW)).toBe("—");
  });
});

describe("when a sale's time is counted back", () => {
  const NOW = 1_800_000_000_000;
  it("should say minutes ago under an hour, never 0 hours ago, and now under a minute", () => {
    expect(relativeText(NOW - 12 * 60_000, NOW, { counted: true })).toBe("12 minutes ago");
    expect(relativeText(NOW - 20 * 60_000, NOW, { counted: true })).not.toContain("0 hours");
    expect(relativeText(NOW - 10_000, NOW, { counted: true })).toBe("now");
    expect(relativeText(NOW - 2 * 3_600_000, NOW, { counted: true })).toBe("2 hours ago");
  });
});
