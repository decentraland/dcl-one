// @vitest-environment jsdom
import "../test-setup";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { catalogClient, COLLECTION, ShopHarness, TOKEN_ID } from "../discovery/fixtures";
import { ReportedGate } from "./ReportedGate";

const open = (reported: boolean | null) =>
  render(
    <ShopHarness
      session="web3"
      path="/shop/token/:contractAddress/:tokenId/sell"
      entry={`/shop/token/${COLLECTION}/${TOKEN_ID}/sell`}
      client={catalogClient("ok", { [`/v1/reported-tokens/137/${COLLECTION}/${TOKEN_ID}`]: { ok: true, data: { reported } } })}
    >
      <ReportedGate>
        <p>The sell form</p>
      </ReportedGate>
    </ShopHarness>,
  );

beforeEach(() => invalidateShopQueries());

describe("a page that sells, rents or offers, opened by its link", () => {
  it("says a reported token can't be, in place of the form", async () => {
    open(true);
    expect(await screen.findByTestId("token-reported")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    expect(screen.queryByText("The sell form")).toBeNull();
    expect(screen.getByRole("button", { name: "Back to the item" })).toBeInTheDocument();
  });

  it.each([false, null])("opens the form when the node answers %s", async (reported) => {
    open(reported);
    expect(await screen.findByText("The sell form")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("token-reported")).toBeNull();
  });
});
