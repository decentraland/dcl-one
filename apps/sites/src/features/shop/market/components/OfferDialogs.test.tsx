// @vitest-environment jsdom
// How accepting an offer and cancelling one of one's own end, each with what can be done next.
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { AttemptBusyError, AttemptEndedError, AttemptStaleError, AttemptsUnreadableError } from "@shop/checkout/chain/attempts";
import { setShopClient } from "@shop/api/document-client";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { toMyAsset, type Bid } from "@shop/market/lib/api";
import { COLLECTION_V2_ABI, deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, LEGACY_BID, LEGACY_MARKETPLACE, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { formatMana } from "@shop/model/money";
import { BOOK } from "@shop/payment/fixtures";
import { LEGACY_BID_ROW, MANA, nftRow, RECEIVED_BIDS } from "../fixtures";
import { payTheFee, readyToPay } from "./payFee.testing";
import { resetConfirmedForTests } from "../lib/confirmed-sales";
import { markListingCancelled } from "../lib/dead-listings";
import { createBidTrade, resetPendingPermissionsForTests, TRADE_ASSET, tradeTypedData, type Trade } from "../lib/trades";
import { READ_TIMEOUT_MS, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { acceptBid, bidPrice, cancelBid, OfferClosedError, OfferMismatchError } from "../purchase/bids";
import { isOfferAcceptLocked, isOfferCancelled, isOfferCancelLocked, offerKey, reserveOfferAccept, reserveOfferCancel, resetCancelledOffersForTests, tokenKey } from "../store/cancelledOffers";
import { fakeChain, fakeShop, fakeWallet, legacyBidStub, listingRow, manaStub, noWait, openListings, type ContractStub } from "../testing";
import { AcceptOfferDialog } from "./AcceptOfferDialog";
import { CancelOfferDialog } from "./CancelOfferDialog";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const all = { has: () => true } as unknown as Set<string>;
/** The token isn't on sale. */
const offSale = async () => {};
/** The owner's open listings, as each read answers them. */
let listings: () => unknown[] = () => [];
const refused = () => new Response(JSON.stringify({ ok: false, message: "no", error: "quota_reached", not_sent: true }), { status: 429 });
/** The relay sent nothing because the call itself would fail, as one already done would. */
const rejected = () => new Response(JSON.stringify({ ok: false, message: "execution reverted", code: "invalid_transaction", not_sent: true }), { status: 400 });
/** The relay sent nothing for reasons of its own, which say nothing of the call: the wallet may still send it. */
const notTheCall: [string, () => Response][] = [
  ["a nonce that went stale", () => new Response(JSON.stringify({ ok: false, message: "stale", error: "invalid_transaction", code: "invalid_transaction", reason: "stale_meta_transaction_nonce", not_sent: true }), { status: 400 })],
  ["a relayer that refused to sign", () => new Response(JSON.stringify({ ok: false, message: "refused", error: "invalid_transaction", code: "expectation_failed", not_sent: true }), { status: 400 })],
  ["a contract it doesn't take", () => new Response(JSON.stringify({ ok: false, message: "contract", error: "invalid_contract_address", code: "invalid_contract_address", not_sent: true }), { status: 400 })],
  ["a refusal of its own", () => new Response(JSON.stringify({ ok: false, message: "forbidden", error: "unknown", code: "unknown", not_sent: true }), { status: 403 })],
];
const took = () => new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }));
const LOST: [string, () => Response | Promise<Response>][] = [
  ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown", message: "User rejected the request." }), { status: 409 })],
];

let restoreChain: (() => void) | null = null;
let relay: () => Response | Promise<Response>;
let posts = 0;
/** Whether the marketplace may move the collection's tokens, or `unread`: the network doesn't answer that read. */
let approved: boolean | "unread" = true;
/** What the bidder holds and lets the contract that takes its offer use, in MANA; `unread`: the network doesn't answer. */
let buyer: { holds: number; allows: number } | "unread";
const buyerHas = (what: "holds" | "allows") => () => {
  if (buyer === "unread") throw new Error("The node didn't answer.");
  return BigInt(MANA(buyer[what]));
};
const originalFetch = globalThis.fetch;

/** The chain of these tests: `over` for what the network does, `more` for other contracts it holds. */
function setChain(over: Partial<Parameters<typeof fakeChain>[0]> = {}, more: Record<string, ContractStub> = {}) {
  restoreChain?.();
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => {
          if (fn !== "isApprovedForAll") return 0n;
          if (approved === "unread") throw new Error("The node didn't answer.");
          return approved;
        },
      },
      [manaToken(CHAIN.POLYGON).address]: manaStub(buyerHas("holds"), buyerHas("allows")),
      ...more,
    },
    ...over,
  });
}

// A permission kept in page memory by one test is not the next one's.
beforeEach(() => {
  localStorage.clear();
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
});
beforeEach(() => {
  [relay, posts, approved, listings, buyer] = [took, 0, true, () => [], { holds: 10_000, allows: 10_000 }];
  // The profiles of the dialog are asked through fetch too.
  globalThis.fetch = (async (url: string) => {
    if (!String(url).endsWith("/transactions")) return new Response("{}", { status: 404 });
    posts++;
    return relay();
  }) as typeof fetch;
  setChain();
});
afterEach(() => {
  restoreChain?.();
  restoreChain = null;
  globalThis.fetch = originalFetch;
  setShopClient(null);
  resetCancelledOffersForTests();
});

/** The relay turns it down for the network's high fees, and sends nothing. */
const tooBusy = () => new Response(JSON.stringify({ ok: false, message: "busy", code: "high_congestion", not_sent: true }), { status: 503 });
const pay = () => payTheFee();

/** The tokens this tab keeps as ones that may have left the account. */
const mayHaveLeft = () => JSON.parse(sessionStorage.getItem("dcl-shop-sent:v1") ?? "[]") as object[];
beforeEach(() => {
  resetConfirmedForTests();
  sessionStorage.clear();
});
const bidderWallet = () => fakeWallet({ key: `0x${"7".repeat(64)}` });
/** A signed offer of `bidder`'s of `mana` for token 105312, and its trade as the server has it (`over`, or what it makes of it). */
async function signedOffer(bidder: ReturnType<typeof fakeWallet>, over: Partial<Trade> | ((trade: Trade) => Trade) | null = {}, mana = 8, chainId: ChainId = CHAIN.POLYGON): Promise<Bid> {
  const market = latestOffChainMarketplace(chainId).address;
  const trade = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId, tokenId: "105312" }, priceWei: BigInt(MANA(mana)), expiresAtMs: Date.now() + 86_400_000 });
  bidder.signed.length = 0;
  const own = { ...trade, id: "t-1", contract: market };
  const stored = typeof over === "function" ? over(own) : { ...own, ...over };
  setShopClient(fakeShop([openListings(() => listings()), { method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => (over === null ? { status: 404, body: { ok: false, message: "not found" } } : { body: { ok: true, data: stored } }) }], { signer: bidder.address }).client);
  return { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: market, bidder: bidder.address, price: MANA(mana), contractAddress: BOOK.collection, tokenId: "105312", chainId, expiresAt: Date.now() + 86_400_000, fingerprint: "0x" };
}

/** The page the browser is on. */
function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

