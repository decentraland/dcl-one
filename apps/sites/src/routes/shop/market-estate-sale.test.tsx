// @vitest-environment jsdom
// Listing an Estate for sale, over its page: signed for the parcels on screen, with the fingerprint the Marketplace asks for.
import "@/features/shop/test-setup";
// Its page loads this on demand. Loaded first, it is never still loading when the last test ends.
import "@/features/shop/detail/components/LandBranch";
import { emptyBooks, emptyOrder } from "./listing-test-setup";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { decodeFunctionData } from "viem";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { setIntentMismatchReporter, type IntentMismatchReport } from "@shop/market/lib/intentReports";
import { reviewAttempt } from "@shop/model/review";
import { createManaListing, resetPendingPermissionsForTests } from "@/features/shop/market/lib/trades";
import { nftRow } from "@/features/shop/market/fixtures";
import { fakeChain, fakeWallet, orderCancelledLog, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, permissionNote } from "./market-test-harness";

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

const { estate } = landNetwork(1);
const VENUE = LEGACY_MARKETPLACE[1]!.address;
const ORDER_ID = `0x${"07".repeat(32)}`;
const FINGERPRINT = `0x${"cd".repeat(32)}` as const;
const PARCELS = [{ x: 12, y: -4 }, { x: 13, y: -4 }, { x: 14, y: -4 }];
let restore: () => void;
let posted: { sent: { extra: string }[] }[];
/** Whether the Marketplace may move the wallet's Estates, as the registry answers it now. */
let approved: () => boolean;
/** The old Marketplace's order of the Estate, as its book answers it now. */
let book: () => readonly unknown[];
/** Whose order that is: its book says so when it takes it down. */
let seller: string | null;
/** What the browser wallet was asked to sign that isn't what was confirmed: it is asked anyway, so this is how it shows. */
let mismatches: IntentMismatchReport[];

// A permission kept in page memory by one test is not the next one's.
beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
});
beforeEach(() => {
  resetShopQueries();
  posted = [];
  approved = () => true;
  book = () => emptyOrder;
  seller = null;
  mismatches = [];
  setIntentMismatchReporter((report) => mismatches.push(report));
  vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true } as never);
  restore = fakeChain({
    logs: () => (seller ? [orderCancelledLog(VENUE, ORDER_ID, seller, { contractAddress: estate, tokenId: "7" })] : []),
    contracts: {
      ...emptyBooks,
      [VENUE]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => book() },
      [latestOffChainMarketplace(1).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [manaToken(1).address]: { abi: ERC20_ABI, answer: () => 0n },
      [estate]: { abi: ERC721_ABI, answer: (fn) => (fn === "isApprovedForAll" ? approved() : 0n) },
    },
  });
});
afterEach(() => {
  restore();
  setIntentMismatchReporter(null);
  vi.restoreAllMocks();
});

const trades: FakeRoute = {
  method: "POST",
  path: /^\/v1\/trades$/,
  reply: ({ body }) => {
    posted.push(body as (typeof posted)[number]);
    return { status: 201, body: { ok: true, data: { ...(body as object), id: "listing-1", contract: latestOffChainMarketplace(1).address } } };
  },
};

/**
 * The sale dialog of the wallet's Estate 7, over its page. `listed`: on sale already, by a classic order of the old Marketplace,
 * or by a listing signed for the Marketplace.
 */
