// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { REMOTE_FLAG, primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { ShopApiError } from "@shop/api/client";
import { primeShopQuery, resetShopQueries } from "@shop/discovery/queryCache";
import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { landNetwork } from "@shop/land/contracts";
import { forgetSignIn, recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";
import { ethereumWalletNow, holdWallet, walletHeld, type EthereumWallet } from "../ethereum/capability";
import { SendRefusedError } from "../ethereum/sender";
import type { EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import { markOfferCancelled, resetCancelledOffersForTests } from "../store/cancelledOffers";
import type { BidSubject } from "./OfferDialog";
import { dateInputMs, dateInputValue } from "../pages/tokenActionUi";
import { formatDate } from "./kit";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const MANA = 10n ** 18n;
const NOW = Date.UTC(2026, 11, 16, 12);
/** The dialog's clock: `NOW` unless a test moves it. */
const clock = { now: NOW };
const FINGERPRINT = `0x${"ab".repeat(32)}` as const;
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[], open: 0n, mine: [] as unknown[], intents: [] as unknown[], buying: null as unknown }));
vi.mock("../../mana/useEthereumFunding", async (original) => {
  const { useEthereumFunding } = await original<typeof import("../../mana/useEthereumFunding")>();
  return { useEthereumFunding: (asked: Parameters<typeof useEthereumFunding>[0]) => ({ ...useEthereumFunding(asked), ...(asked.free && s.buying ? { dialog: s.buying } : {}) }) };
});
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), s.view) }));
vi.mock("../ethereum/lock", async (original) => ({ ...(await original<object>()), oneAtATime: (_a: string, _c: number, run: () => Promise<unknown>) => run() }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT, session: { kind: "web2", account: ACCOUNT }, host: { provider: () => ({ request: vi.fn() }) } }) }));
vi.mock("../../credits/hooks", async (original) => ({ ...(await original<object>()), useManaRate: () => ({ data: undefined }) }));
vi.mock("@dcl/one-ui/apps/shop/useShopProfiles", async (original) => ({ ...(await original<object>()), useProfile: () => null }));
const api = vi.hoisted(() => ({ open: vi.fn(), mine: vi.fn(), sign: vi.fn(), post: vi.fn(), trade: vi.fn(), estate: vi.fn(), nfts: vi.fn() }));
vi.mock("../purchase/offerAllowance", async (original) => ({ ...(await original<object>()), readOpenOffers: api.open }));
vi.mock("@shop/market/lib/api", async (original) => ({ ...(await original<object>()), fetchBidsByAsset: api.mine }));
vi.mock("../lib/trades", async (original) => ({ ...(await original<object>()), createBidTrade: api.sign, postTrade: api.post, fetchTrade: api.trade }));
vi.mock("@shop/land/estate", async (original) => ({ ...(await original<object>()), readEstateAsShown: api.estate }));
vi.mock("@/data/lib/auth/shop-client", () => ({ sitesShopClient: () => ({ market: { nfts: api.nfts } }) }));
vi.mock("@shop/market/lib/intentProvider", async (original) => ({ ...(await original<object>()), intentProvider: (_p: unknown, intent: unknown) => (s.intents.push(intent), { request: vi.fn() }) }));

const { EthereumOffer } = await import("./EthereumOffer");

const net = landNetwork(1);
const FUNDS = { mana: { needed: 80n * MANA, balance: 500n * MANA }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } };
const REVIEW = { allowanceLeft: null, spender: "the Marketplace", price: 80n * MANA, approve: 80n * MANA, fee: { likely: 10n ** 15n, max: 2n * 10n ** 15n }, steps: ["approve"] };
const DONE = { kind: "approved", steps: [] };
let did: { refresh: ReturnType<typeof vi.fn>; confirmWith: ReturnType<typeof vi.fn>; confirmFeeWith: ReturnType<typeof vi.fn> };
const show = (over: Partial<Record<keyof EthereumPurchaseView, unknown>> = {}) => {
  s.view = { funds: FUNDS, review: REVIEW, usd: {}, send: null, done: null, tryAgain: null, lost: false, dismiss: null, waitsForAnother: null, historyBlocked: false, txUrl: null, mustStayOpen: false, busy: false, ...did, ...over };
};
const bid = (over = {}) => ({ id: "bid-1", tradeId: "trade-1", bidder: ACCOUNT, price: (120n * MANA).toString(), expiresAt: NOW + 7 * 86_400_000, chainId: 1, contractAddress: net.land, tokenId: "42", ...over });

