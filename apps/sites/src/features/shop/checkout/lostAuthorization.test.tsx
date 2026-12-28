// @vitest-environment jsdom
import "../test-setup";
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CartStorage } from "@shop/cart/storage";
import { storeMint } from "@shop/payment/fixtures";
import { batchAuthorization, type FakeHandlers } from "@dcl/one-ui/apps/shop/checkout/fakes";
import BuyModal, { resetBuyNowCarts } from "../detail/components/BuyModal";
import CartPage from "./CartPage";
import { createDemo, DemoShell } from "./demo";

const NO_ANSWER = /We didn't get an answer about your Credits, so nothing was bought/;

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/**
 * A node that holds the Credits of each new purchase, and answers an id it knows with the credit it holds for it. `before`
 * runs before each answer leaves: it may hold it back, or throw to lose it.
 */
function holdingNode(balanceCents: number, before: (asked: number) => void | Promise<void> = () => {}) {
  const holds = new Map<string, { salt: string; cents: number }>();
  let asked = 0;
  const held = () => [...holds.values()].reduce((sum, h) => sum + h.cents, 0);
  const free = () => balanceCents - held();
  const handlers: FakeHandlers = {
    userCredits: () => ({
      credits: [],
      totalCredits: 0,
      totals: { expiring: 0, nonExpiring: 0 },
      usd: { balanceCents: free(), credits: Math.floor(free() / 10), ...(held() ? { held: { cents: held(), credits: held() / 10, releasesAtSeconds: null, purchases: [] } } : {}) },
    }),
    authorizeCreditBatch: async ({ body }) => {
      const { items, operationId } = body as { items: { usdPriceCents: number }[]; operationId?: string };
      const key = operationId ?? `unnamed ${asked}`;
      const cents = batchAuthorization(items).usdCents;
      if (!holds.has(key)) {
        if (cents > free()) return { status: 402, body: { ok: false, error: "Insufficient credits", message: "Insufficient credits", balanceCents: free(), requiredCents: cents } };
        holds.set(key, { salt: `0x${(holds.size + 1).toString(16).padStart(64, "0")}`, cents });
      }
      await before(++asked);
      return batchAuthorization(items, holds.get(key)!.salt);
    },
  };
  return { holds, handlers };
}

const hat = { offer: (s: Parameters<typeof storeMint>[0]) => storeMint(s), name: "Rainbow Hat", rarity: "epic", category: "wearable" };

function openCart(node: ReturnType<typeof holdingNode>, storage = memoryStorage()) {
  const demo = createDemo({ session: "web2", storage, lines: [hat], handlers: node.handlers });
  demo.cart.setQuantity(demo.lines[0]!.id, 1);
  const view = render(
    <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
      <CartPage />
    </DemoShell>,
  );
  return { demo, view };
}

async function press(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}

/** The connection comes back some time after the page read the balance: it is read again, with what the node holds taken off. */
async function reconnect(demo: ReturnType<typeof createDemo>) {
  const reads = () => demo.shop.log.filter((r) => r.name === "userCredits").length;
  const before = reads();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
  await act(async () => onlineManager.setOnline(false));
  await act(async () => onlineManager.setOnline(true));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  resetBuyNowCarts();
  sessionStorage.clear();
});

