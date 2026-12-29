// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import type { BidAsset } from "@shop/market/lib/api";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { LEGACY_BID_ROW, MADE_BIDS } from "../fixtures";
import { markOfferCancelled, offerKey, reserveOfferCancel, resetCancelledOffersForTests } from "../store/cancelledOffers";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const s = vi.hoisted(() => ({ capable: true, kind: "web2", trades: false, away: null as "web3" | null }));
vi.mock("../emailTrading", () => ({ useEmailTrading: () => "off", useTradesOnEthereum: () => s.trades, useTradesAfterSignIn: () => false }));
vi.mock("../ethereum/capability", () => ({ useEthereumByEmail: () => s.capable }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT, session: { kind: s.kind, account: ACCOUNT }, host: { signerAway: () => s.away } }) }));
vi.mock("./CancelEthereumOffer", () => ({ CancelEthereumOffer: ({ bid, item }: { bid: { tradeId: string }; item: { name: string } }) => <><p>cancelling {bid.tradeId}</p><p>item: {item.name}</p></> }));

const { default: BidRow } = await import("./BidRow");

const ON_ETHEREUM = { ...MADE_BIDS[0]!, bidder: ACCOUNT, chainId: 1 as const, network: "ETHEREUM", tradeContractAddress: latestOffChainMarketplace(1).address, contractAddress: landNetwork(1).land };
const client = new QueryClient();
/** The row of the bid `over` makes of the Ethereum one, as My items draws it. */
const row = (over: object = {}, asset?: BidAsset | null) => (
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <ul>
        <BidRow bid={{ ...ON_ETHEREUM, ...over } as never} asset={asset} viewer={ACCOUNT} />
      </ul>
    </MemoryRouter>
  </QueryClientProvider>
);
const mount = (over: object = {}, asset?: BidAsset | null) => render(row(over, asset));
const cancel = () => screen.getByRole("button", { name: "Cancel bid" });

describe("BidRow, for an offer an email account got on Ethereum", () => {
  const got = { bidder: `0x${"b2".repeat(20)}`, seller: ACCOUNT };
  const review = () => screen.queryByRole("link", { name: /review/i });

  beforeEach(() => {
    Object.assign(s, { capable: true, kind: "web2", trades: true });
    onTestFinished(() => void (s.trades = false));
  });

  it("should lead to where it is accepted while the account may sell there", () => {
    mount(got);
    expect(review()).toHaveAttribute("href", expect.stringContaining(`/token/${ON_ETHEREUM.contractAddress}/${ON_ETHEREUM.tokenId}/bids`));
    cleanup();
    s.trades = false;
    mount(got);
    expect(review()).toBeNull();
  });

  it("should not for one of the older kind, which another contract takes", () => {
    mount({ ...got, tradeId: undefined, tradeContractAddress: undefined, bidAddress: `0x${"b9".repeat(20)}` });
    expect(review()).toBeNull();
  });

  it("should lead there for either kind when it came in with a wallet that isn't here, which the page asks to connect", () => {
    Object.assign(s, { trades: false, away: "web3" });
    onTestFinished(() => void (s.away = null));
    mount(got);
    expect(review()).toHaveAttribute("href", expect.stringContaining(`/token/${ON_ETHEREUM.contractAddress}/${ON_ETHEREUM.tokenId}/bids`));
    cleanup();
    mount({ ...got, tradeId: undefined, tradeContractAddress: undefined, bidAddress: `0x${"b9".repeat(20)}` });
    expect(review()).not.toBeNull();
  });
});

