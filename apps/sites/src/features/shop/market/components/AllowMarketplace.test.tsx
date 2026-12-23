// @vitest-environment jsdom
import "../../test-setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

  describe("and its review is read again while it is checked", () => {
    const review = (max: bigint) => ({ fee: { likely: 1n, max }, steps: ["allow"] });
    const LINE = "We just updated the network fee, so nothing was sent. Check it and try again.";
    let checked: (needed: boolean) => void;
    let seen: ReturnType<typeof review>;
    let confirmWith: ReturnType<typeof vi.fn>;
    let rerender: (over?: object) => void;
    beforeEach(() => {
      s.buying = null;
      seen = review(2n);
      // What the store does of a review that isn't its own any more.
      confirmWith = vi.fn(async (_wallet: unknown, reviewed: unknown, onUpdated: () => void) => (reviewed !== (s.view as { review: unknown }).review && onUpdated(), false));
      s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n } }, review: seen, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false), confirmWith };
      const page = () => <AllowMarketplace token={token} reviewed={reviewed} title="Sell item" beforeAllow={() => new Promise((resolve) => (checked = resolve))} onAllowed={vi.fn()} onClose={vi.fn()} />;
      const shown = render(page());
      rerender = (over = {}) => {
        s.view = { ...s.view, ...over };
        shown.rerender(page());
      };
    });
    const press = () => fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    async function pressedOnTheOldOne() {
      press();
      rerender({ review: review(4n) });
      await act(async () => checked(true));
    }

    it("should confirm the review of the press, and say that the fee was updated until the next press", async () => {
      await pressedOnTheOldOne();
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(confirmWith.mock.calls[0]![1]).toBe(seen);
      expect(screen.getByText(LINE).closest('[role="status"]')).not.toBeNull();
      press();
      expect(screen.queryByText(LINE)).toBeNull();
    });

    it("should leave its place to what stops the action, and not come back after it", async () => {
      await pressedOnTheOldOne();
      const next = review(4n);
      rerender({ review: null, busy: true });
      expect(screen.queryByText(LINE)).toBeNull();
      rerender({ review: next, busy: false, funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 20n, balance: 10n } } });
      expect(screen.queryByText(LINE)).toBeNull();
      rerender({ funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 4n, balance: 10n } } });
      expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
      expect(screen.queryByText(LINE)).toBeNull();
    });

    it("should not come up later when the action was already stopped as the press ended", async () => {
      const eth = (maxFee: bigint) => ({ mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee, balance: 10n } });
      press();
      // The new fee is more than the ETH there is, before the check answers.
      rerender({ review: review(20n), funds: eth(20n) });
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(screen.queryByText(LINE)).toBeNull();
      rerender({ review: review(4n), funds: eth(4n) });
      expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
      expect(screen.queryByText(LINE)).toBeNull();
    });

    it("should give the button back the focus it lost while it was off, and leave it where it is otherwise", async () => {
      const button = screen.getByRole("button", { name: "Allow" });
      const lose = async (to: () => void) => {
        button.focus();
        press();
        to();
        rerender({ review: review(4n) });
        await act(async () => checked(true));
      };
      await lose(() => button.blur());
      expect(button).toHaveFocus();
      const cancel = screen.getByRole("button", { name: "Cancel" });
      await lose(() => cancel.focus());
      expect(screen.getByText(LINE)).toBeInTheDocument();
      expect(cancel).toHaveFocus();
    });

    it("should say nothing when the review is the one pressed", async () => {
      press();
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(screen.queryByText(LINE)).toBeNull();
    });
  });
});
