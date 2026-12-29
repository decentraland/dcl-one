import { describe, expect, it } from "vitest";

import { BOOK } from "../payment/fixtures";
import type { PurchaseRecord } from "../credits/credits";
import { foldOrderLines, groupPurchases, purchaseOrderPill } from "../credits/purchases";
import { buildActivityFeed, completeFeed, filterActivity, type SaleRecord } from "./activity";

const rec = (over: Partial<PurchaseRecord>): PurchaseRecord => ({
  id: "r",
  tradeId: null,
  contractAddress: BOOK.collection,
  itemId: "7",
  registeredName: null,
  usdCents: 120,
  credits: 12,
  status: "SETTLED",
  createdAt: 1_000_000,
  manaSettledWei: null,
  txHash: null,
  submittedTxHash: null,
  ...over,
});

const sale = (over: Partial<SaleRecord>): SaleRecord => ({
  id: "s",
  buyer: BOOK.buyer,
  seller: BOOK.reseller,
  contractAddress: BOOK.collection,
  tokenId: "42",
  itemId: null,
  manaWei: "2300000000000000000",
  createdAt: 2_000_000,
  txHash: "0xsale",
  category: "wearable",
  chainId: 137,
  ...over,
});

describe("purchase history folded into orders", () => {
  it("one card per settlement transaction; hashless lines fold by time and status", () => {
    const orders = groupPurchases([
      rec({ id: "a", txHash: "0xT", createdAt: 10 }),
      rec({ id: "b", txHash: "0xT", createdAt: 11 }),
      rec({ id: "c", status: "PENDING", createdAt: 100_000 }),
      rec({ id: "d", status: "PENDING", createdAt: 105_000 }),
      rec({ id: "e", status: "EXPIRED", createdAt: 108_000 }),
    ]);
    expect(orders.map((o) => [o.id, o.status, o.lines.length])).toEqual([
      ["e", "EXPIRED", 1],
      ["c", "PENDING", 2],
      ["0xT", "SETTLED", 2],
    ]);
    expect(purchaseOrderPill("EXPIRED")).toBe("FAILED");
    expect(foldOrderLines(orders[2]!.lines)).toEqual([expect.objectContaining({ quantity: 2, credits: 24 })]);
  });

  it("the feed keeps an EXPIRED purchase only when it was submitted, drops pack orders nobody paid, not the failed ones, and never double-counts a credits settlement", () => {
    const feed = buildActivityFeed({
      purchases: [rec({ id: "shown", status: "EXPIRED", submittedTxHash: "0xs", createdAt: 5 }), rec({ id: "noise", status: "EXPIRED", createdAt: 6 }), rec({ id: "ok", txHash: "0xdup", createdAt: 7 })],
      sales: [sale({ id: "sold", createdAt: 9 })],
      creditOrders: [
        { id: "paid", credits: 100, usdCents: 1199, status: "credited", createdAt: 8 },
        { id: "dead", credits: 40, usdCents: 599, status: "abandoned", createdAt: 3 },
        { id: "open", credits: 40, usdCents: 599, status: "initiated", createdAt: 4 },
        { id: "failed", credits: 40, usdCents: 599, status: "failed", createdAt: 1 },
      ],
      manaPurchases: [sale({ id: "via-credits", txHash: "0xDUP", createdAt: 7 }), sale({ id: "mana", txHash: "0xmana", createdAt: 2 })],
    });
    expect(feed.map((e) => e.id)).toEqual(["sale:sold", "credit:paid", "purchase:0xdup", "purchase:shown", "credit:open", "mana-purchase:mana", "credit:failed"]);
    expect(filterActivity(feed, "sales").map((e) => e.kind)).toEqual(["sale"]);
    expect(filterActivity(feed, "purchases").some((e) => e.kind === "sale")).toBe(false);
  });
});

describe("the feed of lists read page by page", () => {
  const ids = (feed: { id: string }[]) => feed.map((entry) => entry.id);

  it("counts a row that two pages repeat once", () => {
    const line = rec({ id: "a", txHash: "0xt" });
    const feed = buildActivityFeed({ purchases: [line, { ...line }], sales: [sale({ id: "s" }), sale({ id: "s" })], manaPurchases: [sale({ id: "m", txHash: "0xm" }), sale({ id: "m", txHash: "0xm" })] });
    expect(ids(feed)).toEqual(["mana-purchase:m", "sale:s", "purchase:0xt"]);
    expect(feed[2]).toMatchObject({ order: { totalCredits: 12, lines: [{ id: "a" }] } });
  });

  it("holds back what is older than the last row read of a list that has more", () => {
    const feed = buildActivityFeed({ purchases: [], sales: [sale({ id: "s1", createdAt: 90 }), sale({ id: "s2", createdAt: 60 })], manaPurchases: [sale({ id: "m1", createdAt: 70, txHash: "0x1" }), sale({ id: "m2", createdAt: 50, txHash: "0x2" })] });
    expect(ids(completeFeed(feed, { sale: 60 }))).toEqual(["sale:s1", "mana-purchase:m1", "sale:s2"]);
    expect(ids(completeFeed(feed, {}))).toEqual(["sale:s1", "mana-purchase:m1", "sale:s2", "mana-purchase:m2"]);
  });

  it("holds back the order read last while its list has more: the next page may have more of its lines", () => {
    const line = (id: string, createdAt: number, txHash: string) => rec({ id, createdAt, txHash });
    const lines = [line("a", 90, "0xa"), line("b1", 81, "0xb"), line("b2", 80, "0xb")];
    const sales = [sale({ id: "between", createdAt: 80.5 }), sale({ id: "newer", createdAt: 85 })];
    expect(ids(completeFeed(buildActivityFeed({ purchases: lines, sales }), { purchase: 80 }))).toEqual(["purchase:0xa", "sale:newer"]);
    const all = completeFeed(buildActivityFeed({ purchases: [...lines, line("b3", 80, "0xb")], sales }), {});
    expect(ids(all)).toEqual(["purchase:0xa", "sale:newer", "purchase:0xb", "sale:between"]);
    expect(all[2]).toMatchObject({ order: { lines: [{ id: "b1" }, { id: "b2" }, { id: "b3" }] } });
  });

  it("only ever adds rows below the ones it already showed, also among rows of one moment", () => {
    // One block: every row has its time, and the server breaks the tie its own way.
    const sold = ["s9", "s1", "s5", "s3"].map((id) => sale({ id, createdAt: 60 }));
    const bought = [sale({ id: "m1", createdAt: 60, txHash: "0x1" })];
    const paid = [rec({ id: "p1", createdAt: 60, txHash: "0xp" })];
    const read = (sales: number, purchases: number) =>
      ids(
        completeFeed(buildActivityFeed({ purchases: paid.slice(0, purchases), sales: sold.slice(0, sales), manaPurchases: bought }), {
          ...(sales < sold.length ? { sale: 60 } : {}),
          ...(purchases < paid.length ? { purchase: 61 } : {}),
        }),
      );
    const all = ["mana-purchase:m1", "purchase:0xp", "sale:s9", "sale:s1", "sale:s5", "sale:s3"];
    expect(read(4, 1)).toEqual(all);
    for (const [sales, purchases] of [[2, 1], [3, 1]] as const) {
      const part = read(sales, purchases);
      expect(part).toEqual(all.slice(0, part.length));
      expect(part.length).toBeGreaterThan(0);
    }
  });
});
