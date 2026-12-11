// @vitest-environment jsdom
import "../../test-setup";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { UnifiedListing } from "@shop/discovery/api";
import { ShopHarness } from "../../discovery/fixtures";
import ItemActivity, { type ItemActivityProps } from "./ItemActivity";

const COLLECTION = "0x00000000000000000000000000000000000c0113";
const listing = (i: number): UnifiedListing =>
  ({ tradeId: `t-${i}`, tokenId: String(100 + i), issuedId: String(i + 1), seller: "0x00000000000000000000000000000000000a11ce", manaWei: `${i + 1}000000000000000000`, priceCredits: 0, listingType: "secondary", contractAddress: COLLECTION, chainId: 137 }) as unknown as UnifiedListing;

function activity(resales: UnifiedListing[]) {
  const props: ItemActivityProps = {
    contractAddress: COLLECTION,
    itemId: "7",
    resales,
    classic: [],
    listingsRead: { loaded: true, failed: null },
    network: "polygon",
    viewer: null,
    bidHref: "/bid",
    tab: "listings",
    onTab: () => undefined,
  };
  return <ShopHarness>{<ItemActivity {...props} />}</ShopHarness>;
}

describe("when the listings shrink under the page shown", () => {
  it("should show the last page that still has rows, never an empty page with no way back", () => {
    const view = render(activity(Array.from({ length: 7 }, (_, i) => listing(i))));
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Showing 6-7 of 7")).toBeInTheDocument();
    // A refetch leaves three listings: one page.
    view.rerender(activity(Array.from({ length: 3 }, (_, i) => listing(i))));
    expect(screen.getByText("Showing 1-3 of 3")).toBeInTheDocument();
    expect(within(screen.getByTestId("item-activity")).getAllByTestId("activity-listing")).toHaveLength(3);
  });
});
