// @vitest-environment jsdom
// What an email account goes through to sell its token on Ethereum to an offer: the permission first, only when it is
// missing, then the acceptance. What each sends is tested over a chain in market/ethereum/actions.test.ts: here, what the
// dialog hands the store, in which order, and what it shows of it.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const s = vi.hoisted(() => ({ on: true, views: {} as Record<string, Record<string, unknown>>, seen: [] as { action: { name: string } }[], states: {} as Record<string, unknown>, sent: null as unknown, wallet: null as unknown, reported: false, trade: null as unknown, listed: null as unknown, rival: null as { hash: string; earlierTransfer: boolean } | null, asked: [] as unknown[], funding: null as unknown }));
vi.mock("../ethereum/resolve", async (original) => ({ ...(await original<object>()), rivalOf: async (_chain: number, _account: string, records: unknown[], purchase: string) => ((s.asked = [records, purchase]), s.rival) }));
vi.mock("../ethereum/capability", () => ({ useEthereumByEmail: () => s.on, holdWallet: () => {}, ethereumWalletNow: () => s.wallet }));
vi.mock("../emailTrading", async (original) => ({ ...(await original<object>()), useTradesOnEthereum: () => s.on }));
vi.mock("../ethereum/useEthereumPurchase", async (original) => ({
  ...(await original<object>()),
  useEthereumPurchase: (purchase: { action: { name: string } }) => (s.seen.push(purchase), s.views[purchase.action.name]),
}));
vi.mock("../../mana/useEthereumFunding", async (original) => {
  const real = await original<typeof import("../../mana/useEthereumFunding")>();
  return { useEthereumFunding: (options: Parameters<typeof real.useEthereumFunding>[0]) => ((s.funding = options), real.useEthereumFunding(options)) };
});
vi.mock("../ethereum/chain", async (original) => ({ ...(await original<object>()), headBlock: async () => 100n }));
vi.mock("../ethereum/persisted", () => ({ persistedEthereumSend: () => s.sent }));
vi.mock("../ethereum/venue", async (original) => ({ ...(await original<object>()), venueState: async (venue: { action: { name: string } }) => s.states[venue.action.name] }));

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { landNetwork } from "@shop/land/contracts";
import { setShopClient } from "@shop/api/document-client";
import { toMyAsset, type Bid } from "@shop/market/lib/api";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { MANA, nftRow, RECEIVED_BIDS } from "../fixtures";
import { markListingCancelled } from "../lib/dead-listings";
import { createBidTrade, type Trade } from "../lib/trades";
import { READ_TIMEOUT_MS } from "../lib/tx";
import { EFFECTIVE_SKEW_MS, OfferMismatchError, prepareAcceptance } from "../purchase/bids";
import { isOfferAcceptLocked, reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "../store/cancelledOffers";
import { fakeChain, fakeShop, fakeWallet, listingRow, openListings } from "../testing";
import { ERC20_ABI, ERC721_ABI, LEGACY_MARKETPLACE, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { AcceptEthereumOffer } from "./AcceptEthereumOffer";

const LAND = landNetwork(CHAIN.ETHEREUM).land;
const MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const SELLER = `0x${"5e".repeat(20)}`;
const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
let did: Record<"refresh" | "confirm" | "confirmFee", ReturnType<typeof vi.fn>>;
const view = (over: Record<string, unknown> = {}) => ({ funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: [] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, ...did, confirmWith: did.confirm, confirmFeeWith: did.confirmFee, ...over });
const token = (over: object = {}) => ({ ...toMyAsset(nftRow({ tokenId: "7", itemId: null, name: "Parcel 1,2", owner: SELLER })), category: "parcel", contractAddress: LAND, chainId: CHAIN.ETHEREUM, owner: SELLER, ...over }) as never;
const PASSED = 1_600_000_000_000;
const KEY = tokenKey({ chainId: CHAIN.ETHEREUM, contractAddress: LAND, tokenId: "7" });

/** The next screen once the window is looked at again: over and over, since a dialog starts to listen a moment after it says what it waits for. */
async function onceLookedAt<T>(next: () => Promise<T>): Promise<T> {
  const looking = setInterval(() => fireEvent.focus(window), 20);
  try {
    return await next();
  } finally {
    clearInterval(looking);
  }
}

async function offer(over: (trade: Trade) => Trade = (trade) => trade, row: Partial<Bid> = {}): Promise<Bid> {
  const bidder = fakeWallet({ key: `0x${"7".repeat(64)}`, chainId: CHAIN.ETHEREUM } as never);
  const restore = fakeChain({
    contracts: { [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [LAND]: { abi: ERC721_ABI, answer: () => false }, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 10n ** 30n } },
  });
  const expiresAtMs = Date.now() + 86_400_000;
  const trade = await createBidTrade({ provider: bidder, review: reviewAttempt(), asset: { contractAddress: LAND, chainId: CHAIN.ETHEREUM, tokenId: "7" }, priceWei: BigInt(MANA(8)), expiresAtMs });
  restore();
  const stored = over({ ...trade, id: row.tradeId ?? "t-1", contract: MARKET });
  setShopClient(fakeShop([openListings(() => (s.listed as () => unknown[])()), { method: "GET", path: /^\/v1\/trades\/t-\d$/, reply: async () => (await s.trade, { body: { ok: true, data: stored } }) }, { method: "GET", path: /^\/v1\/reported-tokens\/1\/0x[0-9a-f]{40}\/7$/, reply: () => ({ body: { ok: true, data: { reported: s.reported } } }) }], { signer: SELLER }).client);
  return { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: MARKET, bidder: bidder.address, seller: SELLER, price: MANA(8), contractAddress: LAND, tokenId: "7", chainId: CHAIN.ETHEREUM, expiresAt: expiresAtMs, fingerprint: "0x", ...row } as Bid;
}
/** The page the browser is on. */
function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}
/** The sale, waiting for its new fee to be confirmed. */
const FEE_MOVED = { review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } };
/** Whether the page the dialog is on reads the token as reported. */
let told = false;
function open(bid: Bid, env?: EthereumPurchaseEnv, over?: object, /** The signed listings this page saw cancelled. */ removed: string[] = []) {
  const host: ShopWalletHost = {
    identity: { signer: SELLER, ephemeral: { address: `0x${"00".repeat(19)}01`, privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: "managed",
    provider: () => null,
  } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const id of removed) markListingCancelled(client, id);
  const onClose = vi.fn();
  const page = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={host}>
          <AcceptEthereumOffer token={token(over)} bid={bid} reported={told} onClose={onClose} env={env} />
          <Where />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(page());
  return { again: () => rerender(page()), onClose, unmount };
}
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** The same signature with its last byte as 0 or 1, and as its twin in the upper half. */
const zeroOrOne = (signature: string) => `${signature.slice(0, -2)}${signature.endsWith("1b") ? "00" : "01"}`;
const highS = (signature: string) => `${signature.slice(0, 66)}${(ORDER - BigInt(`0x${signature.slice(66, 130)}`)).toString(16).padStart(64, "0")}${signature.endsWith("1b") ? "1c" : "1b"}`;
const names = () => s.seen.map(({ action }) => action.name);
const type = (amount: string) => fireEvent.change(screen.getByLabelText(/Enter the offer amount/), { target: { value: amount } });

beforeEach(() => {
  did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) };
  Object.assign(s, { on: true, seen: [], sent: null, wallet: null, reported: false, trade: null, listed: () => [], states: { acceptOffer: { kind: "live" } }, rival: null, asked: [], views: { allowSales: view(), acceptOffer: view() } });
  resetCancelledOffersForTests();
  told = false;
});

