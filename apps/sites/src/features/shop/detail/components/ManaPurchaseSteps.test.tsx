// @vitest-environment jsdom
import "../../test-setup";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CLEARING_FIRST } from "@shop/market/lib/allowance";
import { CHAIN } from "@shop/model/chain";
import { manaFromWhole } from "@shop/model/money";
import type { OrderPhase } from "../../market/purchase/executeOrder";
import accessibility from "../../ShopAccessibility.module.css";
import { ManaPurchaseSteps, movedTo, purchaseFrame, purchaseOf, purchaseStatus } from "./ManaPurchaseSteps";

const SPENDER = `0x${"5".repeat(40)}`;
const parcel = purchaseOf({ name: "Parcel 12,-4", price: manaFromWhole(3500), chainId: CHAIN.ETHEREUM, spender: SPENDER });
/** The purchase after each of `steps`. */
const after = (...steps: OrderPhase[]) => steps.reduce((at, step) => movedTo<never>(step, at), parcel);

describe("a purchase with MANA under way", () => {
  it("needs no steps when the MANA is already authorized: the wallet is asked once", () => {
    for (const at of [parcel, after("checking"), after("checking", "confirming"), after("checking", "confirming", "pending")]) {
      const { unmount } = render(<ManaPurchaseSteps purchase={at} />);
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(purchaseFrame(at)).toEqual({ title: "Buy Item", titled: false });
      unmount();
    }
  });

  it("says what Authorize allows on Ethereum: that contract, up to that amount, for a network fee", () => {
    render(<ManaPurchaseSteps purchase={after("checking", "approving")} />);
    const step = screen.getByRole("group", { name: "Authorize MANA" });
    expect(step).toHaveTextContent("First, authorize the Decentraland Marketplace on Ethereum to use your MANA for this purchase. No MANA is charged now: you only pay the network fee.");
    expect(within(step).getByRole("link", { name: /Decentraland Marketplace/ })).toHaveAttribute("href", `https://etherscan.io/address/${SPENDER}`);
    expect(within(step).getByRole("status")).toHaveTextContent("Authorize 3,500 MANA in your wallet, then wait for Ethereum to confirm it. The purchase comes next.");
    expect(purchaseFrame(after("approving"))).toEqual({ title: "Complete your purchase", titled: true });
  });

  it("clears an earlier authorization in the first step, and reads out only that one from the dialog", () => {
    const clearing = after("checking", "clearing");
    const { rerender } = render(<ManaPurchaseSteps purchase={clearing} />);
    const says = within(screen.getByRole("group", { name: "Authorize MANA" })).getByRole("status");
    expect(says).toHaveTextContent(CLEARING_FIRST);
    expect(purchaseStatus(clearing)).toBe(CLEARING_FIRST);
    const approving = movedTo<never>("approving", clearing);
    rerender(<ManaPurchaseSteps purchase={approving} />);
    expect(says).toHaveTextContent(/^Authorize 3,500 MANA in your wallet/);
    expect(purchaseStatus(approving)).toBe(CLEARING_FIRST);
  });

  it("sends the buyer to their wallet in the second step: seen in its text, and read out by its message", () => {
    const { rerender } = render(<ManaPurchaseSteps purchase={after("approving", "confirming")} />);
    const step = screen.getByRole("group", { name: "Buy Parcel 12,-4" });
    expect(within(step).getByText(/^MANA authorized\. Now confirm the purchase in your wallet/)).toHaveTextContent("MANA authorized. Now confirm the purchase in your wallet: Parcel 12,-4 for 3,500 MANA.");
    expect(step.querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    const says = within(step).getByRole("status");
    expect(says).toHaveTextContent(/^Confirm the purchase in your wallet… Waiting for your wallet…$/);
    // What the step says already isn't drawn a second time.
    expect(within(says).getByText("Confirm the purchase in your wallet…")).toHaveClass(accessibility.visuallyHidden!);
    // Once it is sent there is nothing left to confirm there.
    rerender(<ManaPurchaseSteps purchase={after("approving", "confirming", "pending")} />);
    expect(step).toHaveTextContent("MANA authorized. Your purchase was sent: Parcel 12,-4 for 3,500 MANA.");
    expect(step).not.toHaveTextContent(/your wallet/);
  });

  it("leaves a dialog that shows something else by then as it is", () => {
    const failed = { kind: "error", message: "It failed." };
    expect(movedTo("confirming", failed)).toBe(failed);
  });
});
