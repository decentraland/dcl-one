// @vitest-environment jsdom
import "../test-setup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CurrencyTips } from "@dcl/one-ui";
import { Mana } from "./format";

afterEach(cleanup);

describe("when a LAND price draws its MANA", () => {
  it("should keep its exact amount in the whole price's title without the tips", () => {
    const { container } = render(<Mana text="1,500" />);
    expect(container.firstElementChild?.getAttribute("title")).toBe("1,500 MANA on Ethereum");
  });

  it("should move that title to the figure under the tips, its mark naming the MANA on hover", () => {
    const { container } = render(
      <CurrencyTips chains={{ ethereum: 1 }}>
        <Mana text="1,500" />
      </CurrencyTips>,
    );
    expect(container.firstElementChild?.hasAttribute("title")).toBe(false);
    expect(screen.getByText("1,500").getAttribute("title")).toBe("1,500 MANA on Ethereum");
    fireEvent.mouseEnter(container.querySelector("svg")!);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual(["MANA on Ethereum"]);
  });

  it("should read its MANA with the amount before any hover, on Ethereum and on Polygon", () => {
    const { container } = render(
      <>
        <Mana text="1,500" />
        <Mana text="2" network="polygon" />
      </>,
    );
    expect([...container.children].map(readText)).toEqual(["1,500 MANA on Ethereum", "2 MANA on Polygon"]);
  });

  it.each([
    ["ethereum", "MANA on Sepolia"],
    ["polygon", "MANA on Polygon Amoy"],
  ] as const)("should name one network for a %s price on a test build: its mark, its figure and its read text", (network, name) => {
    const { container } = render(
      <CurrencyTips chains={{ ethereum: 11155111, polygon: 80002 }}>
        <Mana text="1,500" network={network} />
      </CurrencyTips>,
    );
    const price = container.firstElementChild!;
    expect(readText(price)).toBe(`1,500 ${name}`);
    expect(screen.getByText("1,500").getAttribute("title")).toBe(`1,500 ${name}`);
    fireEvent.mouseEnter(price.querySelector("svg")!);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual([name]);
  });
});

/** What a screen reader reads of an element: its text without aria-hidden subtrees. A title is an attribute, never read. */
function readText(element: Element): string {
  const walk = (node: Node): string =>
    node.nodeType === Node.TEXT_NODE ? (node.textContent ?? "") : node instanceof Element && node.getAttribute("aria-hidden") === "true" ? "" : [...node.childNodes].map(walk).join("");
  return walk(element).replace(/\s+/g, " ").trim();
}
