// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LAND_SALES_READ, RECENT_SALE_MS, recentLandSalesQuery } from "@/data/lib/shop/land-price";
import { landNetwork } from "@shop/land/contracts";
import { manaFromWhole } from "@shop/model/money";
import { useBelowRecentSales } from "./SellPriceWarning";

const { land, estate, nameRegistrar } = landNetwork(1);
const DAY = 86_400_000;
/** As many parcel sales as are read, at 2,000 MANA, `daysAgo`. */
const sold = (daysAgo: number) => Array.from({ length: LAND_SALES_READ }, () => ({ manaWei: manaFromWhole(2_000), createdAt: Date.now() - daysAgo * DAY }));

/** What is said of a price of 200 MANA for `parcels` of `contract`, with parcels selling at 2,000. */
function said(contract: string, parcels: number | undefined) {
  return watch(contract, parcels).result.current;
}

function watch(contract: string, parcels: number | undefined, daysAgo = 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(recentLandSalesQuery(land).queryKey, sold(daysAgo));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(() => useBelowRecentSales(contract, manaFromWhole(200), parcels), { wrapper }) };
}

afterEach(() => void vi.restoreAllMocks());

describe("what is said of a price far below recent sales", () => {
  it("counts a parcel as one", () => {
    expect(said(land, undefined)).toBe("Recent parcel sales are around 2,000 MANA.");
  });

  it("multiplies by an Estate's parcels", () => {
    expect(said(estate, 3)).toBe("Recent parcel sales are around 2,000 MANA each, so about 6,000 MANA for this Estate's 3 parcels.");
    expect(said(estate, 1)).toBe("Recent parcel sales are around 2,000 MANA.");
  });

  it("is nothing for an Estate while its parcels aren't known, or it has none", () => {
    expect(said(estate, undefined)).toBeNull();
    expect(said(estate, 0)).toBeNull();
  });

  it("is nothing for a token that isn't LAND, and reads no sales for it", () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    expect(said(nameRegistrar, 1)).toBeNull();
    expect(fetched).not.toHaveBeenCalled();
  });

  it("is nothing once a later read failed, though the sales read before are kept", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 503 }));
    const { client, result } = watch(land, undefined);
    expect(result.current).not.toBeNull();
    const { queryKey } = recentLandSalesQuery(land);
    await client.refetchQueries({ queryKey });
    await waitFor(() => expect(result.current).toBeNull());
    expect(client.getQueryState(queryKey)).toMatchObject({ status: "error", data: { length: LAND_SALES_READ } });
  });

  it("is nothing once the sales kept stop being recent", () => {
    const { result, rerender } = watch(land, undefined, RECENT_SALE_MS / DAY - 1);
    expect(result.current).not.toBeNull();
    const later = Date.now() + 2 * DAY;
    vi.spyOn(Date, "now").mockReturnValue(later);
    rerender();
    expect(result.current).toBeNull();
  });
});
