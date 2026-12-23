// @vitest-environment jsdom
import "../../test-setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, buying: null as unknown }));
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: () => s.view }));
vi.mock("../../mana/useEthereumFunding", () => ({ useEthereumFunding: () => ({ dialog: s.buying, onBuyEth: undefined, onItsWay: { mana: false, eth: false } }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT }) }));

const { AllowMarketplace } = await import("./AllowMarketplace");

const token = { name: "Parcel 12,-4", category: "parcel", contractAddress: `0x${"f8".repeat(20)}`, tokenId: "7", chainId: 1 } as never;
const reviewed = { purchase: { kind: "action" as const, chainId: 1, action: { name: "allowSales" as const, args: {} as never }, item: { name: "Parcel 12,-4", kind: "Parcel" } } };

describe("AllowMarketplace", () => {
  it.each([
    ["take the place of a moved fee's screen", null, "blocked"],
    ["not take the place of ETH being bought from there", <p key="eth">buying ETH</p>, "buying ETH"],
  ])("should, stopped, %s", (_, buying, shown) => {
    s.buying = buying;
    s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 3n } }, review: null, usd: {}, send: { kind: "fee-moved", steps: [{ step: "allow", state: "waiting" }], confirmedMax: 1n, fee: { likely: 1n, max: 2n }, ethBalance: 3n }, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false) };
    render(<AllowMarketplace token={token} reviewed={reviewed} title="Sell item" blocked={<p>blocked</p>} onAllowed={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
  });

  it("should confirm the review of the press, not one read again while it is checked", async () => {
    s.buying = null;
    const confirmWith = vi.fn(async (_wallet: unknown, _reviewed?: unknown) => false);
    const review = (max: bigint) => ({ fee: { likely: 1n, max }, steps: ["allow"] });
    const seen = review(2n);
    s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n } }, review: seen, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false), confirmWith };
    let checked: (needed: boolean) => void = () => {};
    const page = () => <AllowMarketplace token={token} reviewed={reviewed} title="Sell item" beforeAllow={() => new Promise((resolve) => (checked = resolve))} onAllowed={vi.fn()} onClose={vi.fn()} />;
    const { rerender } = render(page());
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    s.view = { ...s.view, review: review(4n) };
    rerender(page());
    await act(async () => checked(true));
    expect(confirmWith).toHaveBeenCalledOnce();
    expect(confirmWith.mock.calls[0]![1]).toBe(seen);
  });
});
