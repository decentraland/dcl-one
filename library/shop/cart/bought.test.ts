import { describe, expect, it } from "vitest";

import { BOOK, storeMint, wearableResale, web2 } from "../payment/fixtures";
import { removeBoughtToken } from "./bought";
import { partitionCart } from "./partition";
import { createCartStore } from "./store";

const resale = wearableResale(web2());
if (resale.asset.token.kind !== "token") throw new Error("the resale fixture sells a token");
const TOKEN = { chainId: resale.asset.chainId, contractAddress: resale.asset.contract, tokenId: resale.asset.token.tokenId };

/** A buyer's cart holding a creator's item and the resale, saved before resales were bought from their page. */
function saved() {
  const cart = createCartStore({ storage: () => null });
  cart.scopeTo(BOOK.buyer);
  const mint = storeMint(web2());
  const item = cart.add({ asset: mint.asset, display: { name: "Hat" }, seen: mint });
  const token = cart.add({ asset: resale.asset, listing: { tradeId: "trade-resale-1" }, display: { name: "Jacket" }, seen: resale });
  return { cart, item: item.id, token: token.id, ids: () => cart.getSnapshot().lines.map((l) => l.id) };
}

describe("removeBoughtToken", () => {
  it("takes the token off the cart whatever listing it was saved from, and leaves the rest", () => {
    const { cart, item, ids } = saved();
    cart.add({ asset: resale.asset, listing: { orderId: "order-9" }, display: { name: "Jacket" } });
    removeBoughtToken(cart, { ...TOKEN, contractAddress: TOKEN.contractAddress.toUpperCase().replace("0X", "0x") });
    expect(ids()).toEqual([item]);
  });

  it.each([
    ["on another network", { chainId: 1 }],
    ["another token of the collection", { tokenId: "999" }],
    ["one it can't name", { contractAddress: "not an address" }],
  ])("leaves the cart as it was for %s", (_, other) => {
    const { cart, item, token, ids } = saved();
    removeBoughtToken(cart, { ...TOKEN, ...other });
    expect(ids()).toEqual([item, token]);
  });

  it.each([
    ["authorize", true],
    ["failed", false],
  ] as const)("a line the cart's own checkout is paying stays, one whose payment failed goes (%s)", (event, stays) => {
    const { cart, item, token, ids } = saved();
    const lines = cart.getSnapshot().lines.map((line) => ({ line: { ...line, method: "mana" as const }, offer: line.seen }));
    const groups = partitionCart(lines, { kind: "web3", address: BOOK.buyer } as never, { creditsBalance: 0 as never, report: () => {} }).groups;
    const started = cart.startCheckout(groups);
    const keyId = started.groups.find((g) => g.lineIds.includes(token))!.keyId;
    cart.dispatch(keyId, { type: "authorize" });
    if (event === "failed") cart.dispatch(keyId, { type: "failed", failure: { kind: "rejected", message: "Declined" } });
    removeBoughtToken(cart, TOKEN);
    expect(ids()).toEqual(stays ? [item, token] : [item]);
  });
});
