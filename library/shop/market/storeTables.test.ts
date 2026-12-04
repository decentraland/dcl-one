import { describe, expect, it } from "vitest";
import { formatUsd, usdBy, usdOfSale } from "./manaUsd";
import { nextSort, sortRows } from "./tableSort";
import { withMissingCollections } from "./storeCatalogue";
import type { SaleRow } from "./sales";

const MANA = 10n ** 18n;
const at = Date.UTC(2026, 11, 3, 12);

function sale(buyer: string, mana: bigint, timestamp = at): SaleRow {
  return { id: `${buyer}-${timestamp}`, itemId: "1", contractAddress: "0xc", buyer, seller: "0xs", price: String(mana * MANA), timestamp, type: "mint", network: "MATIC", tokenId: null };
}

describe("nextSort", () => {
  describe("when the header clicked is the column already sorted", () => {
    it("should flip its direction", () => {
      expect(nextSort({ key: "sold", dir: "desc" }, "sold", "desc")).toEqual({ key: "sold", dir: "asc" });
    });
  });

  describe("when the header clicked is another column", () => {
    it("should start that column at its own first direction", () => {
      expect(nextSort({ key: "sold", dir: "desc" }, "name", "asc")).toEqual({ key: "name", dir: "asc" });
    });
  });
});

describe("sortRows", () => {
  describe("when some rows have no value", () => {
    it("should put them last in either direction and keep ties in order", () => {
      const rows = [{ v: 2 }, { v: null }, { v: 5 }, { v: 2 }];
      expect(sortRows(rows, (r) => r.v, "asc")).toEqual([rows[0], rows[3], rows[2], rows[1]]);
      expect(sortRows(rows, (r) => r.v, "desc")).toEqual([rows[2], rows[0], rows[3], rows[1]]);
    });
  });
});

describe("MANA in dollars", () => {
  const book = new Map([["2026-12-03", 0.1]]);

  describe("when a sale's day has a rate", () => {
    it("should price it at that day's close", () => {
      expect(usdOfSale(sale("0xa", 50n), book)).toBeCloseTo(5);
    });
  });

  describe("when a sale's day has no rate", () => {
    it("should leave it unpriced rather than at zero", () => {
      expect(usdOfSale(sale("0xa", 50n, at + 86_400_000), book)).toBeNull();
      const { totals, unpriced } = usdBy([sale("0xa", 10n), sale("0xa", 20n), sale("0xb", 5n, at + 86_400_000)], book, (r) => r.buyer);
      expect(totals.get("0xa")).toBeCloseTo(3);
      expect(unpriced).toBe(1);
    });
  });

  describe("when a figure is written", () => {
    it("should keep cents under a hundred dollars and round above", () => {
      expect(formatUsd(3.5, "en-US")).toBe("3.50");
      expect(formatUsd(1234.56, "en-US")).toBe("1,235");
    });
  });
});

describe("withMissingCollections", () => {
  const item = (contractAddress: string, id: string) => ({ id, collectionId: "", collectionName: "", contractAddress, blockchainItemId: "1", name: id, category: "upper_body", rarity: "rare", thumbnail: "", type: "wearable" as const, isPublished: true, isApproved: true, totalSupply: 1, maxSupply: 5000, remainingSupply: 4999, minters: [] });

  describe("when the public feeds carry a collection the Builder also returned", () => {
    it("should keep the Builder's rows and add only the collections it left out", () => {
      const builder = [item("0xAA", "builder")];
      const merged = withMissingCollections(builder, [item("0xaa", "public-dup"), item("0xbb", "public-new")]);
      expect(merged.map((i) => i.id)).toEqual(["builder", "public-new"]);
    });
  });
});