async function review(parcels = PARCELS, listed: "order" | "trade" | null = null, chainId = 1) {
  const wallet = fakeWallet({ chainId });
  const market = latestOffChainMarketplace(1).address;
  // Signed earlier by the same account, from another opening: none of it is what this one signs.
  const signedBefore = listed === "trade" ? await createManaListing({ review: reviewAttempt(), provider: fakeWallet({ chainId: 1 }), nft: { contractAddress: estate, tokenId: "7", chainId: 1 }, priceWei: 50n * 10n ** 18n, expiresAtMs: Date.now() + 9e8, fingerprint: FINGERPRINT }) : null;
  const row = nftRow({ tokenId: "7", itemId: "7", name: "Dragon City", owner: wallet.address, ...(listed ? { onSale: { price: "50000000000000000000", tradeId: listed === "trade" ? "t-old" : null } } : {}) });
  const nft = { ...row.nft, contractAddress: estate, itemId: null, chainId: 1, network: "ETHEREUM", category: "estate", data: { estate: { size: parcels.length, parcels, description: null } } };
  const order = row.order && { ...row.order, ...(listed === "order" ? { id: ORDER_ID } : {}), contractAddress: estate, chainId: 1, network: "ETHEREUM", marketplaceAddress: listed === "trade" ? market : VENUE, tradeId: listed === "trade" ? "t-old" : null };
  if (order && listed === "order") {
    seller = wallet.address;
    book = () => (sentCalls(wallet).includes("cancelOrder") ? emptyOrder : [ORDER_ID, wallet.address, estate, BigInt(order.price), BigInt(order.expiresAt)]);
  }
  const nfts: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [{ ...row, nft, order }], total: 1 } }) };
  const orders: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: order ? [order] : [], total: order ? 1 : 0 } }) };
  const old: FakeRoute = { method: "GET", path: /^\/v1\/trades\/t-old$/, reply: () => ({ body: { ok: true, data: { ...signedBefore, id: "t-old", contract: market } } }) };
  mountShop({ path: `/shop/token/${estate}/7/sell`, who: "web3", wallet, routes: [nfts, orders, old, trades] });
  const dialog = () => within(screen.getByTestId("shop-sell"));
  return { wallet, dialog };
}

/** `until`: the expiration date typed, as the date field takes it. */
async function sell(until?: string) {
  fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "100" } });
  if (until) fireEvent.change(screen.getByLabelText("Expiration date"), { target: { value: until } });
  fireEvent.click(within(screen.getByTestId("shop-sell")).getByRole("button", { name: "Continue" }));
  fireEvent.click(await within(await screen.findByTestId("shop-sell-confirm")).findByRole("button", { name: /^Sell for/ }));
}

/** Presses the two steps of a sale the Marketplace isn't authorized for: Authorize alone, and then Sign listing. */
async function authorize() {
  expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent("on Ethereum to transfer your Estates when you sell them. Nothing is sold yet: you only pay the network fee.");
  fireEvent.click(screen.getByRole("button", { name: "Authorize" }));
}
const signIt = async () => void fireEvent.click(await screen.findByRole("button", { name: "Sign listing" }));

describe("listing an Estate", () => {
  it("should sign and post it with the fingerprint of the parcels its page shows", async () => {
    const { wallet } = await review();
    await sell();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(new RegExp(estate, "i")), "7", PARCELS, expect.anything());
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ extra: FINGERPRINT })] })]);
    expect(wallet.signed).toHaveLength(1);
    expect(JSON.stringify(wallet.signed[0])).toContain(FINGERPRINT);
    expect(mismatches).toEqual([]);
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

  it("should offer to read the parcels again when they couldn't be read as the dialog opened, and list it once they are", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    const row = nftRow({ tokenId: "7", itemId: "7", name: "Dragon City", owner: wallet.address });
    const nft = { ...row.nft, contractAddress: estate, itemId: null, chainId: 1, network: "ETHEREUM", category: "estate", data: { estate: { size: PARCELS.length, parcels: PARCELS, description: null } } };
    // The index has the Estate but not its parcels yet, until the seller asks again: neither the page nor the dialog knows them.
    let behind = true;
    const nfts: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [{ ...row, nft: behind ? { ...nft, data: {} } : nft }], total: 1 } }) };
    mountShop({ path: `/shop/token/${estate}/7/sell`, who: "web3", wallet, routes: [nfts, { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [], total: 0 } }) }, trades] });
    const dialog = () => within(screen.getByTestId("shop-sell"));
    const unread = "We couldn't read this Estate's parcels, so it can't be listed yet.";
    expect(await screen.findByText(unread)).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
    behind = false;
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(unread)).toBeNull());
    await sell();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ extra: FINGERPRINT })] })]);
  });

  it("should not list an Estate with no parcels, which the Marketplace couldn't sell", async () => {
    const { dialog } = await review([]);
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("This Estate has no parcels, so there is no land to sell.");
    expect(dialog().queryByLabelText("Price")).toBeNull();
    expect(readEstateAsShown).not.toHaveBeenCalled();
  });
});

