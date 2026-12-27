// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { recentLandPriceQuery } from "@/data/lib/shop/land-price";
import { landNetwork } from "@shop/land/contracts";
import { manaFromWhole } from "@shop/model/money";
import { useBelowRecentSales } from "./SellPriceWarning";

const { land, estate } = landNetwork(1);

/** What is said of a price of 200 MANA for `parcels` of `contract`, with parcels selling at 2,000. */
function said(contract: string, parcels: number | undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(recentLandPriceQuery(land).queryKey, manaFromWhole(2_000));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useBelowRecentSales(contract, manaFromWhole(200), parcels), { wrapper }).result.current;
}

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
});
