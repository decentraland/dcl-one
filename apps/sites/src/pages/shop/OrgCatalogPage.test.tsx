// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { RemoteFlagsProvider } from "@dcl/one-ui/apps/shop/remote-flags";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";

import { parseOrgRequest, type OrgRow } from "@/data/lib/shop/org-catalog";
import { FIXTURE_NOW } from "@/features/shop/market/fixtureNow";
import OrgCatalogPage from "./OrgCatalogPage";

const hat: OrgRow = {
  name: "Frost Hat", category: "wearable", itemId: "0", rarity: "rare", available: 3, priceCredits: 7,
  contractAddress: "0x1111111111111111111111111111111111111111", image: "/api/shop-catalog-media/org/thumbnails/hat",
};
const parcel: OrgRow = {
  name: "Test Parcel", category: "parcel", x: 2, y: -1, manaWei: "7000000000000000000",
  contractAddress: LAND_NETWORKS[CHAIN.ETHEREUM].land, tokenId: ((1n << 256n) - 1n).toString(),
  image: "/api/shop-catalog-media/org/parcels/2/-1", saleEndsAt: FIXTURE_NOW + 60_000,
};

function Page() {
  const { pathname, search } = useLocation();
  const request = parseOrgRequest(new URL(pathname + search, "https://sites.test"));
  return request ? <OrgCatalogPage request={request} topbar={null} /> : <p>Local Shop</p>;
}

function mount(path: string, flags = true, walletKind: "web3" | "managed" | null = null) {
  const router = createMemoryRouter([{ path: "/shop/*", Component: Page }], { initialEntries: [path] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const answer = { flags: { "dapps-shop-creator-sales": flags, "dapps-shop-marketplace-features": flags }, variants: {} };
  const identity = walletKind && {
    signer: "0x2222222222222222222222222222222222222222", expiration: "2099-01-01T00:00:00Z",
    ephemeral: { address: "0x3333333333333333333333333333333333333333", privateKey: "0x" as const }, authChain: [],
  };
  render(
    <QueryClientProvider client={client}>
      <RemoteFlagsProvider answer={answer}>
        <ShopWalletProvider host={{ identity, walletKind }}><RouterProvider router={router} /></ShopWalletProvider>
      </RemoteFlagsProvider>
    </QueryClientProvider>,
  );
  onTestFinished(() => { router.dispose(); client.clear(); });
  return { router, user: userEvent.setup() };
}

function page(rows: OrgRow[], hasNext = false, current = 1) {
  return Response.json({ page: current, rows, partial: false, hasNext });
}

describe("the read-only decentraland.org Shop", () => {
  it("submits public searches, resets paging and keeps filters when opening an item", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => page([hat], true));
    vi.stubGlobal("fetch", fetcher);
    const { user, router } = mount("/shop/items?catalog=org&page=3&category=wearable&src=private");
    expect(screen.getByText("decentraland.org")).toBeTruthy();
    const card = await screen.findByRole("link", { name: "Frost Hat" });
    expect(card.getAttribute("href")).toBe(`/shop/item/${hat.contractAddress}/0?catalog=org`);
    expect(screen.getByRole("link", { name: "Back to local Shop" }).getAttribute("href")).toBe("/shop/items");
    const search = screen.getByRole("textbox", { name: "Search collectibles" });
    await user.type(search, "Hat & Cap");
    expect(fetcher).toHaveBeenCalledOnce();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    const params = () => new URLSearchParams(router.state.location.search);
    expect(Object.fromEntries(params())).toEqual({ catalog: "org", category: "wearable", q: "Hat & Cap" });
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(params().get("page")).toBe("2");
    const from = router.state.location.pathname + router.state.location.search;
    await user.click(await screen.findByRole("link", { name: "Frost Hat" }));
    expect(await screen.findByRole("heading", { name: "Frost Hat", level: 1 })).toBeTruthy();
    expect(screen.getByRole("link", { name: /← Collectibles/ }).getAttribute("href")).toBe(from);
    expect(screen.queryByRole("button", { name: /buy|cart|sell|favorite|bid|coupon/i })).toBeNull();
    expect(fetcher.mock.calls.every(([url]) => String(url).startsWith("/api/shop-catalog?catalog=org&") && !String(url).includes("private"))).toBe(true);
  });

  it("changes item type and restricts discounted listings to the chosen category", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page([hat])));
    const { user, router } = mount("/shop/items?catalog=org&page=4");
    await user.click(screen.getByRole("combobox", { name: "Type" }));
    await user.click(screen.getByRole("option", { name: "Wearables" }));
    await user.click(screen.getByRole("button", { name: "Deals" }));
    expect(Object.fromEntries(new URLSearchParams(router.state.location.search))).toEqual({
      catalog: "org", category: "wearable", deals: "true",
    });
    expect(await screen.findByText("No matching listings on this page.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(router.state.location.search).toBe("?catalog=org");
  });

  it.each(["managed", "web3"] as const)("has no transaction controls for a %s wallet", async (wallet) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(page([hat]));
    vi.stubGlobal("fetch", fetcher);
    mount(`/shop/item/${hat.contractAddress}/0?catalog=org`, true, wallet);
    expect(await screen.findByRole("heading", { name: "Frost Hat" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /LAND/i }).getAttribute("href")).toBe("/shop/lands?catalog=org");
    expect(screen.queryByRole("button", { name: /buy|cart|sell|favorite|bid|coupon/i })).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
  });

  it("retains a large LAND identifier, renders the exact parcel and handles a missing map", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page([parcel])));
    const { user } = mount("/shop/lands?catalog=org&section=parcels");
    const card = await screen.findByRole("link", { name: "Test Parcel" });
    expect(card.getAttribute("href")).toBe(`/shop/token/${parcel.contractAddress}/${parcel.tokenId}?catalog=org`);
    await user.click(card);
    expect(await screen.findByText(parcel.tokenId!)).toBeTruthy();
    expect(screen.getByText("Parcel · 2, -1")).toBeTruthy();
    expect(screen.getByTitle("7 MANA")).toBeTruthy();
    const map = screen.getByRole("img", { name: "Test Parcel" });
    expect(map.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(map.getAttribute("loading")).toBe("lazy");
    expect(map.getAttribute("src")).toBe(parcel.image);
    fireEvent.error(map);
    expect(screen.getByText("Image unavailable")).toBeTruthy();
    expect(screen.queryByRole("img", { name: "Test Parcel" })).toBeNull();
  });

  it.each(["lands?catalog=org", "items?catalog=org&deals=true", "items?catalog=org&sort=discount"])(
    "keeps a gated %s out of the network", async (url) => {
      const fetcher = vi.fn();
      vi.stubGlobal("fetch", fetcher);
      mount("/shop/" + url, false);
      expect(await screen.findByText("This catalog preview is unavailable.")).toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("only retries a transient error on request and distinguishes a disabled preview", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    const { user } = mount("/shop/items?catalog=org");
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The decentraland.org preview is disabled.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
