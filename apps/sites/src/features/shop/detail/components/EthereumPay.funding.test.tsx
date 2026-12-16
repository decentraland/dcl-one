// @vitest-environment jsdom
// Buying by card what a purchase on Ethereum is short of, with the real buying dialog and the orders this browser keeps:
// nobody is offered a second purchase of what is already on its way, and the funds are read again once it ends.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ShopClient } from "@shop/api/shop";
import type { ManaWei } from "@shop/model/money";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import type { EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";
import { nodeOrder, transakNode, widgetSays } from "../../mana/buyManaTestkit";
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
  state.view = { funds: SHORT, review: null, usd: undefined, send: null, tryAgain: null, historyBlocked: false, txUrl: null, mustStayOpen: false, busy: false, refresh, confirm: vi.fn(), confirmFee: vi.fn(), ...over };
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
  const tree = () => (
    <QueryClientProvider client={client}>
      <EthereumPay {...props} />
    </QueryClientProvider>
  );
  const view = render(tree());
  refresh.mockClear();
  return { invalidate, update: () => view.rerender(tree()) };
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

  it("should go back to Buy ETH by itself once it learns the order was never paid", async () => {
    writePendingManaOrder(ACCOUNT, kept({ hint: "closed" }), "ETH");
    node.answer((id) => nodeOrder({ id, status: "AWAITING_PAYMENT_FROM_USER" }));
    mount();
    expect(await screen.findByRole("button", { name: "Buy ETH" })).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("should close the buying dialog when the account changes", () => {
    const { update } = mount();
    press("Buy ETH");
    expect(screen.getByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
    state.account = OTHER;
    act(update);
    expect(screen.getByRole("dialog", { name: "Buy on Ethereum" })).toBeInTheDocument();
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
