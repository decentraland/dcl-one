// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { storeMint } from "@shop/payment/fixtures";

import CartPage from "./CartPage";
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
    await waitFor(() => {
      expect(confirmButton()).toBeEnabled();
      fireEvent.click(confirmButton());
    });
    expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
    await act(async () => {});
    await waitFor(() => expect(events.map((e) => e.event)).toEqual(["Shop Started Checkout", "Shop Completed Purchase"]));
    expect(events[0]).toMatchObject({ type: "track", writeKey: "shop-key-example", anonymousId: "sid-example", properties: { checkout_source: "cart", cart_size: 1, cart_value_credits: 12, cart_value_usd: 1.2, has_sufficient_credits: true } });
    expect(events[1]).toMatchObject({ type: "track", writeKey: "shop-key-example", properties: { items: [{ item_id: "7", token_id: null, price_usd: 1.2 }], value_credits: 12, value_usd: 1.2, purchase_type: "item", is_primary: true, payment_type: "credits", transaction_hash: expect.stringMatching(/^0x/) } });
  });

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