describe("BidRow, for an email account's offer on Ethereum", () => {
  beforeEach(() => {
    s.capable = true;
    s.kind = "web2";
  });

  it.each([
    ["a LAND", {}],
    ["a used NAME, though it can make no other there", { contractAddress: landNetwork(1).nameRegistrar }],
  ])("should open the dialog with its fee before cancelling one on %s", (_what, over) => {
    mount(over);
    fireEvent.click(cancel());
    expect(screen.getByText(`cancelling ${ON_ETHEREUM.tradeId}`)).toBeInTheDocument();
  });

  it.each<[string, BidAsset | null | undefined, string]>([
    ["the item's name", { name: "Corner", image: "", rarity: null, category: "parcel", issuedId: null }, "Corner"],
    ["a NAME with its domain", { name: "ada", image: "", rarity: null, category: "ens", issuedId: null }, "ada.dcl.eth"],
    ["its number while the item is still read", undefined, `Token #${ON_ETHEREUM.tokenId}`],
    ["its number when nobody knows the item", null, `Token #${ON_ETHEREUM.tokenId}`],
  ])("should name what it cancels in the dialog by %s, and cancel the bid's own trade", (_what, asset, name) => {
    mount({}, asset);
    // Nothing links to an item that is still being read.
    expect(screen.queryAllByRole("link").some((link) => link.getAttribute("href")?.includes(`/token/${ON_ETHEREUM.contractAddress}/`))).toBe(asset !== undefined);
    fireEvent.click(cancel());
    expect(screen.getByText(`item: ${name}`)).toBeInTheDocument();
    expect(screen.getByText(`cancelling ${ON_ETHEREUM.tradeId}`)).toBeInTheDocument();
  });

  it("should show a stored offer in dollars as dollars, and let it be cancelled", () => {
    mount({ price: (100n * 10n ** 18n).toString(), priceInUsd: true, chainId: 137, network: "MATIC" });
    expect(screen.getByText("$100.00")).not.toHaveAttribute("title");
    expect(screen.queryByText("100")).toBeNull();
    expect(cancel()).toBeInTheDocument();
  });

  it("should keep a classic bid placed after a cancelled one open, though its row id is the same", () => {
    onTestFinished(resetCancelledOffersForTests);
    s.kind = "web3";
    const cancelled = { ...LEGACY_BID_ROW, bidder: ACCOUNT };
    markOfferCancelled(offerKey(cancelled));
    mount(cancelled);
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    cleanup();
    mount({ ...cancelled, blockchainId: `0x${"34".repeat(32)}` });
    expect(screen.queryByText("Cancelled")).not.toBeInTheDocument();
    expect(cancel()).toBeInTheDocument();
  });

  it("should say that it was cancelled, and offer no second cancel, while the list still has it", () => {
    onTestFinished(resetCancelledOffersForTests);
    markOfferCancelled(ON_ETHEREUM.tradeId!);
    mount();
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel bid" })).not.toBeInTheDocument();
  });

  it("should say that its cancellation is pending, and offer no second one, while how it ended isn't known", () => {
    onTestFinished(resetCancelledOffersForTests);
    reserveOfferCancel(offerKey(ON_ETHEREUM))!.sent();
    mount();
    expect(screen.getByText("Cancel pending")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel bid" })).not.toBeInTheDocument();
  });

  it("should keep cancelling the bid it opened with when a refresh puts another one in its row", () => {
    onTestFinished(resetCancelledOffersForTests);
    // The next bid of the same bidder on the same token: My items keys its row by the same id.
    const next = { tradeId: "t-next" };
    const { rerender } = mount();
    fireEvent.click(cancel());
    rerender(row(next));
    expect(screen.getByText(`cancelling ${ON_ETHEREUM.tradeId}`)).toBeInTheDocument();
    expect(screen.queryByText("cancelling t-next")).not.toBeInTheDocument();
    // The first one ends cancelled while the row shows the next, which stays open.
    markOfferCancelled(offerKey(ON_ETHEREUM));
    rerender(row(next));
    expect(screen.queryByText("Cancelled")).not.toBeInTheDocument();
    expect(cancel()).toBeEnabled();
    expect(screen.getByText(`cancelling ${ON_ETHEREUM.tradeId}`)).toBeInTheDocument();
  });

  it.each([
    ["it can't pay on Ethereum", () => void (s.capable = false), {}],
    ["the offer is a classic one, which isn't a trade", () => {}, { tradeId: undefined, tradeContractAddress: undefined, bidAddress: `0x${"b9".repeat(20)}` }],
  ])("should not offer it when %s", (_when, arrange, over) => {
    arrange();
    mount(over);
    expect(cancel()).toBeDisabled();
  });
});
