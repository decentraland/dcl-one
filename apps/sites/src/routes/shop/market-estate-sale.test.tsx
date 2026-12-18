// @vitest-environment jsdom
// Listing an Estate for sale, over its page: signed for the parcels on screen, with the fingerprint the Marketplace asks for.
import "@/features/shop/test-setup";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { nftRow } from "@/features/shop/market/fixtures";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

const { estate } = landNetwork(1);
const FINGERPRINT = `0x${"cd".repeat(32)}` as const;
const PARCELS = [{ x: 12, y: -4 }, { x: 13, y: -4 }, { x: 14, y: -4 }];
let restore: () => void;
let posted: { sent: { extra: string }[] }[];

beforeEach(() => {
  resetShopQueries();
  posted = [];
  vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true } as never);
  restore = fakeChain({
    contracts: {
      [latestOffChainMarketplace(1).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [manaToken(1).address]: { abi: ERC20_ABI, answer: () => 0n },
      [estate]: { abi: ERC721_ABI, answer: (fn) => (fn === "isApprovedForAll" ? true : 0n) },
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

/** The sale dialog of the wallet's Estate 7, over its page, with a price typed and reviewed. */
async function review(parcels = PARCELS) {
  const wallet = fakeWallet({ chainId: 1 });
  const row = nftRow({ tokenId: "7", itemId: "7", name: "Dragon City", owner: wallet.address });
  const nft = { ...row.nft, contractAddress: estate, itemId: null, chainId: 1, network: "ETHEREUM", category: "estate", data: { estate: { size: parcels.length, parcels, description: null } } };
  const nfts: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [{ ...row, nft }], total: 1 } }) };
  mountShop({ path: `/shop/token/${estate}/7/sell`, who: "web3", wallet, routes: [nfts, trades] });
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
