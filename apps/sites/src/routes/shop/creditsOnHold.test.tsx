// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";

import { useQueryClient } from "@tanstack/react-query";
import { CREDITS_BALANCE_QUERY_KEY } from "@shop/credits/balance-query";
import ShopCreditsChip, { ShopHeldCredits } from "./frames/ShopCreditsChip";
import { storeMint } from "@shop/payment/fixtures";
import { batchAuthorization, type FakeHandlers } from "@dcl/one-ui/apps/shop/checkout/fakes";
import BuyModal, { resetBuyNowCarts } from "@/features/shop/detail/components/BuyModal";
import CartPage from "@/features/shop/checkout/CartPage";
import { fakeChain } from "@/features/shop/market/testing";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { createDemo, DemoShell } from "@/features/shop/checkout/demo";

/** A node that keeps each credit it issues on hold, given back or spent, as it does until its index reads past it. */
function holdingNode(balanceCents: number) {
  const holds: { salt: string; cents: number }[] = [];
  const free = () => balanceCents - holds.reduce((sum, h) => sum + h.cents, 0);
  const handlers: FakeHandlers = {
    userCredits: () => {
      const cents = balanceCents - free();
      const purchases = holds.map((h) => ({ salt: h.salt, credits: h.cents / 10, releasesAtSeconds: null }));
      return {
        credits: [],
        totalCredits: 0,
        totals: { expiring: 0, nonExpiring: 0 },
        usd: { balanceCents: free(), credits: Math.floor(free() / 10), ...(cents ? { held: { cents, credits: cents / 10, releasesAtSeconds: null, purchases } } : {}) },
      };
    },
    authorizeCreditBatch: ({ body }) => {
      const { items } = body as { items: { usdPriceCents: number }[] };
      const cents = batchAuthorization(items).usdCents;
      if (cents > free()) return { status: 402, body: { ok: false, error: "Insufficient credits", message: "Insufficient credits", balanceCents: free(), requiredCents: cents } };
      const salt = `0x${(holds.length + 1).toString(16).padStart(64, "0")}`;
      holds.push({ salt, cents });
      return batchAuthorization(items, salt);
    },
  };
  /** They expire: the node gives them back. */
  const release = () => void holds.splice(0);
  return { holds, handlers, release };
}

const hat = { offer: (s: Parameters<typeof storeMint>[0]) => storeMint(s), name: "Rainbow Hat", rarity: "epic", category: "wearable" };
/** The balance's next poll, now. */
let poll: () => Promise<void>;
function Poll() {
  const queries = useQueryClient();
  poll = () => queries.invalidateQueries({ queryKey: [CREDITS_BALANCE_QUERY_KEY] });
  return null;
}
const header = (
  <header>
    <Poll />
    <ShopCreditsChip />
    <ShopHeldCredits />
  </header>
);

const shops = {
  "the cart": (node: ReturnType<typeof holdingNode>) => {
    const demo = createDemo({ session: "web3", lines: [hat], handlers: node.handlers });
    const success = <>{header}<p>BOUGHT</p></>;
    render(<DemoShell demo={demo} routes={{ "/shop/success": success }}>{header}<CartPage /></DemoShell>);
    return { demo, buy: () => screen.getByTestId("pay-with-credits"), again: async () => {}, short: async () => {
      // Nothing left to run again: the dialog offers no Try again, and the cart says what is missing.
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await press(() => screen.getByRole("button", { name: "Cancel" }));
      await press(() => screen.getByTestId("pay-with-credits-topup"));
    } };
  },
  "an item's page": (node: ReturnType<typeof holdingNode>) => {
    const demo = createDemo({ session: "web3", lines: [hat], handlers: node.handlers });
    const { asset, listing, display, seen } = demo.lines[0]!;
    demo.cart.clear();
    render(
      <DemoShell demo={demo} path="/shop/item">
        {header}
        <BuyModal line={{ asset, listing, display, seen }} returnPath="/shop/item" resume={null} onClose={() => {}} />
      </DemoShell>,
    );
    const buy = () => screen.getByTestId("buy-modal-buy");
    return { demo, buy, again: () => press(buy), short: () => press(() => screen.getByRole("button", { name: "Try again" })) };
  },
};