/** `client`: the page's query cache, kept across dialogs; a new one by default. */
function mount(wallet: ReturnType<typeof fakeWallet>, dialog: React.ReactNode, walletKind: "web3" | "managed" = "web3", client = new QueryClient({ defaultOptions: { queries: { retry: false } } }), web3Usable = true) {
  let kind = walletKind;
  const host = (signer: string): ShopWalletHost => ({
    identity: { signer, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: kind,
    web3Usable,
    provider: () => wallet,
  });
  const page = (signer: string, shown = dialog) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={host(signer)}>{shown}</ShopWalletProvider>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(page(wallet.address));
  return {
    signInAs: (signer: string) => rerender(page(signer)),
    /** An email account signs in, and its page draws `shown`. */
    byEmail: (signer: string, shown?: React.ReactNode) => {
      kind = "managed";
      rerender(page(signer, shown));
    },
    /** The wallet of `signer` signs in again. */
    byWallet: (signer: string) => {
      kind = "web3";
      rerender(page(signer));
    },
    /** The same dialog, drawn again with other props, as its page does when it reads the offer again. */
    show: (next: React.ReactNode) => rerender(<QueryClientProvider client={client}><MemoryRouter><ShopWalletProvider host={host(wallet.address)}>{next}</ShopWalletProvider></MemoryRouter></QueryClientProvider>),
  };
}
/** `wallet` holds its answer to the send until `lose`, which loses it. */
const losingLater = (wallet: ReturnType<typeof fakeWallet>) => {
  const answer = wallet.request.bind(wallet);
  let lost: ((e: Error) => void) | undefined;
  wallet.request = (request) => (request.method === "eth_sendTransaction" ? new Promise((_, reject) => (lost = reject)) : answer(request));
  return { asked: () => waitFor(() => expect(lost).toBeDefined()), lose: () => act(async () => lost!(new Error("The message port closed before a response was received."))) };
};
/** Once `moved` says so, the wallet answers as another account, though the page still shows the one signed in. */
const answersAsAnother = (wallet: ReturnType<typeof fakeWallet>, moved = () => true, accounts: string[] = [BOOK.reseller]) => {
  const answer = wallet.request.bind(wallet);
  wallet.request = (request) => (moved() && (request.method === "eth_accounts" || request.method === "eth_requestAccounts") ? Promise.resolve(accounts) : answer(request));
};
const ANOTHER_ACCOUNT = "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.";
const UNLOCK = "Your wallet did not allow this request. Unlock it, reconnect this site and try again.";
const buttons = () => within(screen.getByRole("dialog")).getAllByRole("button").map((button) => button.textContent || button.getAttribute("aria-label"));

describe("AcceptOfferDialog", () => {
  async function review(
    over: Parameters<typeof signedOffer>[1] = {},
    wallet = fakeWallet(),
    mana = 8,
    { onSale = null, wait = noWait, client, row: made }: { /** The token's listing, as its page has it. */ onSale?: { price: string; tradeId?: string | null } | null; wait?: WaitOptions; client?: QueryClient; row?: Partial<Bid> } = {},
  ) {
    if (made) setShopClient(fakeShop([openListings(() => listings())], { signer: wallet.address }).client);
    const bid = made ? { ...LEGACY_BID_ROW, tokenId: "105312", seller: wallet.address, expiresAt: Date.now() + 86_400_000, ...made } : await signedOffer(bidderWallet(), over, mana);
    const row = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale });
    const token = { ...toMyAsset(row), owner: wallet.address };
    const onClose = vi.fn();
    const page = mount(wallet, <AcceptOfferDialog token={token} bid={bid} onClose={onClose} wait={wait} />, "web3", client);
    // Whether the page holds the token's offers back: an acceptance is on its way, or went out, or may have.
    const locked = () => isOfferAcceptLocked(tokenKey(token));
    return { wallet, locked, key: tokenKey(token), onClose, ...page };
  }
  /** Types the offer's amount again, and accepts it. */
  const accept = async () => {
    fireEvent.change(await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
  };
  /** Presses Authorize: the first of the two steps an acceptance has while its marketplace has no permission. */
  const authorize = async () => void fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
  /** Presses Accept offer in the second step. */
  const acceptNow = async () => {
    await screen.findByRole("heading", { name: "Accept the offer" });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
  };
  /** The relay sends the permission, and the chain holds it from then on. */
  const gives = () => {
    approved = true;
    return took();
  };
  const STAYS = "The Marketplace can still move your items in this collection. You can turn that off in the Shop settings.";
  /** What the dialog says, over its buttons, of the permission given in it; null when it says nothing. */
  const permissionNote = () => screen.queryByTestId("sale-permission-stays")?.textContent ?? null;
  /** The step on screen, as its stepper says it. */
  const step = () => within(screen.getByRole("dialog", { name: /^Accept offer/ })).getByText(/^Step \d of 2/).textContent;

  it("should ask the wallet once the price and the address were seen, and say that it's done", async () => {
    const { wallet, locked } = await review();
    expect(await screen.findByTestId("shop-accept-price")).toHaveTextContent("8 MANA");
    expect(screen.getByTestId("shop-accept-bidder")).toHaveTextContent(bidderWallet().address);
    // The amount is what the bidder pays; fees and royalties come out of it.
    const summary = screen.getByTestId("shop-accept-summary");
    for (const label of ["You send", "Offer amount", "To", "Collection", "Marketplace"]) expect(within(summary).getByText(label)).toBeInTheDocument();
    expect(screen.getByText("Fees and royalties, if any, are taken from the offer amount.")).toBeInTheDocument();
    // The collection the permission covers, as the item page links it, apart from the marketplace that takes the token:
    // each opens in a new tab, so the review stays as it is.
    expect(within(screen.getByTestId("shop-accept-collection")).getByRole("link")).toMatchObject({ target: "_blank", pathname: `/shop/collection/${BOOK.collection}` });
    const contract = within(screen.getByTestId("shop-accept-contract")).getByRole("link", { name: "Decentraland Marketplace (opens in a new tab)" });
    expect(contract).toMatchObject({ target: "_blank", href: expect.stringMatching(/^https:\/\/polygonscan\.com\/address\/0x[0-9a-f]{40}$/) });
    // Only the exact amount accepts it, to the wei.
    const typed = screen.getByRole("textbox", { name: "Enter the offer amount to confirm" });
    for (const wrong of ["", "7.9", "8,0", "80", "7.999999999999999999", "8.000000000000000001"]) {
      fireEvent.change(typed, { target: { value: wrong } });
      expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled();
    }
    expect(wallet.sent).toHaveLength(0);
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toHaveTextContent("You sold Neon Jacket for 8 MANA. Any fees and royalties came out of that amount before it reached your wallet.");
    expect(screen.getByTestId("shop-accept-done").querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
    // The relay sends what the wallet signed, and pays for it.
    expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([1, 1, 0, true]);
  });

  it("should say that it's done when a list of the page can't be updated after the sale confirmed, and still read the rest again", async () => {
    const { wallet, locked } = await review();
    const broken = vi.spyOn(QueryClient.prototype, "setQueriesData").mockImplementation(() => {
      throw new Error("a cached list of another shape");
    });
    onTestFinished(() => broken.mockRestore());
    const refreshed = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    onTestFinished(() => refreshed.mockRestore());
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect([posts, wallet.sent.length, locked(), broken.mock.calls.length > 0]).toEqual([1, 0, true, true]);
    // The bids, the token, the balances and the permission are read again all the same.
    const keys = refreshed.mock.calls.map(([filters]) => (filters as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]);
    expect(keys).toEqual(expect.arrayContaining(["bids-by-asset", "token", MANA_BALANCE_QUERY_KEY, "offer-approval"]));
  });

  it("should take the amount back as the review shows it, with its thousands commas", async () => {
    const { wallet } = await review({}, fakeWallet(), 1234);
    expect(await screen.findByTestId("shop-accept-price")).toHaveTextContent("1,234 MANA");
    const typed = screen.getByRole("textbox", { name: "Enter the offer amount to confirm" });
    for (const wrong of ["1,23", "12,34", "1,2345", ",1234", "1,234,", "0,1234", "01,234"]) {
      fireEvent.change(typed, { target: { value: wrong } });
      expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled();
    }
    for (const right of ["1234", "1,234", " 1,234.0 "]) {
      fireEvent.change(typed, { target: { value: right } });
      expect(screen.getByRole("button", { name: "Accept offer" })).toBeEnabled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect([posts, wallet.sent.length]).toEqual([1, 0]);
  });

  it.each<[string, number, string[], string[]]>([
    ["500", 500, ["500", "500.0"], ["0,500", "00,500", "0,5", "0.5"]],
    ["0.5", 0.5, ["0.5", ".5"], ["0,5", "0,500", "500", "5"]],
  ])("should take a bid of %s MANA back only as that amount", async (_, whole, rights, wrongs) => {
    await review({}, fakeWallet(), whole);
    const typed = await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" });
    for (const wrong of wrongs) {
      fireEvent.change(typed, { target: { value: wrong } });
      expect(screen.getByRole("button", { name: "Accept offer" }), wrong).toBeDisabled();
    }
    for (const right of rights) {
      fireEvent.change(typed, { target: { value: right } });
      expect(screen.getByRole("button", { name: "Accept offer" }), right).toBeEnabled();
    }
  });

  it("should offer another try when the owner declines", async () => {
    const says = "The offer wasn't accepted. The request was cancelled.";
    const { wallet, locked } = await review();
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await accept();
    // Held from the moment it is confirmed, and given back once nothing went out.
    expect(locked()).toBe(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(locked()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect(locked()).toBe(true);
  });

  describe.each<[string, { holds: number; allows: number }, string]>([
    ["doesn't have the MANA", { holds: 7, allows: 8 }, "The buyer doesn't have enough MANA for this offer right now."],
    ["took the permission over their MANA back", { holds: 8, allows: 0 }, "The buyer hasn't allowed the Marketplace to use enough MANA for this offer."],
    ["lets it take less than the price", { holds: 8, allows: 7 }, "The buyer hasn't allowed the Marketplace to use enough MANA for this offer."],
    ["has neither the MANA nor the permission", { holds: 7, allows: 0 }, "The buyer doesn't have enough MANA for this offer and hasn't allowed the Marketplace to use enough of it."],
  ])("when the buyer %s", (_, short, why) => {
    /** The dialog says `text` alone, and the wallet was asked nothing. */
    const nothingAsked = (wallet: ReturnType<typeof fakeWallet>, locked: () => boolean) => expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 0, 0, false]);

    it("should say why as it opens, and offer only to close", async () => {
      buyer = short;
      const { wallet, locked, onClose } = await review();
      expect(await screen.findByText(`${why} You can accept it later if they fix it before the offer ends.`)).toBeInTheDocument();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(buttons()).toEqual(["Close", "Close"]);
      nothingAsked(wallet, locked);
      fireEvent.click(within(screen.getByTestId("shop-accept-blocked")).getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("should say it before asking its owner to take the listing down", async () => {
      buyer = short;
      await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId: "own-1" } });
      expect(await screen.findByText(`${why} You can accept it later if they fix it before the offer ends.`)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Remove listing" })).toBeNull();
    });

    it.each([
      ["with the permission held", true],
      ["before the permission it needs, whose step isn't shown", false],
    ])("should ask the wallet nothing once that is so after the review opened, %s", async (_when, held) => {
      approved = held;
      const { wallet, locked } = await review();
      await screen.findByTestId("shop-accept-confirm");
      buyer = short;
      await accept();
      expect((await screen.findByTestId("shop-accept-gone")).textContent).toContain(`${why} No wallet request was sent.`);
      expect(screen.getByText("Offer can't be accepted")).toBeInTheDocument();
      expect(buttons()).toEqual(["Close", "Close"]);
      nothingAsked(wallet, locked);
    });

    it("should send no acceptance once that is so after the Authorize step, and say what stays authorized", async () => {
      approved = false;
      relay = gives;
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      buyer = short;
      await acceptNow();
      const gone = await screen.findByTestId("shop-accept-gone");
      expect(gone.textContent).toContain(`${why} It wasn't accepted.`);
      expect(gone).not.toHaveTextContent("No wallet request was sent");
      expect(permissionNote()).toBe(STAYS);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
    });

    it("should show the review when it is opened again once they can pay", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
      buyer = short;
      const wallet = fakeWallet();
      await review({}, wallet, 8, { client });
      await screen.findByTestId("shop-accept-blocked");
      cleanup();
      buyer = { holds: 8, allows: 8 };
      await review({}, wallet, 8, { client });
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });
  });

  it("should say as it opens that the buyer of an offer on the Bid contract can't pay, by what they let that contract use", async () => {
    const row = { ...LEGACY_BID_ROW, tokenId: "105312", expiresAt: Date.now() + 86_400_000 };
    const mana: ContractStub = { abi: ERC20_ABI, answer: (fn, args) => (fn === "balanceOf" || String(args[1]).toLowerCase() !== LEGACY_BID[row.chainId]!.address.toLowerCase() ? BigInt(row.price) : 0n) };
    setChain({}, { ...legacyBidStub(row), [manaToken(row.chainId).address]: mana });
    const { wallet } = await review({}, fakeWallet(), 8, { row: { expiresAt: row.expiresAt } });
    expect(await screen.findByText("The buyer hasn't allowed the Marketplace to use enough MANA for this offer. You can accept it later if they fix it before the offer ends.")).toBeInTheDocument();
    expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
  });

  it("should read out why, and keep the focus in the dialog, when it is known while the amount is being typed", async () => {
    // The first read doesn't answer, so the review is on screen when the next one does.
    buyer = "unread";
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await review({}, fakeWallet(), 8, { client });
    const typed = await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" });
    act(() => typed.focus());
    fireEvent.change(typed, { target: { value: "8" } });
    buyer = { holds: 7, allows: 8 };
    await act(() => client.invalidateQueries({ queryKey: ["offer-buyer-short"] }));
    // An alert: a status put on the page with its words already in it isn't read out.
    expect(await screen.findByRole("alert")).toHaveTextContent("The buyer doesn't have enough MANA for this offer right now.");
    expect(typed).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: /^Accept offer/ })).toHaveFocus();
  });

  it("should keep the review while what the buyer can pay can't be read, ask for nothing, and offer another try", async () => {
    buyer = "unread";
    const { wallet, locked } = await review();
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
    expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 0, 0, false]);
    buyer = { holds: 8, allows: 8 };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect([posts, wallet.sent.length]).toEqual([1, 0]);
  });

  it("should offer another try, with nothing asked, for an offer that starts in a moment", async () => {
    const { wallet, locked } = await review((trade) => ({ ...trade, checks: { ...trade.checks, effective: Date.now() + 2 * 60_000 } }));
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, false]);
  });

  it("should not say that it failed when an earlier request has finished, as that one may have accepted it", async () => {
    const { wallet } = await review();
    wallet.failNext("eth_signTypedData_v4", new AttemptEndedError());
    await accept();
    expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the offer for Neon Jacket was accepted.");
    expect(mayHaveLeft()).toHaveLength(1);
    expect(screen.queryByText(/wasn't accepted/)).toBeNull();
  });

  it.each([
    [new AttemptBusyError(), /^Another request for this is still open, here or in another tab\. Nothing new was sent\.$/],
    [new AttemptsUnreadableError("locks"), /^We can't check if an earlier request is still in progress, so nothing was sent\. Reload the page and try again, or use another browser\.$/],
    [new AttemptStaleError(), /^The offer wasn't accepted\. This changed since you opened it, so nothing was sent\. Review it and try again\.$/],
  ])("should say what stopped it: %s", async (error, says) => {
    const { wallet, locked } = await review();
    wallet.failNext("eth_signTypedData_v4", error);
    await accept();
    expect((await screen.findByRole("alert")).textContent!.trim()).toMatch(says);
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(locked()).toBe(false);
  });

  it("should send nothing while another acceptance on the token is on its way from the page", async () => {
    const { wallet, locked, key } = await review();
    const other = reserveOfferAccept(key)!;
    await accept();
    expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the offer for Neon Jacket was accepted.");
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
    // The other one keeps its own: when nothing of it went out, the token is free again.
    expect(locked()).toBe(true);
    other.release();
    expect(locked()).toBe(false);
  });

  it.each<[string, Error]>([
    ["is lost", new Error("The message port closed before a response was received.")],
    ["is that it disconnected", Object.assign(new Error("Disconnected"), { code: 4900 })],
  ])("should never offer to send it again when the answer of the wallet that pays %s, whoever signs in meanwhile", async (_what, error) => {
    relay = tooBusy;
    const { wallet, locked, signInAs } = await review();
    await accept();
    wallet.failNext("eth_sendTransaction", error);
    await pay();
    expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the offer for Neon Jacket was accepted.");
    signInAs(BOOK.reseller);
    signInAs(wallet.address);
    expect(screen.getByTestId("shop-accept-unknown")).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    // It may have gone out: the page offers no acceptance of this token again.
    expect(locked()).toBe(true);
  });

  it("should tell an email account that signs in meanwhile nothing of a wallet, nor of how the other one's acceptance ended", async () => {
    relay = tooBusy;
    const { wallet, locked, byEmail, byWallet } = await review();
    const send = losingLater(wallet);
    await accept();
    await pay();
    await send.asked();
    byEmail(BOOK.reseller);
    expect(screen.getByRole("dialog")).toHaveTextContent("Finishing the last request…");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet/i);
    await send.lose();
    await waitFor(() => expect(screen.getByRole("dialog")).not.toHaveTextContent("Finishing the last request…"));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|couldn't tell/i);
    // It is still there for the one that sent it, and no other is offered.
    byWallet(wallet.address);
    expect(screen.getByTestId("shop-accept-unknown")).toBeInTheDocument();
    expect(locked()).toBe(true);
  });

  it("should say where to check when the network rejects it: the item may have moved from another tab", async () => {
    setChain({ reverted: all });
    const { locked } = await review();
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent("Check that Neon Jacket is still in your items before you try again.");
    expect(locked()).toBe(false);
  });

  it("should draw nothing while the same offer's price can't be read, and the review again once it can, asking the wallet nothing", async () => {
    const wallet = fakeWallet();
    const bid = await signedOffer(bidderWallet(), {});
    const token = { ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address })), owner: wallet.address };
    const dialog = (shown: Bid) => <AcceptOfferDialog key="one" token={token} bid={shown} onClose={vi.fn()} wait={noWait} />;
    const { show } = mount(wallet, dialog(bid));
    expect(await screen.findByTestId("shop-accept-price")).toHaveTextContent("8 MANA");
    show(dialog({ ...bid, price: "0" }));
    expect(screen.queryByTestId("shop-accept")).toBeNull();
    show(dialog(bid));
    expect(await screen.findByTestId("shop-accept-price")).toHaveTextContent("8 MANA");
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
  });

  it("should show the transaction of one that is still confirming, and not send it again", async () => {
    setChain({ pending: all });
    const { wallet, locked } = await review();
    await accept();
    const pending = await screen.findByTestId("shop-accept-pending");
    expect(mayHaveLeft()).toHaveLength(1);
    expect(locked()).toBe(true);
    expect(pending).toHaveTextContent("You accepted the offer for Neon Jacket, and Polygon hasn't confirmed it yet.");
    expect(within(pending).getByRole("link", { name: /View transaction/ })).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    expect([posts, wallet.sent.length]).toEqual([1, 0]);
  });

  describe("when its marketplace has no permission yet", () => {
    beforeEach(() => {
      approved = false;
      relay = gives;
    });

    it("should ask for it in a step of its own, with no fee, and accept only once its owner presses again", async () => {
      const { wallet, locked } = await review();
      await accept();
      // Nothing was asked yet: the step says what the permission covers.
      expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent("First, authorize the Decentraland Marketplace on Polygon to transfer your items of this collection when you sell them.");
      expect(screen.getByRole("group")).toHaveTextContent("Only the first time for this collection");
      expect(screen.getByRole("group")).not.toHaveTextContent(/network fee/);
      expect([step(), posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual(["Step 1 of 2 · Authorize", 0, 0, 0, false]);
      await authorize();
      expect(await screen.findByRole("group", { name: "Accept the offer" })).toHaveTextContent("Authorized. Confirm to sell Neon Jacket for 8 MANA.");
      expect(screen.getByRole("group").querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
      expect(screen.getByRole("group")).toHaveTextContent("It stays authorized even if you don't accept this offer.");
      // The permission alone went out, and the token's offers are free until the next press.
      expect([step(), posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual(["Step 2 of 2 · Accept", 1, 1, 0, false]);
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([2, 2, 0, true]);
    });

    it("should keep each step on screen, its button off, while the wallet has its request", async () => {
      const { wallet } = await review();
      const answer = wallet.request.bind(wallet);
      let go = () => {};
      wallet.request = async (request) => {
        if (request.method === "eth_signTypedData_v4" || request.method === "eth_sendTransaction") await new Promise<void>((resolve) => (go = resolve));
        return answer(request);
      };
      await accept();
      await authorize();
      expect(await screen.findByText("Authorize it in your wallet, then wait for Polygon to confirm it.")).toBeInTheDocument();
      // The step reads it out: the dialog's own region, which speaks from its second frame on, would say it a second time.
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
      expect(screen.getByTestId("shop-accept-status")).toBeEmptyDOMElement();
      expect(step()).toBe("Step 1 of 2 · Authorize");
      expect(screen.getByRole("button", { name: /Authorize/ })).toHaveAttribute("aria-disabled", "true");
      expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
      go();
      await acceptNow();
      expect(await screen.findByText("Confirm the sale in your wallet…")).toBeInTheDocument();
      expect(step()).toBe("Step 2 of 2 · Accept");
      go();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    });

    it("should not ask for it twice while the node that answers is behind the one that confirmed it", async () => {
      const reads: boolean[] = [];
      // Its receipt names no block, so nothing tells how far behind a node is.
      setChain({ minedIn: null }, { [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => {
        if (fn !== "isApprovedForAll") return 0n;
        // It shows only at the third read after it went out.
        reads.push(posts > 0);
        return reads.filter(Boolean).length > 2;
      } } });
      const { wallet } = await review();
      await accept();
      await authorize();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([2, 2, 0]);
    });

    describe("and it confirmed at a block that not every node has yet", () => {
      const MINED = 100;
      /** The permission as nodes tell it: given from its block on, whatever `latest` is at a node behind it. */
      let heads: () => number;
      /** Turned off again at this block. */
      let off: number;
      beforeEach(() => {
        [heads, off] = [() => MINED, Infinity];
        setChain({ minedIn: MINED, head: () => heads() }, { [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn, _args, block) => fn === "isApprovedForAll" ? block !== null && block >= MINED && block < off && posts > 0 : 0n } });
      });

      it("should accept, however long the newest block of a node says that it is missing", async () => {
        const { wallet } = await review();
        await accept();
        await authorize();
        await acceptNow();
        expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
        expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([2, 2, 0]);
      });

      it("should stay on the sale's step, asking for no second one, while every node that answers is behind it", async () => {
        const { wallet } = await review();
        await accept();
        await authorize();
        await screen.findByRole("heading", { name: "Accept the offer" });
        heads = () => MINED - 1;
        await acceptNow();
        await screen.findByRole("alert");
        expect(permissionNote()).toBe(STAYS);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(step()).toBe("Step 2 of 2 · Accept");
        heads = () => MINED + 1;
        await acceptNow();
        expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
        expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([2, 2, 0]);
      });

      it("should show what it covers again once it was turned off after that block", async () => {
        const { wallet } = await review();
        await accept();
        await authorize();
        await screen.findByRole("heading", { name: "Accept the offer" });
        [heads, off] = [() => MINED + 5, MINED + 3];
        await acceptNow();
        expect(await screen.findByRole("heading", { name: "Authorize the sale" })).toBeInTheDocument();
        expect([posts, wallet.sent.length]).toEqual([1, 0]);
      });
    });

    it("should say that it expired, and show nothing to authorize, for an offer that runs out while its listings are read", async () => {
      const { wallet, locked } = await review();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now");
      onTestFinished(() => clock.mockRestore());
      listings = () => (clock.mockReturnValue(now + 2 * 86_400_000), []);
      await accept();
      expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("It expired or was withdrawn before you confirmed. No wallet request was sent.");
      expect(screen.queryByRole("button", { name: "Authorize" })).toBeNull();
      expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 0, 0, false]);
    });

    it.each<["authorize" | "action", number, string | null]>([
      ["authorize", 0, null],
      ["action", 1, STAYS],
    ])("should ask the wallet nothing more once the item has another owner while its listings are read: %s", async (at, sent, stays) => {
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const dialog = (owner: string) => <AcceptOfferDialog token={{ ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner })), owner }} bid={bid} onClose={vi.fn()} wait={noWait} />;
      const { show } = mount(wallet, dialog(wallet.address));
      await accept();
      await screen.findByRole("button", { name: "Authorize" });
      if (at === "action") {
        await authorize();
        await screen.findByRole("heading", { name: "Accept the offer" });
      }
      let go: (() => void) | null = null;
      listings = () => new Promise<unknown[]>((resolve) => (go = () => resolve([]))) as never;
      fireEvent.click(screen.getByRole("button", { name: at === "action" ? "Accept offer" : "Authorize" }));
      await waitFor(() => expect(go).not.toBeNull());
      show(dialog(BOOK.reseller));
      go!();
      expect((await screen.findByRole("alert")).textContent).toBe("Neon Jacket isn't in this account anymore.");
      expect(permissionNote()).toBe(stays);
      expect(buttons()).toEqual(["Close", "Close"]);
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([sent, sent, 0]);
    });

    it("should go back to its step, with nothing asked, when it was turned off before the acceptance", async () => {
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      approved = false;
      await acceptNow();
      expect(await screen.findByRole("heading", { name: "Authorize the sale" })).toBeInTheDocument();
      expect([step(), posts, wallet.sent.length, locked()]).toEqual(["Step 1 of 2 · Authorize", 1, 0, false]);
    });

    it("should name the version it authorizes, for an offer signed on an earlier Marketplace", async () => {
      const wallet = fakeWallet();
      const older = deployedOffChainMarketplaces(CHAIN.POLYGON)[1]!.address;
      const bid = { ...(await signedOffer(bidderWallet(), { contract: older })), tradeContractAddress: older };
      const row = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
      mount(wallet, <AcceptOfferDialog token={{ ...toMyAsset(row), owner: wallet.address }} bid={bid} onClose={vi.fn()} wait={noWait} />);
      // The review names the same one.
      expect(await screen.findByRole("link", { name: /^Decentraland Marketplace V2/ })).toHaveAttribute("href", expect.stringContaining(older));
      await accept();
      expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent("First, authorize the Decentraland Marketplace V2 on Polygon to transfer");
    });

    it("should not say that it stays once it was turned off, and start again at its first step", async () => {
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      approved = false;
      listings = () => { throw new Error("down"); };
      await acceptNow();
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("The offer wasn't accepted.");
      expect(alert).not.toHaveTextContent(/authorized/);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 1 of 2 · Authorize");
    });

    it("should go straight to the acceptance when the dialog is opened again once it was given", async () => {
      await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      cleanup();
      const { wallet } = await review();
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([2, 1, 0]);
    });

    it("should come back to the step it was declined in", async () => {
      const { wallet, locked } = await review();
      const cancelled = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
      wallet.failNext("eth_signTypedData_v4", cancelled());
      await accept();
      await authorize();
      expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. The request was cancelled.");
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.sent.length, locked()]).toEqual([0, 0, false]);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 1 of 2 · Authorize");
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      // The sale can still go on: its step says nothing of what stays.
      expect(permissionNote()).toBeNull();
      wallet.failNext("eth_signTypedData_v4", cancelled());
      await acceptNow();
      expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. The request was cancelled.");
      expect(permissionNote()).toBe(STAYS);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 2 of 2 · Accept");
      expect(permissionNote()).toBeNull();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.sent.length]).toEqual([2, 0]);
    });

    it.each<["parcel" | "estate" | "ens" | "wearable", string, string]>([
      ["wearable", "transfer your items of this collection", "your items in this collection"],
      ["parcel", "transfer your parcels", "your parcels"],
      ["estate", "transfer your Estates", "your Estates"],
      ["ens", "transfer your NAMEs", "your NAMEs"],
    ])("should name what it covers for a token of category %s", async (category, covers, stays) => {
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const token = { ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon", owner: wallet.address })), owner: wallet.address, category };
      mount(wallet, <AcceptOfferDialog token={token} bid={bid} onClose={vi.fn()} wait={noWait} />);
      await accept();
      expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent(covers);
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await acceptNow();
      await screen.findByRole("alert");
      expect(permissionNote()).toBe(`The Marketplace can still move ${stays}. You can turn that off in the Shop settings.`);
    });

    it("should close its step when another account signs in", async () => {
      const { signInAs, wallet } = await review();
      await accept();
      await screen.findByRole("heading", { name: "Authorize the sale" });
      signInAs(BOOK.reseller);
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("Open the offer again.");
      expect(screen.queryByRole("button", { name: "Authorize" })).toBeNull();
      expect([posts, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should say nothing of what it authorized to another account that signs in", async () => {
      const { signInAs } = await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      signInAs(BOOK.reseller);
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("Open the offer again.");
      expect(permissionNote()).toBeNull();
    });

    it.each(LOST)("should stop after %s from the relay, with nothing accepted", async (_what, answer) => {
      relay = answer;
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the authorization went out, so the offer wasn't accepted. Wait a few minutes before you try again.");
      expect(mayHaveLeft()).toEqual([]);
      expect(permissionNote()).toBeNull();
      // The relay had it: the wallet's activity shows nothing of it.
      expect(screen.getByRole("dialog", { name: /^Authorization not confirmed/ })).toBeInTheDocument();
      expect(buttons()).toEqual(["Close", "Close"]);
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
      // No acceptance went out: the page may still accept an offer on the token.
      expect(locked()).toBe(false);
    });

    it("should send its owner to the wallet's activity when the wallet sent it itself, on Ethereum", async () => {
      const chainId = CHAIN.ETHEREUM;
      setChain({}, { [latestOffChainMarketplace(chainId).address]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [manaToken(chainId).address]: { abi: ERC20_ABI, answer: () => BigInt(MANA(1000)) } });
      const wallet = fakeWallet({ chainId });
      const bid = await signedOffer(fakeWallet({ key: `0x${"7".repeat(64)}`, chainId }), {}, 8, chainId);
      const token = { ...toMyAsset({ ...nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address }) }), chainId, owner: wallet.address };
      mount(wallet, <AcceptOfferDialog token={token} bid={bid} onClose={vi.fn()} wait={noWait} />);
      wallet.failNext("eth_sendTransaction", new Error("The wallet closed the connection."));
      await accept();
      // There the permission has a fee of its own.
      expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent("on Ethereum to transfer your items of this collection when you sell them. Nothing is sold yet: you only pay the network fee.");
      await authorize();
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the authorization went out, so the offer wasn't accepted. Check your wallet's activity before you try again.");
      expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
      expect(posts).toBe(0);
    });

    it("should say that the authorization isn't confirmed yet, with nothing accepted", async () => {
      setChain({ pending: all });
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      expect(await screen.findByTestId("shop-accept-pending")).toHaveTextContent("Polygon hasn't confirmed the authorization yet, so the offer wasn't accepted. Accept it once it does.");
      expect(mayHaveLeft()).toEqual([]);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
    });

    it.each<[string, () => void, string]>([
      ["the network rejects it", () => { relay = took; setChain({ reverted: all }); }, "The network rejected the authorization."],
      ["the relay says that it would fail", () => void (relay = () => new Response(JSON.stringify({ ok: false, message: "reverted", code: "invalid_transaction", not_sent: true }), { status: 400 })), "It can't be completed right now. Nothing was sent."],
    ])("should say why it wasn't authorized when %s", async (_what, fails, why) => {
      fails();
      const { wallet } = await review();
      await accept();
      await authorize();
      expect(await screen.findByRole("alert")).toHaveTextContent(why);
      expect(wallet.sent).toHaveLength(0);
    });

    it.each(LOST)("should ask again for a permission after %s from the relay, and accept, with no reload", async (_what, answer) => {
      relay = answer;
      await review();
      await accept();
      await authorize();
      await screen.findByTestId("shop-accept-unknown");
      cleanup();
      // The dialog is opened again on the same page: the permission is signed again at the same nonce, and goes through.
      relay = gives;
      const { wallet } = await review();
      await accept();
      await authorize();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([3, 2, 0]);
    });

    it("should send no acceptance of an offer that ran out while the permission was confirming", async () => {
      const real = Date.now.bind(Date);
      const { wallet, locked } = await review((trade) => ({ ...trade, checks: { ...trade.checks, expiration: real() + 60_000 } }));
      // An hour passes once the relay has the permission.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (posts > 0 ? 3_600_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      await accept();
      await authorize();
      expect((await screen.findByTestId("shop-accept-gone")).textContent).toContain("The offer ended before it could be accepted.");
      expect(permissionNote()).toBe(STAYS);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
    });

    it("should not say that anything stays authorized for an offer that ran out while the wallet signed the permission", async () => {
      const real = Date.now.bind(Date);
      const { wallet, locked } = await review((trade) => ({ ...trade, checks: { ...trade.checks, expiration: real() + 60_000 } }));
      // An hour passes in the wallet's prompt, so the relay is never handed what it signed.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (wallet.signed.length > 0 ? 3_600_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      await accept();
      await authorize();
      expect((await screen.findByTestId("shop-accept-gone")).textContent).toContain("The offer expired before it could be accepted.");
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 1, 0, false]);
    });

    it("should say that the wallet was asked nothing for an offer that ran out right before the permission", async () => {
      const real = Date.now.bind(Date);
      let read = false;
      // An hour passes in the read of the permission's nonce, the last read before the wallet would be asked to sign it.
      setChain({}, { [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? ((read = true), 0n) : fn === "isApprovedForAll" ? false : 0n) } });
      const { wallet, locked } = await review((trade) => ({ ...trade, checks: { ...trade.checks, expiration: real() + 60_000 } }));
      vi.spyOn(Date, "now").mockImplementation(() => real() + (read ? 3_600_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      await accept();
      await authorize();
      expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("It expired or was withdrawn before you confirmed. No wallet request was sent.");
      expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 0, 0, false]);
    });

    it.each<[string, number, string, string[]]>([
      ["that the wallet moved to another account before the permission", 0, ANOTHER_ACCOUNT, [BOOK.reseller]],
      ["that the wallet moved to another account once the permission went out", 1, ANOTHER_ACCOUNT, [BOOK.reseller]],
      ["to unlock a wallet that names no account before the permission", 0, UNLOCK, []],
      ["to unlock a wallet that names no account once the permission went out", 1, UNLOCK, []],
    ])("should say %s, and accept nothing", async (_what, after, why, accounts) => {
      const { wallet, locked } = await review();
      answersAsAnother(wallet, () => posts >= after, accounts);
      await accept();
      if (after > 0) {
        await authorize();
        await acceptNow();
      }
      expect((await screen.findByRole("alert")).textContent).toBe(`The offer wasn't accepted. ${why}`);
      expect(permissionNote()).toBe(after > 0 ? STAYS : null);
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
      expect([posts, wallet.sent.length, locked()]).toEqual([after, 0, false]);
    });

    it.each<[string, string, number, string]>([
      ["that nothing was sent when the wallet can't be read before the permission", "eth_accounts", 0, "We couldn't check this offer, so nothing was sent. Try again in a moment."],
      ["that nothing was sent when the wallet fails as it is asked for the permission", "eth_signTypedData_v4", 0, "We couldn't check this offer, so nothing was sent. Try again in a moment."],
      ["no such thing when it can't be read once the permission went out", "eth_accounts", 1, "We couldn't check this offer. Try again in a moment."],
    ])("should say %s", async (_what, method, after, says) => {
      const { wallet, locked } = await review();
      const answer = wallet.request.bind(wallet);
      wallet.request = (request) => (posts >= after && request.method === method ? Promise.reject(new Error("The wallet didn't answer.")) : answer(request));
      await accept();
      if (after > 0 || method === "eth_signTypedData_v4") await authorize();
      if (after > 0) await acceptNow();
      expect((await screen.findByRole("alert")).textContent).toBe(`The offer wasn't accepted. ${says}`);
      expect(permissionNote()).toBe(after > 0 ? STAYS : null);
      expect([posts, wallet.sent.length, locked()]).toEqual([after, 0, false]);
    });

    it("should offer no other try once the acceptance may have gone out after the permission", async () => {
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      relay = () => Promise.reject(new TypeError("Failed to fetch"));
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-unknown")).not.toHaveTextContent("We couldn't check this offer");
      expect(permissionNote()).toBe(STAYS);
      expect(buttons()).toEqual(["Close", "Close"]);
      expect([posts, wallet.sent.length, locked()]).toEqual([2, 0, true]);
    });

    it("should let its owner pay for the permission alone, and then accept with no fee", async () => {
      relay = tooBusy;
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      const pays = await screen.findByTestId("shop-accept-pays");
      expect(pays).toHaveTextContent("This only authorizes the Marketplace. You accept the offer in the next step.");
      expect([wallet.sent.length, locked()]).toEqual([0, false]);
      relay = took;
      await pay();
      await screen.findByRole("heading", { name: "Accept the offer" });
      approved = true;
      expect(decodeFunctionData({ abi: ERC721_ABI, data: wallet.sent[0]!.data as Hex }).functionName).toBe("setApprovalForAll");
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([2, 1]);
    });
  });

  describe("when the relay doesn't cover it", () => {
    const refuses = (code: string, status: number, not_sent = true) => () => new Response(JSON.stringify({ ok: false, message: "no", code, error: code, not_sent }), { status });

    it("should say why, and ask the wallet to pay only once its owner chooses to", async () => {
      relay = tooBusy;
      const { wallet, locked } = await review();
      await accept();
      const pays = await screen.findByTestId("shop-accept-pays");
      expect(pays).toHaveTextContent("Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.");
      expect(within(pays).getByTestId("shop-accept-pays-fee")).toHaveTextContent("POL for the network fee");
      expect(buttons()).toEqual(["Close", "Try again later", "Pay the fee yourself"]);
      expect([wallet.sent.length, locked()]).toEqual([0, false]);
      await pay();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data as Hex }).functionName).toBe("accept");
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 1, true]);
    });

    it("should accept again over a try that may still go through only once its owner is warned, and signs nothing before", async () => {
      relay = tooBusy;
      // One offer, whose signature stays the same as it is read again.
      let kept: Trade | undefined;
      const same = (trade: Trade) => (kept ??= trade);
      const { wallet, key } = await review(same);
      await accept();
      wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(await screen.findByTestId("shop-accept-pays"));
      await screen.findByTestId("shop-accept-unknown");
      // The page is opened again.
      cleanup();
      resetCancelledOffersForTests();
      const signed = wallet.signed.length;
      await review(same, wallet);
      await accept();
      const warned = await screen.findByTestId("shop-accept-warned");
      expect(within(warned).getByRole("alert")).toHaveTextContent("It may still go through, so check My items before you try again.");
      expect([wallet.signed.length, wallet.sent.length, posts, isOfferAcceptLocked(key)]).toEqual([signed, 0, 1, false]);
      relay = took;
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([2, 0]);
    });

    it("should read the offer, the token and the buyer again before the wallet pays", async () => {
      relay = tooBusy;
      const { wallet } = await review();
      await accept();
      await screen.findByTestId("shop-accept-pays");
      buyer = { holds: 7, allows: 8 };
      await pay();
      expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("The buyer doesn't have enough MANA for this offer right now.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("should say that there is no POL for the fee, and offer another try", async () => {
      relay = tooBusy;
      const { wallet, locked } = await review();
      await accept();
      await screen.findByTestId("shop-accept-pays");
      wallet.failNext("eth_sendTransaction", Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }));
      await pay();
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The offer wasn't accepted. You don't have enough POL for the network fee."));
      expect([wallet.sent.length, locked()]).toEqual([0, false]);
    });

    it("should send nothing when the wallet refuses to change network, and again when another account signs in", async () => {
      relay = tooBusy;
      const { wallet, signInAs } = await review({}, fakeWallet({ chainId: CHAIN.ETHEREUM }));
      await accept();
      await screen.findByTestId("shop-accept-pays");
      wallet.failNext("wallet_switchEthereumChain", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await pay();
      expect(await screen.findByTestId("shop-accept-pays-network")).toHaveTextContent("Your wallet didn't switch to Polygon, so nothing was sent.");
      expect(screen.queryByText(/Network fees on Polygon are very high/)).toBeNull();
      const answer = wallet.request.bind(wallet);
      let go = () => {};
      wallet.request = async (request) => {
        if (request.method === "wallet_switchEthereumChain") await new Promise<void>((resolve) => (go = resolve));
        return answer(request);
      };
      await pay();
      await screen.findByRole("button", { name: "Switching to Polygon…" });
      signInAs(BOOK.reseller);
      await act(async () => go());
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("Open the offer again.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("should offer only another try after a throttle, with the time it gives", async () => {
      relay = refuses("rate_limited", 429);
      const { wallet } = await review();
      await accept();
      expect(await screen.findByRole("alert")).toHaveTextContent("The offer wasn't accepted. Too many fee-free requests. Try again");
      expect(screen.queryByTestId("shop-accept-pays")).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it("should not offer to pay for one that the relay says would fail", async () => {
      relay = refuses("invalid_transaction", 400);
      const { wallet } = await review();
      await accept();
      expect(await screen.findByRole("alert")).toHaveTextContent("The offer can't go through now: it may have been cancelled, or its MANA spent.");
      expect(screen.queryByTestId("shop-accept-pays")).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it.each(LOST)("should never offer to pay after %s, as it may have gone out", async (_what, answer) => {
      relay = answer;
      const { wallet, locked } = await review();
      await accept();
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("Wait a few minutes and check whether it's still in My items before you try again.");
      expect(buttons()).toEqual(["Close", "Close"]);
      expect([wallet.sent.length, locked()]).toEqual([0, true]);
    });

    it("should ask for no signature for an offer under what the relay covers", async () => {
      const { wallet } = await review({}, fakeWallet(), 0.5);
      fireEvent.change(await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: "0.5" } });
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      expect(await screen.findByTestId("shop-accept-pays")).toHaveTextContent("This is priced too low for us to cover the network fee. You can send it from your wallet and pay the fee.");
      expect(buttons()).toEqual(["Close", "Cancel", "Pay the fee yourself"]);
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([0, 0, 0]);
      await pay();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([0, 1]);
    });

    it.each([["covers it", false], ["doesn't cover it", true]])("should hand the token to the Bid contract for an older offer when the relay %s", async (_what, paid) => {
      relay = paid ? tooBusy : took;
      const row = { ...LEGACY_BID_ROW, tokenId: "105312", expiresAt: Date.now() + 86_400_000 };
      setChain({}, legacyBidStub(row));
      const { wallet } = await review({}, fakeWallet(), 8, { row: { expiresAt: row.expiresAt } });
      fireEvent.change(await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: formatMana(bidPrice(LEGACY_BID_ROW)!, { group: true }) } });
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      if (paid) await pay();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([1, 1, paid ? 1 : 0]);
      expect((wallet.signed[0] as { domain?: unknown } | undefined) && JSON.stringify(wallet.signed[0]).toLowerCase()).toContain(BOOK.collection.toLowerCase());
    });
  });

  it("should say that nothing was sent when the wallet can't be read, with its marketplace's permission already in place", async () => {
    const { wallet, locked } = await review();
    const answer = wallet.request.bind(wallet);
    let pressed = false;
    wallet.request = (request) => (pressed && request.method === "eth_accounts" ? Promise.reject(new Error("The wallet didn't answer.")) : answer(request));
    await screen.findByTestId("shop-accept-confirm");
    pressed = true;
    await accept();
    expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. We couldn't check this offer, so nothing was sent. Try again in a moment.");
    expect([posts, wallet.sent.length, locked()]).toEqual([0, 0, false]);
  });

  describe("the permission its marketplace asks for", () => {
    const ASKS = "Your wallet will first ask you to authorize the Marketplace to transfer all your items in this collection. It stays authorized until you turn that off in Settings.";
    const MAY = "If the Marketplace isn't authorized yet, your wallet will ask you to authorize it to transfer all your items in this collection. It stays authorized until you turn that off in Settings.";
    /** The notice on screen now, under the offer's link to the marketplace it is about. */
    const notice = () => {
      const said = screen.getByTestId("shop-accept-approval");
      // It isn't read aloud as it appears.
      expect(said).toHaveAttribute("role", "note");
      expect(screen.getByRole("link", { name: "Decentraland Marketplace (opens in a new tab)" }).getAttribute("href")?.toLowerCase()).toContain(MARKET.toLowerCase());
      return said;
    };
    const typeTheAmount = async () => userEvent.type(await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" }), "8");
    const acceptIt = () => userEvent.click(screen.getByRole("button", { name: "Accept offer" }));

    it("should say that the wallet will ask for it when it is missing, and ask for it before the acceptance", async () => {
      approved = false;
      const { wallet } = await review();
      await typeTheAmount();
      await waitFor(() => expect(notice()).toHaveTextContent(ASKS));
      relay = gives;
      await acceptIt();
      await authorize();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      // The permission went through the relay, and then the acceptance.
      expect([posts, wallet.sent.length]).toEqual([2, 0]);
    });

    it("should say nothing of it while the marketplace holds it, and then only the acceptance is sent", async () => {
      const { wallet } = await review();
      await typeTheAmount();
      await waitFor(() => expect(screen.queryByTestId("shop-accept-approval")).toBeNull());
      await acceptIt();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);

    });

    it("should ask for nothing when it is gone after a review that said nothing of it, and say it before asking", async () => {
      const { wallet } = await review();
      await typeTheAmount();
      await waitFor(() => expect(screen.queryByTestId("shop-accept-approval")).toBeNull());
      approved = false;
      await acceptIt();
      expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent("It covers every item of this collection in your account");
      expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
      relay = gives;
      await authorize();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.sent.length]).toEqual([2, 0]);
    });

    it("should say that the wallet may ask for it while it can't be read", async () => {
      approved = "unread";
      await review();
      await typeTheAmount();
      expect(notice()).toHaveTextContent(MAY);
    });

    it("should say that the wallet may ask for it when it is read again after a failed attempt and can't be", async () => {
      const { wallet } = await review();
      await typeTheAmount();
      await waitFor(() => expect(screen.queryByTestId("shop-accept-approval")).toBeNull());
      // The wallet declines the acceptance, and the node stops answering the permission's read from then on.
      const ask = wallet.request.bind(wallet);
      wallet.request = async (request) => {
        if (request.method !== "eth_signTypedData_v4") return ask(request);
        approved = "unread";
        throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      };
      await acceptIt();
      expect(await screen.findByRole("alert")).toHaveTextContent("The request was cancelled.");
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(notice()).toHaveTextContent(MAY));
    });

    it("should read it again for the next token of the collection once a sale gave it", async () => {
      approved = false;
      relay = gives;
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      // The page's cache keeps what it read for a while, as the app's does.
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
      const open = (tokenId: string) => {
        const row = nftRow({ tokenId, itemId: "7", name: "Neon Jacket", owner: wallet.address });
        return mount(wallet, <AcceptOfferDialog token={{ ...toMyAsset(row), owner: wallet.address }} bid={{ ...bid, tokenId }} onClose={vi.fn()} wait={noWait} />, "web3", client);
      };
      open("105312");
      await typeTheAmount();
      await waitFor(() => expect(notice()).toHaveTextContent(ASKS));
      await acceptIt();
      await authorize();
      await acceptNow();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect(posts).toBe(2);
      cleanup();
      open("105313");
      await screen.findByTestId("shop-accept-summary");
      await waitFor(() => expect(screen.queryByTestId("shop-accept-approval")).toBeNull());
    });

    it("should say nothing more of it when the dialog is opened again after the Authorize step, with the offer not accepted", async () => {
      approved = false;
      relay = gives;
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
      const token = { ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address })), owner: wallet.address };
      const open = () => mount(wallet, <AcceptOfferDialog token={token} bid={bid} onClose={vi.fn()} wait={noWait} />, "web3", client);
      open();
      await typeTheAmount();
      await waitFor(() => expect(notice()).toHaveTextContent(ASKS));
      await acceptIt();
      await authorize();
      await screen.findByRole("heading", { name: "Accept the offer" });
      cleanup();
      open();
      await screen.findByTestId("shop-accept-summary");
      expect(screen.queryByTestId("shop-accept-approval")).toBeNull();
    });

    it("should not be said of a legacy offer, whose token goes to the Bid contract", async () => {
      const wallet = fakeWallet();
      const bid = { ...LEGACY_BID_ROW, seller: wallet.address, expiresAt: Date.now() + 86_400_000 };
      const row = nftRow({ tokenId: bid.tokenId!, itemId: "7", name: "Neon Jacket", owner: wallet.address });
      mount(wallet, <AcceptOfferDialog token={{ ...toMyAsset(row), owner: wallet.address }} bid={bid} onClose={vi.fn()} wait={noWait} />);
      expect(await screen.findByTestId("shop-accept-contract")).toHaveTextContent(LEGACY_BID[CHAIN.POLYGON]!.name);
      expect(screen.queryByTestId("shop-accept-approval")).toBeNull();
    });
  });

  it.each<[string, Parameters<typeof signedOffer>[1], string]>([
    ["is gone", null, "It expired or was withdrawn before you confirmed. No wallet request was sent."],
    ["names the accounts that may take it", (trade) => ({ ...trade, checks: { ...trade.checks, allowedRoot: `0x${"12".repeat(32)}` } }), "It has conditions the Shop can't meet. No wallet request was sent."],
    ["is another one", { id: "t-2" }, "This offer isn't the one you confirmed, so nothing was sent."],
    ["is on another chain", { chainId: CHAIN.ETHEREUM, contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address }, "This offer isn't the one you confirmed, so nothing was sent."],
  ])("should send nothing, and offer only to close, when the offer %s", async (_what, over, says) => {
    const { wallet } = await review(over);
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(buttons()).toEqual(["Close", "Close"]);
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  describe("and its token is on sale", () => {
    const LISTED = "Neon Jacket is on sale. Remove the listing to accept this offer.";
    const at = { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON };
    const signed = (seller: string) => listingRow(at, seller, { marketplaceAddress: MARKET });
    const older = (seller: string) => listingRow(at, seller, { marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address, tradeId: null });
    const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

    it.each<[string, string | null]>([
      ["a signed one", "own-1"],
      ["one on the marketplace's contract", null],
      ["one on the marketplace's contract, whose trade the server gives as empty", ""],
    ])("should offer to remove its listing instead of accepting: %s", async (_, tradeId) => {
      const { wallet } = await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId } });
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(buttons()).toEqual(["Close", "Cancel", "Remove listing"]);
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Remove listing" }));
      expect(screen.getByTestId("where")).toHaveTextContent(`/shop/token/${BOOK.collection}/105312/cancel`);
      expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
    });

    /** The id that `nftRow` gives a token's order. */
    const orderId = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", onSale: { price: MANA(9) } }).order!.id;

    it.each<[string, string, string]>([
      ["an order taken down on chain, whose trade the server gives as empty", "", orderId],
      ["a signed listing taken down", "own-1", "own-1"],
    ])("should review the offer once this page saw it come down, though its page still has it on sale: %s", async (_, tradeId, id) => {
      const client = newClient();
      markListingCancelled(client, id);
      const { wallet } = await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId }, client });
      expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-accept-blocked")).toBeNull();
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    it("should still refuse it when another order is open, or its listings can't be read, after one came down", async () => {
      const client = newClient();
      markListingCancelled(client, orderId);
      const { wallet, locked } = await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId: "" }, client });
      await screen.findByTestId("shop-accept-confirm");
      listings = () => { throw new Error("down"); };
      await accept();
      expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. We couldn't check this offer, so nothing was sent. Try again in a moment.");
      listings = () => [older(wallet.address)];
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByTestId("shop-accept-confirm");
      await accept();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect([posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, 0, false]);
    });

    it.each<[string, (seller: string) => unknown, boolean, Partial<Bid> | undefined]>([
      ["a signed one", signed, true, undefined],
      ["a signed one, before the permission it needs", signed, false, undefined],
      ["one on the marketplace's contract", older, true, undefined],
      ["a signed one, for an offer on the Bid contract", signed, true, { expiresAt: Date.now() + 86_400_000 }],
    ])("should ask the wallet nothing for a listing made since the dialog opened: %s", async (_, listing, held, row) => {
      approved = held;
      if (row) setChain({}, legacyBidStub({ ...LEGACY_BID_ROW, tokenId: "105312", ...row }));
      const { wallet, locked } = await review({}, fakeWallet(), 8, { row });
      await screen.findByTestId("shop-accept-confirm");
      listings = () => [listing(wallet.address)];
      if (row) {
        const price = formatMana(bidPrice(LEGACY_BID_ROW)!, { group: true });
        fireEvent.change(screen.getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: price } });
        fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      } else await accept();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(screen.getByRole("button", { name: "Remove listing" })).toBeInTheDocument();
      expect([posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, 0, false]);
    });

    it("should accept nothing once it was listed while the permission was given", async () => {
      approved = false;
      const { wallet, locked } = await review();
      listings = () => (posts > 0 ? [signed(wallet.address)] : []);
      await accept();
      await authorize();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
      expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent(STAYS);
      expect(screen.getByRole("link", { name: /^Shop settings/ })).toHaveAttribute("href", "/shop/settings");
    });

    it("should accept nothing once it was listed between its two steps, and go on with one press once that comes down", async () => {
      approved = false;
      const { wallet, locked } = await review();
      await accept();
      await authorize();
      await screen.findByText(/^Authorized\. Confirm to sell/);
      approved = true;
      listings = () => [signed(wallet.address)];
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
      listings = () => [];
      const looking = setInterval(() => fireEvent.focus(window), 20);
      await screen.findByTestId("shop-accept-confirm").finally(() => clearInterval(looking));
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.sent.length]).toEqual([2, 0]);
    });

    it("should still say that it stays authorized when it is declined from the review, once that listing came down", async () => {
      approved = false;
      const { wallet } = await review();
      await accept();
      await authorize();
      await screen.findByText(/^Authorized\. Confirm to sell/);
      approved = true;
      listings = () => [signed(wallet.address)];
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      await screen.findByTestId("shop-accept-blocked");
      listings = () => [];
      const looking = setInterval(() => fireEvent.focus(window), 20);
      await screen.findByTestId("shop-accept-confirm").finally(() => clearInterval(looking));
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await accept();
      expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. The request was cancelled.");
      expect(permissionNote()).toBe(STAYS);
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    it("should authorize nothing once it was listed since the step was shown", async () => {
      approved = false;
      const { wallet, locked } = await review();
      await accept();
      await screen.findByRole("button", { name: "Authorize" });
      listings = () => [signed(wallet.address)];
      await authorize();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(permissionNote()).toBeNull();
      expect([posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, 0, false]);
    });

    it("should not say that nothing was sent when its listings can't be read once the permission was given", async () => {
      approved = false;
      const { wallet, locked } = await review();
      listings = () => { if (posts > 0) throw new Error("down"); return []; };
      await accept();
      await authorize();
      expect((await screen.findByRole("alert")).textContent).toBe("The offer wasn't accepted. We couldn't check this offer. Try again in a moment.");
      expect(permissionNote()).toBe(STAYS);
      expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
      // Another try is the sale's step: what was authorized isn't asked for again.
      [listings, approved] = [() => [], true];
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 2 of 2 · Accept");
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.signed.length, wallet.sent.length]).toEqual([2, 2, 0]);
    });

    it("should open the review again once its page has the listing it found, and then no longer does", async () => {
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const dialog = (onSale: { price: string; tradeId?: string } | null) => (
        <AcceptOfferDialog token={{ ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale })), owner: wallet.address }} bid={bid} onClose={vi.fn()} wait={noWait} />
      );
      const { show } = mount(wallet, dialog(null));
      await screen.findByTestId("shop-accept-confirm");
      listings = () => [signed(wallet.address)];
      await accept();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      show(dialog({ price: MANA(9), tradeId: "own-1" }));
      expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      listings = () => [];
      show(dialog(null));
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    describe("and the listing it found comes down somewhere else", () => {
      const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));
      const quarter = async () => {
        await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
        await settle();
      };
      let reads = 0;
      /** The offer once accepting it found a listing, and a clock that only moves when told. */
      const waiting = async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        onTestFinished(() => void vi.useRealTimers());
        const opened = await review();
        reads = 0;
        listings = () => (reads++, [signed(opened.wallet.address)]);
        await accept();
        expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
        // It starts to look for the listing a moment after it says so.
        await settle();
        expect(reads).toBe(1);
        reads = 0;
        return opened;
      };

      it.each<[string, () => Promise<void>]>([
        ["after a while", quarter],
        ["when the window is looked at again", () => { fireEvent.focus(window); return settle(); }],
      ])("should go back to the review %s, and accept nothing by itself", async (_, look) => {
        const { wallet, locked } = await waiting();
        await look();
        expect([reads, screen.getByTestId("shop-accept-blocked").textContent]).toEqual([1, expect.stringContaining(LISTED)]);
        listings = () => { reads++; throw new Error("down"); };
        await look();
        expect([reads, screen.getByTestId("shop-accept-blocked").textContent]).toEqual([2, expect.stringContaining(LISTED)]);
        listings = () => (reads++, []);
        await look();
        expect(screen.queryByTestId("shop-accept-blocked")).toBeNull();
        expect(screen.getByTestId("shop-accept-confirm")).toBeInTheDocument();
        await look();
        expect([reads, posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([3, 0, 0, 0, false]);
        await accept();
        expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      });

      it("should read again after a read that never ended, whose late answer changes nothing", async () => {
        await waiting();
        const real = globalThis.setTimeout;
        const short = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => real(run, ms === READ_TIMEOUT_MS ? 5 : ms, ...rest)) as typeof setTimeout);
        onTestFinished(() => short.mockRestore());
        let late: (rows: unknown[]) => void = () => {};
        listings = () => (reads++, new Promise<unknown[]>((resolve) => (late = resolve)) as never);
        await quarter();
        late([]);
        await settle();
        expect([reads, screen.getByTestId("shop-accept-blocked").textContent]).toEqual([1, expect.stringContaining(LISTED)]);
        listings = () => (reads++, []);
        fireEvent.focus(window);
        await settle();
        expect(reads).toBe(2);
        expect(screen.getByTestId("shop-accept-confirm")).toBeInTheDocument();
      });

      it("should read nothing while nobody sees the page, nor once it is closed", async () => {
        await waiting();
        const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
        onTestFinished(() => hidden.mockRestore());
        await quarter();
        expect(reads).toBe(0);
        hidden.mockReturnValue(false);
        cleanup();
        await quarter();
        fireEvent.focus(window);
        await settle();
        expect(reads).toBe(0);
      });

      it("should read its token again when its page still has it on sale and its listings no longer do", async () => {
        const client = newClient();
        const again = vi.spyOn(client, "invalidateQueries");
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        onTestFinished(() => void vi.useRealTimers());
        await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId: "own-1" }, client });
        await screen.findByTestId("shop-accept-blocked");
        again.mockClear();
        await quarter();
        expect(again).toHaveBeenCalledWith({ queryKey: ["token", BOOK.collection, "105312"] });
        expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      });
    });

    it("should stop at once when its page reads it as on sale while the permission is given, and say so", async () => {
      approved = false;
      let answer: () => void = () => {};
      relay = () => new Promise<Response>((resolve) => (answer = () => resolve(took())));
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const dialog = (onSale: { price: string; tradeId?: string } | null) => (
        <AcceptOfferDialog token={{ ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale })), owner: wallet.address }} bid={bid} onClose={vi.fn()} wait={noWait} />
      );
      const { show } = mount(wallet, dialog(null));
      await accept();
      await authorize();
      await waitFor(() => expect(posts).toBe(1));
      show(dialog({ price: MANA(9), tradeId: "own-1" }));
      answer();
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    it.each<[string, () => unknown[] | Promise<never>, WaitOptions]>([
      ["fails", () => { throw new Error("down"); }, noWait],
      ["never ends", () => new Promise<never>(() => {}), { ...noWait, readTimeoutMs: 5 }],
    ])("should ask the wallet nothing when reading its listings %s", async (_, read, wait) => {
      listings = read as () => unknown[];
      const { wallet, locked } = await review({}, fakeWallet(), 8, { wait });
      await accept();
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
      expect([posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, 0, false]);
      listings = () => [];
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    });

    it.each<[string, string | null, string]>([
      ["a signed one", "own-1", "own-1"],
      ["one on the marketplace's contract", null, "order-105312"],
    ])("should accept once its listing was removed on this page, which the index may still have: %s", async (_, tradeId, removed) => {
      const client = newClient();
      markListingCancelled(client, removed);
      const { wallet } = await review({}, fakeWallet(), 8, { onSale: { price: MANA(9), tradeId }, client });
      listings = () => [tradeId ? signed(wallet.address) : { ...older(wallet.address), id: removed }];
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    it("should be accepted without a reload once its listing is gone from elsewhere, however its page has it", async () => {
      const wallet = fakeWallet();
      const bid = await signedOffer(bidderWallet());
      const token = (onSale: { price: string; tradeId: string } | null) => ({ ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale })), owner: wallet.address });
      const client = newClient();
      client.setQueryData(["token", BOOK.collection, "105312"], token({ price: MANA(9), tradeId: "own-1" }));
      let read: () => void = () => {};
      function Page() {
        const { data } = useQuery({ queryKey: ["token", BOOK.collection, "105312"], queryFn: () => new Promise<ReturnType<typeof token>>((resolve) => (read = () => resolve(token(null)))), staleTime: Infinity });
        return <AcceptOfferDialog token={data!} bid={bid} onClose={vi.fn()} wait={noWait} />;
      }
      mount(wallet, <Page />, "web3", client);
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      read();
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });
  });

  it("should accept from a wallet on another network without asking it to move", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    await review({}, wallet);
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect([posts, wallet.sent.length, await wallet.request({ method: "eth_chainId" })]).toEqual([1, 0, "0x1"]);
  });

  it("should ask for the account that opened it", async () => {
    const { signInAs } = await review();
    await screen.findByTestId("shop-accept-confirm");
    signInAs(BOOK.reseller);
    expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent("Open the offer again.");
    expect(buttons()).toEqual(["Close", "Close"]);
  });
});

