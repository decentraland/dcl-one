// @vitest-environment jsdom
import "../../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ShopHarness, COLLECTION, RESELLER, type CatalogAnswers } from "../../discovery/fixtures";
import ItemActivity, { useItemListings, type ActivityTab } from "./ItemActivity";

function Block({ tab }: { tab: ActivityTab }) {
  const listings = useItemListings([COLLECTION, "3", "ETHEREUM"]);
  return (
    <ItemActivity contractAddress={COLLECTION} itemId="3" listings={listings} network="ethereum" viewer={null}
      bidHref="/bid" tab={tab} onTab={() => undefined} />
  );
}

function ethereumActivity(overrides: CatalogAnswers, tab: ActivityTab = "listings") {
  return <ShopHarness overrides={overrides}><Block tab={tab} /></ShopHarness>;
}

function page(issues: number[], total: number) {
  return {
    data: issues.map((issue) => ({
      listingId: String(issue), tokenId: String(300 - issue), issuedId: String(issue), source: "trade", seller: RESELLER,
      manaWei: "1000000000000000000", expiresAt: null,
    })),
    total, singleCopy: total ? total === 1 : null, soleSeller: RESELLER,
  };
}

// Each shown listing's issue-number cell (the second column).
const issueCells = () => within(screen.getByTestId("item-activity")).getAllByTestId("activity-listing").map((row) => within(row).getAllByRole("cell")[1].textContent);

async function sortBy(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

describe("the listing page", () => {
  it("only requests five, keeps server order, resets on sort and discards a late page", async () => {
    const reads: string[] = [];
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    render(ethereumActivity({
      "/v3/catalog/item-listings": async (url: URL) => {
        const q = url.searchParams;
        reads.push(["network", "first", "skip", "sortBy"].map((k) => q.get(k)).join("/"));
        if (q.get("skip") === "5") await held;
        return page(q.get("sortBy") === "issueNumber" ? [1, 2, 3, 4, 5] : [9, 8, 6, 3, 1], 1040);
      },
    }));
    expect(screen.getAllByTestId("activity-placeholder")).toHaveLength(5);
    expect(screen.queryByText(/Showing/)).toBeNull();
    await screen.findByText("Showing 1-5 of 1040");
    expect(issueCells()).toEqual(["# 9", "# 8", "# 6", "# 3", "# 1"]);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(screen.getAllByTestId("activity-placeholder")).toHaveLength(5);
    expect(screen.queryByTestId("activity-listing")).toBeNull();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeEnabled();
    await sortBy("Sort listings", "Issue number");
    await screen.findAllByTestId("activity-listing");
    await act(async () => release());
    expect(issueCells()).toEqual(["# 1", "# 2", "# 3", "# 4", "# 5"]);
    expect(reads).toEqual(["ETHEREUM/5/0/cheapest", "ETHEREUM/5/5/cheapest", "ETHEREUM/5/0/issueNumber"]);
  });

  it("keeps the pager after a failure, retries the selected page, and clamps when it disappeared", async () => {
    const offsets: number[] = [];
    render(ethereumActivity({
      "/v3/catalog/item-listings": (url: URL) => {
        offsets.push(Number(url.searchParams.get("skip")));
        if (offsets.length === 2) throw new Error("unavailable");
        if (offsets.length === 3) return page([], 3);
        return offsets.length === 1 ? page([1, 2, 3, 4, 5], 7) : page([4, 5, 6], 3);
      },
    }));
    fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
    const failed = await screen.findByRole("alert");
    expect(screen.queryByRole("columnheader")).toBeNull();
    expect(screen.queryByText(/^Showing /)).toBeNull();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeEnabled();
    expect(screen.queryByTestId("activity-listing")).toBeNull();
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await screen.findByText("Showing 1-3 of 3");
    await waitFor(() => expect(issueCells()).toEqual(["# 4", "# 5", "# 6"]));
    expect(offsets).toEqual([0, 5, 5, 0]);
  });
});

describe("when the Offers tab reads an item's offers", () => {
  const bid = (i: number) => ({ id: `bid-${i}`, bidder: "0x00000000000000000000000000000000000b1dde", price: `${i + 1}000000000000000000`, createdAt: 1_700_000_000_000, expiresAt: 4_000_000_000_000 });

  it("should read one page at a time, sorted and counted by the server, so offers past the first hundred are reachable", async () => {
    const reads: URL[] = [];
    render(
      ethereumActivity({ "/v1/bids": (u: URL) => (reads.push(u), { results: Array.from({ length: 5 }, (_, i) => bid(i)), total: 1200 }) }, "offers"),
    );
    expect(await screen.findByText("Showing 1-5 of 1200")).toBeInTheDocument();
    expect(reads[0].searchParams.get("sortBy")).toBe("most_expensive");
    expect(reads[0].searchParams.get("limit")).toBe("5");
    expect(reads[0].searchParams.get("offset")).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Showing 6-10 of 1200")).toBeInTheDocument();
    expect(reads.at(-1)!.searchParams.get("offset")).toBe("5");
    await sortBy("Sort offers", "Newest");
    await waitFor(() => expect(reads.at(-1)!.searchParams.get("sortBy")).toBe("recently_offered"));
    expect(reads.at(-1)!.searchParams.get("offset")).toBe("0");
  });

  it("should move to the last page that still has offers when the count drops under the page shown", async () => {
    let total = 12;
    render(
      ethereumActivity({
        "/v1/bids": (u: URL) => {
          const offset = Number(u.searchParams.get("offset"));
          // The offers on the third page were cancelled between reads: the server now counts three.
          if (offset === 10) total = 3;
          return { results: Array.from({ length: Math.max(0, Math.min(5, total - offset)) }, (_, i) => bid(offset + i)), total };
        },
      }, "offers"),
    );
    expect(await screen.findByText("Showing 1-5 of 12")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Showing 6-10 of 12")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(within(screen.getByTestId("item-activity")).getAllByTestId("activity-offer")).toHaveLength(3));
    expect(screen.getByText("Showing 1-3 of 3")).toBeInTheDocument();
  });
});
