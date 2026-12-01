import { describe, expect, it } from "vitest";

import { purchaseIdentity } from "./purchaseIdentity";

const CONTRACT = "0x00000000000000000000000000000000000000aa";
const ITEM_ROUTE = { contractAddress: CONTRACT, itemId: "3", tokenId: null };
const TOKEN_ROUTE = { contractAddress: CONTRACT, itemId: null, tokenId: "42" };
const row = (chainId: number, over: Record<string, unknown> = {}) => ({ chainId, contractAddress: CONTRACT, itemId: "3", tokenId: "42", ...over });

describe("what a purchase from the item page buys", () => {
  it("an item route buys the shown listing's item on the listing's own chain", () => {
    expect(purchaseIdentity(ITEM_ROUTE, { listing: row(1) })).toEqual({ kind: "ready", asset: { chainId: 1, contract: CONTRACT, token: { kind: "item", itemId: "3" } } });
    expect(purchaseIdentity(ITEM_ROUTE, { listing: row(137) })).toMatchObject({ kind: "ready", asset: { chainId: 137 } });
    // Another spelling of the same item ID is the same item.
    expect(purchaseIdentity({ ...ITEM_ROUTE, itemId: "03" }, { listing: row(1) })).toMatchObject({ kind: "ready", asset: { token: { kind: "item", itemId: "3" } } });
  });

  it("waits for the listing: nothing else names the chain", () => {
    expect(purchaseIdentity(ITEM_ROUTE, { listing: null })).toEqual({ kind: "pending" });
    expect(purchaseIdentity(TOKEN_ROUTE, {})).toEqual({ kind: "pending" });
  });

  it("refuses a listing that isn't the route's item, or is on a chain the Shop doesn't sell on", () => {
    expect(purchaseIdentity(ITEM_ROUTE, { listing: row(1, { itemId: "4" }) })).toEqual({ kind: "conflict" });
    expect(purchaseIdentity(ITEM_ROUTE, { listing: row(1, { contractAddress: "0x00000000000000000000000000000000000000bb" }) })).toEqual({ kind: "conflict" });
    expect(purchaseIdentity(ITEM_ROUTE, { listing: row(56) })).toEqual({ kind: "conflict" });
    expect(purchaseIdentity({ ...ITEM_ROUTE, contractAddress: "not-an-address" }, { listing: row(1) })).toEqual({ kind: "conflict" });
  });

  it("refuses, rather than throwing, an ID the checks accept but the asset can't take", () => {
    // BigInt reads "0x3" as 3, so it matches the listing's item; an asset ID is decimal only.
    expect(purchaseIdentity({ ...ITEM_ROUTE, itemId: "0x3" }, { listing: row(1) })).toEqual({ kind: "conflict" });
    expect(purchaseIdentity({ ...TOKEN_ROUTE, tokenId: "0x2a" }, { token: row(1) })).toEqual({ kind: "conflict" });
  });

  it("a token route buys the token on its rows' chain, and refuses rows that disagree", () => {
    expect(purchaseIdentity(TOKEN_ROUTE, { token: row(1), tokenResale: row(1) })).toEqual({ kind: "ready", asset: { chainId: 1, contract: CONTRACT, token: { kind: "token", tokenId: "42" } } });
    expect(purchaseIdentity(TOKEN_ROUTE, { tokenResale: row(137) })).toMatchObject({ kind: "ready", asset: { chainId: 137 } });
    expect(purchaseIdentity(TOKEN_ROUTE, { token: row(1), tokenResale: row(137) })).toEqual({ kind: "conflict" });
    expect(purchaseIdentity(TOKEN_ROUTE, { token: row(1, { tokenId: "43" }) })).toEqual({ kind: "conflict" });
  });
});
