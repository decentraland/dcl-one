// @vitest-environment jsdom
// A wallet's offer on an Estate, on its page: signed for the parcels on screen, with the fingerprint the registry asks for.
import "@/features/shop/test-setup";
// Its page loads this on demand. Loaded first, it is never still loading when the last test ends.
import "@/features/shop/detail/components/LandBranch";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { ERC20_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { MANA, nftRow } from "@/features/shop/market/fixtures";
import { resetUnconfirmedApprovalsForTests } from "@/features/shop/market/lib/mana";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { BOOK } from "@shop/payment/fixtures";
import { mountShop } from "./market-test-harness";

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

const { estate, land } = landNetwork(1);
const FINGERPRINT = `0x${"ab".repeat(32)}` as const;
const PARCELS = [{ x: 12, y: -4 }, { x: 13, y: -4 }, { x: 14, y: -4 }];
const SEND = "Send offer";
let restore: () => void;
let posted: { received: { extra: string }[] }[];

beforeEach(() => {
  resetShopQueries();
  resetUnconfirmedApprovalsForTests();
  posted = [];
  made = 0;
  vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true } as never);
  restore = fakeChain({
    contracts: {
      [latestOffChainMarketplace(1).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [manaToken(1).address]: { abi: ERC20_ABI, answer: () => 10n ** 30n },
    },
  });
});
afterEach(() => {
  restore();
  vi.useRealTimers();
});

let made = 0;
const bids: FakeRoute = { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: made, page: 0, pages: 0, limit: 1000 } } }) };
const trades: FakeRoute = {
  method: "POST",
  path: /^\/v1\/trades$/,
  reply: ({ body }) => {
    posted.push(body as (typeof posted)[number]);
    return { status: 201, body: { ok: true, data: { ...(body as object), id: "bid-1", contract: latestOffChainMarketplace(1).address } } };
  },
};

/** The offer dialog of `contractAddress`'s token 7, over its page, for a wallet on Ethereum. */
function show(contractAddress: string, parcels = PARCELS) {
  const row = nftRow({ tokenId: "7", itemId: "7", name: "Dragon City", owner: BOOK.reseller });
  const isEstate = contractAddress === estate;
  const data = isEstate ? { estate: { size: parcels.length, parcels, description: null } } : { parcel: { x: "12", y: "-4", description: null, estate: null } };
  const nft = { ...row.nft, contractAddress, itemId: null, chainId: 1, network: "ETHEREUM", category: isEstate ? "estate" : "parcel", data };
  const nfts: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [{ ...row, nft }], total: 1 } }) };
  const wallet = fakeWallet({ chainId: 1 });
  mountShop({ path: `/shop/token/${contractAddress}/7/bid`, who: "web3", wallet, routes: [nfts, bids, trades] });
  return wallet;
}

/** The same, with a price typed. */
async function open(contractAddress: string) {
  const wallet = show(contractAddress);
  fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: "2.5" } });
  const dialog = screen.getByRole("dialog", { name: "Make an offer" });
  return { wallet, dialog, send: () => within(dialog).getByRole("button", { name: SEND }) };
}

describe("a wallet's offer on an Estate", () => {
  it("should say how many parcels it is for, and sign and post it with their fingerprint", async () => {
    const { wallet, dialog, send } = await open(estate);
    expect(await within(dialog).findByText("Estate · 3 parcels")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Set your offer amount and expiration date for all 3 parcels of Dragon City.");
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(new RegExp(estate, "i")), "7", PARCELS, expect.anything());
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ amount: MANA("2.5") })], received: [expect.objectContaining({ extra: FINGERPRINT })] })]);
    expect(wallet.signed).toHaveLength(1);
    expect(JSON.stringify(wallet.signed[0])).toContain(FINGERPRINT);
  });

  it.each([
    ["its parcels changed", async () => ({ fingerprint: FINGERPRINT, asShown: false }), "This Estate's parcels changed"],
    ["they can't be read", async () => Promise.reject(new Error("down")), "We couldn't read this Estate's parcels"],
  ])("should ask the wallet for nothing when %s", async (_why, read, says) => {
    vi.mocked(readEstateAsShown).mockImplementation(read as never);
    const { wallet, dialog, send } = await open(estate);
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    expect(await within(dialog).findByText(new RegExp(says))).toBeInTheDocument();
    expect(wallet.signed).toEqual([]);
    expect(wallet.sent).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("should ask the wallet for nothing when the day chosen comes while its parcels are read", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now(), shouldAdvanceTime: true });
    const { wallet, dialog, send } = await open(estate);
    await waitFor(() => expect(send()).toBeEnabled());
    vi.mocked(readEstateAsShown).mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 30 * 86_400_000);
      return { fingerprint: FINGERPRINT, asShown: true } as never;
    });
    fireEvent.click(send());
    expect(await within(dialog).findByText("Choose a date after today.")).toBeInTheDocument();
    expect(within(dialog).getByText("Nothing was sent.")).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should keep an authorization still confirming on its step when its parcels can't be read, and say that the offer wasn't sent once they changed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
    restore();
    restore = fakeChain({
      pending: new Set([`0x${"1".padStart(64, "0")}`]),
      contracts: {
        [latestOffChainMarketplace(1).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [manaToken(1).address]: { abi: ERC20_ABI, answer: (fn) => (fn === "allowance" ? 0n : 10n ** 30n) },
      },
    });
    const { wallet, send } = await open(estate);
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    const authorize = () => fireEvent.click(screen.getByRole("button", { name: "Authorize" }));
    authorize();
    await waitFor(() => expect(wallet.sent).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
    const says = "Your MANA authorization is still confirming on Ethereum. Press Authorize again in a moment to check it.";
    await screen.findByText(says);
    const reads = vi.mocked(readEstateAsShown).mock.calls.length;
    vi.mocked(readEstateAsShown).mockRejectedValue(new Error("down"));
    authorize();
    await waitFor(() => expect(readEstateAsShown).toHaveBeenCalledTimes(reads + 1));
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByText(/We couldn't read this Estate's parcels/)).toBeNull();
    vi.mocked(readEstateAsShown).mockResolvedValue({ fingerprint: FINGERPRINT, asShown: false } as never);
    authorize();
    expect(await screen.findByText("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. The offer wasn't sent.")).toBeInTheDocument();
    expect(screen.getByLabelText("Offer amount")).toHaveValue("2.5");
    expect([wallet.sent.length, wallet.signed.length]).toEqual([1, 0]);
  });

  it("should take no offer on one with no parcels", async () => {
    show(estate, []);
    expect(await screen.findByText("This Estate has no parcels, so there is no land to make an offer for.")).toBeInTheDocument();
    expect(within(screen.getByRole("dialog", { name: "Make an offer" })).queryByRole("button", { name: SEND })).toBeNull();
    expect(screen.queryByLabelText("Offer amount")).toBeNull();
    expect(readEstateAsShown).not.toHaveBeenCalled();
  });

  it("should still point to the bid the account has on one that lost its parcels", async () => {
    made = 1;
    show(estate, []);
    expect(await screen.findByText(/You already have a bid on this item/)).toHaveTextContent("You can still cancel from My items.");
  });

  it("should read no fingerprint for a parcel", async () => {
    const { wallet, send } = await open(land);
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(readEstateAsShown).not.toHaveBeenCalled();
    expect(wallet.signed).toHaveLength(1);
    expect(posted[0]!.received[0]!.extra).not.toContain("ab");
  });
});