/** What the wallet sent, by name: the Estate registry's permission, or a Marketplace's cancellation. */
function sentCalls(wallet: ReturnType<typeof fakeWallet>): string[] {
  const abiOf = (to: string) => (to.toLowerCase() === estate.toLowerCase() ? ERC721_ABI : to.toLowerCase() === VENUE.toLowerCase() ? LEGACY_MARKETPLACE_ABI : MARKETPLACE_ABI);
  return wallet.sent.map((tx) => decodeFunctionData({ abi: abiOf(tx.to), data: tx.data }).functionName);
}

describe("taking an Estate off sale from the window that edits its price", () => {
  /** Opens it, and presses its removal. */
  async function toRemoval(listed: "order" | "trade") {
    const opened = await review(PARCELS, listed);
    expect(await screen.findByLabelText("Price")).toBeInTheDocument();
    expect(opened.dialog().queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.click(opened.dialog().getByRole("button", { name: "Remove listing" }));
    return opened;
  }

  it.each([
    ["a classic order", "order", "cancelOrder"],
    ["a signed listing", "trade", "cancelSignature"],
  ] as const)("should take %s down, saying the network fee first, and list nothing", async (_what, listed, cancel) => {
    const { wallet } = await toRemoval(listed);
    const confirm = await screen.findByTestId("shop-remove-confirm");
    expect(confirm).toHaveTextContent("Your wallet pays the network fee on Ethereum.");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove listing" }));
    await waitFor(() => expect(sentCalls(wallet)).toEqual([cancel]));
    expect(wallet.sent[0]!.to.toLowerCase()).toBe((listed === "order" ? VENUE : latestOffChainMarketplace(1).address).toLowerCase());
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
    expect(mismatches).toEqual([]);
  });

  it.each(["order", "trade"] as const)("should ask a wallet on another network to switch before anything else (%s)", async (listed) => {
    const { wallet } = await review(PARCELS, listed, 137);
    const blocked = await screen.findByTestId("shop-sell-blocked");
    fireEvent.click(within(blocked).getByRole("button", { name: "Switch to Ethereum" }));
    fireEvent.click(await within(screen.getByTestId("shop-sell")).findByRole("button", { name: "Remove listing" }));
    expect(await screen.findByTestId("shop-remove-confirm")).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should not offer it while the Estate isn't on sale", async () => {
    const { dialog } = await review();
    expect(await screen.findByLabelText("Price")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(dialog().queryByRole("button", { name: "Remove listing" })).toBeNull();
  });
});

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

  it.each([
    ["a classic order", "order", "cancelOrder"],
    ["a signed listing", "trade", "cancelSignature"],
  ] as const)("should take %s down and list it with the fingerprint, once the Marketplace may move it", async (_what, listed, cancel) => {
    const { wallet } = await review(PARCELS, listed);
    approvalNeeded(wallet);
    await sell();
    await authorize();
    await signIt();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect(sentCalls(wallet)).toEqual(["setApprovalForAll", cancel]);
    expect(wallet.sent[1]!.to.toLowerCase()).toBe((listed === "order" ? VENUE : latestOffChainMarketplace(1).address).toLowerCase());
    expect(posted).toEqual([expect.objectContaining({ sent: [expect.objectContaining({ extra: FINGERPRINT })] })]);
    expect(mismatches).toEqual([]);
  });

  it.each([
    ["its parcels changed", "changed", "order", "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now."],
    ["the registry stopped answering", "unread", "order", "We couldn't read this Estate's parcels."],
    ["its parcels changed (a signed listing)", "changed", "trade", "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now."],
  ] as const)("should leave its listing up when %s while the wallet gave the permission", async (_what, then, listed, says) => {
    const { wallet, dialog } = await review(PARCELS, listed);
    approvalNeeded(wallet);
    changesAfter(wallet, "setApprovalForAll", then);
    await sell();
    await authorize();
    await signIt();
    expect(await dialog().findByRole("alert")).toHaveTextContent(`${says} Its current listing wasn't taken down.`);
    expect(permissionNote()).toBe("The Marketplace can still move your Estates. You can turn that off in the Shop settings.");
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    // Its signed listing was for the parcels it had: it may be no offer any more.
    expect(dialog().queryByText(/still for sale/)).toBeNull();
    expect(dialog().queryByText(/earlier listing was taken down/)).toBeNull();
    expect(sentCalls(wallet)).toEqual(["setApprovalForAll"]);
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
  });

  it("should sign nothing, and say its listing is down, when its parcels changed while the listing was taken down", async () => {
    const { wallet, dialog } = await review(PARCELS, "order");
    changesAfter(wallet, "cancelOrder", "changed");
    await sell();
    expect(await dialog().findByRole("alert")).toHaveTextContent("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. The earlier listing was removed. Check My items for any other listings of Dragon City.");
    expect(sentCalls(wallet)).toEqual(["cancelOrder"]);
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
  });

  it("should leave its listing up when the date it ends on passes while the Estate is read", async () => {
    const at = new Date();
    const late = new Date(at.getFullYear(), at.getMonth(), at.getDate(), 23, 59).getTime();
    let clock = late;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const next = new Date(late + 864e5);
    const tomorrow = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
    const { wallet, dialog } = await review(PARCELS, "order");
    vi.mocked(readEstateAsShown).mockImplementation(async () => {
      clock = late + 864e5 + 2 * 60_000;
      return { fingerprint: FINGERPRINT, asShown: true } as never;
    });
    await sell(tomorrow);
    expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
  });

  /** The registry fails `failures` reads once its listing was taken down, then answers. */
  function unreadAfterCancel(wallet: ReturnType<typeof fakeWallet>, failures: number) {
    let failed = 0;
    vi.mocked(readEstateAsShown).mockImplementation(async () => {
      if (sentCalls(wallet).includes("cancelOrder") && failed < failures) {
        failed += 1;
        throw new Error("The Estate registry didn't answer");
      }
      return { fingerprint: FINGERPRINT, asShown: true } as never;
    });
    return () => failed;
  }

  it("should read the Estate again when the read before signing fails once, its listing already down", async () => {
    const { wallet } = await review(PARCELS, "order");
    const failed = unreadAfterCancel(wallet, 1);
    await sell();
    expect(await screen.findByRole("dialog", { name: /^Your item is on sale!/ })).toBeInTheDocument();
    expect([failed(), sentCalls(wallet), posted.length]).toEqual([1, ["cancelOrder"], 1]);
  });

  it("should end with the listing down when the registry doesn't answer three reads before signing", async () => {
    const { wallet, dialog } = await review(PARCELS, "order");
    const failed = unreadAfterCancel(wallet, 5);
    await sell();
    expect(await dialog().findByRole("alert")).toHaveTextContent("We couldn't read this Estate's parcels. The earlier listing was removed. Check My items for any other listings of Dragon City.");
    expect([failed(), sentCalls(wallet), wallet.signed.length, posted.length]).toEqual([3, ["cancelOrder"], 0, 0]);
  });
});
