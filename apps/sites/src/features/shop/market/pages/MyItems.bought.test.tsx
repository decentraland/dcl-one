// @vitest-environment jsdom
import "../../test-setup";

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeAbiParameters } from "viem";

import { ShopHarness, fixtureHost } from "../../discovery/fixtures";
import { createFakeChain, mintLog } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { chromeKeys } from "@/data/lib/chrome";
import { findMinted, lookOf } from "../lib/arrivals";
import { confirmBought, confirmGone, copiesInMyItems, followSent, mayLeave, forgetBought, inMyItems, startBuying, stopBuying, purchasesChangeHands, resetConfirmedForTests } from "../lib/confirmed-sales";
import { setRpcTransport } from "../lib/rpc";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { evmAddress } from "@shop/model/address";
import { usePrivateQueryLifecycle } from "../../../components/chrome/usePrivateQueryLifecycle";
import MyItems from "./MyItems";

type Query = Record<string, unknown>;
const SELLER = `0x${"5".repeat(40)}`;
const OTHER = `0x${"6".repeat(40)}`;
const HASH = `0x${"d".repeat(64)}`;
const HAT = `0x${"a".repeat(40)}`;
const LAND = "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d";
const me = fixtureHost("web3").identity!.signer.toLowerCase();
const nft = (over: Query) => ({
  nft: { id: `${over.contractAddress}-${over.tokenId}`, category: "wearable", chainId: 137, network: "MATIC", contractAddress: HAT, tokenId: "7", itemId: "0", issuedId: "7", name: "Nacho Hat", image: "", owner: SELLER, createdAt: 0, data: { wearable: { rarity: "epic" } }, openRentalId: null, ...over },
  order: null,
  rental: null,
});
const hat = nft({ contractAddress: HAT, tokenId: "7" });
const parcel = nft({ contractAddress: LAND, tokenId: "77", name: "Parcel 1,2", category: "parcel", chainId: 1, network: "ETHEREUM", itemId: null, data: { parcel: { x: "1", y: "2" } } });
const old = nft({ contractAddress: HAT, tokenId: "1", name: "Old Hat", owner: me });

/** What the server answers: the lists it has (`more`: how many are on their other pages), whether the buyer owns what they bought, and what fails. */
const server = vi.hoisted(() => ({ list: [] as unknown[], arrived: [] as unknown[], down: false, tokenDown: false, byOwner: false, pages: null as unknown[][] | null, more: 0, asked: [] as Record<string, unknown>[] }));
vi.mock("@/data/lib/auth/shop-client", () => ({
  sitesShopClient: () => ({
    market: {
      nfts: async (query: Record<string, unknown>) => {
        server.asked.push(query);
        // `byOwner`: as the server does, only what the account asked for has.
        const answer = (rows: unknown[]) => {
          const data = server.byOwner && query.owner ? rows.filter((row) => (row as typeof hat).nft.owner === String(query.owner).toLowerCase()) : rows;
          return { data, total: data.length };
        };
        // One token, whoever holds it.
        if (query.tokenId && !query.owner) return answer([hat, parcel].filter((row) => row.nft.tokenId === query.tokenId));
        if (query.tokenId && server.tokenDown) throw new Error("down");
        if (query.tokenId || query.itemId || (query.category === "ens" && query.search)) return answer(server.arrived);
        if (server.down) throw new Error("down");
        if (server.pages) return { data: server.pages[Number(query.skip) / 48] ?? [], total: server.pages.flat().length };
        const list = answer(query.isLand ? server.list.filter((row) => (row as typeof hat).nft.category === "parcel") : query.category === "wearable" ? server.list.filter((row) => (row as typeof hat).nft.category === "wearable") : []);
        return { ...list, total: list.total + server.more };
      },
    },
  }),
}));

