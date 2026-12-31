// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Bid } from "@shop/market/lib/api";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import type { EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import type { Trade } from "../lib/trades";
import { resetCancelledOffersForTests, useCancelledOffers } from "../store/cancelledOffers";

const KEY = privateKeyToAccount(generatePrivateKey());
const ACCOUNT = KEY.address.toLowerCase();
const MANA = 10n ** 18n;
const LAND = `0x${"f8".repeat(20)}`;
const OTHER = `0x${"0d".repeat(20)}`;
const MARKET = latestOffChainMarketplace(1);
const EXPIRES = Date.UTC(2026, 11, 23, 12);
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[], funding: { dialog: null as unknown, onBuyEth: undefined as undefined | (() => void) } }));
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), s.view) }));
vi.mock("../../mana/useEthereumFunding", () => ({ useEthereumFunding: () => ({ ...s.funding, onItsWay: { mana: false, eth: false } }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT }) }));
const fetchTrade = vi.hoisted(() => vi.fn());
vi.mock("../lib/trades", async (original) => ({ ...(await original<object>()), fetchTrade }));

const { CancelEthereumOffer } = await import("./CancelEthereumOffer");
const { tradeTypedData, TradeNotFoundError } = await import("../lib/trades");

/** The account's offer as the node serves it, signed as `signedAs` says, then changed by `served`. */
async function offer(signedAs: Partial<Trade> = {}, served: Partial<Trade> = {}): Promise<Trade> {
  const trade = {
    id: "trade-1",
    contract: MARKET.address,
    signer: ACCOUNT,
    type: "bid",
    network: "ETHEREUM",
    chainId: 1,
    checks: { uses: 1, expiration: EXPIRES, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
    sent: [{ assetType: 1, contractAddress: manaToken(1).address, amount: (120n * MANA).toString(), extra: "" }],
    received: [{ assetType: 3, contractAddress: LAND, tokenId: "42", extra: "", beneficiary: ACCOUNT }],
    ...signedAs,
  } as unknown as Trade;
  return { ...trade, signature: await KEY.signTypedData(tradeTypedData(trade, MARKET) as never), ...served } as Trade;
}
const TRADE = await offer();
const DOLLARS = [{ assetType: 2, contractAddress: OTHER, amount: (120n * MANA).toString(), extra: "" }] as unknown as Trade["sent"];

const BID = { id: "bid-1", tradeId: "trade-1", bidder: ACCOUNT, price: (120n * MANA).toString(), expiresAt: EXPIRES, chainId: 1, contractAddress: LAND, tokenId: "42", tradeContractAddress: MARKET.address, fingerprint: "" } as unknown as Bid;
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
    fetchTrade.mockResolvedValue(await offer({ sent: DOLLARS }));
    await mount({ ...BID, priceInUsd: true });
    const dialog = await screen.findByTestId("cancel-offer");
    expect(within(dialog).getByText("$120.00")).toBeInTheDocument();
    expect(within(dialog).getByText(/^This offer is set in dollars\./)).toHaveTextContent("This offer is set in dollars. You pay that value in MANA.");
    expect(dialog).not.toHaveTextContent("120 MANA");
    // Signed at another address than MANA's: what is cancelled is the trade as it was signed, and nothing can change it.
    const { trade } = s.seen.at(-1) as { trade: Trade };
    expect(trade.sent).toEqual(DOLLARS);
    expect(Object.isFrozen(trade)).toBe(true);
  });

  it("should not explain a price in MANA", async () => {
    await mount();
    expect(await screen.findByTestId("cancel-offer")).not.toHaveTextContent("dollars");
  });

  it.each<[string, () => Promise<Trade>]>([
    ["another amount", () => offer({ sent: [{ ...TRADE.sent[0]!, amount: (121n * MANA).toString() }] as never })],
    ["another token", () => offer({ received: [{ ...TRADE.received[0]!, tokenId: "43" }] as never })],
    ["dollars", () => offer({ sent: DOLLARS })],
    ["another date", () => offer({ checks: { ...TRADE.checks, expiration: EXPIRES + 1_000 } })],
    ["another signer", () => offer({}, { signer: OTHER })],
    ["another marketplace", () => offer({}, { contract: deployedOffChainMarketplaces(1)[1]!.address })],
    ["the signature of other terms", async () => ({ ...TRADE, signature: (await offer({ checks: { ...TRADE.checks, uses: 2 } })).signature })],
  ])("should cancel nothing when the trade read has %s than its row", async (_what, served) => {
    fetchTrade.mockResolvedValue(await served());
    await mount();
    expect(await screen.findByText("We couldn't confirm that this is the offer you signed. Refresh to check it again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("cancel-offer")).not.toBeInTheDocument();
    expect(s.seen.every((purchase) => purchase === null)).toBe(true);
  });

  it("should not say that nothing was sent when the offer can't be read, and read it again on another try", async () => {
    fetchTrade.mockRejectedValue(new Error("down"));
    await mount();
    expect(await screen.findByText("This offer couldn't be read. Try again in a moment.")).toBeInTheDocument();
    fetchTrade.mockResolvedValue(TRADE);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("cancel-offer")).toBeInTheDocument();
  });

  it("should say that the offer isn't open any more when it is gone, and have the pages read it again", async () => {
    fetchTrade.mockRejectedValue(new TradeNotFoundError("trade-1"));
    const { onClose, invalidated } = await mount();
    expect(await screen.findByText("This offer isn't open any more, so there's nothing left to cancel.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(invalidated.mock.calls.map(([filter]) => filter?.queryKey?.[0])).toEqual(expect.arrayContaining(["bids-by-asset", "bids-by-address", "open-offers"]));
    expect(did.confirm).not.toHaveBeenCalled();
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

  it("should say that another transaction goes first when the cancel couldn't go before it, link it and look again", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "cancel", state: "waiting" }] } });
    await mount();
    expect(await screen.findByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that another transaction goes first over a new fee a read finds behind it, with no fee to confirm", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: null, send: { kind: "fee-moved", steps: [{ step: "cancel", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
    await mount();
    expect(await screen.findByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that the seller took it first, and not that it was cancelled", async () => {
    show({ send: { kind: "failed", reason: "rejected", cause: "accepted", steps: [{ step: "cancel", state: "waiting" }] } });
    await mount();
    expect(await screen.findByText(/The seller already accepted this offer/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Offer cancelled" })).not.toBeInTheDocument();
  });
});
