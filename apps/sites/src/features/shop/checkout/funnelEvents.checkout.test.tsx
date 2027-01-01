// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { creatorOrder, storeMint } from "@shop/payment/fixtures";

import CartPage from "./CartPage";
import { cartInputFor } from "../discovery/components/AssetCard";
import { batchAuthorization } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { BOOK } from "@shop/payment/fixtures";

import { createDemo, DemoShell, type DemoLine } from "./demo";

const HAT_LINE: DemoLine = { offer: (s) => storeMint(s), name: "Rainbow Hat" };
const SEGMENT = /\/v1\/(track|page)$/;

/** Answers the page's session lookup and collects the events that leave for Segment; any other request passes through. */
function collectEvents(): Array<Record<string, any>> {
  const events: Array<Record<string, any>> = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example" }));
    if (SEGMENT.test(url)) {
      events.push(JSON.parse(String(init?.body)));
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    return real(input, init);
  });
  return events;
}

const confirmButton = () => screen.queryByTestId("pay-with-credits") ?? screen.getByTestId("pay-with-credits-topup");

/** Checks and clicks in one step: the cart is priced twice, so the button turns enabled, disabled, enabled. */
async function clickWhenEnabled(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}

beforeEach(() => {
  window.history.replaceState({}, "", "/shop/cart");
  Object.assign(window, { __DCL_PUBLIC__: { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" } });
});
afterEach(() => {
  Reflect.deleteProperty(window, "__DCL_PUBLIC__");
  window.history.replaceState({}, "", "/");
});

describe("when a buyer pays for the cart on the website's Shop", () => {
  it("should send Shop Started Checkout, then Shop Completed Purchase, once each, to the Shop's source", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [HAT_LINE] });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(confirmButton);
    expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
    await act(async () => {});
    await waitFor(() => expect(events.map((e) => e.event)).toEqual(["Shop Started Checkout", "Shop Completed Purchase"]));
    expect(events[0]).toMatchObject({ type: "track", writeKey: "shop-key-example", anonymousId: "sid-example", properties: { checkout_source: "cart", cart_size: 1, cart_value_credits: 12, cart_value_usd: 1.2, has_sufficient_credits: true } });
    expect(events[1]).toMatchObject({ type: "track", writeKey: "shop-key-example", properties: { items: [{ item_id: "7", token_id: null, price_usd: 1.2 }], value_credits: 12, value_usd: 1.2, purchase_type: "item", is_primary: true, payment_type: "credits", no_crypto_step: true, transaction_hash: expect.stringMatching(/^0x/) } });
  });

  it("should send Shop Started Checkout with has_sufficient_credits false when Checkout is pressed without the Credits to pay", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [HAT_LINE], balanceCents: 0 });
    render(
      <DemoShell demo={demo}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    expect(await screen.findByTestId("cart-checkout")).toBeTruthy();
    await waitFor(() => expect(events.map((e) => e.event)).toContain("Shop Started Checkout"));
    const started = events.filter((e) => e.event === "Shop Started Checkout");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ type: "track", writeKey: "shop-key-example", properties: { checkout_source: "cart", cart_size: 1, cart_value_credits: 12, cart_value_usd: 1.2, has_sufficient_credits: false } });
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
  });

  it("should still complete the purchase when building its events throws", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [HAT_LINE] });
    // Only the events read where a line was added from: unreadable, it breaks each one built from the line.
    const line = demo.cart.getSnapshot().lines[0]!;
    Object.defineProperty(line.provenance, "source", { get: () => { throw new Error("unreadable"); } });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(confirmButton);
    expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
    expect(events.some((e) => e.event === "Shop Completed Purchase")).toBe(false);
  });

  const ORDER_LINE: DemoLine = { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Boots" };
  const OTHER_HAT: DemoLine = { offer: (s) => storeMint(s, "wearable", 9n), name: "Other Hat" };
  const purchases = (events: Array<Record<string, any>>) => events.filter((e) => e.event === "Shop Completed Purchase").map((e) => e.properties);

  it("should send one Shop Completed Purchase per transaction, each with its own items, value and hash", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [ORDER_LINE, OTHER_HAT] });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(confirmButton);
    expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
    await waitFor(() => expect(purchases(events)).toHaveLength(2));
    const [first, second] = purchases(events).sort((a, b) => String(a.items[0].item_id).localeCompare(String(b.items[0].item_id)));
    expect(first).toMatchObject({ items: [{ item_id: "7" }], value_credits: 10, value_usd: 1, payment_type: "credits", partial: false, transaction_hash: expect.stringMatching(/^0x/) });
    expect(second).toMatchObject({ items: [{ item_id: "9" }], value_credits: 12, value_usd: 1.2, payment_type: "credits", partial: false, transaction_hash: expect.stringMatching(/^0x/) });
    expect(first!.items).toHaveLength(1);
    expect(second!.items).toHaveLength(1);
    expect(first!.transaction_hash).not.toBe(second!.transaction_hash);
    expect(first!.checkout_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(second!.checkout_id).toBe(first!.checkout_id);
    expect(first!.checkout_id.replace(/-/g, "")).not.toContain(BOOK.buyer.slice(2).toLowerCase());
    expect(events.filter((e) => e.event === "Shop Started Checkout")).toHaveLength(1);
  });

  it("should send what was charged with partial true when another payment of the cart did not go through", async () => {
    const events = collectEvents();
    let asked = 0;
    const demo = createDemo({ session: "web3", lines: [ORDER_LINE, OTHER_HAT], handlers: { authorizeCreditBatch: ({ body }) => (++asked === 1 ? batchAuthorization((body as { items: { usdPriceCents: number }[] }).items) : { status: 500, body: { ok: false, error: "down" } }) } });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(confirmButton);
    await waitFor(() => expect(events.some((e) => e.event === "Shop Purchase Failed")).toBe(true));
    await waitFor(() => expect(purchases(events)).toHaveLength(1));
    expect(purchases(events)[0]).toMatchObject({ partial: true, payment_type: "credits", transaction_hash: expect.stringMatching(/^0x/) });
    expect(purchases(events)[0]!.items).toHaveLength(1);
    expect(events.find((e) => e.event === "Shop Purchase Failed")!.properties).toMatchObject({ partial: true, checkout_id: purchases(events)[0]!.checkout_id });
    expect(purchases(events)[0]!.checkout_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
  });

  it("should give two separate checkouts different ids", async () => {
    const events = collectEvents();
    for (const line of [HAT_LINE, OTHER_HAT]) {
      const demo = createDemo({ session: "web3", lines: [line] });
      const view = render(
        <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
          <CartPage />
        </DemoShell>,
      );
      await clickWhenEnabled(confirmButton);
      expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
      view.unmount();
      window.history.replaceState({}, "", "/shop/cart");
    }
    await waitFor(() => expect(purchases(events)).toHaveLength(2));
    const [first, second] = purchases(events);
    expect(first!.checkout_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(second!.checkout_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(second!.checkout_id).not.toBe(first!.checkout_id);
  });

  it("should keep whether an item is smart on the line the cart takes of it", () => {
    const item = { contractAddress: BOOK.collection, chainId: 137, itemId: "7", name: "Hat", thumbnail: "", category: "wearable", rarity: "epic", creator: "", priceCredits: 12 };
    expect(cartInputFor({ ...item, isSmart: true })!.display.isSmart).toBe(true);
    expect(cartInputFor(item)!.display).not.toHaveProperty("isSmart");
  });

  it("should send a line paid in MANA with its MANA amount and its dollars", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [{ ...ORDER_LINE, method: "mana" }] });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    await waitFor(() => expect(purchases(events)).toHaveLength(1), { timeout: 5000 });
    const [sale] = purchases(events);
    expect(sale).toMatchObject({ payment_type: "mana", partial: false });
    expect(sale).not.toHaveProperty("no_crypto_step");
    expect(sale!.value_mana).toBeGreaterThan(0);
    expect(sale!.items[0].price_mana).toBe(sale!.value_mana);
    expect(sale!.value_usd).not.toBe(0);
  }, 15_000);

  it("should send Shop Removed From Cart once when a line is taken out on the cart page", async () => {
    const events = collectEvents();
    const demo = createDemo({ session: "web3", lines: [HAT_LINE] });
    render(
      <DemoShell demo={demo}>
        <CartPage />
      </DemoShell>,
    );
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", { name: /remove/i }));
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]));
    await waitFor(() => expect(events.map((e) => e.event)).toEqual(["Shop Removed From Cart"]));
    expect(events[0]!.properties).toMatchObject({ cart_size: 0 });
  });
});
