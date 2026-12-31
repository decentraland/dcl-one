// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EthereumPurchaseView } from "../ethereum/useEthereumPurchase";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const MANA = 10n ** 18n;
const s = vi.hoisted(() => ({ capable: true, view: {} as Record<string, unknown>, seen: [] as unknown[] }));
vi.mock("../ethereum/capability", () => ({ useEthereumByEmail: () => s.capable }));
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), s.view) }));
vi.mock("../../mana/useEthereumFunding", () => ({ useEthereumFunding: () => ({ dialog: null, onBuyEth: undefined, onItsWay: { mana: false, eth: false } }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT }) }));
const readOpenOffers = vi.hoisted(() => vi.fn());
vi.mock("../purchase/offerAllowance", async (original) => ({ ...(await original<object>()), readOpenOffers }));

const { OffersApproval } = await import("./OffersApproval");

let did: { refresh: ReturnType<typeof vi.fn>; confirm: ReturnType<typeof vi.fn> };
const show = (over: Partial<Record<keyof EthereumPurchaseView, unknown>> = {}) => {
  s.view = { funds: { mana: { needed: 180n * MANA, balance: 1n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } }, review: {}, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, confirmFee: vi.fn(), ...did, ...over };
};
beforeEach(() => {
  did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => false) };
  s.capable = true;
  s.seen = [];
  readOpenOffers.mockReset().mockResolvedValue(180n * MANA);
  show();
});

async function mount(address = ACCOUNT) {
  const client = new QueryClient();
  const tree = () => (
    <QueryClientProvider client={client}>
      <OffersApproval address={address} />
    </QueryClientProvider>
  );
  const view = render(tree());
  // Past the read of the open offers.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return { update: () => view.rerender(tree()) };
}
const again = () => screen.findByRole("button", { name: "Authorize again" });

describe("OffersApproval", () => {
  it("should ask for the open offers alone, and send it only once confirmed", async () => {
    await mount();
    expect(await screen.findByText(/add up to/)).toHaveTextContent("add up to 180 MANA, more than you have authorized now");
    expect(s.seen.at(-1)).toMatchObject({ kind: "offer", chainId: 1, open: 180n * MANA, price: 0n });
    fireEvent.click(await again());
    expect(did.confirm).not.toHaveBeenCalled();
    // Its MANA balance is short, which an authorization doesn't need.
    fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should say nothing when what is authorized covers them", async () => {
    show({ review: null, done: { kind: "approved", steps: [] } });
    await mount();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/open offers/)).not.toBeInTheDocument();
  });

  it("should say nothing until that is known", async () => {
    show({ review: null, funds: "checking" });
    await mount();
    expect(screen.queryByText(/open offers/)).not.toBeInTheDocument();
  });

  it.each([
    ["with no open offers", () => readOpenOffers.mockResolvedValue(0n), ACCOUNT],
    ["when they can't be read", () => readOpenOffers.mockRejectedValue(new Error("down")), ACCOUNT],
    ["on somebody else's page", () => {}, `0x${"b2".repeat(20)}`],
    ["for an account that can't pay on Ethereum", () => void (s.capable = false), ACCOUNT],
  ])("should ask for nothing %s", async (_why, arrange, address) => {
    arrange();
    await mount(address);
    expect(s.seen.every((purchase) => purchase === null)).toBe(true);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("should close and say so once it is authorized", async () => {
    const { update } = await mount();
    fireEvent.click(await again());
    show({ review: null, done: { kind: "approved", steps: [] } });
    update();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("Your open offers on Ethereum are authorized.")).toBeInTheDocument();
  });

  it.each([
    ["another purchase or offer is on its way", { waitsForAnother: { txUrl: null, earlierTransfer: false } }, "Another transaction is on its way"],
    ["this browser can't keep what it sends", { historyBlocked: true }, "Can't send this here"],
  ])("should say why nothing was sent when %s", async (_why, over, title) => {
    show({ ...over, send: { kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "waiting" }] } });
    await mount();
    fireEvent.click(await again());
    const dialog = await screen.findByRole("dialog", { name: title });
    did.refresh.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: /again/i }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that another transaction goes first over a failure whose turned-down step was kept, link it and look again", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: "https://etherscan.io/tx/0xf", send: { kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "failed", fee: 1n }] } });
    await mount();
    // A step of it went: the banner opens what became of it.
    fireEvent.click(await screen.findByRole("button", { name: "View status" }));
    expect(await screen.findByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that another transaction goes first over a new fee a read finds behind it, with no fee to confirm", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: null, send: { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
    await mount();
    fireEvent.click(await screen.findByRole("button", { name: "View status" }));
    expect(await screen.findByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should keep the way back to one on its way", async () => {
    show({ review: null, send: { kind: "sending", steps: [{ step: "approve", state: "sent" }] } });
    await mount();
    fireEvent.click(await screen.findByRole("button", { name: "View status" }));
    expect(await screen.findByRole("dialog", { name: "Authorizing your MANA" })).toBeInTheDocument();
  });
});
