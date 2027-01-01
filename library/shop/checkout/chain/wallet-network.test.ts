import { describe, expect, it } from "vitest";

import { ERROR_COPY, friendlyError } from "../lib/errors";
import { noFundsForFee, RefusedBeforeWallet, walletRefused } from "./wallet-network";

const error = (message: string, more: object = {}) => Object.assign(new Error(message), more);

describe("a wallet's answer that says nothing went out", () => {
  it.each<[string, unknown]>([
    ["its owner's no", error("User rejected the request.", { code: 4001 })],
    ["its owner's no, over a lost connection", error("The wallet disconnected.", { code: 4001 })],
    ["ethers' own", error("no", { code: "ACTION_REJECTED" })],
    ["an account it doesn't take", error("Unauthorized", { code: 4100 })],
    ["no funds for the fee", error("insufficient funds for gas * price + value")],
    ["the page's refusal, before it was asked", new RefusedBeforeWallet("User rejected")],
  ])("is %s", (_, e) => expect(walletRefused(e)).toBe(true));

  it.each<[string, unknown]>([
    ["disconnected", error("User rejected the request.", { code: 4900 })],
    ["lost its network", error("insufficient funds for gas", { code: 4901 })],
    ["wraps the disconnection", error("User rejected the request.", { cause: error("gone", { code: 4900 }) })],
    ["wraps it in its data", error("insufficient funds", { data: { originalError: { code: 4901 } } })],
    ["timed out", error("insufficient funds: the request timed out")],
    ["still has a request open", error("User denied: request already pending", { code: -32002 })],
    ["couldn't be reached", error("user rejected", { code: "NETWORK_ERROR" })],
  ])("isn't of one that %s, whatever else it says", (_, e) => expect(walletRefused(e)).toBe(false));
});

describe("a relay that can't pay for what it was asked to send", () => {
  const says = (name: string) => Object.assign(new Error("Error simulating transaction: insufficient funds for gas"), { name });
  it.each(["GaslessUnavailableError", "MetaTransactionError"])("%s says nothing of the buyer's own funds", (name) => {
    expect(noFundsForFee(says(name))).toBe(false);
    expect(friendlyError(says(name), "It didn't go through.", { sale: true })).toBe("It didn't go through.");
  });
  it("the wallet's own answer still does", () => {
    expect(noFundsForFee(says("Error"))).toBe(true);
    expect(friendlyError(says("Error"), "It didn't go through.", { sale: true })).toBe(ERROR_COPY.noFundsForFee);
  });
});