describe("CancelOfferDialog", () => {
  const asset = { name: "Neon Jacket", category: "wearable", image: "", rarity: "epic", issuedId: "12" };
  async function review({ over = {}, managed = false, walletKind = managed ? "managed" : "web3", web3Usable, row, wait = noWait, wallet = fakeWallet() }: { wallet?: ReturnType<typeof fakeWallet>; over?: Partial<Trade> | null; managed?: boolean; walletKind?: "web3" | "managed"; web3Usable?: boolean; row?: (wallet: ReturnType<typeof fakeWallet>) => Bid; wait?: WaitOptions } = {}) {
    const bid = row ? row(wallet) : await signedOffer(wallet, over);
    const onClose = vi.fn();
    const page = mount(wallet, <CancelOfferDialog bid={bid} asset={asset} managed={managed} onClose={onClose} wait={wait} />, walletKind, undefined, web3Usable);
    const byEmail = (signer: string) => page.byEmail(signer, <CancelOfferDialog bid={bid} asset={asset} managed onClose={onClose} wait={wait} />);
    // Whether the page holds this offer's Cancel back: a cancellation is on its way, or went out, or may have.
    const locked = () => isOfferCancelLocked(offerKey(bid));
    return { wallet, onClose, locked, key: offerKey(bid), byEmail, byWallet: page.byWallet };
  }
  const cancel = async () => fireEvent.click(await screen.findByRole("button", { name: "Cancel offer" }));
  // The whole alert: neither says that the offer wasn't cancelled, since an earlier cancellation may have closed it.
  const GONE = "This offer isn't open any more. There's nothing left to cancel.";
  const UNCONFIRMED = "We couldn't check this offer. We couldn't confirm that this is the offer you signed. Refresh to check it again.";

  it("should cancel a signed offer on Polygon with no fee, once it was asked for", async () => {
    const { wallet, onClose } = await review();
    expect(await screen.findByTestId("shop-cancel-offer-fee")).toHaveTextContent("Network feeNo fee");
    expect(screen.getByTestId("shop-cancel-offer-confirm")).not.toHaveTextContent(/expire/);
    await cancel();
    const done = await screen.findByTestId("shop-cancel-offer-done");
    expect(screen.getByRole("dialog", { name: /^Offer cancelled/ })).toBe(done.closest("dialog"));
    expect(done).toHaveTextContent("Your offer is no longer active. Your MANA stays in your account.");
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    expect([posts, wallet.sent.length, onClose.mock.calls.length]).toEqual([1, 0, 1]);
  });

  it.each<[string, () => Response]>([
    ["its limits are reached", refused],
    ["it is busy", () => new Response(JSON.stringify({ ok: false, message: "busy", code: "high_congestion", not_sent: true }), { status: 503 })],
    ...notTheCall,
  ])("should ask before the wallet pays, once the relay says that it sent nothing because %s", async (_why, answer) => {
    relay = answer;
    const { wallet, locked } = await review();
    await cancel();
    expect(locked()).toBe(true);
    const pays = await screen.findByTestId("shop-cancel-offer-pays");
    expect(pays).toHaveTextContent("You can avoid the network fee by letting your offer expire on");
    expect(within(pays).getByTestId("shop-cancel-offer-pays-fee")).toHaveTextContent("POL for the network fee");
    // Nothing went out: the offer is free until paying for it is confirmed.
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
    await payTheFee(pays);
    await waitFor(() => expect(locked()).toBe(true));
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(locked()).toBe(true);
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data as Hex }).functionName).toBe("cancelSignature");
  });

  describe("when a try to cancel an older offer may still go through", () => {
    const LAST = "We couldn't confirm your last try to cancel this offer. If the offer is still open, you can try again. If the last try also goes through, it could cancel a newer offer you made on this item too.";
    const ANOTHER = "We couldn't confirm an earlier try to cancel another offer you made on this item. It may still go through and cancel this one too. If this offer is still open, you can try again.";
    const lost = () => Promise.reject(new TypeError("Failed to fetch"));
    /** The page loaded again, over `wallet`'s older offer held under `id`: the row's own id is the same for each. */
    const older = async (wallet: ReturnType<typeof fakeWallet>, id = LEGACY_BID_ROW.blockchainId!) => {
      cleanup();
      resetCancelledOffersForTests();
      const row = { ...LEGACY_BID_ROW, bidder: wallet.address, blockchainId: id };
      setChain({}, legacyBidStub(row));
      const page = await review({ row: () => row, wallet });
      await cancel();
      return page;
    };
    const again = async (text: string) => {
      const warned = await screen.findByTestId("shop-cancel-offer-warned");
      expect(within(warned).getByRole("alert").textContent).toBe(text);
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
    };

    it("should cancel it again after the wallet's answer was lost, and let its owner pay for it once more", async () => {
      const wallet = fakeWallet();
      relay = refused;
      await older(wallet);
      wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(await screen.findByTestId("shop-cancel-offer-pays"));
      await screen.findByTestId("shop-cancel-offer-unknown");
      await older(wallet);
      expect(await screen.findByTestId("shop-cancel-offer-warned")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
      await again(LAST);
      await payTheFee(await screen.findByTestId("shop-cancel-offer-pays"));
      expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([2, 1]);
    });

    it("should cancel the offer that took its place through the relay alone, at the nonce of the one it lost", async () => {
      const wallet = fakeWallet();
      relay = lost;
      await older(wallet);
      await screen.findByTestId("shop-cancel-offer-unknown");
      relay = refused;
      await older(wallet, `0x${"34".repeat(32)}`);
      await again(ANOTHER);
      await waitFor(() => expect(posts).toBe(2));
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent(/wasn't cancelled|couldn't tell|couldn't confirm/));
      expect(screen.queryByRole("button", { name: /fee/ })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
      const nonces = wallet.signed.map((data) => (data as { message: { nonce: unknown } }).message.nonce);
      expect(nonces[1]).toEqual(nonces[0]);
    });
  });

  it("should tell an email account that signs in meanwhile nothing of a wallet, nor of how the other one's cancellation ended", async () => {
    relay = refused;
    const { wallet, locked, byEmail, byWallet } = await review();
    const send = losingLater(wallet);
    await cancel();
    await payTheFee(await screen.findByTestId("shop-cancel-offer-pays"));
    await send.asked();
    byEmail(BOOK.reseller);
    expect(screen.getByRole("dialog")).toHaveTextContent("Finishing the last request…");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet/i);
    await send.lose();
    await waitFor(() => expect(screen.getByRole("dialog")).not.toHaveTextContent("Finishing the last request…"));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|couldn't tell/i);
    byWallet(wallet.address);
    expect(screen.getByTestId("shop-cancel-offer-unknown")).toBeInTheDocument();
    expect(locked()).toBe(true);
  });

  it("should cancel it again over a try that may still go through only once its owner is warned", async () => {
    relay = refused;
    const wallet = fakeWallet();
    const bid = await signedOffer(wallet);
    const { wallet: same } = await review({ row: () => bid, wallet });
    await cancel();
    same.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await payTheFee(await screen.findByTestId("shop-cancel-offer-pays"));
    await screen.findByTestId("shop-cancel-offer-unknown");
    cleanup();
    resetCancelledOffersForTests();
    await review({ row: () => bid, wallet });
    await cancel();
    const warned = await screen.findByTestId("shop-cancel-offer-warned");
    expect([posts, wallet.sent.length]).toEqual([1, 0]);
    relay = took;
    fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect([posts, wallet.sent.length]).toEqual([2, 0]);
  });

  it("should let the fee be paid again, with the offer free, once the wallet never says which network it is on", async () => {
    relay = refused;
    const { wallet, locked } = await review({ wait: { ...noWait, readTimeoutMs: 5 } });
    await cancel();
    const pays = await screen.findByTestId("shop-cancel-offer-pays");
    const answer = wallet.request.bind(wallet);
    wallet.request = (request) => (request.method === "eth_chainId" ? new Promise<never>(() => {}) : answer(request));
    await payTheFee(pays);
    expect(await within(pays).findByTestId("shop-cancel-offer-pays-network")).toHaveTextContent("We couldn't switch your wallet to Polygon, so nothing was sent.");
    expect(within(pays).getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled();
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  it("should not say that it failed when an earlier request has finished or another is open", async () => {
    const { wallet } = await review();
    wallet.failNext("eth_signTypedData_v4", new AttemptBusyError());
    await cancel();
    expect((await screen.findByRole("alert")).textContent!.trim()).toBe("Another request for this is still open, here or in another tab. Nothing new was sent.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    wallet.failNext("eth_signTypedData_v4", new AttemptEndedError());
    await cancel();
    expect(await screen.findByTestId("shop-cancel-offer-unknown")).toHaveTextContent("We couldn't tell whether your offer for Neon Jacket was cancelled.");
  });

  it("should send nothing while another cancellation of the offer is on its way from the page", async () => {
    const { wallet, locked, key } = await review();
    const other = reserveOfferCancel(key)!;
    await cancel();
    expect(await screen.findByTestId("shop-cancel-offer-unknown")).toHaveTextContent("We couldn't tell whether your offer for Neon Jacket was cancelled.");
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
    expect(locked()).toBe(true);
    other.release();
    expect(locked()).toBe(false);
  });

  it("should never ask an email account to pay", async () => {
    relay = refused;
    const { wallet } = await review({ managed: true });
    await cancel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Your offer wasn't cancelled.");
    expect(screen.queryByRole("button", { name: /fee/ })).toBeNull();
    // Only a refusal with nothing left to try names its button Close.
    expect(buttons()).toEqual(["Close", "Cancel", "Try again"]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("should not offer to pay for one that the relay refused because the network would reject it", async () => {
    relay = rejected;
    const { wallet, locked } = await review();
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't cancel this offer. The relay rejected the request, so nothing was sent. Your offer may have been accepted or cancelled already.");
    // Nothing is left to cancel or try: the only way on is to close.
    expect(buttons()).toEqual(["Close", "Close"]);
    expect([posts, wallet.sent.length, locked()]).toEqual([1, 0, false]);
  });

  it.each(LOST)("should offer nothing more than to close after %s from the relay, and say where to look", async (_what, answer) => {
    relay = answer;
    const { wallet, locked } = await review();
    await cancel();
    // A relayed cancellation never shows in the wallet's activity.
    expect(await screen.findByTestId("shop-cancel-offer-unknown")).toHaveTextContent("We couldn't tell whether your offer for Neon Jacket was cancelled. Check whether it's still in My items before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your offer/ })).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    expect(wallet.sent).toHaveLength(0);
    // It may have gone out: the page never offers it again.
    expect(locked()).toBe(true);
  });

  it("should tell a wallet's lost answer to look in the wallet, and never offer it again", async () => {
    const mine = (wallet: ReturnType<typeof fakeWallet>) => {
      const row = { ...LEGACY_BID_ROW, bidder: wallet.address };
      setChain({}, legacyBidStub(row));
      return row;
    };
    relay = refused;
    const { wallet, locked } = await review({ row: mine });
    await cancel();
    await screen.findByTestId("shop-cancel-offer-pays");
    wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await pay();
    expect(await screen.findByTestId("shop-cancel-offer-unknown")).toHaveTextContent("Check your wallet's activity before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
    expect(locked()).toBe(true);
  });

  it("should never offer again one that is still confirming", async () => {
    setChain({ pending: all });
    const { locked } = await review();
    await cancel();
    expect(await screen.findByTestId("shop-cancel-offer-pending")).toBeInTheDocument();
    expect([locked(), isOfferCancelled("t-1")]).toEqual([true, false]);
  });

  it("should not offer to pay for one that the network rejected", async () => {
    setChain({ reverted: all });
    await review();
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't cancel this offer. The network rejected it. Your offer may have been accepted or cancelled already.");
    expect(buttons()).toEqual(["Close", "Close"]);
  });

  it.each<[string, unknown, string]>([
    ["its owner said no", Object.assign(new Error("User rejected the request."), { code: 4001 }), "The request was cancelled."],
    ["its owner said no, in ethers' words", Object.assign(new Error("Denied."), { code: "ACTION_REJECTED" }), "The request was cancelled."],
    ["it can't pay the fee", new Error("insufficient funds for gas * price + value"), "You don't have enough POL for the network fee."],
  ])("should say that the offer wasn't cancelled, and offer another try, when the wallet sent nothing because %s", async (_why, error, says) => {
    relay = refused;
    const { wallet, locked } = await review();
    await cancel();
    const pays = await readyToPay();
    wallet.failNext("eth_sendTransaction", error);
    fireEvent.click(pays);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(`Your offer wasn't cancelled. ${says}`));
    expect(buttons()).toEqual(["Close", "Cancel", "Try again"]);
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  it("should not say what became of an offer that couldn't be read, and offer another try", async () => {
    const { wallet, locked } = await review();
    setShopClient(fakeShop([openListings(() => listings()), { method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => ({ status: 500, body: { ok: false, message: "down" } }) }], { signer: wallet.address }).client);
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't cancel this offer. Try again in a moment.");
    expect(buttons()).toEqual(["Close", "Cancel", "Try again"]);
    expect([posts, wallet.signed.length, wallet.sent.length, locked()]).toEqual([0, 0, 0, false]);
  });

  it.each<[string, Partial<Trade> | null]>([
    ["is gone", null],
    ["is another one", { id: "t-2" }],
    ["is a listing", { type: "public_nft_order" }],
    ["is somebody else's", { signer: BOOK.reseller }],
    ["is on another chain", { chainId: CHAIN.ETHEREUM, contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address }],
    ["is for another token", { received: [{ assetType: 3, contractAddress: BOOK.collection, tokenId: "999", extra: "", beneficiary: BOOK.reseller }] }],
  ])("should cancel nothing when what the server has %s", async (_what, over) => {
    const { wallet } = await review({ over });
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe(over ? UNCONFIRMED : GONE);
    expect(buttons()).toEqual(["Close", over ? "Refresh" : "Close"]);
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("should have the pages read their offers again when Refresh is pressed", async () => {
    const wallet = fakeWallet();
    const bid = await signedOffer(wallet, { id: "t-2" });
    const onClose = vi.fn();
    const read = vi.fn(async (_list: string) => []);
    // The keys of the offers a token received, of an account's and of its authorization, whole.
    function Page() {
      useQuery({ queryKey: ["bids-by-asset", BOOK.collection, "42", "recently_offered"], queryFn: () => read("bids-by-asset") });
      useQuery({ queryKey: ["bids-by-address", wallet.address], queryFn: () => read("bids-by-address") });
      useQuery({ queryKey: ["open-offers", CHAIN.POLYGON, wallet.address], queryFn: () => read("open-offers") });
      return null;
    }
    mount(wallet, <><Page /><CancelOfferDialog bid={bid} asset={asset} managed={false} onClose={onClose} wait={noWait} /></>);
    await cancel();
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    read.mockClear();
    fireEvent.click(refresh);
    await waitFor(() => expect(read.mock.calls.flat().sort()).toEqual(["bids-by-address", "bids-by-asset", "open-offers"]));
    expect([onClose.mock.calls.length, posts, wallet.sent.length, wallet.signed.length]).toEqual([1, 0, 0, 0]);
  });

  it.each([["with no fee through the relay", false], ["from the wallet once its owner chooses to pay", true]])("should cancel a legacy offer on the Bid contract %s", async (_how, paid) => {
    if (paid) relay = refused;
    const mine = (wallet: ReturnType<typeof fakeWallet>) => {
      const row = { ...LEGACY_BID_ROW, bidder: wallet.address };
      setChain({}, legacyBidStub(row));
      return row;
    };
    const { wallet } = await review({ row: mine });
    expect(await screen.findByTestId("shop-cancel-offer-fee")).toHaveTextContent("Network feeNo fee");
    await cancel();
    if (paid) await pay();
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    const venue = LEGACY_BID[CHAIN.POLYGON]!.address.toLowerCase();
    expect([posts, wallet.signed.length]).toEqual([1, 1]);
    expect(JSON.stringify(wallet.signed[0]).toLowerCase()).toContain(venue);
    expect(wallet.sent.map((tx) => tx.to.toLowerCase())).toEqual(paid ? [venue] : []);
    // Marked by its id on the chain: the next bid of the same bidder on the same token has the same row id, and is still open.
    const cancelled = { ...LEGACY_BID_ROW, bidder: wallet.address };
    expect([isOfferCancelled(offerKey(cancelled)), isOfferCancelled(offerKey({ ...cancelled, blockchainId: `0x${"34".repeat(32)}` }))]).toEqual([true, false]);
  });

  it.each<[string, Parameters<typeof legacyBidStub>[1]]>([
    ["the token has no bids left", { count: 0n }],
    ["another bid sits where its own was", { id: `0x${"34".repeat(32)}` }],
  ])("should say that a legacy offer is gone, and offer no other try, when %s", async (_when, held) => {
    const gone = (wallet: ReturnType<typeof fakeWallet>) => {
      const row = { ...LEGACY_BID_ROW, bidder: wallet.address };
      setChain({}, legacyBidStub(row, held));
      return row;
    };
    const { wallet, locked } = await review({ row: gone });
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe(GONE);
    expect(buttons()).toEqual(["Close", "Close"]);
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  it.each<[string, Partial<Bid>]>([
    ["names another contract", { bidAddress: BOOK.creator }],
    ["names no id on chain", { blockchainId: undefined }],
    ["names no token", { tokenId: undefined }],
  ])("should send nothing for a legacy offer that %s, and offer nothing that would read the same", async (_what, over) => {
    const { wallet, locked } = await review({ row: (w) => ({ ...LEGACY_BID_ROW, bidder: w.address, ...over }) });
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't check this offer. It can't be cancelled from here.");
    expect(buttons()).toEqual(["Close", "Close"]);
    expect([posts, wallet.sent.length, locked()]).toEqual([0, 0, false]);
  });

  it.each<[string, boolean, "web3" | "managed", string]>([
    ["say that the wallet is on another account, and not that its owner said no", false, "web3", ANOTHER_ACCOUNT],
    ["say it to a browser wallet whose sign-in this site didn't record too", true, "web3", ANOTHER_ACCOUNT],
    ["ask an email account for no switch of wallet", true, "managed", "This account isn't the one that made the offer."],
  ])("should %s", async (_what, managed, walletKind, why) => {
    const { wallet, locked } = await review({ managed, walletKind, web3Usable: walletKind === "managed" || !managed });
    answersAsAnother(wallet);
    await cancel();
    expect((await screen.findByRole("alert")).textContent).toBe(`We couldn't cancel this offer. ${why}`);
    expect(buttons()).toEqual(["Close", "Cancel", "Try again"]);
    expect([posts, wallet.sent.length, wallet.signed.length, locked()]).toEqual([0, 0, 0, false]);
  });
});

describe("CancelOfferDialog of an offer that the signed-in account didn't make", () => {
  it("should say so, and ask for no switch of wallet", async () => {
    const wallet = fakeWallet();
    const bid = await signedOffer(bidderWallet());
    mount(wallet, <CancelOfferDialog bid={bid} asset={{ name: "Neon Jacket", category: "wearable", image: "", rarity: "epic", issuedId: "12" }} managed={false} onClose={vi.fn()} wait={noWait} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel offer" }));
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't cancel this offer. This account isn't the one that made the offer.");
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });
});

/** A provider that answers as `wallet`, but names `account()` as its account. */
const naming = (wallet: ReturnType<typeof fakeWallet>, account: () => string) => ({
  request: (request: { method: string; params?: unknown }) =>
    request.method === "eth_accounts" || request.method === "eth_requestAccounts" ? Promise.resolve([account()]) : wallet.request(request as never),
});
const A = () => fakeWallet();
const B = () => fakeWallet({ key: `0x${"5".repeat(64)}` });

describe("every write of an offer is the account that confirmed it", () => {
  const token = { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON };

  it("asks nothing for an approval when the wallet answers as another account", async () => {
    approved = false;
    const owner = A();
    const bid = await signedOffer(bidderWallet());
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: B(), account: owner.address, bid, token, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(posts).toBe(0);
  });

  it("sends no acceptance when the wallet moves to another account after the approval", async () => {
    approved = false;
    const owner = A();
    const other = B();
    const bid = await signedOffer(bidderWallet());
    let moved = false;
    relay = () => ((moved = true), took());
    const provider = naming(owner, () => (moved ? other.address : owner.address));
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider, account: owner.address, bid, token, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([posts, owner.sent.length]).toEqual([1, 0]);
  });

  it("posts no approval that another account signed", async () => {
    approved = false;
    const owner = A();
    const other = B();
    const bid = await signedOffer(bidderWallet());
    const provider = { request: (request: { method: string; params?: unknown }) => (request.method === "eth_signTypedData_v4" ? other.request(request as never) : owner.request(request as never)) };
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider, account: owner.address, bid, token, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(posts).toBe(0);
  });

  it("sends no cancellation of a legacy offer once the wallet moves to another account", async () => {
    const bidder = A();
    const other = B();
    const row = { ...LEGACY_BID_ROW, bidder: bidder.address };
    setChain({}, legacyBidStub(row));
    let reads = 0;
    // The first read is the bidder's check; by the send it is another account.
    const provider = naming(bidder, () => (++reads > 1 ? other.address : bidder.address));
    await expect(cancelBid({ review: freshReview(), provider, bid: row, mode: "direct", wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([bidder.sent.length, other.sent.length]).toEqual([0, 0]);
  });
});

describe("a cancellation takes down the offer on screen and no other", () => {
  it.each<[string, (bid: Bid) => Bid, Partial<Trade>]>([
    ["shows another price", (bid) => ({ ...bid, price: MANA(100) }), {}],
    ["names another marketplace", (bid) => ({ ...bid, tradeContractAddress: deployedOffChainMarketplaces(CHAIN.POLYGON)[1]!.address }), {}],
    ["gets more than the token", (bid) => bid, { received: [] }],
  ])("refuses a trade when the row %s", async (_what, row, over) => {
    const bidder = A();
    const bid = row(await signedOffer(bidder, over.received ? null : {}));
    if (over.received) {
      const trade = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "105312" }, priceWei: 8n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
      const extra = { ...trade.received[0]!, tokenId: "999" };
      setShopClient(fakeShop([openListings(() => listings()), { method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => ({ body: { ok: true, data: { ...trade, id: "t-1", contract: MARKET, received: [trade.received[0]!, extra] } } }) }], { signer: bidder.address }).client);
    }
    bidder.signed.length = 0;
    await expect(cancelBid({ review: freshReview(), provider: bidder, bid, mode: "gasless-only", wait: noWait })).rejects.toBeInstanceOf(OfferMismatchError);
    expect([posts, bidder.signed.length, bidder.sent.length]).toEqual([0, 0, 0]);
  });

  it.each<[string, (trade: Trade) => Partial<Trade>]>([
    ["for another token", (trade) => ({ received: [{ ...trade.received[0]!, tokenId: "999" }] })],
    ["of another signer", () => ({ signer: B().address })],
  ])("should cancel nothing when the trade read is one %s", async (_what, over) => {
    const bidder = A();
    const bid = await signedOffer(bidder, null);
    const made = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "105312" }, priceWei: 8n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
    const trade = { ...made, id: "t-1", contract: MARKET } as Trade;
    setShopClient(fakeShop([openListings(() => listings()), { method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => ({ body: { ok: true, data: { ...trade, ...over(trade) } } }) }], { signer: bidder.address }).client);
    bidder.signed.length = 0;
    await expect(cancelBid({ review: freshReview(), provider: bidder, bid, mode: "gasless-only", wait: noWait })).rejects.toBeInstanceOf(OfferMismatchError);
    expect([posts, bidder.signed.length, bidder.sent.length]).toEqual([0, 0, 0]);
  });

  it.each<[string, (bid: Bid) => Bid]>([
    ["a token's", (bid) => bid],
    ["one whose price can't be read", (bid) => ({ ...bid, price: "invalid" })],
  ])("cancels %s offer that is the one on screen", async (_what, row) => {
    const bidder = A();
    const bid = row(await signedOffer(bidder));
    await cancelBid({ review: freshReview(), provider: bidder, bid, mode: "gasless-only", wait: noWait });
    expect(posts).toBe(1);
  });

  it("cancels an item's offer that is the one on screen", async () => {
    const bidder = A();
    const trade = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, itemId: "7" }, priceWei: 8n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
    bidder.signed.length = 0;
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/t-7$/, reply: () => ({ body: { ok: true, data: { ...trade, id: "t-7", contract: MARKET } } }) }], { signer: bidder.address }).client);
    const bid = { ...RECEIVED_BIDS[0]!, id: "b-7", tradeId: "t-7", tradeContractAddress: MARKET, bidder: bidder.address, price: MANA(8), contractAddress: BOOK.collection, tokenId: undefined, itemId: "7", chainId: CHAIN.POLYGON } as Bid;
    await cancelBid({ review: freshReview(), provider: bidder, bid, mode: "gasless-only", wait: noWait });
    expect(posts).toBe(1);
  });

  it.each<[string, (row: Bid) => Record<string, ContractStub>, (row: Bid) => Bid, unknown]>([
    ["another offer of the same bidder took its place: its own is gone", (row) => legacyBidStub(row, { id: `0x${"34".repeat(32)}` }), (row) => row, OfferClosedError],
    ["it names no id on chain", (row) => legacyBidStub(row), (row) => ({ ...row, blockchainId: undefined }), OfferMismatchError],
  ])("sends nothing for a legacy offer when %s", async (_when, stub, shown, error) => {
    const bidder = A();
    const row = { ...LEGACY_BID_ROW, bidder: bidder.address };
    setChain({}, stub(row));
    await expect(cancelBid({ review: freshReview(), provider: bidder, bid: shown(row), mode: "direct", wait: noWait })).rejects.toBeInstanceOf(error as typeof Error);
    expect(bidder.sent).toHaveLength(0);
  });
});

describe("an email account's cancellation of its own offer", () => {
  const asset = { name: "Neon Jacket", category: "wearable", image: "", rarity: "epic", issuedId: "12" };
  const EXPIRES = Date.now() + 86_400_000;
  /** The bidder's signed offer of 8 MANA for token 105312, the trade the server has, and the row the page shows. */
  async function offer(bidder: ReturnType<typeof fakeWallet>) {
    const trade = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "105312" }, priceWei: BigInt(MANA(8)), expiresAtMs: EXPIRES });
    bidder.signed.length = 0;
    const stored: Trade = { ...trade, id: "t-1", contract: MARKET };
    const row: Bid = { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: MARKET, bidder: bidder.address, price: MANA(8), contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON, expiresAt: EXPIRES, fingerprint: "" };
    return { stored, row };
  }
  /** The server's answers to the trade's read, in turn: a trade, a status, or a read held until `release`. */
  function serve(bidder: ReturnType<typeof fakeWallet>, ...answers: (Trade | number | Promise<Trade>)[]) {
    let reads = 0;
    setShopClient(
      fakeShop(
        [
          {
            method: "GET",
            path: /^\/v1\/trades\/t-\d+$/,
            reply: async () => {
              const answer = await answers[Math.min(reads++, answers.length - 1)]!;
              return typeof answer === "number" ? { status: answer, body: { ok: false, message: "no" } } : { body: { ok: true, data: answer } };
            },
          },
        ],
        { signer: bidder.address },
      ).client,
    );
    return () => reads;
  }
  const open = (bidder: ReturnType<typeof fakeWallet>, row: Bid) => {
    const onClose = vi.fn();
    const page = mount(bidder, <CancelOfferDialog bid={row} asset={asset} managed onClose={onClose} wait={noWait} />, "managed");
    return { onClose, page };
  };
  const cancelButton = () => screen.getByRole("button", { name: "Cancel offer" });
  /** The trades the wallet was asked to cancel, as the meta-transactions it signed carry them. */
  const cancelled = (bidder: ReturnType<typeof fakeWallet>) =>
    bidder.signed.map((typed) => {
      const call = decodeFunctionData({ abi: MARKETPLACE_ABI, data: (typed as { message: { functionData: Hex } }).message.functionData });
      return { name: call.functionName, trades: (call.args as readonly unknown[][])[0]!.length, signature: ((call.args as readonly { signature: string }[][])[0]![0]!).signature };
    });

  it("should hold Cancel offer while the offer is read, then cancel exactly that trade, once", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    let release!: () => void;
    serve(bidder, new Promise<Trade>((resolve) => (release = () => resolve(stored))));
    open(bidder, row);
    expect(await screen.findByText("Checking your offer…")).toHaveAttribute("role", "status");
    expect(cancelButton()).toBeDisabled();
    fireEvent.click(cancelButton());
    release();
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    expect(screen.queryByText("Checking your offer…")).toBeNull();
    fireEvent.click(cancelButton());
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(cancelled(bidder)).toEqual([{ name: "cancelSignature", trades: 1, signature: stored.signature }]);
    expect(posts).toBe(1);
  });

  it("should name no wallet to unlock when its signer turns it down", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    serve(bidder, stored);
    open(bidder, row);
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    bidder.failNext("eth_signTypedData_v4", Object.assign(new Error("ended"), { code: 4100 }));
    fireEvent.click(cancelButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Try again in a moment.");
    expect(alert).not.toHaveTextContent(/wallet/i);
  });

  it("should read it again when pressed after a new sign-in of the same account, and cancel only on a press after that", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    const reads = serve(bidder, stored);
    onTestFinished(() => setThirdwebSession(null));
    open(bidder, row);
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    setThirdwebSession({ token: "token-for-the-test-3333", address: bidder.address });
    fireEvent.click(cancelButton());
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    expect([posts, bidder.signed.length]).toEqual([0, 0]);
    expect(screen.queryByTestId("shop-cancel-offer-done")).toBeNull();
    fireEvent.click(cancelButton());
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(cancelled(bidder)).toEqual([{ name: "cancelSignature", trades: 1, signature: stored.signature }]);
    expect(posts).toBe(1);
  });

  it.each<[string, (trade: Trade) => Trade, (row: Bid) => Bid]>([
    ["the row's amount can't be read", (trade) => trade, (row) => ({ ...row, price: "invalid" })],
    ["the row shows another amount", (trade) => trade, (row) => ({ ...row, price: MANA(9) })],
    ["the trade has another date", (trade) => ({ ...trade, checks: { ...trade.checks, expiration: trade.checks.expiration + 60_000 } }), (row) => row],
    ["the trade has another signature for the same terms", (trade) => ({ ...trade, signature: `0x${"ab".repeat(64)}1b` }), (row) => row],
    ["the trade has another salt", (trade) => ({ ...trade, checks: { ...trade.checks, salt: `0x${"6b".repeat(32)}` } }), (row) => row],
    ["the token goes to somebody else", (trade) => ({ ...trade, received: [{ ...trade.received[0]!, beneficiary: BOOK.reseller }] }), (row) => row],
    ["the trade carries a fingerprint the row doesn't", (trade) => ({ ...trade, received: [{ ...trade.received[0]!, extra: `0x${"12".repeat(32)}` }] }), (row) => row],
    ["the trade is on another marketplace", (trade) => ({ ...trade, contract: deployedOffChainMarketplaces(CHAIN.POLYGON)[1]!.address }), (row) => row],
  ])("should cancel nothing, and offer a refresh, when %s", async (_when, server, shown) => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    serve(bidder, server(stored));
    const { onClose } = open(bidder, shown(row));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that this is the offer you signed. Refresh to check it again.");
    expect(buttons()).toEqual(["Close", "Close", "Refresh"]);
    expect(screen.queryByRole("button", { name: "Cancel offer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect([posts, bidder.signed.length]).toEqual([0, 0]);
  });

  it.each<[string, 200 | 404, (row: Bid) => Bid, string]>([
    ["its trade is gone", 404, (row) => row, "This offer isn't open any more, so there's nothing left to cancel."],
    ["its row shows another amount", 200, (row) => ({ ...row, price: MANA(9) }), "We couldn't confirm that this is the offer you signed. Refresh to check it again."],
  ])("should not say that nothing was sent when a cancellation from before a reload may have gone out, and %s", async (_what, then, shown, says) => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    serve(bidder, stored);
    open(bidder, row);
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    relay = () => new Response("{}", { status: 504 });
    fireEvent.click(cancelButton());
    expect(await screen.findByRole("dialog", { name: /^Check your offer/ })).toBeInTheDocument();
    cleanup();
    // A reload: the page keeps nothing of what it sent.
    resetCancelledOffersForTests();
    serve(bidder, then === 404 ? 404 : stored);
    open(bidder, shown(row));
    expect((await screen.findByRole("alert")).textContent).toBe(says);
  });

  describe("when it is a stored offer in dollars", () => {
    const TEXT = "This offer is set in dollars. You pay that value in MANA.";
    /** The offer of `offer`, signed for 100 dollars, with its row as the server gives it to its bidder. */
    async function dollarOffer(bidder: ReturnType<typeof fakeWallet>, signedAddress?: string) {
      const { stored, row } = await offer(bidder);
      const unsigned: Trade = { ...stored, sent: [{ ...stored.sent[0]!, assetType: TRADE_ASSET.USD_PEGGED_MANA, amount: MANA(100), ...(signedAddress && { contractAddress: signedAddress }) } as Trade["sent"][number]] };
      const typed = JSON.stringify(tradeTypedData(unsigned, latestOffChainMarketplace(CHAIN.POLYGON)), (_, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
      const signature = (await bidder.request({ method: "eth_signTypedData_v4", params: [bidder.address, typed] })) as string;
      bidder.signed.length = 0;
      return { stored: { ...unsigned, signature }, row: { ...row, price: MANA(100), priceInUsd: true } };
    }

    it("should show its dollars and what they mean, and cancel exactly that trade", async () => {
      const bidder = A();
      const { stored, row } = await dollarOffer(bidder);
      serve(bidder, stored);
      open(bidder, row);
      await waitFor(() => expect(cancelButton()).toBeEnabled());
      expect(screen.getByText("$100.00")).toBeInTheDocument();
      expect(screen.getByTestId("shop-cancel-offer-in-usd")).toHaveTextContent(TEXT);
      fireEvent.click(cancelButton());
      expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
      expect(cancelled(bidder)).toEqual([{ name: "cancelSignature", trades: 1, signature: stored.signature }]);
      expect(posts).toBe(1);
    });

    it.each(["email", "browser"])("should be cancelled as signed from an %s wallet when its dollars name another address, which the marketplace never reads", async (kind) => {
      const bidder = A();
      const other = `0x${"de".padStart(40, "0")}`;
      const { stored, row } = await dollarOffer(bidder, other);
      serve(bidder, stored);
      if (kind === "email") {
        open(bidder, row);
        await waitFor(() => expect(cancelButton()).toBeEnabled());
        fireEvent.click(cancelButton());
        expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
      } else await cancelBid({ review: freshReview(), provider: bidder, bid: row, mode: "gasless-only", wait: noWait });
      expect(cancelled(bidder)).toEqual([{ name: "cancelSignature", trades: 1, signature: stored.signature }]);
      expect(JSON.stringify(bidder.signed)).toContain(other.slice(2));
    });

    it.each<[string, (row: Bid) => Bid]>([
      ["the row says MANA", ({ priceInUsd: _, ...row }) => row],
      ["the row shows another amount", (row) => ({ ...row, price: MANA(99) })],
      ["the row's amount can't be read", (row) => ({ ...row, price: "invalid" })],
    ])("should cancel nothing when %s", async (_when, shown) => {
      const bidder = A();
      const { stored, row } = await dollarOffer(bidder);
      serve(bidder, stored);
      open(bidder, shown(row));
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that this is the offer you signed. Refresh to check it again.");
      expect([posts, bidder.signed.length]).toEqual([0, 0]);
    });

    it("should cancel nothing from an email wallet when the signature isn't the bidder's for that very trade", async () => {
      const bidder = A();
      const { stored, row } = await dollarOffer(bidder);
      // Signed with the chain's MANA, served naming another address.
      serve(bidder, { ...stored, sent: [{ ...stored.sent[0]!, contractAddress: `0x${"de".padStart(40, "0")}` }] } as Trade);
      open(bidder, row);
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that this is the offer you signed. Refresh to check it again.");
      expect([posts, bidder.signed.length, bidder.sent.length]).toEqual([0, 0, 0]);
    });

    it("should cancel nothing when an offer in MANA was signed with another token", async () => {
      const bidder = A();
      const { stored, row } = await offer(bidder);
      serve(bidder, { ...stored, sent: [{ ...stored.sent[0]!, contractAddress: `0x${"de".padStart(40, "0")}` }] } as Trade);
      await expect(cancelBid({ review: freshReview(), provider: bidder, bid: row, mode: "gasless-only", wait: noWait })).rejects.toBeInstanceOf(OfferMismatchError);
      expect([posts, bidder.signed.length]).toEqual([0, 0]);
    });

    it("should cancel nothing when the row says dollars and the trade is in MANA", async () => {
      const bidder = A();
      const { stored, row } = await offer(bidder);
      serve(bidder, stored);
      open(bidder, { ...row, priceInUsd: true });
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that this is the offer you signed. Refresh to check it again.");
      expect([posts, bidder.signed.length]).toEqual([0, 0]);
    });

    it("should be cancelled from a browser wallet too, and only as the row shows it", async () => {
      const bidder = A();
      const { stored, row } = await dollarOffer(bidder);
      serve(bidder, stored);
      const cancel = (bid: Bid) => cancelBid({ review: freshReview(), provider: bidder, bid, mode: "gasless-only", wait: noWait });
      await expect(cancel({ ...row, priceInUsd: undefined })).rejects.toBeInstanceOf(OfferMismatchError);
      expect(posts).toBe(0);
      await cancel(row);
      expect(posts).toBe(1);
    });

    it("should never be accepted, whatever the row says of its price", async () => {
      const bidder = bidderWallet();
      const { stored, row } = await dollarOffer(bidder);
      const owner = A();
      serve(owner, stored);
      for (const bid of [row, { ...row, priceInUsd: undefined }]) await expect(acceptBid({ review: freshReview(), provider: owner, bid, wait: noWait } as never)).rejects.toThrow();
      expect([posts, owner.signed.length, owner.sent.length]).toEqual([0, 0, 0]);
    });
  });

  it("should say that an offer that is gone isn't open, and send nothing", async () => {
    const bidder = A();
    const { row } = await offer(bidder);
    serve(bidder, 404);
    open(bidder, row);
    expect(await screen.findByRole("alert")).toHaveTextContent("This offer isn't open any more, so there's nothing left to cancel.");
    expect([posts, bidder.signed.length]).toEqual([0, 0]);
  });

  it("should read again, and nothing else, after a read that failed", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    const reads = serve(bidder, 500, stored);
    open(bidder, row);
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check your offer. Try again in a moment.");
    expect(buttons()).toEqual(["Close", "Keep offer", "Try again"]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    expect([reads(), posts, bidder.signed.length]).toEqual([2, 0, 0]);
  });

  it("should drop a late answer for the row it opened with once the row shows another offer", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    let release!: () => void;
    // The first read answers late, with the trade the first row showed; the row then shows another amount.
    serve(bidder, new Promise<Trade>((resolve) => (release = () => resolve(stored))), stored);
    const { page } = open(bidder, row);
    expect(await screen.findByText("Checking your offer…")).toHaveAttribute("role", "status");
    page.show(<CancelOfferDialog bid={{ ...row, price: MANA(9) }} asset={asset} managed onClose={() => {}} wait={noWait} />);
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that this is the offer you signed. Refresh to check it again.");
    expect(screen.queryByRole("button", { name: "Cancel offer" })).toBeNull();
    expect([posts, bidder.signed.length]).toEqual([0, 0]);
  });

  it("should leave a browser wallet's cancellation as it was: no read before it, and a row whose amount can't be read still cancels", async () => {
    const bidder = A();
    const { stored, row } = await offer(bidder);
    const reads = serve(bidder, stored);
    mount(bidder, <CancelOfferDialog bid={{ ...row, price: "invalid" }} asset={asset} managed={false} onClose={() => {}} wait={noWait} />, "web3");
    expect(cancelButton()).toBeEnabled();
    expect(reads()).toBe(0);
    fireEvent.click(cancelButton());
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(posts).toBe(1);
  });
});