beforeEach(() => {
  clock.now = NOW;
  did = { refresh: vi.fn(async () => true), confirmWith: vi.fn(async () => true), confirmFeeWith: vi.fn(async () => true) };
  show();
  s.seen = [];
  s.intents = [];
  s.buying = null;
  for (const read of Object.values(api)) read.mockReset();
  api.open.mockResolvedValue(0n);
  api.mine.mockResolvedValue({ results: [], total: 0 });
  api.sign.mockResolvedValue({ signature: "0xsigned" });
  api.post.mockResolvedValue({ id: "trade-9" });
  api.estate.mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true });
});

async function mount(over: Partial<BidSubject> = {}, { strict = false, ...props }: { isOwner?: boolean; restMs?: number; strict?: boolean } = {}) {
  const onClose = vi.fn();
  const subject = { target: { contractAddress: net.land, chainId: 1, tokenId: "42" }, name: "Parcel 1,2", image: "", owner: null, href: "/x", ...over } as Parameters<typeof EthereumOffer>[0]["subject"];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <EthereumOffer subject={subject} isOwner={false} restMs={0} {...props} onClose={onClose} now={() => clock.now} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await act(async () => {});
  return { onClose, unmount: view.unmount, update: () => view.rerender(<QueryClientProvider client={client}><MemoryRouter><EthereumOffer subject={subject} isOwner={false} restMs={0} {...props} onClose={onClose} now={() => clock.now} /></MemoryRouter></QueryClientProvider>) };
}
const type = async (price = "80") => {
  fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: price } });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
};
const sendButton = () => screen.getByRole("button", { name: "Send offer" });
const send = async () => {
  await waitFor(() => expect(sendButton()).toBeEnabled());
  await act(async () => fireEvent.click(sendButton()));
};

