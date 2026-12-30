// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { MetaTransactionError } from "../lib/metaTx";
import { fakeChain } from "../testing";
import { payOffer, PayFeeAlert, PayFeeBody } from "./payFee";

vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: "0xb0" }) }));
vi.mock("./kit", async (original) => ({ ...(await original<object>()), useShopProvider: () => null }));

const call = { chainId: CHAIN.POLYGON, from: `0x${"b0".repeat(20)}`, to: `0x${"c0".repeat(20)}`, data: "0x12" as const };
const refused = (code: string) => payOffer(new MetaTransactionError("no", code, 503, true, { error: code }, true, undefined, call))!;
const FEES = "https://polygonscan.com/gastracker";
let restore: () => void = () => {};
const onFails = vi.fn();
beforeEach(() => void onFails.mockClear());
afterEach(() => {
  restore();
  vi.useRealTimers();
});

function open(code: string, fee?: { gas?: bigint; fails?: boolean; balance?: bigint }, Kind: "body" | "alert" = "body") {
  restore = fakeChain({ fee });
  const props = { testId: "pays", chainId: CHAIN.POLYGON, offer: refused(code), unavailable: "It isn't available right now, and nothing was sent.", onLater: () => {}, onFails, send: () => {} };
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {Kind === "body" ? <PayFeeBody {...props} after={<p>One step only.</p>}>an item</PayFeeBody> : <PayFeeAlert {...props} after="One step only." />}
    </QueryClientProvider>,
  );
}
const names = () => screen.getAllByRole("button").map((button) => button.textContent);

describe.each(["body", "alert"] as const)("the choice to pay the fee, in a %s", (kind) => {
  it("asks once the fee is read, and says it with the balance", async () => {
    open("high_congestion", {}, kind);
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled());
    expect(screen.getByTestId("pays-fee")).toHaveTextContent(kind === "body" ? "About 0.01 POL · you have 1" : "Network fee: about 0.01 POL · you have 1");
    expect(screen.getByText(/One step only\./)).toBeInTheDocument();
    expect(names()).toEqual(["Try again later", "Pay the fee yourself"]);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each([
    ["high_congestion", "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent. Try again later.", true],
    ["relay_disabled", "We can't cover the network fee right now, and nothing was sent. Try again later.", false],
    ["sale_price_too_low", "This is priced too low for us to cover the network fee. You need about 0.01 POL on Polygon.", false],
  ])("offers nothing to pay to a wallet short of POL after %s", async (code, says, link) => {
    open(code, { balance: 5n * 10n ** 15n }, kind);
    await waitFor(() => expect(names()).toEqual(["Close"]));
    expect(screen.getByRole("alert")).toHaveTextContent(says);
    expect(screen.getByTestId("pays-fee")).toHaveTextContent(/about 0\.01 POL · you have 0\.005/i);
    expect(screen.queryByText(/One step only\./)).toBeNull();
    const fees = screen.queryByRole("link", { name: /See current network fees/ });
    if (link) expect(fees).toHaveAttribute("href", FEES);
    else expect(fees).toBeNull();
    // The button that paid is gone: the focus is on the one that is left.
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("still asks when the fee can't be told", async () => {
    open("high_congestion", undefined, kind);
    expect(await screen.findByText(/We couldn't work out the network fee/)).toBeInTheDocument();
    expect(names()).toEqual(["Try again later", "Pay the fee yourself"]);
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled();
  });

  it("hands over a call that the network would reject, as the relay's word that it would", async () => {
    open("high_congestion", { fails: true }, kind);
    await waitFor(() => expect(onFails).toHaveBeenCalledTimes(1), { timeout: 4_500 });
    expect(onFails.mock.calls[0]![0]).toMatchObject({ code: "invalid_transaction", notSent: true });
    expect(payOffer(onFails.mock.calls[0]![0])).toBeNull();
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
  });

  it("asks again by itself once the wallet has enough", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fee = { balance: 1n };
    open("high_congestion", fee, kind);
    await waitFor(() => expect(names()).toEqual(["Close"]));
    fee.balance = 10n ** 18n;
    await act(async () => vi.advanceTimersByTimeAsync(15_100));
    await waitFor(() => expect(names()).toEqual(["Try again later", "Pay the fee yourself"]));
  });
});
