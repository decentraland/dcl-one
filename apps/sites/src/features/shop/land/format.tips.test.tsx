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
});
