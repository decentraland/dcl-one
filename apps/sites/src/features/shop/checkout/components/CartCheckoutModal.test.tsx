// @vitest-environment jsdom
import "../../test-setup";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { createDemo, DemoShell } from "../demo";
import type { GroupStatus } from "@shop/model/purchase";
import CartCheckoutModal, { paymentUnderWay, type PaymentCount } from "./CartCheckoutModal";

/** The cart's checkout dialog on its processing screen, with the head's Credits as the cart gives them. */
function open(balance: number | null, payment: PaymentCount | null = null) {
  render(
    <DemoShell demo={createDemo({ session: "web2" })} path="/shop/cart">
      <CartCheckoutModal phase={{ kind: "processing", stage: "preparing", payment }} lines={[]} balance={balance} onClose={() => {}} onLeave={() => {}} onLeaveFailed={() => {}} onCheckout={() => {}} />
    </DemoShell>,
  );
  return screen.getByTestId("cart-checkout-balance");
}

describe("the cart's checkout dialog head", () => {
  it("reads the cart's Credits once, with their unit", () => {
    const balance = open(1250);
    expect(balance.querySelector(".shop-sr")).toHaveTextContent(/^1,250 Credits$/);
  });

  it("shows a balance the cart couldn't read as a dash, with no amount read out", () => {
    const balance = open(null);
    expect(balance).toHaveTextContent(/^My Credits Balance:—$/);
    expect(balance.querySelector(".shop-sr")).toBeNull();
  });
});

describe("the payment under way in the cart's checkout dialog", () => {
  it("counts it beside the bar and says it aloud", async () => {
    open(1250, { number: 1, total: 2 });
    expect(screen.getByRole("progressbar", { name: "Preparing your purchase…" })).toHaveTextContent(/^1\/2$/);
    await waitFor(() => expect(screen.getByTestId("cart-checkout-status")).toHaveTextContent("Preparing your purchase… Payment 1 of 2"));
  });

  it("counts nothing with a single payment", async () => {
    open(1250);
    expect(screen.getByRole("progressbar")).toHaveTextContent(/^$/);
    await waitFor(() => expect(screen.getByTestId("cart-checkout-status")).toHaveTextContent(/^Preparing your purchase…$/));
  });

  it.each<[string, GroupStatus[], string | null]>([
    ["the only one", ["pending"], null],
    ["the first, not started yet", ["idle", "idle"], "1/2"],
    ["the first", ["authorizing", "idle"], "1/2"],
    ["the second, after the first went through", ["confirmed", "submitted"], "2/2"],
    ["the second, after the first failed", ["failed", "authorizing"], "2/2"],
    ["the second, not started yet after the first failed", ["failed", "idle"], "2/2"],
    ["the one resumed, with the later one already confirmed", ["failed", "confirmed"], "2/2"],
    ["the first of two resumed", ["failed", "failed", "confirmed"], "2/3"],
    ["the last, just confirmed", ["confirmed", "confirmed"], "2/2"],
  ])("is %s: %j", (_, statuses, count) => {
    const at = paymentUnderWay(statuses.map((status) => ({ status }) as Parameters<typeof paymentUnderWay>[0][number]));
    expect(at && `${at.number}/${at.total}`).toBe(count);
  });
});