describe("when an email account accepts an offer on Ethereum", () => {
  it("should ask for the permission first, saying what it covers, and for the sale only once it is given", async () => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    const page = open(await offer());
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    expect(screen.getByText("Step 1 of 2 · Authorize")).toBeInTheDocument();
    const step = screen.getByRole("group", { name: "Authorize the sale" });
    expect(step).toHaveTextContent("on Ethereum to transfer your parcels when you sell them. Parcel 1,2 isn't sold yet: you only pay the network fee.");
    expect(step).toHaveTextContent("It covers every parcel in your account, now and later. You can't turn it off from the Shop yet. Any other parcel listings you still have can be bought again at their prices.");
    expect(screen.getByRole("link", { name: /^Decentraland Marketplace/ })).toHaveAttribute("href", expect.stringContaining(MARKET.toLowerCase()));
    expect(screen.queryByRole("link", { name: /Settings/ })).toBeNull();
    expect(allow.getByTestId("shop-allow-fee")).toHaveTextContent("up to 0.0002 ETH");
    expect(s.seen.at(-1)).toMatchObject({ kind: "action", chainId: 1, action: { name: "allowSales", args: { owner: SELLER, collection: LAND.toLowerCase(), marketplace: MARKET.toLowerCase() } } });
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(did.confirm).toHaveBeenCalledOnce());
    expect(names()).not.toContain("acceptOffer");
    s.views.allowSales = view({ review: null, done: { kind: "allowed", steps: [] } });
    page.again();
    // Authorizing sells nothing: the sale is confirmed apart.
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 2 · Accept")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Accept the offer" })).toHaveTextContent(/Authorized\. Confirm to sell .+ for [\d,.]+ MANA\. This action can't be undone\.It stays authorized even if you don't accept this offer\. You can't turn it off from the Shop yet\.$/);
    expect(screen.getByRole("group", { name: "Accept the offer" }).querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should go on to the sale as the second step, paying for nothing, when the permission was given somewhere else meanwhile", async () => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    open(await offer());
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    s.states = { acceptOffer: { kind: "live" } };
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 2 · Accept")).toBeInTheDocument();
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should never ask for the permission of a token reported as stolen", async () => {
    Object.assign(s, { reported: true, states: { acceptOffer: { kind: "unknown", needs: "permission" } } });
    open(await offer());
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    expect([names(), did.confirm.mock.calls.length]).toEqual([[], 0]);
  });

  it("should ask for no permission once the token was reported while the review was open", async () => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    open(await offer());
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    s.reported = true;
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("This item was reported as stolen.");
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, string | null]>([
    ["its review", {}, "shop-accept-blocked"],
    ["a new fee to confirm", { review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } }, "shop-accept-blocked"],
    ["one on its way", { review: null, busy: true, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "accept", state: "sent" }] } }, null],
  ])("should, once its page reads the token as reported, stop %s", async (_, over, blocked) => {
    const page = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    s.views.acceptOffer = view(over);
    told = true;
    page.again();
    if (blocked) expect(screen.getByTestId(blocked)).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    else expect(screen.getByTestId("ethereum-send")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Accept offer|Confirm the new fee/ })).toBeNull();
  });

  it.each([
    ["estate", "Any other Estate listings you still have can be bought again at their prices."],
    ["wearable", "Any other listings you still have in this collection can be bought again at their prices."],
  ])("should say which older listings of an %s the permission brings back", async (category, text) => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    open(await offer(), undefined, { category });
    expect(await screen.findByRole("group", { name: "Authorize the sale" })).toHaveTextContent(text);
  });

  describe("and its token is on sale", () => {
    const LISTED = "Parcel 1,2 is on sale. Remove the listing to accept this offer.";
    const at = { contractAddress: LAND, tokenId: "7", chainId: CHAIN.ETHEREUM };
    const signed = listingRow(at, SELLER, { marketplaceAddress: MARKET });
    const older = listingRow(at, SELLER, { marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address, tradeId: null });
    const NEEDED = { acceptOffer: { kind: "unknown", needs: "permission" } };
    // The blocked message can paint before the effect that starts listening for focus.
    function watchForFocus() {
      const listen = vi.spyOn(window, "addEventListener");
      onTestFinished(() => listen.mockRestore());
      return () => waitFor(() => expect(listen).toHaveBeenCalledWith("focus", expect.any(Function)));
    }
    const accept = async () => {
      await screen.findByTestId("shop-accept-confirm");
      type("8");
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    };

    it.each<[string, string | null]>([
      ["a signed one", "own-1"],
      ["one on the marketplace's contract", null],
    ])("should offer to remove its listing, and ask for no permission or sale: %s", async (_, tradeId) => {
      s.states = NEEDED;
      open(await offer(), undefined, { isOnSale: true, listing: { tradeId } });
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent(LISTED);
      fireEvent.click(within(blocked).getByRole("button", { name: "Remove listing" }));
      expect(screen.getByTestId("where")).toHaveTextContent(`/shop/token/${LAND.toLowerCase()}/7/cancel`);
      expect([names(), did.confirm.mock.calls.length]).toEqual([[], 0]);
    });

    it.each<[string, unknown]>([
      ["a signed one", signed],
      ["one on the marketplace's contract", older],
    ])("should find one its page doesn't have yet before any step: %s", async (_, listing) => {
      s.listed = () => [listing];
      s.states = NEEDED;
      open(await offer());
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect([names(), did.confirm.mock.calls.length]).toEqual([[], 0]);
    });

    it.each<[string, Record<string, unknown>, () => Promise<unknown>]>([
      ["the permission", NEEDED, () => screen.findByRole("button", { name: "Authorize" })],
      ["the review", { acceptOffer: { kind: "live" } }, () => screen.findByTestId("shop-accept-confirm")],
    ])("should go on to %s once the listing it found as it opened comes down somewhere else", async (_, states, next) => {
      s.listed = () => [signed];
      s.states = states;
      const waitForFocus = watchForFocus();
      open(await offer());
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      const said: string[] = [];
      const watch = new MutationObserver(() => said.push(document.body.textContent ?? ""));
      watch.observe(document.body, { childList: true, subtree: true, characterData: true });
      onTestFinished(() => watch.disconnect());
      await waitForFocus();
      s.listed = () => [];
      expect(await onceLookedAt(next)).toBeInTheDocument();
      expect(said.filter((text) => text.includes("We couldn't check this offer"))).toEqual([]);
      expect(did.confirm).not.toHaveBeenCalled();
    });

    it("should ask for nothing on its way back to the review, when it was listed while a transfer of it was awaited", async () => {
      s.rival = { hash: `0x${"ab".repeat(32)}`, earlierTransfer: true };
      const waitForFocus = watchForFocus();
      open(await offer());
      await screen.findByRole("dialog", { name: "Another transaction is on its way" });
      s.rival = null;
      s.listed = () => [signed];
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      await waitForFocus();
      s.listed = () => [];
      expect(await onceLookedAt(() => screen.findByTestId("shop-accept-confirm"))).toBeInTheDocument();
      expect(names()).not.toContain("allowSales");
    });

    it.each<[string, () => Promise<Bid>]>([
      ["is on sale", () => ((s.listed = () => [signed]), offer())],
      ["has an offer not in effect yet", () => offer((trade) => ({ ...trade, checks: { ...trade.checks, effective: Date.now() + EFFECTIVE_SKEW_MS / 2 } }))],
    ])("should say whose it is before anything else when a token that left the account %s", async (_, read) => {
      open(await read(), undefined, { owner: `0x${"b0".repeat(20)}` });
      await waitFor(() => expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent("This account isn't the one that was accepting the offer"));
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("should ask for no permission once it was listed with the dialog open", async () => {
      s.states = NEEDED;
      open(await offer());
      const allow = await screen.findByRole("button", { name: "Authorize" });
      s.listed = () => [signed];
      fireEvent.click(allow);
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(did.confirm).not.toHaveBeenCalled();
    });

    it("should send no sale once it was listed with the review open, and let the token go", async () => {
      open(await offer());
      await screen.findByTestId("shop-accept-confirm");
      s.listed = () => [signed];
      await accept();
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent(LISTED);
      expect(within(blocked).getByRole("button", { name: "Remove listing" })).toBeInTheDocument();
      expect(did.confirm).not.toHaveBeenCalled();
      await waitFor(() => expect(isOfferAcceptLocked(KEY)).toBe(false));
    });

    it("should pay no new fee once it was listed while the fee waited", async () => {
      s.views.acceptOffer = view(FEE_MOVED);
      open(await offer());
      const confirm = await screen.findByRole("button", { name: "Confirm the new fee" });
      s.listed = () => [signed];
      fireEvent.click(confirm);
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(did.confirmFee).not.toHaveBeenCalled();
    });

    it.each<[string, Record<string, unknown>, string]>([
      ["the sale", {}, "Accept offer"],
      ["its new fee", FEE_MOVED, "Confirm the new fee"],
    ])("should send nothing when its listings can't be read again for %s, and offer to try again", async (_, over, press) => {
      s.views.acceptOffer = view(over);
      open(await offer());
      await screen.findByRole("button", { name: press });
      if (press === "Accept offer") type("8");
      s.listed = () => Promise.reject(new Error("down"));
      fireEvent.click(screen.getByRole("button", { name: press }));
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent("We couldn't check this offer. Try again in a moment.");
      expect([did.confirm.mock.calls.length, did.confirmFee.mock.calls.length]).toEqual([0, 0]);
      s.listed = () => [];
      fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
      if (press === "Accept offer") type("8");
      fireEvent.click(screen.getByRole("button", { name: press }));
      await waitFor(() => expect(press === "Accept offer" ? did.confirm : did.confirmFee).toHaveBeenCalledOnce());
    });

    it("should ask for no step while its listings can't be read as it opens, and offer to try again", async () => {
      s.states = NEEDED;
      s.listed = () => Promise.reject(new Error("down"));
      open(await offer());
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent("We couldn't check this offer. Try again in a moment.");
      expect(names()).toEqual([]);
      s.listed = () => [];
      fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Authorize" })).toBeInTheDocument();
    });

    it.each([
      ["offer", () => (s.trade = new Promise(() => {}))],
      ["listings", () => (s.listed = () => new Promise(() => {}))],
    ])("should offer to try again when the read of its %s never ends as it opens", async (_what, stall) => {
      s.states = NEEDED;
      const later = globalThis.setTimeout;
      const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => later(run, ms === READ_TIMEOUT_MS ? 5 : ms)) as typeof setTimeout);
      stall();
      open(await offer());
      const blocked = await screen.findByTestId("shop-accept-blocked");
      clock.mockRestore();
      expect(blocked).toHaveTextContent("We couldn't check this offer. Try again in a moment.");
      expect(names()).toEqual([]);
      Object.assign(s, { trade: null, listed: () => [] });
      fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Authorize" })).toBeInTheDocument();
    });

    it("should send nothing once its dialog closed while its listings were read", async () => {
      const page = open(await offer());
      await screen.findByTestId("shop-accept-confirm");
      let answer: (rows: unknown[]) => void = () => {};
      s.listed = () => new Promise<unknown[]>((resolve) => (answer = resolve));
      await accept();
      await waitFor(() => expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled());
      page.unmount();
      answer([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(did.confirm).not.toHaveBeenCalled();
      expect(isOfferAcceptLocked(KEY)).toBe(false);
    });

    it("should send nothing once its page reads the token as reported while its listings were read", async () => {
      const page = open(await offer());
      await screen.findByTestId("shop-accept-confirm");
      let answer: (rows: unknown[]) => void = () => {};
      s.listed = () => new Promise<unknown[]>((resolve) => (answer = resolve));
      await accept();
      await waitFor(() => expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled());
      told = true;
      page.again();
      answer([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(did.confirm).not.toHaveBeenCalled();
    });

    it("should send with the wallet and the review of the press", async () => {
      const pressed = { wallet: "pressed" };
      const shown = view();
      s.wallet = pressed;
      s.views.acceptOffer = shown;
      const page = open(await offer());
      await screen.findByTestId("shop-accept-confirm");
      let answer: (rows: unknown[]) => void = () => {};
      s.listed = () => new Promise<unknown[]>((resolve) => (answer = resolve));
      await accept();
      s.wallet = { wallet: "later" };
      s.views.acceptOffer = view({ review: { fee: { likely: 9n, max: 9n }, steps: [] } });
      page.again();
      await new Promise((resolve) => setTimeout(resolve, 0));
      answer([]);
      await waitFor(() => expect(did.confirm).toHaveBeenCalledExactlyOnceWith(pressed, shown.review, expect.any(Function), expect.any(Function)));
    });

    it("should be accepted once its listing was removed on this page, which the index may still have", async () => {
      s.listed = () => [signed];
      open(await offer(), undefined, { isOnSale: true, listing: { tradeId: "own-1" } }, ["own-1"]);
      await accept();
      await waitFor(() => expect(did.confirm).toHaveBeenCalledOnce());
    });
  });

  it("should go straight to the sale with the permission given, and confirm it only at the exact amount", async () => {
    open(await offer());
    const dialog = within(await screen.findByTestId("shop-accept-confirm"));
    expect(names()).not.toContain("allowSales");
    expect(s.seen.at(-1)).toMatchObject({ action: { name: "acceptOffer", args: { marketplace: MARKET.toLowerCase(), token: { contract: LAND.toLowerCase(), tokenId: 7n }, price: BigInt(MANA(8)), trade: { sent: [{ beneficiary: SELLER, value: BigInt(MANA(8)) }] } } } });
    const accept = dialog.getByRole("button", { name: "Accept offer" });
    expect(accept).toBeDisabled();
    type("7");
    expect(accept).toBeDisabled();
    type("8");
    expect(screen.getByText("Fees and royalties, if any, are taken from the offer amount.")).toBeInTheDocument();
    fireEvent.click(accept);
    await waitFor(() => expect(did.confirm).toHaveBeenCalledOnce());
  });

  it("should say it was sold, and offer no other offer on it from this page", async () => {
    s.views.acceptOffer = view({ review: null, done: { kind: "sold", steps: [] }, txUrl: "https://etherscan.io/tx/0xb" });
    open(await offer());
    expect(await screen.findByTestId("shop-accept-done")).toHaveTextContent("for 8 MANA. Any fees and royalties came out of that amount before it reached your account.");
    expect(screen.getByTestId("shop-accept-done").querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
    expect(isOfferAcceptLocked(KEY)).toBe(true);
  });

  it("should hold the token while the sale is on its way, closed or not, and let it go once it failed", async () => {
    const first = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    did.confirm.mockImplementation(async () => {
      s.views.acceptOffer = view({ review: null, busy: true, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "accept", state: "sent" }] } });
      first.again();
      return false;
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByRole("dialog", { name: "Accepting the offer" })).toBeInTheDocument();
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    s.views.acceptOffer = view({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "accept", state: "failed", fee: 1n }] } });
    first.again();
    await waitFor(() => expect(isOfferAcceptLocked(KEY)).toBe(false));
  });

  it("should send nothing while another offer on the token is being accepted from this page", async () => {
    reserveOfferAccept(KEY);
    open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("is being accepted from this page");
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should keep holding the token when closed before it is known how the sale ended", async () => {
    const first = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    did.confirm.mockImplementation(async () => {
      s.views.acceptOffer = view({ review: null, send: { kind: "unconfirmed", steps: [{ step: "accept", state: "sent" }] } });
      first.again();
      return false;
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await screen.findByRole("dialog", { name: "Not confirmed yet" });
    first.unmount();
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    s.views.acceptOffer = view();
    did.confirm.mockClear();
    open(await offer((t) => t, { id: "b-2", tradeId: "t-2" }));
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("is being accepted from this page");
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should end the hold it left when it is opened again and its sale failed", async () => {
    const bid = await offer();
    expect(reserveOfferAccept(KEY, { offer: "t-1" })).not.toBeNull();
    s.views.acceptOffer = view({ review: null, send: { kind: "unconfirmed" } });
    const page = open(bid);
    await screen.findByRole("dialog", { name: "Not confirmed yet" });
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    s.views.acceptOffer = view({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "accept", state: "failed", fee: 1n }] } });
    page.again();
    await waitFor(() => expect(isOfferAcceptLocked(KEY)).toBe(false));
  });

  it.each<[string, () => void, RegExp]>([
    ["was cancelled", () => (s.states = { acceptOffer: { kind: "ended", cause: "offer-ended" } }), /no longer available/],
    ["lost its funds", () => (s.states = { acceptOffer: { kind: "ended", cause: "bidder-short" } }), /The buyer can't pay this offer right now/],
    ["can't be read", () => (s.states = { acceptOffer: { kind: "unknown" } }), /We couldn't check this offer/],
  ])("should pay for no permission when the offer %s with the dialog open", async (_, change, text) => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    open(await offer());
    const allow = await screen.findByRole("button", { name: "Authorize" });
    change();
    fireEvent.click(allow);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(text);
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should send no permission once its dialog closed while the offer was read again", async () => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    const page = open(await offer());
    fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
    page.unmount();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should send no permission once the switch goes off while the offer is read again", async () => {
    const needed = { kind: "unknown", needs: "permission" };
    s.states = { acceptOffer: needed };
    const page = open(await offer());
    const allow = await screen.findByRole("button", { name: "Authorize" });
    let answer: (state: object) => void = () => {};
    s.states = { acceptOffer: new Promise((resolve) => (answer = resolve)) };
    fireEvent.click(allow);
    s.on = false;
    page.again();
    answer(needed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(did.confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent("isn't available right now");
  });

  it("should keep a permission on its way on screen when the switch goes off, and ask for no new one", async () => {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    const page = open(await offer());
    await screen.findByTestId("shop-allow-confirm");
    s.views.allowSales = view({ review: null, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "allow", state: "sent" }] } });
    s.on = false;
    page.again();
    expect(screen.getByRole("dialog")).not.toHaveTextContent("isn't available right now");
    expect(screen.queryByTestId("shop-accept-blocked")).toBeNull();
    s.views.allowSales = view();
    page.again();
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("isn't available right now");
  });

  const movedFee = () => view({ review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "allow", state: "waiting" }] } });
  /** On the permission's step, waiting for its new fee to be confirmed. */
  async function atMovedFee() {
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    const page = open(await offer());
    await screen.findByTestId("shop-allow-confirm");
    s.views.allowSales = movedFee();
    page.again();
    return { page, confirm: await screen.findByRole("button", { name: /Confirm/ }) };
  }

  it("should pay a permission's new fee only for an offer still there", async () => {
    const { confirm } = await atMovedFee();
    s.states = { acceptOffer: { kind: "ended", cause: "offer-ended" } };
    fireEvent.click(confirm);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(/no longer available/);
    expect(did.confirmFee).not.toHaveBeenCalled();
  });

  it("should pay a permission's new fee with the wallet of the press", async () => {
    const pressed = { wallet: "pressed" };
    s.wallet = pressed;
    const { confirm } = await atMovedFee();
    fireEvent.click(confirm);
    s.wallet = { wallet: "later" };
    await waitFor(() => expect(did.confirmFee).toHaveBeenCalledExactlyOnceWith(pressed, expect.any(Function)));
  });

  it("should not ask for a permission's new fee once the switch goes off", async () => {
    const { page } = await atMovedFee();
    s.on = false;
    page.again();
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("isn't available right now");
  });

  it.each([
    ["let the token go when nothing was sent", false],
    ["keep the token when it was sent", true],
  ])("should, closed before it is known whether its sale went out, %s", async (_, went) => {
    const kept: object[] = [];
    const page = open(await offer(), { records: { show: () => kept } } as never);
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    let end: () => void = () => {};
    did.confirm.mockImplementation(async () => {
      s.views.acceptOffer = view({ busy: true });
      page.again();
      await new Promise<void>((resolve) => (end = resolve));
      return went;
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled());
    page.unmount();
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    const { purchaseKey } = await import("../ethereum/venue");
    if (went) kept.push({ purchase: purchaseKey(s.seen.at(-1) as never, 1), sentAt: Date.now() });
    end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOfferAcceptLocked(KEY)).toBe(went);
  });

  it("should keep the token while a new fee waits to be confirmed, and let it go once closed there", async () => {
    const page = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    did.confirm.mockImplementation(async () => {
      s.views.acceptOffer = view({ review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } });
      page.again();
      return false;
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await waitFor(() => expect(screen.queryByTestId("shop-accept-confirm")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    page.unmount();
    expect(isOfferAcceptLocked(KEY)).toBe(false);
  });

  it.each([
    ["when it did", true],
    ["when it didn't", false],
  ])("should, closed before it is known whether its new fee sent it, keep the token only %s", async (_, went) => {
    const kept: object[] = [];
    const page = open(await offer(), { records: { show: () => kept } } as never);
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    const moved = view({ review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } });
    did.confirm.mockImplementation(async () => ((s.views.acceptOffer = moved), page.again(), false));
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    let end: () => void = () => {};
    did.confirmFee.mockImplementation(async () => {
      s.views.acceptOffer = { ...moved, busy: true };
      page.again();
      await new Promise<void>((resolve) => (end = resolve));
      return went;
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm the new fee" }));
    await waitFor(() => expect(did.confirmFee).toHaveBeenCalledOnce());
    page.unmount();
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    const { purchaseKey } = await import("../ethereum/venue");
    if (went) kept.push({ purchase: purchaseKey(s.seen.at(-1) as never, 1), sentAt: Date.now() });
    end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOfferAcceptLocked(KEY)).toBe(went);
  });

  it("should not let go, once closed, a token that its offer opened again is still accepting", async () => {
    const env = { records: { show: () => [] } } as never;
    const first = open(await offer(), env);
    await screen.findByTestId("shop-accept-confirm");
    type("8");
    let end: () => void = () => {};
    did.confirm.mockImplementation(async () => {
      s.views.acceptOffer = view({ busy: true });
      first.again();
      await new Promise<void>((resolve) => (end = resolve));
      return false;
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Accept offer" })).toBeDisabled());
    first.unmount();
    const second = open(await offer(), env);
    await screen.findByTestId("shop-accept-confirm");
    s.views.acceptOffer = view({ review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } });
    second.again();
    end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOfferAcceptLocked(KEY)).toBe(true);
    // It ends with the dialog that has it now.
    second.unmount();
    expect(isOfferAcceptLocked(KEY)).toBe(false);
  });

  it("should say that an earlier send it takes the place of can still go through", async () => {
    const page = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    expect(screen.queryByTestId("shop-accept-replaces")).toBeNull();
    s.views.acceptOffer = view({ review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: [], replaces: true } });
    page.again();
    expect(screen.getByTestId("shop-accept-replaces")).toHaveTextContent("An earlier sale or transfer of this item hasn't shown up on the network. Accepting this offer replaces it, but the earlier one could still go through instead.");
  });

  it("should ask for nothing while a transfer of the token may still go through", async () => {
    s.rival = { hash: `0x${"ab".repeat(32)}`, earlierTransfer: true };
    s.states = { acceptOffer: { kind: "unknown", needs: "permission" } };
    open(await offer());
    expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
    expect(s.seen).toEqual([]);
    s.rival = null;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByTestId("shop-allow-confirm")).toBeInTheDocument();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["that the token left the account once the transfer went through", { kind: "ended", cause: "moved" }, "This isn't in your account anymore."],
    ["that the offer couldn't be checked when it can't be read", { kind: "unknown" }, "We couldn't check this offer. Try again in a moment."],
  ])("should say %s, not that it still waits for that transfer", async (_, state, says) => {
    s.rival = { hash: `0x${"ab".repeat(32)}`, earlierTransfer: true };
    // An acceptance the network turned down: a refusal says no more that nothing was sent.
    const reverted = { purchase: `1:action:acceptOffer:${MARKET.toLowerCase()}:${LAND.toLowerCase()}:7:0x${"cd".repeat(32)}`, step: "buy", attempt: "a-1", hash: `0x${"cd".repeat(32)}`, nonce: 3, maxFee: "1", sentAt: Date.now(), outcome: "reverted", settledAt: Date.now() };
    open(await offer(), { records: { show: () => [reverted] } } as never);
    expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
    s.rival = null;
    s.states = { acceptOffer: state };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(says);
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
    expect(s.seen).toEqual([]);
  });

  it("should say that it is checking, not that it still waits for that transfer, while a check that failed is done again", async () => {
    s.rival = { hash: `0x${"ab".repeat(32)}`, earlierTransfer: true };
    open(await offer());
    await screen.findByRole("dialog", { name: "Another transaction is on its way" });
    s.rival = null;
    s.states = { acceptOffer: { kind: "unknown" } };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    const retry = await screen.findByRole("button", { name: "Try again" });
    let answer = () => {};
    s.trade = new Promise<void>((resolve) => (answer = resolve));
    s.states = { acceptOffer: { kind: "live" } };
    fireEvent.click(retry);
    expect(await screen.findByText("Checking the offer…")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Another transaction is on its way" })).toBeNull();
    answer();
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
    expect(names()).not.toContain("allowSales");
  });

  it("should say that another send goes first when the sender finds one", async () => {
    s.views.acceptOffer = view({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, send: { kind: "failed", reason: "rejected", steps: [{ step: "accept", state: "waiting" }] } });
    open(await offer());
    expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalled();
  });

  it("should say that another send goes first over a failure whose turned-down step was kept, link it and look again", async () => {
    s.views.acceptOffer = view({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: "https://etherscan.io/tx/0xf", send: { kind: "failed", reason: "reverted", steps: [{ step: "accept", state: "failed", fee: 1n }] } });
    open(await offer());
    expect(await screen.findByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalled();
  });

  it("should say that another send goes first over a new fee a read finds behind it, with no fee to confirm, and look again", async () => {
    s.views.acceptOffer = view({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: null, send: { kind: "fee-moved", steps: [{ step: "accept", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
    open(await offer());
    expect(await screen.findByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalled();
  });

  it("should ask for nothing after a reload while another offer it accepted for the token may still go through", async () => {
    s.rival = { hash: "0x1", earlierTransfer: false };
    const kept = [{ hash: "0x1" }];
    open(await offer(), { records: { show: () => kept } } as never);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("You accepted another offer for this item, and it may still go through.");
    expect(s.asked).toEqual([kept, expect.stringContaining(`1:action:acceptOffer:${MARKET.toLowerCase()}:${LAND.toLowerCase()}:7:0x`)]);
    expect(s.seen).toEqual([]);
    s.rival = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
  });

  it("should not say that nothing was sent once an acceptance of an offer for the token was", async () => {
    s.states = { acceptOffer: { kind: "ended", cause: "bidder-short" } };
    const failed = { purchase: `1:action:acceptOffer:${MARKET.toLowerCase()}:${LAND.toLowerCase()}:7:0x${"cd".repeat(32)}`, hash: "0x1", outcome: "reverted", sentAt: 1 };
    open(await offer(), { records: { show: () => [failed] } } as never);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("The buyer can't pay this offer right now.");
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
  });

  it("should follow one this browser sent, whatever the chain says of the offer since", async () => {
    s.sent = [{ outcome: undefined }];
    s.states = { acceptOffer: { kind: "ended", cause: "offer-ended" } };
    s.views.acceptOffer = view({ review: null, send: { kind: "unconfirmed" } });
    open(await offer());
    expect(await screen.findByRole("dialog", { name: "Not confirmed yet" })).toBeInTheDocument();
  });

  it("should let no new ETH be bought for the sale once the token is reported", async () => {
    const { again } = open(await offer());
    await screen.findByTestId("shop-accept-confirm");
    expect(s.funding).toMatchObject({ stopped: false });
    told = true;
    again();
    expect(s.funding).toMatchObject({ stopped: true });
  });

  it.each(["confirm", "confirmFee"] as const)("should stop the sale after %s once the page learns that the token is reported", async (which) => {
    if (which === "confirmFee") s.views.acceptOffer = view({ review: null, send: { kind: "fee-moved", confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: ETH.balance, steps: [{ step: "accept", state: "waiting" }] } });
    const { again } = open(await offer());
    if (which === "confirm") {
      await screen.findByTestId("shop-accept-confirm");
      type("8");
      fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    } else fireEvent.click(await screen.findByRole("button", { name: "Confirm the new fee" }));
    await waitFor(() => expect(did[which]).toHaveBeenCalledOnce());
    const holds = did[which].mock.calls[0]!.at(-1) as () => boolean;
    expect(holds()).toBe(true);
    told = true;
    again();
    expect(holds()).toBe(false);
  });

  it("should follow one sent from this page once its offer can't be accepted any more", async () => {
    const bid = await offer();
    const { unmount } = open(bid);
    await screen.findByTestId("shop-accept-confirm");
    unmount();
    // Its trade is gone from the node, and the acceptance is on its way.
    setShopClient(fakeShop([], { signer: SELLER }).client);
    s.sent = [{ outcome: undefined }];
    s.views.acceptOffer = view({ review: null, send: { kind: "unconfirmed" } });
    open(bid);
    expect(await screen.findByRole("dialog", { name: "Not confirmed yet" })).toBeInTheDocument();
  });

  it.each<[string, unknown, RegExp]>([
    ["it isn't open any more", { kind: "ended", cause: "offer-ended" }, /no longer available/],
    ["the buyer can't pay it", { kind: "ended", cause: "bidder-short" }, /The buyer can't pay this offer right now/],
    ["its marketplace is paused", { kind: "ended", cause: null }, /can't be accepted right now/],
  ])("should say why, and ask for no permission, when %s", async (_, state, text) => {
    s.states = { acceptOffer: state };
    open(await offer());
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(text);
    expect(s.seen).toEqual([]);
  });

  it.each<[string, (trade: Trade) => Trade, Partial<Bid>, RegExp]>([
    ["another signature than its bidder's", (t) => ({ ...t, signature: `0x${"ab".repeat(64)}1b` }), {}, /changed since this page loaded, or can't be checked/],
    ["another price than its row", (t) => t, { price: MANA(9) }, /changed since this page loaded/],
    ["conditions of its own", (t) => ({ ...t, checks: { ...t.checks, allowedRoot: `0x${"12".repeat(32)}` } }), {}, /conditions the Shop can't meet/],
    ["a proof its bidder didn't sign", (t) => ({ ...t, checks: { ...t.checks, allowedProof: [`0x${"12".repeat(32)}`] } }), {}, /conditions the Shop can't meet/],
    ["more than one use", (t) => ({ ...t, checks: { ...t.checks, uses: 2 } }), {}, /conditions the Shop can't meet/],
    ["another date than its row", (t) => t, { expiresAt: Date.now() + 3_600_000 }, /changed since this page loaded/],
    ["a date that passed", (t) => ({ ...t, checks: { ...t.checks, expiration: PASSED } }), { expiresAt: PASSED }, /no longer available/],
    ["the account's own signature", (t) => t, { bidder: SELLER }, /can't be accepted/],
    ["no signed trade, as the older kind", (t) => t, { tradeId: undefined }, /can't be checked/],
  ])("should take nothing for an offer with %s", async (_, change, row, text) => {
    open(await offer(change, row));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(text);
    expect(s.seen).toEqual([]);
  });

  it("should ask for nothing for a signature only the contract refuses", async () => {
    // Each recovers the bidder off chain, as the node and the page do.
    for (const twist of [zeroOrOne, highS]) {
      const bid = await offer((t) => ({ ...t, signature: twist(t.signature) }));
      await expect(prepareAcceptance(bid, token(), SELLER)).rejects.toThrow(OfferMismatchError);
    }
  });

  it("should prepare nothing of the account's own offer", async () => {
    const bid = await offer();
    await expect(prepareAcceptance(bid, token(), SELLER)).resolves.toHaveProperty("accept");
    await expect(prepareAcceptance(bid, token(), bid.bidder)).rejects.toThrow(OfferMismatchError);
  });

  it("should review nothing with the switch off", async () => {
    s.on = false;
    s.states.acceptOffer = { kind: "unknown", needs: "permission" };
    open(await offer());
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("isn't available right now");
    expect(s.seen).toEqual([]);
  });

  it("should offer to read it again when the chain didn't answer", async () => {
    s.states.acceptOffer = { kind: "unknown" };
    open(await offer());
    await screen.findByText(/We couldn't check this offer/);
    // What can't be read never costs the permission.
    expect(s.seen).toEqual([]);
    s.states.acceptOffer = { kind: "live" };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
  });
});
