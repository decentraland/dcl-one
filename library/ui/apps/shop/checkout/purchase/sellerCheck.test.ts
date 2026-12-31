import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { wasRefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import { CHAIN } from "@shop/model/chain";
import { MULTICALL3 } from "@shop/model/multicall";
import { BOOK, CREATOR_COUPON_ADDRESS } from "@shop/payment/fixtures";
import { describe, expect, it } from "vitest";
import { getCouponManagerForTrade } from "../lib/marketplace";
import { createFakeChain, creatorTrade, resaleTrade } from "../fakes";
import type { ListingCoupon } from "./encoding";
import { listingCheck, sellerCheck, SellerStoppedError } from "./sellerCheck";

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

  describe("only the discount ended", () => {
    const trade = creatorTrade();
    const manager = getCouponManagerForTrade(trade)!;
    const coupon = { id: "sale-1", signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: trade.checks, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature: `0x${"bb".repeat(65)}`, proof: [] } as unknown as ListingCoupon;
    const checks = (earlier = false) => {
      const chain = createFakeChain();
      chain.signatures.push({ functionName: "cancelledSignatures", contract: manager, result: true });
      const args = [{ reader: chain, buyer: BOOK.buyer }, CHAIN.POLYGON, [trade], [coupon], () => earlier] as const;
      return { seller: sellerCheck(...args)!, listing: listingCheck(...args)! };
    };
    const stopped = (check: Promise<void>) => check.then(() => null, (e: SellerStoppedError) => [e.message, e.discountEnded]);
    const GONE = "This item is no longer available, so nothing was bought.";

    it("is told apart while nothing was sent, held or tried before, its message the one of any sale that ended", async () => {
      expect(await stopped(checks().seller())).toEqual([GONE, true]);
      expect(await stopped(checks().listing(undefined, false))).toEqual([GONE, true]);
    });

    it.each(["seller", "listing"] as const)("is not once MANA was authorized, or an earlier try may have bought it (%s)", async (kind) => {
      expect(await stopped(checks()[kind]("authorized"))).toEqual(["Your MANA is authorized, but this item is no longer available, so nothing was bought.", false]);
      expect(await stopped(checks()[kind]("cleared"))).toEqual(["Your earlier MANA authorization was turned off, but this item is no longer available, so nothing was bought.", false]);
      expect(await stopped(checks(true)[kind]())).toEqual(["This item is no longer available. Your earlier try may have gone through, so check My Items before you try again.", false]);
    });

    it("is not while Credits are held, or may be", async () => {
      expect(await stopped(checks().listing(undefined, true))).toEqual([`${GONE} The Credits it held come back on their own.`, false]);
      expect(await stopped(checks().listing(undefined, "maybe"))).toEqual([`${GONE} Any Credits it held come back on their own.`, false]);
    });
  });

  it("is none for a purchase of no listing", () => {
    expect(sellerCheck({ reader: createFakeChain(), buyer: BOOK.buyer }, CHAIN.POLYGON, [])).toBeUndefined();
  });
});