async function press(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}

const balance = () => screen.queryByTestId("navbar-credits")?.textContent ?? null;
const onHold = () => screen.queryByText("on hold");
const notice = () => screen.queryByTestId("credits-on-hold");
const ON_HOLD = "12 of your Credits are on hold from a purchase that didn't finish. They come back on their own in a few minutes.";
const bought = () => waitFor(() => expect(screen.queryByText("BOUGHT") ?? screen.queryByTestId("buy-modal-complete")).not.toBeNull(), { timeout: 5000 });
const refused = () => screen.findByTestId("buy-error", undefined, { timeout: 5000 });

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  resetBuyNowCarts();
  sessionStorage.clear();
});

const from = Object.entries(shops);

it.each(from)("a signature refused from %s shows what is left and what is on hold, and Try again buys it", async (_, open) => {
  // 12 Credits to pay, 40 held by the buyer.
  const node = holdingNode(400);
  const { demo, buy, again } = open(node);
  await waitFor(() => expect(balance()).toBe("40"));
  demo.wallet.next = "reject";
  await press(buy);
  expect(await refused()).toHaveTextContent("The request was cancelled.");
  await waitFor(() => expect(balance()).toBe("28"));
  expect(onHold()).toBeInTheDocument();
  expect(notice()).toHaveTextContent(ON_HOLD);
  await press(() => screen.getByRole("button", { name: "Try again" }));
  await again();
  await bought();
  await waitFor(() => expect(balance()).toBe("16"));
  // The refused try's alone: what the purchase spent isn't on hold.
  expect(onHold()!.parentElement).toHaveTextContent("12");
  expect(node.holds).toHaveLength(2);
}, 20_000);

it.each(from)("a try from %s the wallet never answered for says nothing of an earlier one's Credits coming back", async (_, open) => {
  const node = holdingNode(400);
  const { demo, buy, again } = open(node);
  await waitFor(() => expect(balance()).toBe("40"));
  demo.wallet.next = "reject";
  await press(buy);
  await refused();
  await waitFor(() => expect(notice()).toHaveTextContent(ON_HOLD));
  // The relay is out, so the wallet sends it itself, and its answer is lost.
  Object.assign(demo.relay.state, { mode: "refuse", refuseStatus: 503 });
  onTestFinished(fakeChain({}));
  await press(() => screen.getByRole("button", { name: "Try again" }));
  await again();
  const fee = await screen.findByTestId("purchase-pays", undefined, { timeout: 5000 });
  demo.wallet.next = "lost";
  await payTheFee(fee);
  await waitFor(() => expect(screen.getByTestId("buy-error")).toHaveTextContent("it may have gone through"), { timeout: 5000 });
  await waitFor(() => expect(balance()).toBe("16"));
  expect(onHold()).toBeInTheDocument();
  expect(notice()).toBeNull();
}, 20_000);

it.each(from)("a purchase from %s that goes through never shows its Credits as on hold", async (_, open) => {
  const node = holdingNode(400);
  const { buy } = open(node);
  await waitFor(() => expect(balance()).toBe("40"));
  let shown = false;
  const observer = new MutationObserver(() => void (shown ||= onHold() !== null || notice() !== null));
  observer.observe(document.body, { subtree: true, childList: true });
  onTestFinished(() => observer.disconnect());
  await press(buy);
  await bought();
  await waitFor(() => expect(balance()).toBe("28"));
  expect(shown).toBe(false);
}, 20_000);

