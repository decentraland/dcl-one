// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { beforeEach, describe, expect, it } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { catalogClient, COLLECTION, ShopHarness, TOKEN_ID } from "../discovery/fixtures";
import { ReportedGate } from "./ReportedGate";

/** A form whose dialog, over the page, sends something. */
function Form() {
  const [sent, setSent] = useState(false);
  return (
    <>
      <p>The sell form</p>
      {createPortal(<button onClick={() => setSent(true)}>{sent ? "Waiting for the network" : "Send"}</button>, document.body)}
    </>
  );
}

const open = (reported: boolean | null, held?: Promise<void>, id = TOKEN_ID) =>
  render(
    <ShopHarness
      session="web3"
      path="/shop/token/:contractAddress/:tokenId/sell"
      entry={`/shop/token/${COLLECTION}/${id}/sell`}
      client={catalogClient("ok", { [`/v1/reported-tokens/137/${COLLECTION}/${TOKEN_ID}`]: async () => (await held, { ok: true, data: { reported } }) })}
    >
      <ReportedGate>
        <Form />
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

  it("says so for a link that writes the token's id with zeros before it", async () => {
    open(true, undefined, `00${TOKEN_ID}`);
    expect(await screen.findByTestId("token-reported")).toBeInTheDocument();
  });

  it.each([
    ["takes the form's place before anything was pressed", false],
    ["leaves what was already sent on screen", true],
  ])("a report that arrives late %s", async (_, sent) => {
    let release = (): void => undefined;
    open(true, new Promise<void>((r) => (release = r)));
    expect(await screen.findByText("The sell form")).toBeInTheDocument();
    if (sent) fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => release());
    expect(await screen.findByTestId("token-reported")).toBeInTheDocument();
    expect(screen.queryByText("The sell form") !== null).toBe(sent);
    expect(screen.queryByRole("button", { name: "Waiting for the network" }) !== null).toBe(sent);
  });

  it.each([false, null])("opens the form when the node answers %s", async (reported) => {
    open(reported);
    expect(await screen.findByText("The sell form")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("token-reported")).toBeNull();
  });
});
