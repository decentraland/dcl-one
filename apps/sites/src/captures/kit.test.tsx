// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { textWithoutHidden } from "@/features/test-utils/visible-text";
import { KIT, kitNode } from "./kit";

describe("the checkout kit's capture views", () => {
  it.each(KIT.map((view) => view.id))("should draw %s in the kit's dialog with no host providers", (id) => {
    render(<>{kitNode(id)}</>);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  // The runner's `shows` match substrings, so "12 MANA" alone would also pass "112 MANA" or an amount in wei, and
  // "750 Credits" would pass "2,750 Credits". Each item row's price is read whole, as a screen reader reads it.
  it.each([
    ["shop/kit/asset-credits", ".shop-price__credits", "1,250 Credits"],
    ["shop/kit/asset-quantity", ".shop-price__credits", "750 Credits"],
    ["shop/kit/asset-mana-ethereum", ".shop-price__mana", "12 MANA"],
    ["shop/kit/asset-mana-polygon", ".shop-price__mana", "12.34 MANA"],
  ])("should draw exactly the price of %s, amount and unit", (id, selector, price) => {
    const { container } = render(<>{kitNode(id)}</>);
    const prices = container.querySelectorAll(selector);
    expect(prices).toHaveLength(1);
    expect(textWithoutHidden(prices[0]!).replace(/\s+/g, " ").trim()).toBe(price);
  });
});
