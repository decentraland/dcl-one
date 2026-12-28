// @vitest-environment jsdom
// Buying by card what a purchase on Ethereum is short of, with the real buying dialog and the orders this browser keeps:
// nobody is offered a second purchase of what is already on its way, and the funds are read again once it ends.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { ShopClient } from "@shop/api/shop";
import type { ManaWei } from "@shop/model/money";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import type { EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";
import { nodeOrder, transakNode, widgetSays } from "../../mana/buyManaTestkit";
import { TRANSAK_FOLLOW_MS } from "@shop/checkout/lib/transak";
import { readPendingManaOrder, writePendingManaOrder, type PendingManaOrder } from "../../mana/pendingManaOrder";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const OTHER = `0x${"b2".repeat(20)}`;
const MANA = 10n ** 18n;
const state = vi.hoisted(() => ({ view: {} as Record<string, unknown>, account: "", client: null as ShopClient | null }));
vi.mock("@/data/lib/auth/shop-client", async (original) => ({ ...(await original<object>()), sitesShopClient: () => state.client }));
vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => true }));
vi.mock("../../market/ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: () => state.view }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: state.account, session: { kind: "web2", account: state.account } }) }));
vi.mock("../../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => "on" }));

const { default: EthereumPay } = await import("./EthereumPay");
type Props = Parameters<typeof EthereumPay>[0];

const SHORT = { mana: { needed: 120n * MANA, balance: 0n }, eth: { likelyFee: 10n ** 15n, maxFee: 2n * 10n ** 15n, balance: 0n } };
const refresh = vi.fn();
const show = (over: Partial<EthereumPurchaseView> = {}) => {
  state.view = { funds: SHORT, review: null, usd: undefined, send: null, tryAgain: null, lost: false, dismiss: null, waitsForAnother: null, historyBlocked: false, txUrl: null, mustStayOpen: false, busy: false, refresh, confirm: vi.fn(), confirmFee: vi.fn(), ...over };
};
const props: Props = {
  open: true,
  subject: "This LAND",
  item: { name: "Parcel 1,2", kind: "LAND" },
  token: { chainId: 1, contractAddress: landNetwork(1).land, tokenId: "42" },
  listing: { tradeId: null, chainId: 1, contractAddress: landNetwork(1).land, tokenId: "42", price: (120n * MANA) as ManaWei, quoted: (120n * MANA) as ManaWei, orderId: "order-1", marketplaceAddress: LEGACY_MARKETPLACE[1]!.address },
  onClose: vi.fn(),
  onBought: vi.fn(),
  env: { chainId: 1 } as Props["env"],
};
function mount() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const tree = (over: Partial<Props> = {}) => (
    <QueryClientProvider client={client}>
      <EthereumPay {...props} {...over} />
    </QueryClientProvider>
  );
  const view = render(tree());
  refresh.mockClear();
  return { invalidate, update: (over: Partial<Props> = {}) => view.rerender(tree(over)) };
}
const kept = (over: Partial<PendingManaOrder> = {}): PendingManaOrder => ({ orderId: "e-1", network: "ethereum", startedAt: Date.now() - 1_000, hint: null, ...over });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("EthereumPay, short of MANA or ETH", () => {
  let node: ReturnType<typeof transakNode>;
  beforeEach(() => {
    state.account = ACCOUNT;
    node = transakNode();
    state.client = node.client;
    show();
  });
  afterEach(() => localStorage.clear());

  it.each([
    ["Buy ETH", "ETH"],
    ["Buy MANA", "MANA"],
  ] as const)("should open %s, and offer its status instead of another purchase while the order is on its way", async (button, currency) => {
    mount();
    press(button);
    press("Continue to Transak");
    await screen.findByTitle("Transak checkout");
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { id: "e-1" });
    await screen.findByRole("dialog", { name: `Your ${currency} is on its way!` });
    press(currency === "ETH" ? "Back to your purchase" : "Continue exploring");
    expect(refresh).toHaveBeenCalled();
    expect(readPendingManaOrder(ACCOUNT, currency)?.orderId).toBe("e-1");
    expect(screen.queryByRole("button", { name: button })).toBeNull();
    press("View status");
    expect(screen.getByRole("dialog", { name: `Your ${currency} is on its way!` })).toBeInTheDocument();
    expect(node.widgets()).toBe(1);
  });

  it("should open no new order once the token is reported, with the introduction open or Transak on its way", async () => {
    const { update } = mount();
    press("Buy ETH");
    act(() => update({ reported: true }));
    expect(screen.queryByRole("dialog", { name: "Buy ETH" })).toBeNull();
    expect(screen.getByTestId("ethereum-checks")).toBeInTheDocument();
    expect(node.widgets()).toBe(0);
    act(() => update());
    press("Buy ETH");
    press("Continue to Transak");
    act(() => update({ reported: true }));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(screen.queryByTitle("Transak checkout")).toBeNull();
  });

  it("should keep following an order opened before the token was reported", async () => {
    writePendingManaOrder(ACCOUNT, kept(), "ETH");
    const { update } = mount();
    press("View status");
    act(() => update({ reported: true }));
    expect(screen.getByRole("dialog", { name: "Your ETH is on its way!" })).toBeInTheDocument();
  });

  it("should tell the end of an order it finds here, then read the funds again", async () => {
    writePendingManaOrder(ACCOUNT, kept(), "ETH");
    node.answer((id) => nodeOrder({ id, status: "COMPLETED", cryptoAmount: 0.02, cryptoCurrency: "ETH", network: "ethereum" }));
    const { invalidate } = mount();
    expect(await screen.findByRole("dialog", { name: "You're all set!" })).toHaveTextContent("+0.02");
    // No MANA arrived, so no MANA balance is read again.
    expect(invalidate).not.toHaveBeenCalled();
    refresh.mockClear();
    press("Back to your purchase");
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Buy ETH" })).toBeInTheDocument();
  });

  it("should lead to the introduction when the order it finds was never paid, however soon it is pressed", async () => {
    writePendingManaOrder(ACCOUNT, kept({ hint: "closed" }), "ETH");
    node.answer((id) => nodeOrder({ id, status: "AWAITING_PAYMENT_FROM_USER" }));
    mount();
    press("View status");
    expect(await screen.findByRole("button", { name: "Continue to Transak" })).toBeInTheDocument();
    expect(readPendingManaOrder(ACCOUNT, "ETH")).toBeNull();
  });

  it("should keep a slow order on its way after half an hour, and not offer to pay again", async () => {
    writePendingManaOrder(ACCOUNT, kept({ startedAt: Date.now() - TRANSAK_FOLLOW_MS - 1 }), "ETH");
    mount();
    expect(screen.getByRole("button", { name: "View status" })).toBeInTheDocument();
    await waitFor(() => expect(node.reads("e-1")).toBe(1));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "View status" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Buy ETH" })).not.toBeInTheDocument();
    expect(readPendingManaOrder(ACCOUNT, "ETH")?.orderId).toBe("e-1");
  });

  it.each(["in the checks", "with its status open"])("should keep an order on its way when its half hour passes %s", async (where) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    writePendingManaOrder(ACCOUNT, kept({ startedAt: Date.now() - TRANSAK_FOLLOW_MS + 3_000 }), "ETH");
    mount();
    await screen.findByRole("button", { name: "View status" });
    const watching = where !== "in the checks";
    if (watching) press("View status");
    for (let step = 0; step < 12; step++) await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(node.reads("e-1")).toBeGreaterThan(1);
    expect(readPendingManaOrder(ACCOUNT, "ETH")?.orderId).toBe("e-1");
    if (watching) press("Back to your purchase");
    expect(screen.getByRole("button", { name: "View status" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Buy ETH" })).not.toBeInTheDocument();
  }, 20_000);

  it("should go back to Buy ETH by itself once it learns the order was never paid", async () => {
    writePendingManaOrder(ACCOUNT, kept({ hint: "closed" }), "ETH");
    node.answer((id) => nodeOrder({ id, status: "AWAITING_PAYMENT_FROM_USER" }));
    mount();
    expect(await screen.findByRole("button", { name: "Buy ETH" })).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("should close with the buying dialog open when the account changes", () => {
    const { update } = mount();
    press("Buy ETH");
    expect(screen.getByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
    vi.mocked(props.onClose).mockClear();
    state.account = OTHER;
    act(update);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("should tell how an order opened from the moved fee ended, and not go back to the review", async () => {
    const ready = { mana: { needed: 120n * MANA, balance: 150n * MANA }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } };
    const review = { allowanceLeft: null, spender: "the Marketplace", price: 120n * MANA, approve: null, fee: { likely: 10n ** 15n, max: 2n * 10n ** 15n }, steps: ["buy"] as const };
    show({ funds: ready, review });
    const { update } = mount();
    press("Continue");
    writePendingManaOrder(ACCOUNT, kept(), "ETH");
    show({ send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: review.fee, ethBalance: 0n } as EthereumPurchaseView["send"] });
    // As the store's refresh does over a moved fee: a new plan, and nothing sent.
    refresh.mockImplementation(() => show({ funds: ready, review }));
    onTestFinished(() => void refresh.mockReset());
    act(update);
    press("View status");
    node.answer((id) => nodeOrder({ id, status: "COMPLETED", cryptoAmount: 0.02, cryptoCurrency: "ETH", network: "ethereum" }));
    await waitFor(() => expect(readPendingManaOrder(ACCOUNT, "ETH")).toBeNull(), { timeout: 8000 });
    act(update);
    expect(screen.queryByTestId("ethereum-review")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "You're all set!" })).toBeInTheDocument();
  }, 12_000);

  it("should go back to the checks when buying from the moved fee is closed without paying", () => {
    const funds = { mana: { needed: 120n * MANA, balance: 150n * MANA }, eth: { likelyFee: 10n ** 15n, maxFee: 2n * 10n ** 15n, balance: 0n } };
    const review = { allowanceLeft: null, spender: "the Marketplace", price: 120n * MANA, approve: null, fee: { likely: 10n ** 15n, max: 2n * 10n ** 15n }, steps: ["buy"] as const };
    show({ funds: { ...funds, eth: { ...funds.eth, balance: 10n ** 18n } }, review });
    const { update } = mount();
    press("Continue");
    show({ send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: review.fee, ethBalance: 0n } as EthereumPurchaseView["send"] });
    refresh.mockImplementation(() => show({ funds, review }));
    onTestFinished(() => void refresh.mockReset());
    act(update);
    press("Buy ETH");
    press("Close");
    act(update);
    expect(screen.queryByTestId("ethereum-review")).not.toBeInTheDocument();
    expect(screen.getByTestId("ethereum-checks")).toBeInTheDocument();
  });

  it("should never cover a purchase being sent with an order that ends meanwhile", async () => {
    writePendingManaOrder(ACCOUNT, kept(), "ETH");
    node.answer((id) => nodeOrder({ id, status: "COMPLETED", cryptoAmount: 0.02, cryptoCurrency: "ETH", network: "ethereum" }));
    show({ send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
    mount();
    await waitFor(() => expect(readPendingManaOrder(ACCOUNT, "ETH")).toBeNull());
    expect(screen.getByTestId("ethereum-send")).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("should sell ETH where the fee moved past what there is", () => {
    show({ send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: { likely: 10n ** 15n, max: 2n * 10n ** 15n }, ethBalance: 0n } as EthereumPurchaseView["send"] });
    mount();
    press("Buy ETH");
    expect(screen.getByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
    press("Close");
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "fee-moved");
    expect(refresh).toHaveBeenCalledOnce();
  });
});