describe("a Credits purchase whose answer from the node was lost, for a buyer whose Credits cover it once", () => {
  // 12 Credits to pay, 15 held by the buyer.
  const BALANCE = 150;
  const firstTwo = (asked: number) => {
    if (asked <= 2) throw new Error("the connection dropped");
  };

  const ways: [string, (demo: ReturnType<typeof createDemo>) => Promise<void>][] = [
    ["at once", async () => {}],
    ["once the connection is back", reconnect],
  ];

  it.each(ways)("is bought from the cart on Try again %s, with its Credits held once", async (_when, wait) => {
    const node = holdingNode(BALANCE, firstTwo);
    const { demo } = openCart(node);
    await press(() => screen.getByTestId("pay-with-credits"));
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    const said = (await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).textContent;
    expect(demo.relay.posts).toHaveLength(0);
    await wait(demo);
    await press(() => within(dialog).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(node.holds.size).toBe(1);
    expect(demo.relay.posts).toHaveLength(1);
    expect(said).toMatch(NO_ANSWER);
  }, 20_000);

  it.each(ways)("is bought from an item's page on Try again %s, with its Credits held once", async (_when, wait) => {
    const node = holdingNode(BALANCE, firstTwo);
    const demo = createDemo({ session: "web2", lines: [hat], handlers: node.handlers });
    const { asset, listing, display, seen } = demo.lines[0]!;
    demo.cart.clear();
    render(
      <DemoShell demo={demo} path="/shop/item">
        <BuyModal line={{ asset, listing, display, seen }} returnPath="/shop/item" resume={null} onClose={() => {}} />
      </DemoShell>,
    );
    await press(() => screen.getByTestId("buy-modal-buy"));
    const said = (await screen.findByTestId("buy-error", undefined, { timeout: 5000 })).textContent;
    await wait(demo);
    await press(() => screen.getByRole("button", { name: "Try again" }));
    await press(() => screen.getByTestId("buy-modal-buy"));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(node.holds.size).toBe(1);
    expect(demo.relay.posts).toHaveLength(1);
    expect(said).toMatch(NO_ANSWER);
  }, 20_000);

  it("is bought from the cart after a reload, with its Credits held once", async () => {
    const storage = memoryStorage();
    const node = holdingNode(BALANCE, (asked) => (asked === 1 ? new Promise(() => {}) : undefined));
    const before = openCart(node, storage);
    await press(() => screen.getByTestId("pay-with-credits"));
    await waitFor(() => expect(node.holds.size).toBe(1));
    before.view.unmount();
    const { demo } = openCart(node, storage);
    await press(() => screen.getByTestId("resume-checkout"));
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(node.holds.size).toBe(1);
    expect(demo.relay.posts).toHaveLength(1);
  }, 20_000);
});

it("a cart whose quantity changed after a lost answer is asked for anew", async () => {
  const node = holdingNode(10_000, (asked) => {
    if (asked <= 2) throw new Error("the connection dropped");
  });
  const { demo } = openCart(node);
  await press(() => screen.getByTestId("pay-with-credits"));
  const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
  await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
  act(() => demo.cart.setQuantity(demo.lines[0]!.id, 2));
  await press(() => within(dialog).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
  const asked = demo.shop.log.filter((r) => r.name === "authorizeCreditBatch").map((r) => r.body as { items: unknown[]; operationId: string });
  expect(asked.map((r) => r.items.length)).toEqual([1, 1, 2]);
  expect(asked[2]!.operationId).not.toBe(asked[0]!.operationId);
}, 20_000);

it("the Credits held for a lost answer count for the same lines, not for another cart", async () => {
  // 24 Credits asked for two copies, 27 held by the buyer: 3 are left, and one copy costs 12.
  const node = holdingNode(270, (asked) => {
    if (asked <= 2) throw new Error("the connection dropped");
  });
  const { demo } = openCart(node);
  act(() => demo.cart.setQuantity(demo.lines[0]!.id, 2));
  await press(() => screen.getByTestId("pay-with-credits"));
  const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
  await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
  await reconnect(demo);
  await waitFor(() => expect(within(dialog).getByTestId("cart-checkout-balance")).toHaveTextContent("27"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(await screen.findByTestId("pay-with-credits")).toBeInTheDocument();
  act(() => demo.cart.setQuantity(demo.lines[0]!.id, 1));
  expect(await screen.findByTestId("pay-with-credits-topup")).toBeInTheDocument();
  expect(screen.queryByTestId("pay-with-credits")).toBeNull();
}, 20_000);

it("two tabs that pay for one cart at once hold its Credits once, and buy it once", async () => {
  const storage = memoryStorage();
  let answer = () => {};
  const both = new Promise<void>((resolve) => (answer = resolve));
  const node = holdingNode(10_000, () => both);
  const tabs = [openCart(node, storage), openCart(node, storage)];
  for (const { view } of tabs) await press(() => within(view.container).getByTestId("pay-with-credits"));
  await waitFor(() => expect(tabs.flatMap((t) => t.demo.shop.log.filter((r) => r.name === "authorizeCreditBatch"))).toHaveLength(2));
  await act(async () => answer());
  expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
  expect(node.holds.size).toBe(1);
  expect(tabs.flatMap((t) => t.demo.relay.posts)).toHaveLength(1);
}, 20_000);
