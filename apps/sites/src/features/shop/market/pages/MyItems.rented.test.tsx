// @vitest-environment jsdom
// My items › Lands › Rented, after the account rented a LAND here and before the server's list has it.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { landNetwork } from "@shop/land/contracts";
import { fixtureHost, ShopHarness } from "../../discovery/fixtures";
import { rentalListing } from "../../land/fixtures";
import { CONFIRMED_FOR_MS, confirmRented, resetConfirmedForTests } from "../lib/confirmed-sales";
import { setRpcTransport } from "../lib/rpc";
import MyItems from "./MyItems";

const DAY = 86_400_000;
const LAND = landNetwork(1).land;
const OTHER = `0x${"6".repeat(40)}`;
const me = fixtureHost("web3").identity!.signer.toLowerCase();

/** What the server answers: the LAND the account rented, each with when it started, and when it was asked for them. */
const server = vi.hoisted(() => ({ rentals: [] as object[], asked: [] as number[], down: false }));
vi.mock("@/data/lib/auth/shop-client", () => ({
  sitesShopClient: () => ({
    market: {
      nfts: async (query: { id?: string[] }) => {
        const data = (query.id ?? []).map((id) => ({ nft: { id, category: "parcel", chainId: 1, network: "ETHEREUM", contractAddress: id.split("-")[0], tokenId: id.split("-")[1], name: `LAND ${id.split("-")[1]}`, image: "", owner: OTHER, createdAt: 0, data: { parcel: { x: "1", y: "2" } } }, order: null, rental: null }));
        return { data, total: data.length };
      },
    },
    rentals: {
      listings: async () => {
        server.asked.push(Date.now());
        if (server.down) throw new Error("down");
        return { ok: true, data: { results: server.rentals, total: server.rentals.length } };
      },
      ofWallet: async () => ({ ok: true, data: { lessorRentals: [], tenantRentals: [] } }),
    },
  }),
}));

const rental = (tokenId: string, startedAt: number, rentedDays = 7) =>
  rentalListing({ id: `rental-${tokenId}-${startedAt}`, tokenId, contractAddress: LAND, lessor: BOOK.reseller, tenant: me, status: "executed", startedAt, rentedDays } as never);
const rent = (account = me) => confirmRented({ contractAddress: LAND, tokenId: "77", chainId: 1 }, { listing: "rental-1", days: 7, sentAt: Date.now() }, account);
const open = (client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) =>
  render(
    <ShopHarness path="/shop/my-items" entry="/shop/my-items?section=land&tab=rented" session="web3" host={fixtureHost("web3")} remoteFlags={{ "dapps-shop-marketplace-features": true }}>
      <QueryClientProvider client={client}>
        <MyItems />
      </QueryClientProvider>
    </ShopHarness>,
  );
const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const loading = () => screen.queryByLabelText("Loading the LAND you rented…") ?? screen.queryByText("Loading the LAND you rented…");
const empty = () => screen.queryByTestId("rented-empty");
const current = () => within(screen.getByRole("list", { name: "Rented LAND" }));

describe("the LAND an account rents, in My items", () => {
  let restore = () => {};
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.assign(server, { rentals: [], asked: [], down: false });
    restore = setRpcTransport(async () => Promise.reject(new Error("down")));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  });
  afterEach(() => {
    restore();
    resetConfirmedForTests();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("should show one rented here as soon as the list has it, and never say that there is none", async () => {
    rent();
    open();
    await after(1_000);
    expect(loading()).not.toBeNull();
    expect(empty()).toBeNull();
    server.rentals = [rental("77", Date.now())];
    await after(3_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
    const asked = server.asked.length;
    await after(5 * 60_000);
    expect(server.asked).toHaveLength(asked);
  });

  it("should ask more and more apart, up to every 30 s, when it arrives late", async () => {
    rent();
    open();
    await after(4 * 60_000);
    expect(empty()).toBeNull();
    const waits = server.asked.slice(1).map((at, i) => Math.round((at - server.asked[i]!) / 1_000));
    expect(waits.slice(0, 6)).toEqual([3, 6, 12, 24, 30, 30]);
    server.rentals = [rental("77", Date.now())];
    await after(31_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
  });

  it("should go on asking after a read that failed", async () => {
    rent();
    open();
    await after(1_000);
    server.down = true;
    await after(3_000);
    expect(empty()).toBeNull();
    Object.assign(server, { down: false, rentals: [rental("77", Date.now())] });
    await after(6_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
  });

  it("should keep showing the LAND it rented before, now or in the past, meanwhile", async () => {
    server.rentals = [rental("5", Date.now() - DAY), rental("77", Date.now() - 30 * DAY)];
    rent();
    open();
    await after(1_000);
    expect(current().getByText("LAND 5")).toBeInTheDocument();
    expect(current().queryByText("LAND 77")).toBeNull();
    expect(screen.getByText("Past rentals")).toBeInTheDocument();
    server.rentals = [...server.rentals, rental("77", Date.now())];
    await after(3_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
  });

  it("should ask for nothing while the page is hidden", async () => {
    rent();
    open();
    await after(1_000);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await after(60_000);
    expect(server.asked).toHaveLength(1);
    hidden.mockRestore();
    server.rentals = [rental("77", Date.now())];
    await after(4_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
  });

  it("should read the list again when it is opened again, with nothing waited for any more", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const { unmount } = open(client);
    await after(1_000);
    expect(empty()).not.toBeNull();
    unmount();
    server.rentals = [rental("77", Date.now())];
    open(client);
    await after(1_000);
    expect(current().getByText("LAND 77")).toBeInTheDocument();
  });

  it("should go by the list after ten minutes, and stop asking", async () => {
    rent();
    open();
    await after(CONFIRMED_FOR_MS - 2_000);
    expect(empty()).toBeNull();
    await after(3_000);
    expect(empty()).not.toBeNull();
    const asked = server.asked.length;
    await after(5 * 60_000);
    expect(server.asked).toHaveLength(asked);
  });

  it.each([
    ["nothing was rented here", () => {}],
    ["another account rented it", () => rent(OTHER)],
  ])("should say that there is none, and ask once, when %s", async (_when, before) => {
    before();
    open();
    await after(1_000);
    expect(empty()).not.toBeNull();
    await after(5 * 60_000);
    expect(server.asked).toHaveLength(1);
  });
});
