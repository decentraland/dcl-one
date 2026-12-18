// @vitest-environment jsdom
// Listing an Estate for sale, over its page: signed for the parcels on screen, with the fingerprint the Marketplace asks for.
import "@/features/shop/test-setup";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { decodeFunctionData } from "viem";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { nftRow } from "@/features/shop/market/fixtures";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

const { estate } = landNetwork(1);
const FINGERPRINT = `0x${"cd".repeat(32)}` as const;
const PARCELS = [{ x: 12, y: -4 }, { x: 13, y: -4 }, { x: 14, y: -4 }];
let restore: () => void;
let posted: { sent: { extra: string }[] }[];
/** Whether the Marketplace may move the wallet's Estates, as the registry answers it now. */
let approved: () => boolean;

beforeEach(() => {
  resetShopQueries();
  posted = [];
  approved = () => true;
  vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true } as never);
  restore = fakeChain({
    contracts: {
      [latestOffChainMarketplace(1).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [manaToken(1).address]: { abi: ERC20_ABI, answer: () => 0n },
      [estate]: { abi: ERC721_ABI, answer: (fn) => (fn === "isApprovedForAll" ? approved() : 0n) },
    },
  });
});
afterEach(() => restore());

const trades: FakeRoute = {
  method: "POST",
  path: /^\/v1\/trades$/,
  reply: ({ body }) => {
    posted.push(body as (typeof posted)[number]);
    return { status: 201, body: { ok: true, data: { ...(body as object), id: "listing-1", contract: latestOffChainMarketplace(1).address } } };
  },
};

const VENUE = LEGACY_MARKETPLACE[1]!.address;

/** The sale dialog of the wallet's Estate 7, over its page; `listed`: on sale already, by a classic order of the old Marketplace. */
async function review(parcels = PARCELS, listed = false) {
  const wallet = fakeWallet({ chainId: 1 });
  const row = nftRow({ tokenId: "7", itemId: "7", name: "Dragon City", owner: wallet.address, ...(listed ? { onSale: { price: "50000000000000000000", tradeId: null } } : {}) });
  const nft = { ...row.nft, contractAddress: estate, itemId: null, chainId: 1, network: "ETHEREUM", category: "estate", data: { estate: { size: parcels.length, parcels, description: null } } };
  const order = row.order && { ...row.order, contractAddress: estate, chainId: 1, network: "ETHEREUM", marketplaceAddress: VENUE, tradeId: null };
  const nfts: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [{ ...row, nft, order }], total: 1 } }) };
  const orders: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: order ? [order] : [], total: order ? 1 : 0 } }) };
  mountShop({ path: `/shop/token/${estate}/7/sell`, who: "web3", wallet, routes: [nfts, orders, trades] });
  const dialog = () => within(screen.getByTestId("shop-sell"));
  return { wallet, dialog };
}

async function sell() {
  fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "100" } });
  fireEvent.click(within(screen.getByTestId("shop-sell")).getByRole("button", { name: "Continue" }));
  fireEvent.click(await within(await screen.findByTestId("shop-sell-confirm")).findByRole("button", { name: /^Sell for/ }));
}

describe("listing an Estate", () => {
  it("should sign and post it with the fingerprint of the parcels its page shows", async () => {
    const { wallet } = await review();
    await sell();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(new RegExp(estate, "i")), "7", PARCELS, expect.anything());
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ extra: FINGERPRINT })] })]);
    expect(wallet.signed).toHaveLength(1);
    expect(JSON.stringify(wallet.signed[0])).toContain(FINGERPRINT);
  });

  it.each([
    ["its parcels changed", () => vi.mocked(readEstateAsShown).mockResolvedValue({ fingerprint: FINGERPRINT, asShown: false } as never), "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was listed."],
    ["the registry doesn't answer", () => vi.mocked(readEstateAsShown).mockRejectedValue(new Error("The Estate registry didn't answer")), "We couldn't read this Estate's parcels. Nothing was listed."],
  ])("should ask the wallet for nothing when %s", async (_what, setUp, says) => {
    const { wallet, dialog } = await review();
    setUp();
    await sell();
    expect(await dialog().findByRole("alert")).toHaveTextContent(says);
    expect([wallet.signed.length, wallet.sent.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should not list an Estate with no parcels, which the Marketplace couldn't sell", async () => {
    const { dialog } = await review([]);
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("This Estate has no parcels, so there is no land to sell.");
    expect(dialog().queryByLabelText("Price")).toBeNull();
    expect(readEstateAsShown).not.toHaveBeenCalled();
  });
});

/** What the wallet sent, by name: the Estate registry's permission, or the old Marketplace's cancellation. */
function sentCalls(wallet: ReturnType<typeof fakeWallet>): string[] {
  return wallet.sent.map((tx) => (tx.to.toLowerCase() === estate.toLowerCase() ? decodeFunctionData({ abi: ERC721_ABI, data: tx.data }) : decodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, data: tx.data })).functionName);
}

describe("putting an Estate up again at another price", () => {
  /** The Marketplace may not move it yet: the wallet is asked first, and the registry answers yes once it was. */
  function approvalNeeded(wallet: ReturnType<typeof fakeWallet>) {
    approved = () => sentCalls(wallet).includes("setApprovalForAll");
  }
  /** The Estate as the registry reads it, once the wallet sent `after`. */
  function changesAfter(wallet: ReturnType<typeof fakeWallet>, after: string, then: "changed" | "unread") {
    vi.mocked(readEstateAsShown).mockImplementation(async () => {
      if (!sentCalls(wallet).includes(after)) return { fingerprint: FINGERPRINT, asShown: true } as never;
      if (then === "unread") throw new Error("The Estate registry didn't answer");
      return { fingerprint: FINGERPRINT, asShown: false } as never;
    });
  }

  it("should take its classic order down and list it with the fingerprint, once the Marketplace may move it", async () => {
    const { wallet } = await review(PARCELS, true);
    approvalNeeded(wallet);
    await sell();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect(sentCalls(wallet)).toEqual(["setApprovalForAll", "cancelOrder"]);
    expect(wallet.sent[1]!.to.toLowerCase()).toBe(VENUE.toLowerCase());
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ extra: FINGERPRINT })] })]);
  });

  it.each([
    ["its parcels changed", "changed", "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was listed."],
    ["the registry stopped answering", "unread", "We couldn't read this Estate's parcels. Nothing was listed."],
  ] as const)("should leave its listing up when %s while the wallet gave the permission", async (_what, then, says) => {
    const { wallet, dialog } = await review(PARCELS, true);
    approvalNeeded(wallet);
    changesAfter(wallet, "setApprovalForAll", then);
    await sell();
    expect(await dialog().findByRole("alert")).toHaveTextContent(says);
    expect(dialog().queryByText(/earlier listing was taken down/)).toBeNull();
    expect(sentCalls(wallet)).toEqual(["setApprovalForAll"]);
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
  });

  it("should sign nothing, and say its listing is down, when its parcels changed while the listing was taken down", async () => {
    const { wallet, dialog } = await review(PARCELS, true);
    changesAfter(wallet, "cancelOrder", "changed");
    await sell();
    expect(await dialog().findByRole("alert")).toHaveTextContent("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. The earlier listing was taken down, so Dragon City isn't for sale now.");
    expect(sentCalls(wallet)).toEqual(["cancelOrder"]);
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
  });
});
