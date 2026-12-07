// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { catalogClient, RESELLER, ShopHarness } from "../../discovery/fixtures";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import LandBranch from "./LandBranch";

const parcel = (description: string | null) => ({
  nft: { id: `${BOOK.land}-77`, activeOrderId: null, category: "parcel", chainId: 1, contractAddress: BOOK.land, createdAt: 0, data: { parcel: { x: "12", y: "-4", description, estate: null } }, image: "", issuedId: null, itemId: null, name: "Corner Lot", network: "ETHEREUM", openRentalId: null, owner: RESELLER, tokenId: "77", soldAt: 0, updatedAt: 0, url: "" },
  order: null,
  rental: null,
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
  invalidateShopQueries();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderLand(description: string | null = "A quiet corner.") {
  const client = catalogClient("ok", { "/v1/nfts": { data: [parcel(description)], total: 1 }, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
  render(
    <ShopHarness session="web3" client={client}>
      <QueryClientProvider client={new QueryClient()}>
        <LandBranch contractAddress={BOOK.land} tokenId="77" viewer={null} />
      </QueryClientProvider>
    </ShopHarness>,
  );
}

describe("the LAND page", () => {
  it("lays out the design's land-info: breadcrumb, title, tags, description and the owner and coordinates rows", async () => {
    renderLand();
    expect(await screen.findByRole("heading", { level: 1, name: "Corner Lot" })).toBeInTheDocument();
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(crumbs).toHaveTextContent("Shop›Land›Corner Lot");
    expect(screen.getByTestId("land-kind-tag")).toHaveTextContent("Parcel");
    expect(screen.getByText("A quiet corner.")).toBeInTheDocument();
    const rows = screen.getByTestId("land-attributes");
    expect(within(rows).getByText("Owner")).toBeInTheDocument();
    expect(within(rows).getByText("12, -4")).toBeInTheDocument();
    expect(screen.getByText("LAND can only be purchased with MANA on Ethereum.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Jump In/i })).toHaveAttribute("href", "/play/?position=12,-4");
    expect(screen.getByRole("button", { name: "Copy coordinates" })).toBeInTheDocument();
  });

  it("hides the description when the LAND has none", async () => {
    renderLand(null);
    await screen.findByRole("heading", { level: 1, name: "Corner Lot" });
    expect(screen.queryByText("No description")).toBeNull();
    expect(screen.queryByText("Description")).toBeNull();
  });

  it("shows what a LAND is for, and the activity's empty offers with a way to make one, then its rentals", async () => {
    renderLand();
    expect(await screen.findByRole("heading", { name: "What can you do with a Land?" })).toBeInTheDocument();
    expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
    const activity = screen.getByTestId("land-activity");
    expect(within(activity).getByRole("link", { name: "Make an offer" })).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/bid`);
    fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
    expect(await screen.findByText("No rentals yet")).toBeInTheDocument();
  });
});