it.each(from)("a refused try from %s that leaves too few Credits for another says so, and holds no more", async (_, open) => {
  // 15 held by the buyer: once 12 are on hold, the node gives no credit for a new try.
  const node = holdingNode(150);
  const { demo, buy, short } = open(node);
  await waitFor(() => expect(balance()).toBe("15"));
  demo.wallet.next = "reject";
  await press(buy);
  await refused();
  await waitFor(() => expect(balance()).toBe("3"));
  expect(onHold()).toBeInTheDocument();
  await short();
  expect(await screen.findByTestId("topup-total")).toBeInTheDocument();
  expect(node.holds).toHaveLength(1);
  expect(demo.relay.posts).toHaveLength(0);
  // 15 once they are back pays for it: the wait is said in place of what to buy, and packs can still be bought.
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByTestId("credits-on-hold")).toHaveTextContent(ON_HOLD);
  expect(screen.queryByText(/You will need to buy/)).toBeNull();
  expect(within(dialog).getByRole("button", { name: "Buy Credits" })).toBeEnabled();
  // They come back: the screen stops asking for more, with no reload.
  node.release();
  await act(() => poll());
  await waitFor(() => expect(balance()).toBe("15"));
  await waitFor(() => expect(notice()).toBeNull());
  expect(screen.queryByTestId("topup-total")).toBeNull();
}, 20_000);

it("on hold but not enough: what to buy is still said, in the same box", async () => {
  // 5 left and 12 on hold, for an item of 12 twice over: 24.
  const node = holdingNode(170);
  const { demo, buy } = shops["an item's page"](node);
  demo.wallet.next = "reject";
  await press(buy);
  await refused();
  await waitFor(() => expect(balance()).toBe("5"));
  cleanup();
  resetBuyNowCarts();
  const cart = createDemo({ session: "web3", lines: [{ ...hat, quantity: 2 }], handlers: node.handlers });
  render(<DemoShell demo={cart}>{header}<CartPage /></DemoShell>);
  await press(() => screen.getByTestId("pay-with-credits-topup"));
  const box = await screen.findByTestId("cart-checkout-insufficient");
  expect(box).toHaveTextContent(`You will need to buy 19 Credits to purchase these items. ${ON_HOLD}`);
  expect(screen.getAllByTestId("credits-on-hold")).toHaveLength(1);
}, 20_000);

it("a hold this browser didn't end, such as a purchase still confirming elsewhere, is never said to come back", async () => {
  const node = holdingNode(150);
  node.holds.push({ salt: `0x${"9".repeat(64)}`, cents: 120 });
  const demo = createDemo({ session: "web3", lines: [hat], handlers: node.handlers });
  render(<DemoShell demo={demo}>{header}<CartPage /></DemoShell>);
  await press(() => screen.getByTestId("pay-with-credits-topup"));
  expect(await screen.findByText(/You will need to buy 9 Credits/)).toBeInTheDocument();
  expect(onHold()).toBeInTheDocument();
  expect(notice()).toBeNull();
}, 20_000);

it("once the balance can't be read again, no amount is said", async () => {
  const node = holdingNode(400);
  let down = false;
  const read = node.handlers.userCredits!;
  node.handlers.userCredits = (call) => (down ? { status: 500, body: { ok: false, error: "down" } } : (read as (c: typeof call) => unknown)(call));
  const { demo, buy } = shops["an item's page"](node);
  await waitFor(() => expect(balance()).toBe("40"));
  demo.wallet.next = "reject";
  await press(buy);
  await refused();
  await waitFor(() => expect(notice()).toHaveTextContent(ON_HOLD));
  down = true;
  await act(() => poll());
  await waitFor(() => expect(notice()).toBeNull());
  expect(screen.getByTestId("buy-error")).toBeInTheDocument();
}, 20_000);

it("a shortage the node answered while paying goes away once the balance covers it", async () => {
  const node = holdingNode(150);
  const { buy } = shops["an item's page"](node);
  await waitFor(() => expect(balance()).toBe("15"));
  // Another tab's purchase holds them after this page read the balance.
  node.holds.push({ salt: `0x${"8".repeat(64)}`, cents: 120 });
  await press(buy);
  expect(await screen.findByTestId("topup-total", undefined, { timeout: 5000 })).toBeInTheDocument();
  await act(() => poll());
  await waitFor(() => expect(balance()).toBe("3"));
  expect(screen.getByTestId("topup-total")).toBeInTheDocument();
  node.release();
  await act(() => poll());
  await waitFor(() => expect(screen.queryByTestId("topup-total")).toBeNull());
  await press(buy);
  await bought();
}, 20_000);
