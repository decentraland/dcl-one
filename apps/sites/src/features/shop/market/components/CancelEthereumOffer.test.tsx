// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Bid } from "@shop/market/lib/api";
import type { EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import { resetCancelledOffersForTests, useCancelledOffers } from "../store/cancelledOffers";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const MANA = 10n ** 18n;
const TRADE = { id: "trade-1", signature: "0xsigned" };
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[], funding: { dialog: null as unknown, onBuyEth: undefined as undefined | (() => void) } }));
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), s.view) }));
vi.mock("../../mana/useEthereumFunding", () => ({ useEthereumFunding: () => ({ ...s.funding, onItsWay: { mana: false, eth: false } }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT }) }));
const fetchTrade = vi.hoisted(() => vi.fn());
vi.mock("../lib/trades", async (original) => ({ ...(await original<object>()), fetchTrade }));

const { CancelEthereumOffer } = await import("./CancelEthereumOffer");

const BID = { id: "bid-1", tradeId: "trade-1", bidder: ACCOUNT, price: (120n * MANA).toString(), expiresAt: Date.UTC(2026, 11, 23, 12), chainId: 1, contractAddress: `0x${"f8".repeat(20)}`, tokenId: "42" } as unknown as Bid;
const ETH = { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n };
let did: { refresh: ReturnType<typeof vi.fn>; confirm: ReturnType<typeof vi.fn> };
const show = (over: Partial<Record<keyof EthereumPurchaseView, unknown>> = {}) => {
  s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: {}, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, confirmFee: vi.fn(), ...did, ...over };
};
beforeEach(() => {
  did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => false) };
  s.seen = [];
  s.funding = { dialog: null, onBuyEth: undefined };
  resetCancelledOffersForTests();
  fetchTrade.mockReset().mockResolvedValue(TRADE);
  show();
});

/** What the pages are told of the offers cancelled here. */
const Known = () => <output data-testid="known">{[...useCancelledOffers()].join()}</output>;

async function mount(bid = BID) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidated = vi.spyOn(client, "invalidateQueries");
  const tree = () => (
    <QueryClientProvider client={client}>
      <Known />
      <CancelEthereumOffer bid={bid} item={{ name: "Parcel 1,2", kind: "LAND" }} onClose={onClose} />
    </QueryClientProvider>
  );
  const view = render(tree());
  await act(async () => {});
  return { onClose, invalidated, update: () => view.rerender(tree()) };
}

describe("CancelEthereumOffer", () => {
  it("should cancel the very trade that was signed, only once its fee is confirmed", async () => {
    await mount();
    const dialog = await screen.findByTestId("cancel-offer");
    expect(dialog).toHaveTextContent("120");
    expect(dialog).toHaveTextContent("at no cost");
    expect(s.seen.at(-1)).toEqual({ kind: "cancel", trade: TRADE, item: { name: "Parcel 1,2", kind: "LAND" } });
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel the offer" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should show the dollars of a stored offer set in them, never as MANA", async () => {
    await mount({ ...BID, priceInUsd: true });
    const dialog = await screen.findByTestId("cancel-offer");
    expect(within(dialog).getByText("$120.00")).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("120 MANA");
  });

  it("should send nothing without the ETH for its fee, and sell some where a card can", async () => {
    s.funding.onBuyEth = vi.fn();
    show({ funds: { mana: { needed: 0n, balance: 0n }, eth: { ...ETH, balance: 0n } } });
    await mount();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the offer" }));
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Buy ETH" }));
    expect(s.funding.onBuyEth).toHaveBeenCalledOnce();
  });

  it("should offer to read the offer again when it couldn't be", async () => {
    fetchTrade.mockRejectedValueOnce(new Error("down"));
    await mount();
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByTestId("cancel-offer")).not.toBeInTheDocument();
    await act(async () => fireEvent.click(again));
    expect(await screen.findByTestId("cancel-offer")).toBeInTheDocument();
  });

  it("should send nothing from a browser that can't keep it", async () => {
    show({ review: null, historyBlocked: true });
    await mount();
    expect(await screen.findByRole("dialog", { name: "Can't send this here" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel the offer" })).not.toBeInTheDocument();
  });

  it("should stay open while it is being sent", async () => {
    show({ send: { kind: "sending", steps: [{ step: "cancel", state: "waiting" }] }, mustStayOpen: true });
    const { onClose } = await mount();
    expect(await screen.findByRole("dialog", { name: "Cancelling your offer" })).toBeInTheDocument();
    for (const button of screen.queryAllByRole("button", { name: /close/i })) fireEvent.click(button);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("should say so when the chain says it is cancelled, and have the pages read again once it is closed", async () => {
    const { onClose, invalidated, update } = await mount();
    show({ done: { kind: "cancelled", steps: [] } });
    update();
    expect(await screen.findByRole("dialog", { name: "Offer cancelled" })).toBeInTheDocument();
    expect(screen.getByTestId("known")).toHaveTextContent("trade-1");
    expect(invalidated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledOnce();
    for (const key of ["bids-by-asset", "bids-by-address", "open-offers"]) expect(invalidated).toHaveBeenCalledWith({ queryKey: [key] });
  });

  it("should say that the seller took it first, and not that it was cancelled", async () => {
    show({ send: { kind: "failed", reason: "rejected", cause: "accepted", steps: [{ step: "cancel", state: "waiting" }] } });
    await mount();
    expect(await screen.findByText(/The seller already accepted this offer/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Offer cancelled" })).not.toBeInTheDocument();
  });
});