let receipt: { status: string } | null = { status: "0x1" };
/** Who the chain says holds the token; null while it can't be read. */
let holder: string | null = null;
/** How a read of the chain goes before it answers. */
let onChain: (method: string) => Promise<void> = async () => {};
let restore = () => {};
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.assign(server, { list: [old], arrived: [], down: false, tokenDown: false, byOwner: false, pages: null, more: 0, asked: [] });
  receipt = { status: "0x1" };
  holder = null;
  onChain = async () => {};
  restore = setRpcTransport(async (_chain, method) => {
    await onChain(method);
    if (method === "eth_getTransactionReceipt") return receipt;
    if (method === "eth_call" && holder) return encodeAbiParameters([{ type: "address" }], [holder as `0x${string}`]);
    throw new Error("down");
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
});
afterEach(() => {
  restore();
  resetConfirmedForTests();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const bought = (token = { contractAddress: HAT, tokenId: "7" }, chainId = 137, account = me) => (startBuying({ ...token, chainId }, account), confirmBought({ kind: "token", ...token, hash: HASH, tradeId: "trade-1" }, account, chainId));
const open = (search = "?section=wearables", client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) =>
  render(
    <ShopHarness path="/shop/my-items" entry={`/shop/my-items${search}`} session="web3" host={fixtureHost("web3")} remoteFlags={{ "dapps-shop-marketplace-features": true }}>
      <QueryClientProvider client={client}>
        <MyItems />
      </QueryClientProvider>
    </ShopHarness>,
  );
const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const names = async () => within(await screen.findByTestId("grid")).getAllByTestId("shop-asset-tile").map((tile) => tile.getAttribute("aria-label"));

describe("when a token was just bought here and the server's list doesn't have it", () => {
  it("should show it first, marked, counted in the number of items", async () => {
    bought();
    open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    expect(screen.getByTestId("bought-note")).toHaveTextContent("Nacho Hat is yours. It can take a few minutes before you can sell or transfer it.");
    expect(screen.getByText(/^2 items$/i)).toBeInTheDocument();
  });

  it("should show it in an account's empty list, and over a list that can't be read", async () => {
    server.list = [];
    bought();
    const { unmount } = open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    unmount();
    server.down = true;
    open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /try again/i })).toBeInTheDocument();
  });

  it.each([
    ["another rarity", "&rarities=common"],
    ["what is on sale", "&status=on_sale"],
    ["another network", "&network=ethereum"],
    ["another name", "&search=boots"],
    ["what it is too", "&rarities=epic"],
    ["the next page", "&page=2"],
  ])("should leave it out of a list of %s", async (_which, search) => {
    server.list = Array.from({ length: 60 }, (_, i) => nft({ contractAddress: HAT, tokenId: `${100 + i}`, name: `Hat ${i}`, owner: me }));
    bought();
    open(`?section=wearables${search}`);
    expect((await names()).length).toBeGreaterThan(0);
    await after(100);
    expect(screen.queryByText("Just bought")).toBeNull();
  });

  it("should give way to the server's row once it is there, and ask for nothing more", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    server.list = [nft({ contractAddress: HAT, tokenId: "7", owner: me }), old];
    await after(3_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    expect(inMyItems([], { contractAddress: HAT, tokenId: "7", chainId: 137 }, me)).toBe(true);
    const asked = server.asked.length;
    await after(120_000);
    expect(server.asked).toHaveLength(asked);
  });

  it("should stay while the lists can't be read again, though the token arrived", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    server.down = true;
    await after(3_100);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it("should stay past ten minutes, say it is slow, and look again when asked", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    await after(11 * 60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    const slow = screen.getByTestId("bought-late");
    expect(slow).toHaveTextContent("Nacho Hat is yours, but it's taking longer than usual to get ready. You can sell or transfer it once that's done.");
    const asked = server.asked.length;
    await after(60_000);
    expect(server.asked).toHaveLength(asked);
    fireEvent.click(within(slow).getByRole("button", { name: "Check again" }));
    await after(3_100);
    expect(server.asked.length).toBeGreaterThan(asked);
    expect(screen.getByTestId("bought-note")).toBeInTheDocument();
  });

  it("should leave the list and say so when its purchase turns out not to have gone through", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    receipt = { status: "0x0" };
    await after(3_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    const failed = screen.getByTestId("bought-failed");
    expect(failed).toHaveTextContent("Your purchase of Nacho Hat didn't go through after all, so it isn't in your items. You weren't charged the price.");
    fireEvent.click(within(failed).getByRole("button", { name: "Got it" }));
    expect(screen.queryByTestId("bought-failed")).toBeNull();
  });

  it("should leave the list while its block is replaced, and come back once it is confirmed again", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    await after(3_100);
    receipt = null;
    await after(6_100 + 12_100 + 24_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.getByTestId("bought-undone")).toHaveTextContent("Your purchase of Nacho Hat is being confirmed again. It will show here once it's done.");
    receipt = { status: "0x1" };
    await after(30_100);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it("should leave the list at once, and say so, when the chain names the seller again and its receipt is gone", async () => {
    bought();
    holder = me;
    open();
    await screen.findByText("Just bought");
    await after(3 * 60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    receipt = null;
    holder = SELLER;
    await after(30_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.getByTestId("bought-undone")).toBeInTheDocument();
  });

  it("should stay when its receipt was never found: a wallet that raised the fee sent it under another hash", async () => {
    receipt = null;
    bought();
    open();
    await after(120_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it("should stay while a node behind its block still names the seller, and leave once the token is someone else's", async () => {
    bought();
    holder = SELLER;
    open();
    await after(60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    await after(120_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryByTestId("bought-failed")).toBeNull();
  });

  it.each([
    ["was never found", () => void (receipt = null)],
    ["can't be read", () => void (onChain = async (method) => (method === "eth_getTransactionReceipt" ? Promise.reject(new Error("down")) : undefined))],
  ])("should leave once the token is someone else's, though its receipt %s", async (_how, lose) => {
    lose();
    bought();
    holder = me;
    open();
    await after(60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    holder = OTHER;
    await after(120_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryByTestId("bought-late")).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("should stay while a list that was read again is still behind, and leave once it isn't", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    await after(3_100);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    server.list = [nft({ contractAddress: HAT, tokenId: "7", owner: me }), old];
    await after(6_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  const mine = nft({ contractAddress: HAT, tokenId: "7", owner: me });

  it("should stay in a list that has everything and not it, however often the server says it has it", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(90_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    server.list = [mine, old];
    await after(30_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  const page = (n: number) => Array.from({ length: n }, (_, i) => nft({ contractAddress: HAT, tokenId: `${100 + i}`, name: `Hat ${i}`, owner: me }));

  it("should leave a full first page that has more after it, once the server has it", async () => {
    server.list = page(48);
    server.more = 1;
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(3_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it.each([
    ["one of 31", 1, 30],
    ["47 of 49", 47, 2],
    ["all 48", 48, 0],
  ])("should stay in a first page of %s: no other page explains it", async (_which, rows, more) => {
    server.list = page(rows);
    server.more = more;
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it.each([
    ["a filtered list", "&rarities=epic"],
    ["a later page", "&page=2"],
  ])("should still show in the first page, itself behind, after %s had it", async (_which, search) => {
    server.list = [mine, ...page(59)];
    bought();
    const { unmount } = open(`?section=wearables${search}`);
    expect(await names()).toContain("Nacho Hat");
    server.arrived = [mine];
    await after(60_000);
    unmount();
    server.list = [old];
    open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    await after(10_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it("should say it is being confirmed again though the server still names the buyer, and come back with its receipt", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(3_100);
    receipt = null;
    await after(6_100 + 12_100 + 24_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.getByTestId("bought-undone")).toBeInTheDocument();
    server.list = [mine, old];
    await after(30_100);
    expect(screen.getByTestId("bought-undone")).toBeInTheDocument();
    server.list = [old];
    receipt = { status: "0x1" };
    await after(30_100);
    expect(screen.queryByTestId("bought-undone")).toBeNull();
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    server.list = [mine, old];
    await after(30_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should stay when its receipt was never found, though the server has it and the list doesn't", async () => {
    receipt = null;
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(120_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    expect(screen.queryByTestId("bought-undone")).toBeNull();
  });

  it("should say it is slow, and not that it's gone, when the list never gets it", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    await after(11 * 60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    expect(screen.getByTestId("bought-late")).toBeInTheDocument();
  });

  it("should wait under a filter, and show again without it", async () => {
    bought();
    const { unmount } = open("?section=wearables&rarities=epic");
    await names();
    server.arrived = [mine];
    await after(60_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    unmount();
    open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
  });

  it.each([
    ["its receipt is missing", () => void (receipt = null), null],
    ["its receipt is there", () => {}, null],
    ["it was undone", () => void (receipt = { status: "0x0" }), "bought-failed"],
  ])("should end once the chain says otherwise, though the server still names the buyer, when %s", async (_when, how, notice) => {
    bought();
    holder = me;
    open();
    await screen.findByText("Just bought");
    server.arrived = [mine];
    how();
    holder = OTHER;
    await after(150_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryAllByTestId("bought-failed")).toHaveLength(notice ? 1 : 0);
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("should go on with the others while one read never answers", async () => {
    let asked = 0;
    onChain = (method) => (method === "eth_call" && ++asked ? new Promise(() => {}) : Promise.resolve());
    holder = me;
    bought();
    bought({ contractAddress: LAND, tokenId: "77" }, 1);
    open();
    await screen.findByText("Just bought");
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    server.list = [nft({ contractAddress: HAT, tokenId: "7", owner: me }), old];
    await after(3_100 + 15_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    const before = asked;
    await after(3_100);
    expect(asked).toBeGreaterThan(before);
  });

  it("should show beside another chain's token of the same address and number, and only its own sale ends it", async () => {
    server.list = [nft({ contractAddress: HAT, tokenId: "7", name: "Ethereum Hat", owner: me, chainId: 1, network: "ETHEREUM" })];
    server.arrived = server.list;
    bought();
    open();
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    expect(await names()).toEqual(["Nacho Hat", "Ethereum Hat"]);
    await after(3_100);
    act(() => forgetBought({ contractAddress: HAT, tokenId: "7", chainId: 1 }, me));
    act(() => forgetBought({ contractAddress: HAT, tokenId: "7", chainId: 137 }, OTHER));
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    act(() => forgetBought({ contractAddress: HAT, tokenId: "7", chainId: 137 }, me));
    expect(screen.queryByText("Just bought")).toBeNull();
  });

  it("should not take another contract's token for it", async () => {
    bought();
    open();
    await screen.findByText("Just bought");
    server.arrived = [nft({ contractAddress: OTHER, tokenId: "7", owner: me })];
    await after(60_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
  });

  it("should not show, nor take as arrived, the token another chain has at the same address and number", async () => {
    bought(undefined, 1);
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    open();
    await names();
    await after(3_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).not.toBeNull();
  });

  it("should show a LAND in My LANDs only", async () => {
    bought({ contractAddress: LAND, tokenId: "77" }, 1);
    const { unmount } = open("?section=land");
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Parcel 1,2/ })).toHaveAttribute("href", `/shop/token/${LAND}/77`);
    unmount();
    open();
    await names();
    await after(100);
    expect(screen.queryByText("Just bought")).toBeNull();
  });
});

describe("when the page is opened again after a purchase", () => {
  it("should keep what it takes to ask again, and nothing else", () => {
    bought();
    expect(JSON.parse(sessionStorage.getItem("dcl-shop-bought:v1")!)).toEqual([{ kind: "token", contractAddress: HAT, tokenId: "7", hash: HASH, tradeId: "trade-1", account: me, chainId: 137, at: expect.any(Number) }]);
  });

  const reload = () => {
    const kept = sessionStorage.getItem("dcl-shop-bought:v1")!;
    resetConfirmedForTests();
    sessionStorage.setItem("dcl-shop-bought:v1", kept);
  };

  it("should show it after a reload, once the chain says the token is still the account's", async () => {
    bought();
    reload();
    open();
    await names();
    await after(100);
    expect(screen.queryByText("Just bought")).toBeNull();
    holder = me;
    await after(3_100);
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
  });

  it("should show it after a reload while the list is behind the server, and give way to its row", async () => {
    bought();
    reload();
    holder = me;
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    open();
    await names();
    await after(100);
    expect(await screen.findByText("Just bought")).toBeInTheDocument();
    await after(20_000);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    server.list = [nft({ contractAddress: HAT, tokenId: "7", owner: me }), old];
    await after(30_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should not bring back a token that was sold or given away since", async () => {
    bought();
    await after(3 * 60_000);
    reload();
    holder = SELLER;
    open();
    await names();
    await after(60_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryByTestId("bought-failed")).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("should ask the chain the token is on", async () => {
    bought({ contractAddress: LAND, tokenId: "77" }, 1);
    reload();
    const chains: number[] = [];
    restore();
    restore = setRpcTransport(async (chain) => {
      chains.push(chain);
      throw new Error("down");
    });
    open("?section=land");
    await after(3_100);
    expect(new Set(chains)).toEqual(new Set([1]));
    expect(screen.queryByText("Just bought")).toBeNull();
  });

  it("should show nothing to another account, nor once the buyer signed out", async () => {
    bought(undefined, undefined, SELLER);
    open();
    await names();
    await after(100);
    expect(screen.queryByText("Just bought")).toBeNull();
    act(() => purchasesChangeHands(null, SELLER));
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
    // A purchase that ends after its buyer left.
    bought(undefined, undefined, SELLER);
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });
});

describe("when a token's purchase is told", () => {
  const token = { contractAddress: HAT, tokenId: "7", chainId: 137 };
  const tell = (hash = HASH) => confirmBought({ kind: "token", contractAddress: HAT, tokenId: "7", hash, tradeId: null }, me, 137);
  const kept = () => JSON.parse(sessionStorage.getItem("dcl-shop-bought:v1") ?? "[]") as { at: number; hash: string }[];

  it.each([
    ["nobody pressed to buy it here", () => {}],
    ["it failed after the press", () => (startBuying(token, me), stopBuying(token, me))],
    ["another account pressed", () => startBuying(token, SELLER)],
    ["another chain's token was pressed", () => startBuying({ ...token, chainId: 1 }, me)],
    ["its buyer left and came back since the press", () => (startBuying(token, me), purchasesChangeHands(null, me), purchasesChangeHands(me, null))],
  ])("should not take it when %s", (_when, before) => {
    before();
    expect(tell()).toBe(false);
    expect(kept()).toEqual([]);
  });

  it("should take it once per press, at its first time", () => {
    startBuying(token, me);
    expect(tell()).toBe(true);
    const { at } = kept()[0]!;
    vi.setSystemTime(Date.now() + 60_000);
    expect(tell()).toBe(false);
    expect(kept()).toEqual([expect.objectContaining({ at })]);
    // Nor once it has ended.
    forgetBought(token, me);
    expect(tell()).toBe(false);
    expect(kept()).toEqual([]);
  });
});

describe("when a purchase was still confirming as its dialog closed", () => {
  const token = { contractAddress: HAT, tokenId: "7", chainId: 137 };
  beforeEach(() => {
    receipt = null;
    holder = SELLER;
  });

  it("should show it once the chain says the token is the buyer's, however long that takes", async () => {
    startBuying(token, me);
    followSent(token, HASH, me);
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
    open();
    await names();
    await after(4 * 60_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryByTestId("bought-undone")).toBeNull();
    receipt = { status: "0x1" };
    holder = me;
    await after(30_100);
    expect(screen.getByText("Just bought")).toBeInTheDocument();
    server.arrived = [nft({ contractAddress: HAT, tokenId: "7", owner: me })];
    server.list = [nft({ contractAddress: HAT, tokenId: "7", owner: me }), old];
    await after(6_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should not take a confirmed transaction for the purchase while the token is its seller's", async () => {
    receipt = { status: "0x1" };
    startBuying(token, me);
    followSent(token, HASH, me);
    open();
    await names();
    await after(60_000);
    expect(screen.queryByText("Just bought")).toBeNull();
  });

  it.each([
    ["it didn't go through", () => void (receipt = { status: "0x0" })],
    ["its dialog saw it fail", () => stopBuying(token, me)],
    ["its buyer signed out", () => (purchasesChangeHands(null, me), purchasesChangeHands(me, null))],
  ])("should ask for nothing more once %s", async (_when, how) => {
    startBuying(token, me);
    followSent(token, HASH, me);
    open();
    await names();
    act(() => void how());
    await after(3_100);
    holder = me;
    receipt = { status: "0x1" };
    await after(60_000);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(screen.queryByTestId("bought-failed")).toBeNull();
  });

  it("should not follow one this page didn't send", async () => {
    followSent(token, HASH, me);
    holder = me;
    open();
    await names();
    await after(10_000);
    expect(screen.queryByText("Just bought")).toBeNull();
  });
});

describe("when new copies of an item were just bought here", () => {
  const LOOK = { name: "New Hat", thumbnail: "https://img.example/hat.png", category: "wearable", rarity: "epic" };
  const tokenOf = (itemId: string, issued: number) => ((BigInt(itemId) << 216n) | BigInt(issued)).toString();
  const kept = () => JSON.parse(sessionStorage.getItem("dcl-shop-bought:v1") ?? "[]") as { kind: string; tokenId?: string; copies?: number }[];
  /** Buys `lines` in one transaction, whose receipt logs `logs`. */
  const buy = async (lines: { itemId: string; copies: number; name?: string }[], logs: ReturnType<typeof mintLog>[], reader = createFakeChain()) => {
    reader.receipts.set(HASH, "success");
    reader.logs.set(HASH, logs);
    for (const { itemId, copies } of lines) confirmBought({ kind: "copies", contractAddress: HAT, itemId, copies }, me, 137);
    const found = findMinted(reader, lines.map(({ itemId, name }) => ({ contractAddress: HAT, itemId, look: lookOf({ ...LOOK, ...(name ? { name } : {}) }) })), HASH, me, 137);
    return { reader, found };
  };

  it("should show one card for each, as the item was sold, until the server has them", async () => {
    const { found } = await buy([{ itemId: "0", copies: 2 }, { itemId: "3", copies: 1, name: "New Boots" }], [mintLog(HAT, "0", me, 41), mintLog(HAT, "0", me, 42), mintLog(HAT, "3", me, 8)]);
    await found;
    open();
    expect(await screen.findAllByText("Just bought")).toHaveLength(3);
    expect(await names()).toEqual(["New Boots", "New Hat", "New Hat", "Old Hat"]);
    expect(screen.getByText("#42")).toBeInTheDocument();
    expect(screen.getByText(/^4 items$/i)).toBeInTheDocument();
    expect(screen.getByTestId("bought-note")).toHaveTextContent("What you just bought is yours. It can take a few minutes before you can sell or transfer it.");
    // The server is never asked how a token it doesn't have looks.
    expect(server.asked.filter((query) => query.tokenId && !query.owner)).toEqual([]);
    const [boots, second, first] = [["3", 8, "New Boots"], ["0", 42, "New Hat"], ["0", 41, "New Hat"]].map(([item, issued, name]) => nft({ contractAddress: HAT, tokenId: tokenOf(item as string, issued as number), name, owner: me }));
    server.arrived = [boots, second, first];
    server.list = [boots, second, first, old];
    await after(3_100);
    expect(screen.queryByText("Just bought")).toBeNull();
    expect(await names()).toEqual(["New Boots", "New Hat", "New Hat", "Old Hat"]);
    expect(kept()).toEqual([]);
    expect(copiesInMyItems([], { contractAddress: HAT, itemId: "3", chainId: 137 }, me)).toBe(true);
  });

  it("should show none of what the transaction made for someone else, of another item or in another collection", async () => {
    const { found } = await buy([{ itemId: "0", copies: 1 }], [mintLog(HAT, "0", OTHER, 1), mintLog(HAT, "1", me, 2), mintLog(OTHER, "0", me, 3)]);
    await found;
    open();
    expect(await names()).toEqual(["Old Hat"]);
    expect(kept()).toEqual([expect.objectContaining({ kind: "copies", copies: 1 })]);
  });

  it("should ask again for a receipt a node doesn't have yet, and wait for the server when none does", async () => {
    const late = createFakeChain();
    const { receipt } = late;
    let reads = 0;
    late.receipt = async (...asked) => (++reads < 3 ? (reads === 1 ? null : Promise.reject(new Error("down"))) : receipt.call(late, ...asked));
    const { found } = await buy([{ itemId: "0", copies: 1 }], [mintLog(HAT, "0", me, 41)], late);
    await vi.advanceTimersByTimeAsync(4_100);
    await found;
    expect(kept()).toEqual([expect.objectContaining({ kind: "token", tokenId: tokenOf("0", 41) })]);
    resetConfirmedForTests();
    const never = createFakeChain();
    never.receipt = async () => null;
    const without = await buy([{ itemId: "0", copies: 1 }], [], never);
    await vi.advanceTimersByTimeAsync(20_000);
    await without.found;
    expect(kept()).toEqual([expect.objectContaining({ kind: "copies", copies: 1 })]);
  });

  it("should go on waiting for the copies of a purchase whose receipt wasn't read, beside those of one that was", async () => {
    confirmBought({ kind: "copies", contractAddress: HAT, itemId: "0", copies: 1 }, me, 137);
    const { found } = await buy([{ itemId: "0", copies: 1 }], [mintLog(HAT, "0", me, 41)]);
    await found;
    expect(kept().map(({ kind, copies }) => [kind, copies])).toEqual([["copies", 1], ["token", undefined]]);
  });

  it("should keep nothing for an account that left before the receipt was read", async () => {
    const { found } = await buy([{ itemId: "0", copies: 1 }], [mintLog(HAT, "0", me, 41)]);
    purchasesChangeHands(OTHER, me);
    await found;
    expect(kept()).toEqual([]);
  });

  it("should show it again after a reload, once the chain says it is still the buyer's", async () => {
    const { found } = await buy([{ itemId: "0", copies: 1 }], [mintLog(HAT, "0", me, 41)]);
    await found;
    const stored = sessionStorage.getItem("dcl-shop-bought:v1")!;
    resetConfirmedForTests();
    sessionStorage.setItem("dcl-shop-bought:v1", stored);
    open();
    expect(await names()).toEqual(["Old Hat"]);
    holder = me;
    await after(3_100);
    await after(6_100);
    expect(await names()).toEqual(["New Hat", "Old Hat"]);
  });
});

describe("when what was bought is only told by the server", () => {
  it.each([
    ["new copies of an item", () => confirmBought({ kind: "copies", contractAddress: HAT, itemId: "0", copies: 1 }, me, 137), { contractAddress: HAT, tokenId: "9", owner: me, name: "New Hat" }],
    ["a NAME", () => confirmBought({ kind: "name", name: "nacho" }, me, 1), { contractAddress: HAT, tokenId: "9", owner: me, name: "nacho" }],
    ["a token whose transaction isn't known", () => (startBuying({ contractAddress: HAT, tokenId: "9", chainId: 137 }, me), confirmBought({ kind: "token", contractAddress: HAT, tokenId: "9", hash: null, tradeId: null }, me, 137)), { contractAddress: HAT, tokenId: "9", owner: me, name: "New Hat" }],
  ])("should read the lists again until it has %s, with no row meanwhile", async (_what, buy, token) => {
    buy();
    open();
    expect(await names()).toEqual(["Old Hat"]);
    expect(screen.queryByTestId("bought-note")).toBeNull();
    await after(3_100);
    expect(await names()).toEqual(["Old Hat"]);
    const arrived = nft({ ...token, createdAt: Date.now() });
    server.arrived = [arrived];
    server.list = [arrived, old];
    await after(6_100);
    expect(await names()).toEqual([token.name, "Old Hat"]);
  });

  it("should wait for the copies of two purchases together, however far apart", async () => {
    const copy = (tokenId: string, createdAt: number) => nft({ contractAddress: HAT, tokenId, owner: me, name: `New Hat ${tokenId}`, createdAt });
    const buy = () => confirmBought({ kind: "copies", contractAddress: HAT, itemId: "0", copies: 1 }, me, 137);
    buy();
    const first = copy("9", Date.now());
    await after(15 * 60_000);
    buy();
    open();
    expect(await names()).toEqual(["Old Hat"]);
    const both = [copy("10", Date.now()), first];
    server.arrived = both;
    server.list = [...both, old];
    await after(3_100);
    expect(await names()).toEqual(["New Hat 10", "New Hat 9", "Old Hat"]);
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("should not take a copy the buyer already had for the new one", async () => {
    confirmBought({ kind: "copies", contractAddress: HAT, itemId: "0", copies: 1 }, me, 137);
    server.arrived = [nft({ contractAddress: HAT, tokenId: "1", owner: me, createdAt: Date.now() - 86_400_000 })];
    open();
    await names();
    const lists = () => server.asked.filter((query) => query.category === "wearable").length;
    const before = lists();
    await after(60_000);
    expect(lists()).toBe(before);
  });
});

describe("when the bell says one of its tokens was sold", () => {
  it("should read the list again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const bell = (...ids: string[]) => act(async () => void client.setQueryData(chromeKeys.notifications(me), ids.map((id) => ({ id, type: "item_sold", read: false, timestamp: 0, metadata: {} }))));
    await bell("a");
    server.list = [nft({ contractAddress: HAT, tokenId: "2", name: "Other Hat", owner: me }), old];
    open(undefined, client);
    expect(await names()).toEqual(["Other Hat", "Old Hat"]);
    server.list = [old];
    await after(6_000);
    expect(await names()).toEqual(["Other Hat", "Old Hat"]);
    await bell("b", "a");
    await after(100);
    expect(await names()).toEqual(["Old Hat"]);
  });
});

describe("when a token was sent away here and the server's list still has it", () => {
  const HAT_7 = { contractAddress: HAT, tokenId: "7", chainId: 137 };
  const mine = nft({ contractAddress: HAT, tokenId: "7", owner: me });
  const KEY = "dcl-shop-sent:v1";
  beforeEach(() => {
    server.list = [mine, old];
    server.arrived = [mine];
    holder = OTHER;
  });
  /** What a reload leaves of it. */
  const reload = (at = Date.now()) => {
    resetConfirmedForTests();
    sessionStorage.setItem(KEY, JSON.stringify([{ ...HAT_7, account: me, at }]));
  };

  it("should leave it out, and out of the number of items, until the server lets it go", async () => {
    confirmGone(HAT_7, me);
    open();
    expect(await names()).toEqual(["Old Hat"]);
    expect(screen.getByText(/^1 item$/i)).toBeInTheDocument();
    await after(10_000);
    expect(await names()).toEqual(["Old Hat"]);
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
    Object.assign(server, { list: [old], arrived: [] });
    await after(30_000);
    expect(await names()).toEqual(["Old Hat"]);
    expect(screen.getByText(/^1 item$/i)).toBeInTheDocument();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    const asked = server.asked.length;
    await after(60_000);
    expect(server.asked).toHaveLength(asked);
  });

  it("should leave it out while the list that lets it go can't be read again", async () => {
    confirmGone(HAT_7, me);
    open();
    expect(await names()).toEqual(["Old Hat"]);
    Object.assign(server, { arrived: [], down: true });
    await after(10_000);
    expect(await names()).toEqual(["Old Hat"]);
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
  });

  it("should leave out after a reload only one the chain gives to another owner", async () => {
    reload();
    holder = null;
    open();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    await after(10_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    holder = OTHER;
    await after(30_000);
    expect(await names()).toEqual(["Old Hat"]);
  });

  it("should keep one over a node still behind, and show it again once it is the account's again", async () => {
    confirmGone(HAT_7, me);
    holder = me;
    open();
    await after(60_000);
    expect(await names()).toEqual(["Old Hat"]);
    await after(120_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("should leave it out once the chain has a transfer that confirms late, its dialog closed or not", async () => {
    mayLeave(HAT_7, me);
    holder = me;
    open();
    await after(180_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    holder = OTHER;
    await after(30_000);
    expect(await names()).toEqual(["Old Hat"]);
    // Another node, still behind.
    holder = me;
    await after(60_000);
    expect(await names()).toEqual(["Old Hat"]);
    await after(120_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should go on asking who has one it hides, long after, while nobody says", async () => {
    confirmGone(HAT_7, me);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    holder = null;
    open();
    await after(60_000);
    expect(await names()).toEqual(["Old Hat"]);
    holder = me;
    await after(30_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should not forget it while the list on screen still has it, whatever the token's own read says", async () => {
    confirmGone(HAT_7, me);
    server.arrived = [];
    open();
    await after(60_000);
    expect(await names()).toEqual(["Old Hat"]);
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
    server.list = [old];
    await after(30_000);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("should say one number of items on every page, and not stay on a last page it was alone on", async () => {
    const more = (from: number, n: number) => Array.from({ length: n }, (_, i) => nft({ contractAddress: HAT, tokenId: String(from + i), name: `Hat ${from + i}`, owner: me }));
    confirmGone(HAT_7, me);
    server.pages = [[mine, ...more(100, 47)], more(200, 2)];
    const first = open();
    expect(await names()).toHaveLength(47);
    expect(screen.getByText(/^49 items$/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await vi.waitFor(async () => expect(await names()).toEqual(["Hat 200", "Hat 201"]));
    expect(screen.getByText(/^49 items$/i)).toBeInTheDocument();
    first.unmount();
    server.pages = [more(100, 48), [mine]];
    open("?section=wearables&page=2");
    await vi.waitFor(async () => expect(await names()).toHaveLength(48));
    expect(screen.getByText(/^48 items$/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /next/i })).toBeNull();
  });

  it("should read what a reload left of the others when one of them names no token", async () => {
    sessionStorage.setItem(KEY, JSON.stringify([{ ...HAT_7, tokenId: "seven", account: me, at: Date.now() }, { ...HAT_7, account: me, at: Date.now() }]));
    holder = null;
    open();
    await after(5_000);
    holder = OTHER;
    await after(30_000);
    expect(await names()).toEqual(["Old Hat"]);
  });

  it("should show it again once it is bought back here", async () => {
    confirmGone(HAT_7, me);
    open();
    expect(await names()).toEqual(["Old Hat"]);
    act(() => void bought());
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should go on leaving it out while the server can't say whether it let it go", async () => {
    confirmGone(HAT_7, me);
    open();
    server.tokenDown = true;
    await after(30_000);
    expect(await names()).toEqual(["Old Hat"]);
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
  });

  it.each([
    ["another chain's token at its address", { ...HAT_7, chainId: 1 }, me],
    ["what another account sent", HAT_7, OTHER],
  ])("should leave the account's own alone over %s", async (_what, token, account) => {
    confirmGone(token, account);
    open();
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
  });

  it("should keep nothing of it past a day, or once its account signs out", async () => {
    reload(Date.now() - 25 * 60 * 60_000);
    open();
    await after(5_000);
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    act(() => confirmGone(HAT_7, me));
    expect(await names()).toEqual(["Old Hat"]);
    act(() => purchasesChangeHands(null, me));
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("should be the other account's once that one signs in here, and not its sender's any more", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const SignedIn = ({ account }: { account: string }) => (usePrivateQueryLifecycle(account), (<MyItems />));
    const page = (account: string) => (
      <ShopHarness path="/shop/my-items" entry="/shop/my-items?section=wearables" session="web3">
        {/* The harness keeps the account it started with. */}
        <ShopWalletProvider host={fixtureHost("web3", evmAddress(account))}>
          <QueryClientProvider client={client}>
            <SignedIn account={account} />
          </QueryClientProvider>
        </ShopWalletProvider>
      </ShopHarness>
    );
    server.byOwner = true;
    const { rerender } = render(page(me));
    expect(await names()).toEqual(["Nacho Hat", "Old Hat"]);
    act(() => patchManageCaches(client, { address: me, ...HAT_7 }, { kind: "gone" }));
    expect(await names()).toEqual(["Old Hat"]);
    // The server has it now.
    const theirs = nft({ contractAddress: HAT, tokenId: "7", owner: OTHER });
    Object.assign(server, { list: [theirs, old], arrived: [theirs] });
    rerender(page(OTHER));
    await after(5_000);
    await vi.waitFor(async () => expect(await names()).toEqual(["Nacho Hat"]));
    await after(200_000);
    expect(await names()).toEqual(["Nacho Hat"]);
    rerender(page(me));
    await vi.waitFor(async () => expect(await names()).toEqual(["Old Hat"]));
    await after(60_000);
    expect(await names()).toEqual(["Old Hat"]);
  });

  it("should leave out a LAND too", async () => {
    server.list = [nft({ ...parcel.nft, owner: me })];
    server.arrived = server.list;
    confirmGone({ contractAddress: LAND, tokenId: "77", chainId: 1 }, me);
    open("?section=land");
    await after(5_000);
    expect(screen.queryByText("Parcel 1,2")).toBeNull();
    act(() => purchasesChangeHands(null, me));
    expect(await screen.findByText("Parcel 1,2")).toBeInTheDocument();
  });
});
