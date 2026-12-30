import { describe, expect, it } from "vitest";

import type { ShopEthereumSendState } from "@dcl/one-ui";
import { TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { justSettled, readsAgainOnOpen, tradeFault, type EthereumListing } from "./ethereumPay";

const LAND = `0x${"f8".repeat(20)}`;
const listing: EthereumListing = { tradeId: "trade-1", chainId: 1, contractAddress: LAND, tokenId: "42" };
const mana = { assetType: TRADE_ASSET.ERC20, contractAddress: `0x${"0f".repeat(20)}`, amount: "120", extra: "", beneficiary: LAND };
const token = { assetType: TRADE_ASSET.ERC721, contractAddress: LAND.toUpperCase().replace("0X", "0x"), tokenId: "0x2a", extra: "" };
const trade = (over: Partial<Trade> = {}): Trade => ({ id: "trade-1", chainId: 1, sent: [token], received: [mana], ...over }) as Trade;

describe("tradeFault", () => {
  it("should accept the trade of the page's token, however its address and id are written", () => {
    expect(tradeFault(trade(), listing, false)).toBeNull();
  });

  it.each([
    ["another trade", trade({ id: "trade-2" })],
    ["another chain", trade({ chainId: 137 } as Partial<Trade>)],
    ["another contract", trade({ sent: [{ ...token, contractAddress: `0x${"aa".repeat(20)}` }] })],
    ["another token", trade({ sent: [{ ...token, tokenId: "43" }] })],
    ["a token id that isn't a number", trade({ sent: [{ ...token, tokenId: "x" }] })],
    ["a collection item", trade({ sent: [{ assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: LAND, itemId: "42", extra: "" }] })],
    ["a second token with it", trade({ sent: [token, token] })],
    ["nothing", trade({ sent: [] })],
  ])("should refuse a trade that gives %s", (_what, given) => {
    expect(tradeFault(given, listing, true)).toBe("unsupported");
  });

  it("should take a price in USD only with the node's quote for it", () => {
    const usd = trade({ received: [{ ...mana, assetType: TRADE_ASSET.USD_PEGGED_MANA }] });
    expect(tradeFault(usd, listing, false)).toBe("not-in-mana");
    expect(tradeFault(usd, listing, true)).toBeNull();
  });

  it.each([
    ["asks for a token", trade({ received: [{ ...token, beneficiary: LAND }] })],
    ["asks for two things", trade({ received: [mana, mana] })],
    ["asks for nothing", trade({ received: [] })],
  ])("should refuse a trade that %s", (_what, given) => {
    expect(tradeFault(given, listing, true)).toBe("not-in-mana");
  });
});

describe("readsAgainOnOpen", () => {
  const read = { mana: { needed: 1n, balance: 1n }, eth: null };
  const review = { allowanceLeft: null, spender: "the Marketplace", price: 1n, approve: null, fee: { likely: 1n, max: 1n }, steps: ["buy"] as const };
  const view = { funds: "checking" as const, review: null, send: null, tryAgain: null };
  const send = (kind: ShopEthereumSendState["kind"]) => ({ kind }) as ShopEthereumSendState;

  it.each([
    ["a review from before", { ...view, review }, true],
    ["funds read before", { ...view, funds: read }, true],
    ["a fee that rose", { ...view, send: send("fee-moved") }, true],
    ["a purchase not confirmed yet", { ...view, send: send("unconfirmed") }, true],
    ["a purchase still starting from the records", view, false],
    ["a purchase that a new try would replace", { ...view, send: send("unconfirmed"), tryAgain: () => {} }, false],
    ["a purchase being sent", { ...view, send: send("sending") }, false],
    ["a finished purchase", { ...view, send: send("complete") }, false],
  ])("should decide on %s", (_what, given, expected) => {
    expect(readsAgainOnOpen(given, false)).toBe(expected);
  });

  it("should tell a failed purchase before reading again", () => {
    expect(readsAgainOnOpen({ ...view, send: send("failed") }, false)).toBe(false);
    expect(readsAgainOnOpen({ ...view, send: send("failed") }, true)).toBe(true);
  });
});

const MINUTE = 60_000;
it.each([
  ["sent and settled now", 1, 0, true],
  ["sent and not yet noted as settled", 1, null, true],
  ["settled a while ago, as a page that slept finds it", 10, 5, false],
  ["sent long ago, and noted as settled only now", 40, 0, false],
])("should take a purchase %s for one that just went through, or not", (_which, sent, settled, just) => {
  const now = Date.now();
  expect(justSettled({ sentAt: now - sent * MINUTE, ...(settled === null ? {} : { settledAt: now - settled * MINUTE }) }, now)).toBe(just);
});
