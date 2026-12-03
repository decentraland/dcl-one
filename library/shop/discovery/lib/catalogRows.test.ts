import { describe, expect, it } from "vitest";

import type { ShopClient } from "../../api/shop";
import { catalogRowsByIds } from "./catalogRows";

/** A catalogue that answers every ID with a row on each network, and keeps what each read asked for. */
function twoNetworkCatalog() {
  const reads: { first: number; id: string[] }[] = [];
  const client = {
    catalog: {
      items: async (query: { first: number; id: string[] }) => {
        reads.push(query);
        const rows = query.id.flatMap((id) => [
          { id, chainId: 137 },
          { id, chainId: 1 },
        ]);
        return { data: rows.slice(0, query.first) };
      },
    },
  } as unknown as ShopClient;
  return { client, reads };
}

describe("catalogue rows by ID", () => {
  it("has room for a row on each network of every ID it reads", async () => {
    const { client, reads } = twoNetworkCatalog();
    const ids = Array.from({ length: 51 }, (_, i) => `0xabc-${i}`);
    const rows = await catalogRowsByIds<{ id: string; chainId: number }>(client, ids);
    expect(reads.map((r) => [r.id.length, r.first])).toEqual([
      [50, 100],
      [1, 2],
    ]);
    // Both networks' rows of every ID, the last one included.
    expect(rows).toHaveLength(102);
    expect(rows.filter((r) => r.id === "0xabc-50").map((r) => r.chainId)).toEqual([137, 1]);
  });
});
