import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { wasRefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import { BOOK } from "@shop/payment/fixtures";
import { describe, expect, it } from "vitest";
import { createFakeChain, creatorTrade, resaleTrade } from "../fakes";
import { sellerCheck, SellerStoppedError } from "./sellerCheck";

const OLDER_BOOK = `0x${"5".repeat(40)}`;
const OTHER_COLLECTION = `0x${"6".repeat(40)}`;
const permission = (collection: string, operator: string) => `137:${collection}:${BOOK.reseller}:${operator}`.toLowerCase();

describe("sellerCheck", () => {
  it("asks for the marketplace the listing was signed for, whatever the others may take", async () => {
    const chain = createFakeChain();
    const check = sellerCheck({ reader: chain }, 137, [resaleTrade({ contract: OLDER_BOOK })])!;
    chain.approvals.set(permission(BOOK.collection, OLDER_BOOK), false);
    await expect(check()).rejects.toThrow(SellerStoppedError);
    chain.approvals.set(permission(BOOK.collection, OLDER_BOOK), true);
    chain.approvals.set(permission(BOOK.collection, BOOK.marketplace.contract), false);
    await expect(check()).resolves.toBeUndefined();
  });

  it("stops several listings, and a listing of several tokens, over any one of their tokens", async () => {
    const chain = createFakeChain();
    const other = { assetType: ASSET_TYPE.ERC721, contractAddress: OTHER_COLLECTION, tokenId: "9", extra: "0x" };
    const one = resaleTrade();
    chain.approvals.set(permission(OTHER_COLLECTION, one.contract), false);
    await expect(sellerCheck({ reader: chain }, 137, [one])!()).resolves.toBeUndefined();
    for (const trades of [[one, resaleTrade({ sent: [other] })], [resaleTrade({ sent: [...one.sent, other] })]]) await expect(sellerCheck({ reader: chain }, 137, trades)!()).rejects.toThrow(/isn't selling this item right now/);
  });

  it("is marked as the page's own refusal, so nothing tries another way of sending", async () => {
    const chain = createFakeChain();
    chain.approvals.set(permission(BOOK.collection, BOOK.marketplace.contract), false);
    const error = await sellerCheck({ reader: chain }, 137, [resaleTrade()])!().catch((e: unknown) => e);
    expect(wasRefusedBeforeWallet(error)).toBe(true);
  });

  it("is none for an item not minted yet", () => {
    expect(sellerCheck({ reader: createFakeChain() }, 137, [creatorTrade()])).toBeUndefined();
  });
});
