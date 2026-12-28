// @vitest-environment jsdom
import "../../test-setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, buying: null as unknown, funding: null as unknown }));
vi.mock("../ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: () => s.view }));
vi.mock("../../mana/useEthereumFunding", () => ({ useEthereumFunding: (options: unknown) => ((s.funding = options), { dialog: s.buying, onBuyEth: undefined, onItsWay: { mana: false, eth: false } }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: ACCOUNT }) }));

const { AllowMarketplace } = await import("./AllowMarketplace");

const token = { name: "Parcel 12,-4", category: "parcel", contractAddress: `0x${"f8".repeat(20)}`, tokenId: "7", chainId: 1 } as never;
const reviewed = { purchase: { kind: "action" as const, chainId: 1, action: { name: "allowSales" as const, args: {} as never }, token: { contractAddress: "0x01", tokenId: "7" }, item: { name: "Parcel 12,-4", kind: "Parcel" } } };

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

  it.each([
    ["no new order once it is stopped", <p key="blocked">blocked</p>, true],
    ["one while it isn't", null, false],
  ])("should let ETH be bought with %s", (_, blocked, stopped) => {
    s.buying = null;
    s.view = { funds: "checking", review: null, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false) };
    render(<AllowMarketplace token={token} reviewed={reviewed} title="Sell item" blocked={blocked} onAllowed={vi.fn()} onClose={vi.fn()} />);
    expect(s.funding).toMatchObject({ stopped });
  });

  it.each(["confirmWith", "confirmFeeWith"] as const)("should stop a permission after %s once it is blocked", async (which) => {
    s.buying = null;
    const send = vi.fn(async (..._: unknown[]) => false);
    const fee = { likely: 1n, max: 2n };
    s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 3n } }, review: which === "confirmWith" ? { fee, steps: ["allow"] } : null, usd: {}, send: which === "confirmWith" ? null : { kind: "fee-moved", steps: [{ step: "allow", state: "waiting" }], confirmedMax: 1n, fee, ethBalance: 3n }, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false), [which]: send };
    const page = (blocked: React.ReactNode) => <AllowMarketplace token={token} reviewed={reviewed} title="Sell item" blocked={blocked} onAllowed={vi.fn()} onClose={vi.fn()} />;
    const { rerender } = render(page(null));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: which === "confirmWith" ? "Authorize" : "Confirm the new fee" })));
    const holds = send.mock.calls[0]!.at(-1) as () => boolean;
    expect(holds()).toBe(true);
    rerender(page(<p>blocked</p>));
    expect(holds()).toBe(false);
  });

  describe("and its review is read again while it is checked", () => {
    const review = (max: bigint) => ({ fee: { likely: 1n, max }, steps: ["allow"] });
    const LINE = "We just updated the network fee, so nothing was sent. Check it and try again.";
    const SHOWN = "shop-fee-updated";
    let checked: (needed: boolean) => void;
    let seen: ReturnType<typeof review>;
    let confirmWith: ReturnType<typeof vi.fn>;
    let rerender: (over?: object) => void;
    let blocked: React.ReactNode;
    beforeEach(() => {
      s.buying = null;
      blocked = null;
      seen = review(2n);
      // What the store does of a review that isn't its own any more.
      confirmWith = vi.fn(async (_wallet: unknown, reviewed: unknown, onUpdated: () => void) => (reviewed !== (s.view as { review: unknown }).review && onUpdated(), false));
      s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n } }, review: seen, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, refresh: vi.fn(async () => false), confirmWith };
      const page = () => <AllowMarketplace token={token} reviewed={reviewed} title="Sell item" blocked={blocked} beforeAllow={() => new Promise((resolve) => (checked = resolve))} onAllowed={vi.fn()} onClose={vi.fn()} />;
      const shown = render(page());
      rerender = (over = {}) => {
        s.view = { ...s.view, ...over };
        shown.rerender(page());
      };
    });
    const press = () => fireEvent.click(screen.getByRole("button", { name: "Authorize" }));
    async function pressedOnTheOldOne() {
      press();
      rerender({ review: review(4n) });
      await act(async () => checked(true));
    }

    it("should confirm the review of the press, and say that the fee was updated until the next press", async () => {
      const frames: FrameRequestCallback[] = [];
      const paints = vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => frames.push(frame));
      onTestFinished(() => paints.mockRestore());
      await pressedOnTheOldOne();
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(confirmWith.mock.calls[0]![1]).toBe(seen);
      expect(screen.getByTestId(SHOWN)).toHaveTextContent(LINE);
      // Read out once, from a region that was there before its text.
      expect(screen.getByTestId(`${SHOWN}-status`)).toBeEmptyDOMElement();
      act(() => {
        while (frames.length > 0) frames.shift()!(0);
      });
      expect(screen.getByTestId(`${SHOWN}-status`)).toHaveTextContent(LINE);
      expect(screen.getByTestId(SHOWN).closest('[aria-hidden="true"]')).not.toBeNull();
      press();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it("should leave its place to what stops the action, and not come back after it", async () => {
      await pressedOnTheOldOne();
      const next = review(4n);
      rerender({ review: null, busy: true });
      expect(screen.queryByTestId(SHOWN)).toBeNull();
      rerender({ review: next, busy: false, funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 20n, balance: 10n } } });
      expect(screen.queryByTestId(SHOWN)).toBeNull();
      rerender({ funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 4n, balance: 10n } } });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it("should not come up later when the action was already stopped as the press ended", async () => {
      const eth = (maxFee: bigint) => ({ mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee, balance: 10n } });
      press();
      // The new fee is more than the ETH there is, before the check answers.
      rerender({ review: review(20n), funds: eth(20n) });
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
      rerender({ review: review(4n), funds: eth(4n) });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it.each([
      ["", {}],
      [" while the fee was being read", { busy: true, review: null }],
    ])("should not come back after another screen took the place of the action%s", async (_, over) => {
      await pressedOnTheOldOne();
      expect(screen.getByTestId(SHOWN)).toBeInTheDocument();
      blocked = <p>blocked</p>;
      rerender(over);
      expect(screen.getByText("blocked")).toBeInTheDocument();
      blocked = null;
      rerender();
      rerender({ busy: false, review: review(4n) });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it("should not come back after buying ETH took its place", async () => {
      await pressedOnTheOldOne();
      expect(screen.getByTestId(SHOWN)).toBeInTheDocument();
      s.buying = <p>buying ETH</p>;
      rerender({ busy: true, review: null });
      expect(screen.getByText("buying ETH")).toBeInTheDocument();
      s.buying = null;
      rerender({ busy: false, review: review(4n) });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it("should wait for buying ETH to end when it opened before the line was seen", async () => {
      press();
      s.buying = <p>buying ETH</p>;
      rerender({ review: review(4n) });
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(screen.getByText("buying ETH")).toBeInTheDocument();
      s.buying = null;
      rerender();
      expect(screen.getByTestId(SHOWN)).toHaveTextContent(LINE);
    });

    it("should wait for buying ETH to end though the review read under it stops the action", async () => {
      const eth = (maxFee: bigint) => ({ mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee, balance: 10n } });
      press();
      s.buying = <p>buying ETH</p>;
      // An order that ends has the review read again, and the new fee is more than the ETH there is.
      rerender({ review: review(20n), funds: eth(20n) });
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      // Closing it reads the review once more.
      s.buying = null;
      rerender({ busy: true, review: null });
      rerender({ busy: false, review: review(4n), funds: eth(4n) });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.getByTestId(SHOWN)).toHaveTextContent(LINE);
    });

    it("should not come up after buying ETH closes on an action that is still stopped", async () => {
      const eth = (maxFee: bigint) => ({ mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee, balance: 10n } });
      press();
      s.buying = <p>buying ETH</p>;
      rerender({ review: review(20n), funds: eth(20n) });
      await act(async () => checked(true));
      s.buying = null;
      rerender();
      rerender({ review: review(4n), funds: eth(4n) });
      expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });

    it("should wait for buying ETH to end on a later press too, after a line that was seen", async () => {
      await pressedOnTheOldOne();
      expect(screen.getByTestId(SHOWN)).toBeInTheDocument();
      press();
      rerender({ review: review(6n) });
      // It opens as the second line would show.
      confirmWith.mockImplementationOnce(async (_wallet: unknown, _reviewed: unknown, onUpdated: () => void) => ((s.buying = <p>buying ETH</p>), onUpdated(), false));
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledTimes(2);
      expect(screen.getByText("buying ETH")).toBeInTheDocument();
      s.buying = null;
      rerender();
      expect(screen.getByTestId(SHOWN)).toHaveTextContent(LINE);
    });

    it("should count Enter held down since the press once, and a new one again", async () => {
      const button = screen.getByRole("button", { name: "Authorize" });
      button.focus();
      await pressedOnTheOldOne();
      expect(button).toHaveFocus();
      // What a browser presses the button for, unless it is prevented: false when it is.
      expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
      expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
      // Another key held there still does what it does.
      expect(fireEvent.keyDown(button, { key: "Tab", shiftKey: true, repeat: true })).toBe(true);
    });

    it("should give the button back the focus it lost while it was off, and leave it where it is otherwise", async () => {
      const button = screen.getByRole("button", { name: "Authorize" });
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
      expect(screen.getByTestId(SHOWN)).toBeInTheDocument();
      expect(cancel).toHaveFocus();
    });

    it("should say nothing when the review is the one pressed", async () => {
      press();
      await act(async () => checked(true));
      expect(confirmWith).toHaveBeenCalledOnce();
      expect(screen.queryByTestId(SHOWN)).toBeNull();
    });
  });
});