describe("the wallet an offer is held to", () => {
  /** What the store answers of a confirmation held to `wallet`: its sender sends only while that is the account's wallet. */
  const storeAnswers = async (wallet: EthereumWallet | null) => {
    const confirmed = { account: ACCOUNT };
    holdWallet(confirmed, wallet);
    return walletHeld(confirmed, ACCOUNT);
  };
  /** The account signs in again while the offer's first check reads its open offers. */
  const signsInAgainOnTheCheck = () =>
    api.open.mockImplementationOnce(async () => {
      setThirdwebSession({ token: "token-for-the-test-5678", address: ACCOUNT });
      return 0n;
    });
  const FEE_MOVED = { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }], confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: 10n };

  beforeEach(() => {
    primeRemoteFlags({ [`dapps-${REMOTE_FLAG.ethereumByEmail}`]: true });
    recordSignIn(ACCOUNT, "managed");
    setThirdwebSession({ token: "token-for-the-test-1234", address: ACCOUNT });
    onTestFinished(() => {
      setThirdwebSession(null);
      forgetSignIn();
      primeRemoteFlags(null);
    });
    show({ review: null, done: DONE });
  });

  it("should be the one the account had when it pressed to send it", async () => {
    await mount();
    await type();
    await send();
    await waitFor(() => expect(s.intents).toHaveLength(1));
    expect(walletHeld(s.intents[0] as object, ACCOUNT)).toBe(true);
  });

  it("should stay that one when the account signs in again before the offer is signed", async () => {
    await mount();
    await type();
    // What the offer reads once it was pressed and before it is signed takes a while: meanwhile the account signs in again.
    did.refresh.mockImplementation(async () => {
      setThirdwebSession({ token: "token-for-the-test-5678", address: ACCOUNT });
      return true;
    });
    await send();
    await waitFor(() => expect(s.intents).toHaveLength(1));
    expect(did.refresh).toHaveBeenCalled();
    expect(walletHeld(s.intents[0] as object, ACCOUNT)).toBe(false);
  });

  it("should hold the approval to the review of the press, whatever is read again while the offer is checked", async () => {
    show();
    await mount();
    await type();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    // A safeguard: nothing in the form reads the review again during the check today.
    api.open.mockImplementationOnce(async () => {
      show({ review: { ...REVIEW, fee: { likely: 2n * 10n ** 15n, max: 4n * 10n ** 15n } } });
      return 0n;
    });
    await send();
    await waitFor(() => expect(did.confirmWith).toHaveBeenCalledOnce());
    expect(did.confirmWith.mock.calls[0]![1]).toBe(REVIEW);
    expect(screen.queryByTestId("shop-fee-updated")).toBeNull();
  });

  it("should say above its button that the fee was updated when that is why nothing was sent, until the next press", async () => {
    show();
    did.confirmWith.mockImplementation(async (_wallet: unknown, _reviewed: unknown, onUpdated: () => void) => (onUpdated(), false));
    await mount();
    await type();
    await send();
    const line = await screen.findByTestId("shop-fee-updated");
    expect(line).toHaveTextContent("We just updated the network fee, so nothing was sent. Check it and try again.");
    expect(screen.getByTestId("shop-fee-updated-status")).toHaveAttribute("role", "status");
    expect(line.compareDocumentPosition(sendButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    did.confirmWith.mockResolvedValue(false);
    await send();
    await waitFor(() => expect(did.confirmWith).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(screen.queryByTestId("shop-fee-updated")).toBeNull();
    expect(api.sign).not.toHaveBeenCalled();
  });
  it("should give the field an offer was sent from its focus back with the line, and count Enter held there once", async () => {
    show();
    did.confirmWith.mockImplementation(async (_wallet: unknown, _reviewed: unknown, onUpdated: () => void) => (onUpdated(), false));
    await mount();
    await type();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    const price = screen.getByLabelText<HTMLInputElement>("Offer amount");
    price.focus();
    const focused = vi.spyOn(price, "focus");
    await act(async () => {
      fireEvent.submit(price.form!);
      // A browser takes the focus from a field that goes off.
      price.blur();
    });
    expect(await screen.findByTestId("shop-fee-updated")).toBeInTheDocument();
    expect(price).toHaveFocus();
    // The line stays in view: only the button is brought into it.
    expect(focused).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(fireEvent.keyDown(price, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(price, { key: "Enter" })).toBe(true);
  });

  it("should say that the fee was updated once buying ETH closes when it opened before the line could show", async () => {
    show();
    did.confirmWith.mockImplementation(async (_wallet: unknown, _reviewed: unknown, onUpdated: () => void) => {
      s.buying = <p>buying ETH</p>;
      onUpdated();
      return false;
    });
    const { update } = await mount();
    await type();
    await send();
    expect(await screen.findByText("buying ETH")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-fee-updated")).toBeNull();
    s.buying = null;
    await act(async () => update());
    expect(await screen.findByTestId("shop-fee-updated")).toBeInTheDocument();
  });

  it("should not say again that the fee was updated after buying ETH took the form's place", async () => {
    show();
    did.confirmWith.mockImplementation(async (_wallet: unknown, _reviewed: unknown, onUpdated: () => void) => (onUpdated(), false));
    const { update } = await mount();
    await type();
    await send();
    expect(await screen.findByTestId("shop-fee-updated")).toBeInTheDocument();
    s.buying = <p>buying ETH</p>;
    await act(async () => update());
    expect(screen.getByText("buying ETH")).toBeInTheDocument();
    s.buying = null;
    await act(async () => update());
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(screen.queryByTestId("shop-fee-updated")).toBeNull();
  });


  it.each([
    ["signs in again while the offer is checked", true],
    ["stays signed in as it was", false],
  ])("should hold the approval to the wallet of the press when the account %s", async (_what, again) => {
    show();
    did.confirmWith.mockImplementation(storeAnswers);
    await mount();
    await type();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    const pressed = ethereumWalletNow(ACCOUNT);
    if (again) signsInAgainOnTheCheck();
    await send();
    await waitFor(() => expect(did.confirmWith).toHaveBeenCalledOnce());
    expect(did.confirmWith).toHaveBeenCalledWith(pressed, REVIEW, expect.any(Function));
    if (again) {
      expect(await screen.findByRole("button", { name: "Send offer" })).toBeInTheDocument();
      expect(api.sign).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    } else await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
  });

  it.each([
    ["signs in again while the offer is checked", true],
    ["stays signed in as it was", false],
  ])("should hold a new fee's confirmation to the wallet of its own press when the account %s", async (_what, again) => {
    show();
    did.confirmWith.mockResolvedValue(false);
    did.confirmFeeWith.mockImplementation(storeAnswers);
    const { update } = await mount();
    await type();
    await send();
    // Signed in again before the new fee is confirmed: its press holds to the wallet there then, not the first one.
    setThirdwebSession({ token: "token-for-the-test-9012", address: ACCOUNT });
    show({ review: null, send: FEE_MOVED });
    update();
    const pressed = ethereumWalletNow(ACCOUNT);
    if (again) signsInAgainOnTheCheck();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Confirm the new fee" })));
    await waitFor(() => expect(did.confirmFeeWith).toHaveBeenCalledOnce());
    expect(did.confirmFeeWith).toHaveBeenCalledWith(pressed);
    expect(pressed).not.toEqual(did.confirmWith.mock.calls[0][0]);
    if (again) {
      await act(async () => {});
      expect(api.sign).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    } else await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
  });
});

describe("EthereumOffer", () => {
  it("should last 7 days unless another date is picked, and say what ending it sooner costs", async () => {
    await mount();
    expect(await screen.findByLabelText("Expiration date")).toHaveValue(dateInputValue(NOW + 7 * 86_400_000));
    expect(screen.getByText(/Offers last 7 days unless you pick another date/)).toHaveTextContent("Cancelling sooner costs a network fee.");
  });

  it("should ask for the approval of this offer and the open ones, show both, and send it all", async () => {
    api.open.mockResolvedValue(100n * MANA);
    await mount();
    await type();
    await waitFor(() => expect(s.seen.at(-1)).toMatchObject({ kind: "offer", chainId: 1, open: 100n * MANA, price: 80n * MANA, token: { contractAddress: net.land, tokenId: "42" } }));
    expect(screen.getByText(/Sending it also lets/)).toHaveTextContent("180 MANA on Ethereum: 80 for this offer and 100 for your other open offers");
    await send();
    expect(did.confirmWith).toHaveBeenCalledOnce();
    expect(s.intents).toEqual([expect.objectContaining({ kind: "bid", account: ACCOUNT, chainId: 1, asset: { kind: "token", contract: net.land, tokenId: 42n }, priceWei: 80n * MANA })]);
    expect(api.post).toHaveBeenCalledOnce();
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
  });

  it("should cost nothing, and ask for no approval, when the MANA is already authorized", async () => {
    show({ review: null, done: DONE });
    await mount();
    await type();
    expect(await screen.findByText(/costs no network fee/)).toBeInTheDocument();
    await send();
    expect(did.confirmWith).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledOnce();
  });

  it.each([
    ["before its approval is paid", 0],
    ["while its approval confirms", 1],
  ])("should sign nothing on a token reported as stolen %s, and say so", async (_when, approvals) => {
    setShopClient({ market: { reportedToken: async () => ({ ok: true, data: { reported: did.confirmWith.mock.calls.length >= approvals } }) } } as unknown as ShopClient);
    onTestFinished(() => setShopClient(null));
    await mount();
    await type();
    await send();
    expect(await screen.findByText("This item was reported as stolen, so this can't be completed.")).toBeInTheDocument();
    expect(did.confirmWith).toHaveBeenCalledTimes(approvals);
    expect([api.sign.mock.calls.length, api.post.mock.calls.length]).toEqual([0, 0]);
  });

  it("should say nothing of the cost of a price it hasn't read yet", async () => {
    show({ review: null, done: DONE });
    await mount({}, { restMs: 60_000 });
    await type();
    expect(screen.queryByText(/costs no network fee/)).not.toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it("should sign nothing when the authorization falls short after all, once it was paid", async () => {
    did.refresh.mockResolvedValue(false);
    await mount();
    await type();
    await send();
    expect(did.confirmWith).toHaveBeenCalledOnce();
    expect(api.sign).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(await screen.findByLabelText("Offer amount")).toHaveValue("80");
  });

  it.each([
    ["MANA", { mana: { ...FUNDS.mana, balance: 1n }, eth: FUNDS.eth }],
    ["ETH", { mana: FUNDS.mana, eth: { ...FUNDS.eth, balance: 0n } }],
  ])("should say what is missing, and not send, without the %s", async (what, funds) => {
    show({ funds });
    await mount();
    await type();
    expect(await screen.findByText(`Add ${what} to your account`)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it("should show the dollars of a stored offer set in them, never as MANA", async () => {
    api.mine.mockResolvedValue({ results: [{ ...bid(), priceInUsd: true }], total: 1 });
    await mount();
    expect(await screen.findByText(/^\$120\.00, until /)).toBeInTheDocument();
  });

  it("should show the open offer with its cancel in place of the form, as the node takes only one", async () => {
    api.mine.mockResolvedValue({ results: [bid()], total: 1 });
    await mount();
    expect(await screen.findByText("You already have an offer on this")).toBeInTheDocument();
    expect(screen.queryByLabelText("Offer amount")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel it" }));
    expect(await screen.findByTestId("cancel-offer")).toHaveTextContent("120");
  });

  // What changed in the account's offers, and what the dialog says then: the same before the approval and after it. An
  // offer of the account on this token, read by the check, takes the form's place with its own panel.
  const CHANGES: [string, () => void, string][] = [
    ["another offer went out", () => api.open.mockResolvedValue(5n * MANA), "Your open offers changed, so the offer wasn't sent. Check the amounts and send it again."],
    ["there is one on this token now", () => api.mine.mockResolvedValue({ results: [bid()], total: 1 }), "You already have an offer on this"],
    ["they can't be read", () => api.open.mockRejectedValue(new Error("down")), "We couldn't check your other offers, so the offer wasn't sent. Try again in a moment."],
    ["its date went by", () => (clock.now = NOW + 365 * 86_400_000), "The expiration date has already passed, so the offer wasn't sent."],
  ];

  it.each(CHANGES)("should pay for nothing and sign nothing when %s since it was shown", async (_what, change, says) => {
    await mount();
    await type();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    change();
    await act(async () => fireEvent.click(sendButton()));
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(did.confirmWith).not.toHaveBeenCalled();
    expect(api.sign).not.toHaveBeenCalled();
  });

  it.each(CHANGES)("should sign nothing when %s while the approval went through, and say only that the offer wasn't sent", async (_what, change, says) => {
    // The approval is sent and mined: it was sent, so the form never says that nothing was.
    did.confirmWith.mockImplementation(async () => {
      change();
      return true;
    });
    await mount();
    await type();
    await send();
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByText(/nothing was sent/i)).not.toBeInTheDocument();
    expect(did.confirmWith).toHaveBeenCalledOnce();
    expect(api.sign).not.toHaveBeenCalled();
  });

  it.each([
    ["the sign-in or the switch changed", "capability", "The offer wasn't sent. Your sign-in changed, or offers from this account aren't available right now."],
    ["the wallet couldn't sign", "signer", "The offer couldn't be signed, so it wasn't sent. Try again in a moment."],
    ["the wallet isn't the offer's account", "intent", "The offer couldn't be signed, so it wasn't sent. Try again in a moment."],
  ] as const)("should say that the offer wasn't sent, never that nothing was, when %s after the approval went through", async (_what, reason, says) => {
    api.sign.mockRejectedValue(new SendRefusedError(reason));
    await mount();
    await type();
    await send();
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByText(/nothing was sent/i)).not.toBeInTheDocument();
    expect(did.confirmWith).toHaveBeenCalledOnce();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("should stop at a fee that rose, and go on from there once it is confirmed", async () => {
    did.confirmWith.mockResolvedValue(false);
    const { update } = await mount();
    await type();
    await send();
    expect(api.sign).not.toHaveBeenCalled();
    show({ review: null, send: { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }], confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: 10n } });
    update();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Confirm the new fee" })));
    expect(did.confirmFeeWith).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledOnce();
  });

  it("should go back to the form with the reason when something changed while the new fee waited", async () => {
    did.confirmWith.mockResolvedValue(false);
    const { update } = await mount();
    await type();
    await send();
    show({ review: null, send: { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }], confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: 10n } });
    update();
    api.open.mockResolvedValue(5n * MANA);
    did.refresh.mockClear();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Confirm the new fee" })));
    expect(await screen.findByText("Your open offers changed, so the offer wasn't sent. Check the amounts and send it again.")).toBeInTheDocument();
    expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
    expect(did.confirmFeeWith).not.toHaveBeenCalled();
    expect(did.refresh).toHaveBeenCalled();
  });

  it("should send in development too, where React mounts it twice", async () => {
    await mount({}, { strict: true });
    await type();
    await send();
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
  });

  it("should sign nothing once it was closed", async () => {
    let approved: (value: boolean) => void = () => {};
    did.confirmWith.mockImplementation(() => new Promise((resolve) => (approved = resolve)));
    const { unmount } = await mount();
    await type();
    await send();
    unmount();
    await act(async () => approved(true));
    expect(api.sign).not.toHaveBeenCalled();
  });

  it("should last through the whole day chosen, which can't be today", async () => {
    await mount();
    await type();
    const date = screen.getByLabelText("Expiration date");
    fireEvent.change(date, { target: { value: dateInputValue(NOW) } });
    expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    const last = (date as HTMLInputElement).max;
    fireEvent.change(date, { target: { value: dateInputValue(new Date(`${last}T12:00:00`).getTime() + 86_400_000) } });
    expect(screen.getByText(`Choose a date up to ${formatDate(dateInputMs(last))}.`)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    fireEvent.change(date, { target: { value: last } });
    expect(sendButton()).toBeEnabled();
    const chosen = dateInputValue(NOW + 2 * 86_400_000);
    fireEvent.change(date, { target: { value: chosen } });
    await send();
    expect(api.sign).toHaveBeenCalledWith(expect.objectContaining({ expiresAtMs: new Date(`${chosen}T23:59:59`).getTime() }));
  });

  it("should say that it may be out when no answer came, and send only the same signed offer again", async () => {
    api.post.mockRejectedValueOnce(new Error("network"));
    await mount();
    await type();
    await send();
    expect(await screen.findByText("Your offer may be out")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(api.sign).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1]![0]).toBe(api.post.mock.calls[0]![0]);
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
  });

  it("should not say that it wasn't sent when it couldn't check", async () => {
    const down = new ShopApiError("Failed to fetch", 0, "/v1/trades");
    api.post.mockRejectedValue(down);
    await mount();
    await type();
    await send();
    api.mine.mockRejectedValue(new ShopApiError("Too many requests.", 429, "/v1/bids"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(await screen.findByText(/We couldn't check, so it may still be out/)).toBeInTheDocument();
    expect(screen.queryByText(/wasn't sent/)).not.toBeInTheDocument();
    expect(api.post).toHaveBeenCalledOnce();
  });

  it("should let the same offer go out again only while the dialog is open", async () => {
    api.post.mockRejectedValueOnce(new Error("network")).mockImplementationOnce(() => new Promise(() => {}));
    const { unmount } = await mount();
    await type();
    await send();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    const { review } = api.post.mock.calls[1]![1] as { review: { live(): boolean } };
    expect(review.live()).toBe(true);
    unmount();
    expect(review.live()).toBe(false);
  });

  it.each([
    ["this one, by its signature", "0xsigned", true],
    ["another, made elsewhere", "0xother", false],
  ])("should tell which offer the node has when it looks for one nobody answered for: %s", async (_which, signature, sent) => {
    api.post.mockRejectedValueOnce(new Error("network"));
    await mount();
    await type();
    await send();
    api.mine.mockResolvedValue({ results: [bid()], total: 1 });
    api.trade.mockResolvedValue({ id: "trade-1", signature });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    if (sent) expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    else expect(await screen.findByText("You already have an offer on this")).toBeInTheDocument();
    expect(api.trade).toHaveBeenCalledWith("trade-1");
    expect(api.post).toHaveBeenCalledOnce();
  });

  it("should go back to the form when the node refuses the same offer the second time", async () => {
    api.post.mockRejectedValueOnce(new Error("network")).mockRejectedValueOnce(new ShopApiError("The offer is too low.", 400, "/v1/trades"));
    await mount();
    await type();
    await send();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(await screen.findByText("The offer is too low. The offer wasn't sent.")).toBeInTheDocument();
    expect(screen.getByLabelText("Offer amount")).toBeInTheDocument();
  });

  it("should say that the balance doesn't pay for every open offer, and send it anyway", async () => {
    api.open.mockResolvedValue(450n * MANA);
    await mount();
    await type();
    expect(await screen.findByText(/Your open offers add up to/)).toHaveTextContent("Your open offers add up to 530 MANA and you have 500");
    await send();
    expect(api.post).toHaveBeenCalledOnce();
  });

  it("should not say it again to a screen reader while another amount over the balance is checked", async () => {
    api.open.mockResolvedValue(450n * MANA);
    await mount({}, { restMs: 100 });
    const said = () => screen.queryByText("With this offer, your open offers add up to more than your MANA.");
    fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: "80" } });
    expect(await screen.findByText(/Your open offers add up to/)).toHaveTextContent("add up to 530 MANA");
    const first = said();
    expect(first).toHaveAttribute("role", "status");
    fireEvent.change(screen.getByLabelText("Offer amount"), { target: { value: "90" } });
    expect(screen.queryByText(/Your open offers add up to/)).not.toBeInTheDocument();
    expect(said()).toBe(first);
    expect(await screen.findByText(/Your open offers add up to/)).toHaveTextContent("add up to 540 MANA");
    expect(said()).toBe(first);
    // One that every offer fits in takes it back.
    fireEvent.change(screen.getByLabelText("Offer amount"), { target: { value: "10" } });
    await waitFor(() => expect(said()).not.toBeInTheDocument());
  });

  it("should say that a cancelled one is gone while the node still lists it, and take no other yet", async () => {
    onTestFinished(resetCancelledOffersForTests);
    markOfferCancelled("trade-1");
    api.mine.mockResolvedValue({ results: [bid()], total: 1 });
    await mount();
    expect(await screen.findByText("Your offer was cancelled")).toBeInTheDocument();
    for (const name of ["Cancel it", /^(Offer|Send offer)/]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    api.mine.mockResolvedValue({ results: [], total: 0 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(await screen.findByLabelText("Offer amount")).toBeInTheDocument();
  });

  it.each<[string, string | RegExp]>([
    ["The offer is too low.", "The offer is too low. The offer wasn't sent."],
    ["the trade must expire within 730 days", /^That date is too far ahead\. Choose an earlier one, or check the date and time on this device\. The offer wasn't sent\.$/],
  ])("should say why the node refused it: %s", async (message, said) => {
    api.post.mockRejectedValue(new ShopApiError(message, 400, "/v1/trades"));
    await mount();
    await type();
    await send();
    expect(await screen.findByText(said)).toBeInTheDocument();
  });

  it("should wait for another purchase or offer on its way", async () => {
    show({ review: null, funds: "checking", waitsForAnother: { txUrl: null, earlierTransfer: false } });
    await mount();
    await type();
    expect(await screen.findByText(/Another purchase or offer of yours is still on its way/)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it("should say that another transaction goes first over a failed approval read again, link it and look again", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: "https://etherscan.io/tx/0xf", send: { kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "failed", fee: 1n }] } });
    await mount();
    expect(await screen.findByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that another transaction goes first over a new fee a read finds behind it, with no fee to confirm", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: null, send: { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
    await mount();
    expect(await screen.findByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  describe("on an Estate", () => {
    const target = { contractAddress: net.estate, chainId: 1, tokenId: "7" };
    const parcels = [{ x: 12, y: -4 }, { x: 13, y: -4 }];
    beforeEach(() => {
      api.nfts.mockResolvedValue({ data: [{ nft: { category: "estate", data: { estate: { size: 2, parcels, description: null } } } }] });
    });

    it("should bind it to the fingerprint of the parcels the page shows", async () => {
      await mount({ target } as Partial<BidSubject>);
      await type();
      await send();
      expect(api.estate).toHaveBeenCalledWith(expect.anything(), net.estate, "7", parcels, expect.anything());
      expect(s.intents.at(-1)).toMatchObject({ asset: { contract: net.estate, extra: FINGERPRINT } });
      expect(api.sign).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: FINGERPRINT }));
    });

    it("should be for the parcels its page shows, whatever the index says by then, and say how many", async () => {
      const shown = [...parcels, { x: 14, y: -4 }];
      primeShopQuery(["land-token", net.estate.toLowerCase(), "7"], { nft: { category: "estate", data: { estate: { size: 3, parcels: shown, description: null } } } });
      onTestFinished(resetShopQueries);
      await mount({ target } as Partial<BidSubject>);
      expect(screen.getByText("Estate · 3 parcels")).toBeInTheDocument();
      await type();
      await send();
      expect(api.nfts).not.toHaveBeenCalled();
      expect(api.estate.mock.calls.every((call) => call[3] === shown)).toBe(true);
    });

    it("should keep the parcels it opened on when the buyer comes back to the window", async () => {
      await mount({ target } as Partial<BidSubject>);
      api.nfts.mockResolvedValue({ data: [{ nft: { category: "estate", data: { estate: { size: 1, parcels: [parcels[0]], description: null } } } }] });
      const { focusManager } = await import("@tanstack/react-query");
      onTestFinished(() => focusManager.setFocused(undefined));
      await act(async () => (focusManager.setFocused(false), focusManager.setFocused(true)));
      await type();
      await send();
      expect(api.nfts).toHaveBeenCalledOnce();
      expect(api.estate.mock.calls.at(-1)![3]).toEqual(parcels);
    });

    it("should not go out while its parcels couldn't be read, and read them again when asked", async () => {
      const row = await api.nfts();
      api.nfts.mockReset().mockRejectedValueOnce(new Error("down")).mockResolvedValue(row);
      await mount({ target } as Partial<BidSubject>);
      await type();
      const alert = (await screen.findByText(/We couldn't read this Estate's parcels, so the offer can't go out yet/)).closest("[role=alert]") as HTMLElement;
      expect(sendButton()).toBeDisabled();
      await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Try again" })));
      await waitFor(() => expect(sendButton()).toBeEnabled());
      expect(screen.getByText("Estate · 2 parcels")).toBeInTheDocument();
    });

    it("should take no offer on one with no parcels, and still show the one the account has on it", async () => {
      api.nfts.mockResolvedValue({ data: [{ nft: { category: "estate", data: { estate: { size: 0, parcels: [], description: null } } } }] });
      const { unmount } = await mount({ target } as Partial<BidSubject>);
      expect(await screen.findByRole("alert")).toHaveTextContent("This Estate has no parcels");
      expect(screen.queryByLabelText("Offer amount")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Send offer" })).not.toBeInTheDocument();
      unmount();
      api.mine.mockResolvedValue({ results: [bid()], total: 1 });
      await mount({ target } as Partial<BidSubject>);
      expect(await screen.findByRole("button", { name: "Cancel it" })).toBeInTheDocument();
    });

    it.each([
      ["its parcels changed", async () => ({ fingerprint: FINGERPRINT, asShown: false }), "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. The offer wasn't sent."],
      ["they can't be read", async () => Promise.reject(new Error("down")), "We couldn't read this Estate's parcels. The offer wasn't sent; try again in a moment."],
    ])("should sign nothing when %s while the approval went through, and say only that the offer wasn't sent", async (_what, read, says) => {
      did.confirmWith.mockImplementation(async () => {
        api.estate.mockImplementation(read);
        return true;
      });
      await mount({ target } as Partial<BidSubject>);
      await type();
      await send();
      expect(await screen.findByText(says)).toBeInTheDocument();
      expect(screen.queryByText(/nothing was sent/i)).not.toBeInTheDocument();
      expect(did.confirmWith).toHaveBeenCalledOnce();
      expect(api.sign).not.toHaveBeenCalled();
    });

    it("should send nothing when its parcels changed", async () => {
      api.estate.mockResolvedValue({ fingerprint: FINGERPRINT, asShown: false });
      await mount({ target } as Partial<BidSubject>);
      await type();
      await send();
      expect(await screen.findByText(/This Estate's parcels changed/)).toBeInTheDocument();
      expect(did.confirmWith).not.toHaveBeenCalled();
    });
  });

  it("should take no offer from its owner", async () => {
    await mount({}, { isOwner: true });
    expect(await screen.findByRole("alert")).toHaveTextContent("You own Parcel 1,2");
    expect(api.open).not.toHaveBeenCalled();
  });
});

