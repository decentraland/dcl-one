// @vitest-environment jsdom
// The offers on a LAND whose owner just accepted one of them here: the server goes on listing it, and naming them, for minutes.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { landNetwork } from "@shop/land/contracts";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import type { EvmAddress } from "@shop/model/address";
import { catalogClient, fixtureHost, RESELLER, ShopHarness } from "../../discovery/fixtures";
import { resetConfirmedForTests } from "../../market/lib/confirmed-sales";
import { setRpcTransport } from "../../market/lib/rpc";
import { offerKey, reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "../../market/store/cancelledOffers";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import LandBranch from "./LandBranch";

vi.mock("@/features/shop/market/ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => true, holdWallet: () => {}, ethereumWalletNow: () => null }));

const LAND = { contractAddress: landNetwork(1).land, tokenId: "77", chainId: 1 };
const SELLER = BOOK.buyer as EvmAddress;
const BUYER = RESELLER;
const KEY = "dcl-shop-sent:v1";

describe.each(["web2", "web3"] as const)("the offers on a LAND, to its owner signed in with %s", (session) => {
  let named: string;
  /** Who the chain says holds it. */
  let holds: string;
  let undo: () => void;
  const qc = new QueryClient();
  const offer = (id: string, bidder: string) => ({ id, tradeId: `trade-${id}`, tradeContractAddress: `0x${"0f".repeat(20)}`, bidder, seller: SELLER, price: "120000000000000000000", status: "open", createdAt: Date.now() - 1_000, expiresAt: Date.now() + 86_400_000, chainId: 1, network: "ETHEREUM", contractAddress: LAND.contractAddress, tokenId: "77" });
  const offers = () => [offer("1", BUYER), offer("2", `0x${"c3".repeat(20)}`)];

  const page = async (account: EvmAddress = SELLER) => {
    const row = () => ({
      nft: { id: `${LAND.contractAddress}-77`, activeOrderId: null, category: "parcel", chainId: 1, contractAddress: LAND.contractAddress, createdAt: 0, image: "", issuedId: null, itemId: null, name: "Corner Lot", network: "ETHEREUM", openRentalId: null, owner: named, tokenId: "77", soldAt: 0, updatedAt: 0, url: "", data: { parcel: { x: "12", y: "-4", description: null, estate: null } } },
      order: null,
      rental: null,
    });
    const client = catalogClient("ok", { "/v1/nfts": () => ({ data: [row()], total: 1 }), "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/orders": { data: [], total: 0 }, "/v1/bids": { results: offers(), total: 2 }, "/v1/rentals-listings": { ok: true, data: { results: [], total: 0 } } });
    render(
      <ShopHarness session={session} client={client} host={fixtureHost(session, account)} remoteFlags={{ "dapps-shop-marketplace-features": true, "dapps-shop-email-trading": true }}>
        <QueryClientProvider client={qc}>
          <LandBranch contractAddress={LAND.contractAddress} tokenId="77" viewer={account} />
        </QueryClientProvider>
      </ShopHarness>,
    );
    expect(await screen.findAllByText("Time Left")).toHaveLength(2);
  };
  const links = (name: string) => within(screen.getByTestId("land-activity")).queryAllByRole("link", { name });
  const sold = () => {
    holds = BUYER;
    act(() => patchManageCaches(qc, { address: SELLER, ...LAND }, { kind: "gone" }));
  };
  const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  /** The page is loaded again in the same tab. */
  const reload = () => {
    const kept = sessionStorage.getItem(KEY);
    cleanup();
    invalidateShopQueries();
    resetConfirmedForTests();
    if (kept) sessionStorage.setItem(KEY, kept);
  };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    invalidateShopQueries();
    [named, holds] = [SELLER, SELLER];
    undo = setRpcTransport(async (_chain, method) => (method === "eth_call" ? `0x${holds.slice(2).toLowerCase().padStart(64, "0")}` : Promise.reject(new Error("down"))));
  });
  afterEach(() => {
    cleanup();
    undo();
    resetConfirmedForTests();
    resetCancelledOffersForTests();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("should be its to accept while it has the LAND", async () => {
    await page();
    await waitFor(() => expect(links("Accept")).toHaveLength(2));
    await after(60_000);
    expect(links("Accept")).toHaveLength(2);
  });

  it("should not be its to accept once it sold it, with the offers and the owner still listed as before", async () => {
    await page();
    await waitFor(() => expect(links("Accept")).toHaveLength(2));
    sold();
    expect(links("Accept")).toHaveLength(0);
    await after(4 * 60_000);
    expect(screen.getAllByText("Time Left")).toHaveLength(2);
    expect(links("Accept")).toHaveLength(0);
  });

  it("should not be its to accept after a reload either, once the chain names the new owner", async () => {
    await page();
    sold();
    reload();
    await page();
    await after(1_000);
    expect(links("Accept")).toHaveLength(0);
    await after(4 * 60_000);
    expect(links("Accept")).toHaveLength(0);
  });

  it("should not be its to accept when the server names the new owner before it lets the offers go", async () => {
    named = BUYER;
    await page();
    await after(1_000);
    expect(links("Accept")).toHaveLength(0);
  });

  it("should still be followed to the end of an acceptance on its way", async () => {
    reserveOfferAccept(tokenKey(LAND), { offer: offerKey(offers()[0] as never) });
    await page();
    await waitFor(() => expect(links("View status")).toHaveLength(1));
    sold();
    expect(links("View status")).toHaveLength(1);
    expect(links("Accept")).toHaveLength(0);
  });

  it("should still be its bidder's to cancel", async () => {
    named = `0x${"d4".repeat(20)}`;
    await page(BUYER);
    const activity = within(screen.getByTestId("land-activity"));
    await waitFor(() => expect(activity.getAllByRole(session === "web2" ? "button" : "link", { name: "Cancel" })).toHaveLength(1));
  });
});
