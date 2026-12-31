import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { wasRefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import { CHAIN } from "@shop/model/chain";
import { MULTICALL3 } from "@shop/model/multicall";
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
    const check = sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [resaleTrade({ contract: OLDER_BOOK })])!;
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
    await expect(sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [one])!()).resolves.toBeUndefined();
    for (const trades of [[one, resaleTrade({ sent: [other] })], [resaleTrade({ sent: [...one.sent, other] })]]) await expect(sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, trades)!()).rejects.toThrow(/isn't selling this item right now/);
  });

  it("is marked as the page's own refusal, so nothing tries another way of sending", async () => {
    const chain = createFakeChain();
    chain.approvals.set(permission(BOOK.collection, BOOK.marketplace.contract), false);
    const error = await sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [resaleTrade()])!().catch((e: unknown) => e);
    expect(wasRefusedBeforeWallet(error)).toBe(true);
  });

  it("asks no permission for an item not minted yet, only whether its listing stands", async () => {
    const chain = createFakeChain();
    await expect(sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [creatorTrade()])!()).resolves.toBeUndefined();
    expect(chain.calls.map((c) => c.to)).toEqual([MULTICALL3]);
  });

  it("says that a listing ended, not that its seller stopped selling, when both are so", async () => {
    const chain = createFakeChain();
    chain.approvals.set(permission(BOOK.collection, BOOK.marketplace.contract), false);
    chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
    await expect(sellerCheck({ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [resaleTrade()])!("authorized")).rejects.toThrow("Your MANA is authorized, but this item is no longer available, so nothing was bought.");
  });

  it("is none for a purchase of no listing", () => {
    expect(sellerCheck({ reader: createFakeChain(), buyer: BOOK.buyer }, CHAIN.POLYGON, [])).toBeUndefined();
  });
});
