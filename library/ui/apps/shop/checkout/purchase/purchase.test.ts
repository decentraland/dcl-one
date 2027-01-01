// @vitest-environment jsdom
import { freshReview } from "../fresh-review";
import { decodeFunctionData, encodeAbiParameters, keccak256, maxUint256, type Hex } from "viem";
import { subscribeEndedCredits } from "@shop/credits/endedCredits";
import { ReviewEndedError } from "@shop/model/review";
import { CREDITS_MANAGER_ABI, MARKETPLACE_ABI, OFFCHAIN_META_TX_ABI } from "@shop/checkout/chain/abi";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setSplitPaymentForTests } from "@shop/payment/present";

import { partitionCart, type CartGroup } from "@shop/cart/partition";
import { createCartStore } from "@dcl/one-ui/apps/shop/wallet-account";
import { type CartStorage, type CartStore } from "@shop/cart/store";
import { offerQuote, type CartLine, type GroupProgress, type PurchaseOffer } from "@shop/model/purchase";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import { evmAddress } from "@shop/model/address";
import { tokenAsset } from "@shop/model/asset";
import { CHAIN } from "@shop/model/chain";
import { MULTICALL3 } from "@shop/model/multicall";
import type { ManaWei } from "@shop/model/money";
import type { Session } from "@shop/model/settlement";
import { presentPayment } from "@shop/payment/present";
import {
  BOOK,
  ITEM,
  TOKEN,
  bundleOrder,
  CREATOR_COUPON_ADDRESS,
  creatorOrder,
  estateResale,
  nameRegistration,
  nameResale,
  parcelResale,
  rental,
  serverOffer,
  storeMint,
  storePrice,
  wearableResale,
  web2,
  web3,
} from "@shop/payment/fixtures";
import {
  batchAuthorization,
  createFakeChain,
  createFakeEvidence,
  createFakeLocks,
  createFakeRelay,
  createFakeShop,
  createFakeWallet,
  creatorTrade,
  relayedApproval,
  resaleTrade,
  type FakeHandlers,
} from "../fakes";
import { getCouponManagerForTrade, getLatestOffChainMarketplaceContract } from "../lib/marketplace";
import { ASSET_TYPE, type ListingCoupon, type SignedTrade } from "./encoding";
import { manaAllowance } from "@shop/checkout/lib/allowance";
import { reviewCart, resolveLine, liveResolvers, partitionReservations, couponForTrade, classifyTrade, classifyStoreMint, isLineBuyable, tradeManaPrice, type ResolvedLine, type SettlementResolvers } from "./cart";
import { createShopClient } from "@shop/api/shop";
import { ACCOUNT_READ_MS, AFTER_PENDING, NAMED_ONE_AT_A_TIME, resumeCheckout, runGroup, runGroups, splitPriceOf, watchGroup, type ApprovalRequest, type CheckoutDeps } from "./executor";
import { computePaymentOptions, distributeCreditsAcrossUnits, findOption, hasPayableOption } from "@shop/checkout/purchase/payment-options";
import type { FeeRequest } from "./payFee";
import type { RailContext } from "./rail";
import { createSpendGuard } from "@shop/checkout/purchase/spend-guard";
import { RefusedBeforeWallet } from "../chain/wallet";
import { refusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import type { ChainReader } from "../chain/rpc";
import { noteMined, resetHeadsForTests } from "../../../../../web-core/shop-rpc";
import { requireContracts } from "../chain/contracts";
import { AuthorizationKind, type ShopAuthorization } from "../lib/authorizations";
import { directGrantKey, exactGrantLock } from "@shop/checkout/persistenceKeys";
import { webLock } from "../../../../../web-core/web-lock";
import { confirmIntent, IntentRefusedError, intentProvider, registerBoundSigner } from "@shop/market/lib/intentProvider";
import { purchaseIntent, type ReviewedSplit } from "./intent";

function memoryStorage(): CartStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

type Spec = { offer: PurchaseOffer; tradeId?: string; listing?: CartLine["listing"]; name: string; method?: "credits" | "mana" };

function cartWith(offers: Spec[], storage = memoryStorage()): { store: CartStore; lines: CartLine[]; storage: typeof storage } {
  const store = createCartStore({ storage: () => storage });
  store.scopeTo(BOOK.buyer);
  for (const o of offers) {
    const line = store.add({ asset: o.offer.asset, listing: o.listing ?? (o.tradeId ? { tradeId: o.tradeId } : {}), display: { name: o.name }, seen: o.offer });
    if (o.method) store.setMethod(line.id, o.method);
  }
  return { store, lines: store.getSnapshot().lines, storage };
}

const noop = () => {};


// The split (Credits and MANA together) follows its rollout (`dapps-shop-credits-mana-split`), off unless a render says
// on: these tests cover it as it runs once it is offered.
let undoSplit: () => void = () => {};
beforeEach(() => {
  resetHeadsForTests();
  undoSplit = setSplitPaymentForTests(true);
});
afterEach(() => undoSplit());

describe("the settlement groups: a credits group never holds a restricted line", () => {
  const session = web3();
  const offers = [
    { offer: storeMint(session), name: "Hat" },
    { offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" },
    { offer: wearableResale(session), tradeId: "trade-resale-1", name: "Resale" },
    { offer: parcelResale(session), listing: { orderId: "order-parcel" }, name: "Parcel" },
    { offer: estateResale(session), tradeId: "trade-estate", name: "Estate" },
    { offer: nameResale(session), tradeId: "trade-name", name: "NAME resale" },
    { offer: rental(session), listing: { rentalId: "rental-1" }, name: "Rental" },
    { offer: nameRegistration(session), listing: { name: "Nacho" }, name: "NAME" },
  ];

  it("partitions a mixed cart by method, chain and contract, restricted lines only ever in MANA groups", () => {
    const { lines } = cartWith(offers);
    expect(lines).toHaveLength(offers.length);
    const priced = lines.map((line, i) => ({ line, offer: offers[i]!.offer }));
    const part = partitionCart(priced, session, { report: noop });
    expect(part.ok).toBe(true);
    const restricted = new Set(priced.filter((p) => presentPayment(p.offer, session, { report: noop }).manaOnly).map((p) => p.line.id));
    expect(restricted.size).toBe(5);
    for (const g of part.groups.filter((g) => g.key.method === "credits")) {
      for (const id of g.lineIds) expect(restricted.has(id), id).toBe(false);
    }
    for (const id of restricted) {
      expect(part.groups.find((g) => g.lineIds.includes(id))!.key.method).toBe("mana");
    }
    expect(part.totals.credits.charged).toBeGreaterThan(0);
    expect(part.totals.mana).toBeGreaterThan(0n);
  });

  it("refuses a restricted line whose buyer asked for credits instead of moving it", () => {
    const { lines } = cartWith([{ offer: wearableResale(session), tradeId: "r", name: "Resale", method: "credits" }]);
    const part = partitionCart([{ line: lines[0]!, offer: wearableResale(session) }], session, { report: noop });
    expect(part.groups).toEqual([]);
    expect(part.refused).toEqual([expect.objectContaining({ code: "methodNotAllowed", method: "credits", allowed: ["mana"] })]);
  });
});

describe("payment options come from the rule, not from balances", () => {
  it("an eligible line stays credits-first with an explicit top-up when short; MANA second with credits+MANA inside it", () => {
    const view = presentPayment(storeMint(web3()), web3(), { creditsBalance: 30 as never, manaBalance: 5n * 10n ** 18n as never, report: noop });
    const o = computePaymentOptions(view);
    expect(o.preferred).toBe("credits");
    expect(o.options.map((x) => x.method)).toEqual(["credits", "combined", "mana"]);
    expect(o.topUp).toEqual({ short: 90, required: 120, balance: 30 });
    expect(findOption(o, "credits")!.state.kind).toBe("topUpRequired");
    expect(hasPayableOption(o)).toBe(true);
  });

  it("a listing's MANA price is its ERC-20 amount after the coupon, as the contract takes it; a USD-pegged one has none", () => {
    const erc20 = (amount: bigint) =>
      creatorTrade({ received: [{ assetType: ASSET_TYPE.ERC20, contractAddress: BOOK.mana, amount: amount.toString(), extra: "0x", beneficiary: BOOK.creator }] });
    const coupon = { discount: 300_000 } as ListingCoupon;
    expect(tradeManaPrice(erc20(25n * 10n ** 17n), undefined)).toBe(25n * 10n ** 17n);
    // 2.5 MANA less floor(2.5 * 30%): 1.75 MANA.
    expect(tradeManaPrice(erc20(25n * 10n ** 17n), coupon)).toBe(175n * 10n ** 16n);
    // An odd wei: the kept part rounds up, as `amount - floor(amount * ppm / 1e6)` does.
    expect(tradeManaPrice(erc20(7n), coupon)).toBe(7n - (7n * 300_000n) / 1_000_000n);
    expect(tradeManaPrice(creatorTrade(), undefined)).toBeNull();
  });

  it("a USD-pegged line has no credits+MANA rail: its MANA is only fixed at settlement", () => {
    const view = presentPayment(creatorOrder(web3()), web3(), { creditsBalance: 30 as never, manaBalance: 5n * 10n ** 18n as never, report: noop });
    const o = computePaymentOptions(view);
    expect(o.options.map((x) => x.method)).toEqual(["credits", "mana"]);
    expect(o.topUp).toEqual({ short: 70, required: 100, balance: 30 });
  });

  it("a resale is MANA only: no credit price, no top-up, no combined rail; web2 pays it on Polygon, and gets guidance on Ethereum", () => {
    const o = computePaymentOptions(presentPayment(wearableResale(web2()), web2(), { creditsBalance: 0 as never, report: noop }));
    expect(o.options.map((x) => x.method)).toEqual(["mana"]);
    expect(o.topUp).toBeNull();
    expect(o.manaOnly).toBe(true);
    // its in-app signer pays a Polygon resale's MANA through the relay: no wallet asked for
    expect(o.guidance).toBeNull();
    expect(hasPayableOption(o)).toBe(true);
    // a NAME resale settles on Ethereum, which needs gas: a wallet is asked for
    const name = computePaymentOptions(presentPayment(nameResale(web2()), web2(), { creditsBalance: 0 as never, report: noop }));
    expect(name.guidance).toMatchObject({ chainId: 1, account: BOOK.buyer, nativeGasRequired: true });
    expect(hasPayableOption(name)).toBe(false);
  });

  it("spreads a balance across units in order", () => {
    expect(distributeCreditsAcrossUnits([100, 100, 100], 150)).toEqual([100, 50, 0]);
  });
});

function resolvers(over: Partial<SettlementResolvers> = {}): SettlementResolvers {
  return {
    trade: async (line) => (line.listing.tradeId === "trade-resale-1" ? resaleTrade() : line.listing.tradeId ? creatorTrade() : null),
    store: async () => ({ priceWei: (2_300n * 10n ** 15n).toString(), available: 10 }),
    coupon: async () => undefined,
    ...over,
  };
}

describe("resolving a line for settlement against the offer the buyer confirmed", () => {
  const session = web3();

  it("a creator order resolves to its trade; a store mint to its live price", async () => {
    const { lines } = cartWith([
      { offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" },
      { offer: storeMint(session), name: "Hat" },
    ]);
    const order = await resolveLine(lines[0]!, creatorOrder(session), session, BOOK.buyer, resolvers());
    expect(order).toMatchObject({ status: "buyable", resolved: { acquisition: "trade", method: "credits", quote: { method: "credits", quoted: 100 } } });
    const mint = await resolveLine(lines[1]!, storeMint(session), session, BOOK.buyer, resolvers());
    expect(mint).toMatchObject({ status: "buyable", resolved: { acquisition: "store" } });
  });

  it("an offer for another asset, the same item on the other chain included, is stale: never the line's purchase", async () => {
    const { lines } = cartWith([{ offer: storeMint(session), name: "Hat" }]);
    const line = lines[0]!;
    const elsewhere = { ...storeMint(session), asset: { ...line.asset, chainId: line.asset.chainId === 1 ? 137 : 1 } };
    expect(await resolveLine(line, elsewhere, session, BOOK.buyer, resolvers())).toEqual({ status: "stale", lineId: line.id, detail: "another item" });
  });

  it("a signed trade that sells another asset, or a store sale at another chain's store, is stale: never bought", async () => {
    const { lines } = cartWith([
      { offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" },
      { offer: storeMint(session), name: "Hat" },
    ]);
    const order = lines[0]!;
    const anotherItem = creatorTrade({ sent: [{ assetType: ASSET_TYPE.COLLECTION_ITEM, contractAddress: BOOK.collection, itemId: "999", extra: "0x" }] });
    expect(await resolveLine(order, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => anotherItem }))).toEqual({ status: "stale", lineId: order.id, detail: "another item" });
    const anotherChain = creatorTrade({ chainId: 1 });
    expect(await resolveLine(order, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => anotherChain }))).toEqual({ status: "stale", lineId: order.id, detail: "another item" });
    // An Ethereum line whose offer settles at Polygon's store: the mint would be sent on Polygon.
    const mint = { ...lines[1]!, asset: { ...lines[1]!.asset, chainId: 1 } };
    expect(await resolveLine(mint, { ...storeMint(session), asset: mint.asset }, session, BOOK.buyer, resolvers())).toEqual({ status: "stale", lineId: mint.id, detail: "settles elsewhere" });
  });

  it("a quoted bundle settles only as the trade reviewed, whose first asset is the line's: the whole bundle buys, a substituted one never", async () => {
    const bundle = bundleOrder(session);
    const { lines } = cartWith([{ offer: bundle, tradeId: "trade-bundle-1", name: "Bundle" }]);
    const line = lines[0]!;
    const own = creatorTrade().sent[0]!;
    const other = { assetType: ASSET_TYPE.COLLECTION_ITEM, contractAddress: BOOK.collection, itemId: "8", extra: "0x" };
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, other] });
    const stale = { status: "stale", lineId: line.id, detail: "another item" };
    expect(await resolveLine(line, bundle, session, BOOK.buyer, resolvers({ trade: async () => whole }))).toMatchObject({ status: "buyable" });
    // Another trade that sends the line's asset among others (one found for the line in place of the reviewed one).
    expect(await resolveLine(line, bundle, session, BOOK.buyer, resolvers({ trade: async () => ({ ...whole, id: "trade-bundle-2" }) }))).toEqual({ ...stale, detail: "listing replaced" });
    // The reviewed trade, with another asset first: the node checks the first one.
    expect(await resolveLine(line, bundle, session, BOOK.buyer, resolvers({ trade: async () => ({ ...whole, sent: [other, own] }) }))).toEqual(stale);
    // Its availability follows the same rule.
    expect(classifyTrade(line, whole)).toBe("available");
    expect(classifyTrade(line, { ...whole, id: "trade-bundle-2" })).toBe("unavailable");
    // An ordinary offer still takes only a trade of its one asset.
    const { lines: plain } = cartWith([{ offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" }]);
    const twoAssets = creatorTrade({ sent: [own, other] });
    expect(await resolveLine(plain[0]!, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => twoAssets }))).toEqual({ status: "stale", lineId: plain[0]!.id, detail: "another item" });
  });

  describe("a line whose trade is gone", () => {
    // The $1 creator listing the buyer reviewed, and the same item's new listing at $100: same chain, asset and marketplace.
    const usdPegged = (dollars: bigint) => [{ assetType: ASSET_TYPE.USD_PEGGED_MANA, contractAddress: BOOK.mana, amount: (dollars * 10n ** 18n).toString(), extra: "0x", beneficiary: BOOK.creator }];
    const replacement = creatorTrade({ id: "trade-creator-2", received: usdPegged(100n) });

    it("never settles the listing found in its place, paid either way: it is stale until quoted and confirmed", async () => {
      const { lines } = cartWith([{ offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" }]);
      const replaced = { status: "stale", lineId: lines[0]!.id, detail: "listing replaced" };
      for (const method of ["credits", "mana"] as const) {
        expect(await resolveLine({ ...lines[0]!, method }, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => replacement }))).toEqual(replaced);
      }
      expect(classifyTrade(lines[0]!, replacement)).toBe("unavailable");
      // Its own trade still settles.
      expect(await resolveLine({ ...lines[0]!, method: "mana" }, creatorOrder(session), session, BOOK.buyer, resolvers())).toMatchObject({ status: "buyable" });
    });

    it("through the live reads: a 404 for its trade and a $100 listing in its place is stale, never a $100 purchase target", async () => {
      const row = { contractAddress: BOOK.collection, itemId: String(ITEM), chainId: 137, network: "MATIC", listingType: "primary", source: "trade", acquisition: "trade", tradeId: replacement.id };
      const replacementPath = `/shop-api/v1/trades/${replacement.id}`;
      const requests: string[] = [];
      const client = createShopClient({
        base: "http://shop.test", mode: "canonical", signer: null,
        transport: async ({ url }) => {
          const path = new URL(url).pathname;
          requests.push(path);
          if (path === "/shop-api/v3/catalog/unified") return { status: 200, body: JSON.stringify({ data: [row], total: 1 }) };
          if (path === replacementPath) return { status: 200, body: JSON.stringify(replacement) };
          if (path === "/shop-api/v1/trades/trade-creator-1") return { status: 404, body: "{}" };
          throw new Error("Unexpected checkout request: " + path);
        },
      });
      const { lines } = cartWith([{ offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" }]);
      for (const method of ["credits", "mana"] as const) {
        expect(await resolveLine({ ...lines[0]!, method }, creatorOrder(session), session, BOOK.buyer, liveResolvers(client))).toEqual({ status: "stale", lineId: lines[0]!.id, detail: "listing replaced" });
      }
      // The replacement was read: discovery, never settlement.
      expect(requests).toContain(replacementPath);
    });

    it("a line naming no trade, paid in MANA, whose offer carries no USD price to hold a USD-pegged trade to, is stale", async () => {
      // An offer from a node that quotes no USD price with MANA: no Credits quote, and no `usdCents`.
      const offer = creatorOrder(session);
      const manaOnly: PurchaseOffer = { ...offer, quotes: offer.quotes.filter((q) => q.method === "mana").map((q) => (q.method === "mana" ? { method: "mana", amount: q.amount } : q)) };
      const { lines } = cartWith([{ offer: manaOnly, name: "Order" }]);
      const line = { ...lines[0]!, method: "mana" as const };
      expect(await resolveLine(line, manaOnly, session, BOOK.buyer, resolvers({ trade: async () => creatorTrade() }))).toEqual({ status: "stale", lineId: line.id, detail: "price moved" });
      // The line that names its trade settles it: its signed price is the one reviewed.
      const { lines: named } = cartWith([{ offer: manaOnly, tradeId: "trade-creator-1", name: "Order" }]);
      expect(await resolveLine({ ...named[0]!, method: "mana" }, manaOnly, session, BOOK.buyer, resolvers())).toMatchObject({ status: "buyable" });
    });

    it("a USD-pegged trade paid in MANA with no Credits quote is held to the MANA quote's own USD price", async () => {
      const offer = creatorOrder(session);
      const manaOnly: PurchaseOffer = { ...offer, quotes: offer.quotes.filter((q) => q.method === "mana") };
      expect(manaOnly.quotes).toEqual([expect.objectContaining({ method: "mana", usdCents: expect.any(Number) })]);
      const { lines } = cartWith([{ offer: manaOnly, name: "Order" }]);
      const line = { ...lines[0]!, method: "mana" as const };
      expect(await resolveLine(line, manaOnly, session, BOOK.buyer, resolvers({ trade: async () => creatorTrade() }))).toMatchObject({ status: "buyable" });
      expect(await resolveLine(line, manaOnly, session, BOOK.buyer, resolvers({ trade: async () => replacement }))).toEqual({ status: "stale", lineId: line.id, detail: "price moved" });
    });

    it("a USD-pegged trade paid in MANA is held to the USD price the offer was quoted at", async () => {
      // A line naming no trade takes the one found for its item: its signed price must still be the quoted one.
      const { lines } = cartWith([{ offer: creatorOrder(session), name: "Order" }]);
      const line = { ...lines[0]!, method: "mana" as const };
      expect(await resolveLine(line, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => replacement }))).toEqual({ status: "stale", lineId: line.id, detail: "price moved" });
      expect(await resolveLine(line, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => creatorTrade() }))).toMatchObject({ status: "buyable" });
    });
  });

  it("stale price, sold listing, own listing and unsupported settlement are each named, never charged", async () => {
    const { lines } = cartWith([{ offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" }]);
    const moved = creatorTrade({ received: [{ assetType: 2, contractAddress: BOOK.mana, amount: (2n * 10n ** 18n).toString() }] });
    expect((await resolveLine(lines[0]!, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => moved }))).status).toBe("stale");
    expect((await resolveLine(lines[0]!, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => null }))).status).toBe("gone");
    expect((await resolveLine(lines[0]!, creatorOrder(session), session, BOOK.creator, resolvers())).status).toBe("own");
    const name = cartWith([{ offer: nameRegistration(session), name: "NAME" }]).lines[0]!;
    expect((await resolveLine(name, nameRegistration(session), session, BOOK.buyer, resolvers())).status).toBe("unsupported");
    const mint = cartWith([{ offer: storeMint(session), name: "Hat" }]).lines[0]!;
    const repriced = resolvers({ store: async () => ({ priceWei: "1", available: 10 }) });
    mint.method = "mana";
    expect((await resolveLine(mint, storeMint(session), session, BOOK.buyer, repriced)).status).toBe("stale");
  });

  it("a trade settles only for one price in its network's MANA: another token, or a second leg, has no price here", async () => {
    const OTHER_TOKEN = `0x${"5e".repeat(20)}`;
    const wei = 23n * 10n ** 17n;
    const leg = (contractAddress: string, assetType: number = ASSET_TYPE.ERC20) => ({ assetType, contractAddress, amount: wei.toString(), extra: "0x", beneficiary: BOOK.creator });
    const quoted = creatorOrder(session);
    const offer: PurchaseOffer = { ...quoted, quotes: quoted.quotes.map((q) => (q.method === "mana" ? { method: "mana" as const, amount: wei as ManaWei } : q)) };
    const line = { ...cartWith([{ offer: quoted, tradeId: "trade-creator-1", name: "Order" }]).lines[0]!, method: "mana" as const };
    const settles = (received: SignedTrade["received"]) => resolveLine(line, offer, session, BOOK.buyer, resolvers({ trade: async () => creatorTrade({ received }) }));
    const stale = { status: "stale", lineId: line.id, detail: "price moved" };

    // The listing as it is signed: one MANA leg at the quoted price.
    expect(await settles([leg(BOOK.mana)])).toMatchObject({ status: "buyable" });
    expect(tradeManaPrice(creatorTrade({ received: [leg(BOOK.mana.toUpperCase().replace("0X", "0x"))] }), undefined)).toBe(wei);
    // The same amount of another ERC-20, or of USD named on another token.
    expect(await settles([leg(OTHER_TOKEN)])).toEqual(stale);
    expect(await settles([leg(OTHER_TOKEN, ASSET_TYPE.USD_PEGGED_MANA)])).toEqual(stale);
    expect(tradeManaPrice(creatorTrade({ received: [leg(OTHER_TOKEN)] }), undefined)).toBeNull();
    expect(classifyTrade(line, creatorTrade({ received: [leg(OTHER_TOKEN)] }))).toBe("unavailable");
    // The quoted MANA leg with one more behind it.
    expect(await settles([leg(BOOK.mana), leg(BOOK.mana)])).toEqual(stale);
    expect(await settles([leg(BOOK.mana), leg(OTHER_TOKEN)])).toEqual(stale);
    expect(tradeManaPrice(creatorTrade({ received: [leg(BOOK.mana), leg(BOOK.mana)] }), undefined)).toBeNull();
    expect(classifyTrade(line, creatorTrade({ received: [leg(BOOK.mana), leg(BOOK.mana)] }))).toBe("unavailable");
    // A leg that is no price at all.
    expect(await settles([{ assetType: ASSET_TYPE.ERC721, contractAddress: BOOK.mana, tokenId: "1", extra: "0x" }])).toEqual(stale);
  });

  it("a line paid with Credits alone is held to its offer's MANA quote for a MANA price, whichever wallet signs it", async () => {
    for (const who of [web3(), web2()]) {
      // A mint: the store asks the price its offer quoted in MANA, or it moved since the review.
      const offer = storeMint(who);
      const mint = { ...cartWith([{ offer, name: "Hat" }]).lines[0]!, method: "credits" as const };
      const asks = (priceWei: bigint) => resolvers({ store: async () => ({ priceWei: priceWei.toString(), available: 10 }) });
      expect(await resolveLine(mint, offer, who, BOOK.buyer, asks(storePrice("wearable")))).toMatchObject({ status: "buyable" });
      expect(await resolveLine(mint, offer, who, BOOK.buyer, asks(storePrice("wearable") + 1n))).toEqual({ status: "stale", lineId: mint.id, detail: "store price moved" });
      // An offer with no MANA quote settles what the store asks, as before; a wallet's signer refuses it itself.
      const creditsOnly: PurchaseOffer = { ...offer, quotes: offer.quotes.filter((q) => q.method === "credits") };
      expect(await resolveLine(mint, creditsOnly, who, BOOK.buyer, asks(storePrice("wearable") + 1n))).toMatchObject({ status: "buyable" });
      // A listing priced in MANA: its signed price against the offer's MANA quote, the trade named or not.
      const quoted = creatorOrder(who);
      const atMana = (wei: bigint): PurchaseOffer => ({ ...quoted, quotes: quoted.quotes.map((q) => (q.method === "mana" ? { method: "mana" as const, amount: wei as ManaWei } : q)) });
      const listing = creatorTrade({ received: [{ assetType: ASSET_TYPE.ERC20, contractAddress: BOOK.mana, amount: (23n * 10n ** 17n).toString(), extra: "0x", beneficiary: BOOK.creator }] });
      const line = { ...cartWith([{ offer: quoted, tradeId: "trade-creator-1", name: "Order" }]).lines[0]!, method: "credits" as const };
      expect(await resolveLine(line, atMana(23n * 10n ** 17n), who, BOOK.buyer, resolvers({ trade: async () => listing }))).toMatchObject({ status: "buyable" });
      expect(await resolveLine(line, atMana(22n * 10n ** 17n), who, BOOK.buyer, resolvers({ trade: async () => listing }))).toEqual({ status: "stale", lineId: line.id, detail: "price moved" });
    }
  });

  it("a coupon line settles with the coupon the offer was priced with, or goes stale", async () => {
    const COUPON = CREATOR_COUPON_ADDRESS;
    const priced = creatorOrder(session, "wearable", 100_000);
    expect(priced.coupon).toEqual({ id: "sale-1", couponAddress: COUPON, discountPpm: 100_000 });
    const { lines } = cartWith([{ offer: priced, tradeId: "trade-creator-1", name: "Order" }]);
    const line = { ...lines[0]!, method: "mana" as const };
    const now = Date.now();
    const live = (over: Partial<ListingCoupon> = {}): ListingCoupon =>
      ({
        id: "sale-1",
        signer: BOOK.creator,
        couponManager: getCouponManagerForTrade(creatorTrade())!,
        couponAddress: COUPON,
        checks: { uses: 10, expiration: now + 86_400_000, effective: now - 1_000, salt: "0x00", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
        discountType: 1,
        discount: 100_000,
        root: `0x${"00".repeat(32)}`,
        signature: `0x${"bb".repeat(65)}`,
        proof: [],
        ...over,
      }) as ListingCoupon;
    const withCoupon = (coupon: ListingCoupon | undefined) => resolvers({ coupon: async () => coupon });
    const settled = await resolveLine(line, priced, session, BOOK.buyer, withCoupon(live()), now);
    expect(settled).toMatchObject({ status: "buyable", resolved: { coupon: { id: "sale-1" } } });
    // The USD-priced line paid in MANA is not re-checked by price: only the coupon's identity stops a worse sale.
    for (const changed of [live({ discount: 50_000 }), live({ id: "sale-2" }), live({ couponAddress: "0x0000000000000000000000000000000000000001" }), undefined]) {
      expect((await resolveLine(line, priced, session, BOOK.buyer, withCoupon(changed), now)).status).toBe("stale");
    }
    const unpriced = { ...priced, coupon: null };
    expect((await resolveLine(line, unpriced, session, BOOK.buyer, withCoupon(live()), now)).status).toBe("stale");
    // An offer settled by plain accept never picks a coupon up on its own.
    const plain = creatorOrder(session);
    const { lines: plainLines } = cartWith([{ offer: plain, tradeId: "trade-creator-1", name: "Order" }]);
    const accepted = await resolveLine({ ...plainLines[0]!, method: "mana" }, plain, session, BOOK.buyer, withCoupon(live()), now);
    expect(accepted.status).toBe("buyable");
    expect(accepted.status === "buyable" && "coupon" in accepted.resolved ? accepted.resolved.coupon : undefined).toBeUndefined();
    expect(accepted.status === "buyable" && accepted.resolved.acquisition).toBe("trade");
  });

  it("reviewCart sorts every line and never aborts on one bad row", async () => {
    const { lines } = cartWith([
      { offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" },
      { offer: wearableResale(session), tradeId: "trade-resale-1", name: "Resale" },
    ]);
    const review = await reviewCart(
      [
        { line: lines[0]!, offer: creatorOrder(session) },
        { line: lines[1]!, offer: null },
      ],
      session,
      BOOK.buyer,
      resolvers({ trade: async () => Promise.reject(new Error("boom")) }),
    );
    expect(review.buyable).toHaveLength(0);
    expect(review.unavailable).toEqual([lines[0]!.id, lines[1]!.id]);
  });

  it("a listing taken down or already sold is gone, paid either way; one the node can't tell about, or says nothing of, still settles", async () => {
    const { lines } = cartWith([{ offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" }]);
    const line = lines[0]!;
    const reads = (status: SignedTrade["status"]) => {
      const trade = creatorTrade({ status });
      return Promise.all((["credits", "mana"] as const).map((method) => resolveLine({ ...line, method }, creatorOrder(session), session, BOOK.buyer, resolvers({ trade: async () => trade }))));
    };
    for (const status of ["cancelled", "sold"] as const) {
      expect(await reads(status)).toEqual([{ status: "gone", lineId: line.id }, { status: "gone", lineId: line.id }]);
      expect(classifyTrade(line, creatorTrade({ status }))).toBe("sold-out");
      expect(classifyTrade({ asset: wearableResale(session).asset }, resaleTrade({ status }))).toBe("unavailable");
    }
    for (const status of ["open", "unknown", undefined] as const) {
      expect(await reads(status)).toMatchObject([{ status: "buyable" }, { status: "buyable" }]);
      expect(classifyTrade(line, creatorTrade({ status }))).toBe("available");
    }
  });

  it("availability and coupons fail closed", () => {
    expect(isLineBuyable(undefined)).toBe(true);
    expect(classifyTrade({ asset: storeMint(session).asset }, null)).toBe("sold-out");
    expect(classifyTrade({ asset: wearableResale(session).asset }, null)).toBe("unavailable");
    expect(classifyTrade({ asset: wearableResale(session).asset }, resaleTrade({ checks: { ...resaleTrade().checks, expiration: 1 } }))).toBe("unavailable");
    // A live trade for another asset, the same token on the other chain included, isn't the line's to be available.
    expect(classifyTrade({ asset: wearableResale(session).asset }, resaleTrade())).toBe("available");
    expect(classifyTrade({ asset: { ...wearableResale(session).asset, chainId: 1 } }, resaleTrade())).toBe("unavailable");
    expect(classifyTrade({ asset: wearableResale(session).asset }, resaleTrade({ sent: [{ ...resaleTrade().sent[0]!, tokenId: "43" }] }))).toBe("unavailable");
    expect(classifyStoreMint({ priceWei: "5", available: 0 })).toBe("sold-out");
    expect(couponForTrade(undefined, creatorTrade())).toBeUndefined();
    expect(partitionReservations({ reservations: [{ salt: "a", lineId: "1" }, { salt: "b", lineId: "2" }], spent: new Set(["a"]), settled: new Set(["a"]) })).toEqual({
      toRelease: ["b"],
      boughtLineIds: ["1"],
    });
  });
});

type Harness = {
  deps: CheckoutDeps;
  store: CartStore;
  group: CartGroup;
  /** The group's one line and the offer the buyer reviewed it at. */
  line: CartLine;
  offer: PurchaseOffer;
  resolved: Map<string, ResolvedLine>;
  shop: ReturnType<typeof createFakeShop>;
  chain: ReturnType<typeof createFakeChain>;
  wallet: ReturnType<typeof createFakeWallet>;
  relay: ReturnType<typeof createFakeRelay>;
  storage: ReturnType<typeof memoryStorage>;
};

async function harness(
  opts: { method?: "credits" | "mana"; lineMethod?: "credits" | "mana"; offer?: PurchaseOffer; tradeId?: string | null; handlers?: FakeHandlers; resolvers?: Partial<SettlementResolvers>; session?: Session; relay?: "ok" | "refuse" | "down" | "fail-after-send"; refuseStatus?: number; refuseEvidence?: boolean; refuseBody?: Record<string, unknown>; failStatus?: number; failBody?: unknown; confirm?: "success" | "reverted" | "none" } = {},
): Promise<Harness> {
  const session = opts.session ?? web3();
  const offer = opts.offer ?? (opts.method === "mana" ? wearableResale(session) : creatorOrder(session));
  const tradeId = opts.tradeId !== undefined ? (opts.tradeId ?? undefined) : opts.method === "mana" ? "trade-resale-1" : "trade-creator-1";
  const { store, lines, storage } = cartWith([{ offer, tradeId, name: "Line", ...(opts.lineMethod ? { method: opts.lineMethod } : {}) }]);
  const chain = createFakeChain();
  const relay = createFakeRelay({
    mode: opts.relay ?? "ok",
    refuseStatus: opts.refuseStatus,
    refuseEvidence: opts.refuseEvidence,
    refuseBody: opts.refuseBody,
    failStatus: opts.failStatus,
    failBody: opts.failBody,
    onRelay: (hash) => {
      if ((opts.confirm ?? "success") !== "none") chain.receipts.set(hash.toLowerCase(), opts.confirm === "reverted" ? "reverted" : "success");
    },
  });
  const shop = createFakeShop({
    authorizeCreditBatch: ({ body }) => batchAuthorization((body as { items: { usdPriceCents: number }[] }).items),
    cancelCreditAuthorizations: ({ body }) => ({ released: (body as { salts: string[] }).salts.length, retired: 0, spendableAtSeconds: null }),
    reportCreditSubmission: () => ({ recorded: 1 }),
    ...opts.handlers,
  });
  const wallet = createFakeWallet();
  let clock = 0;
  const ctx: RailContext = {
    review: freshReview(),
    buyer: BOOK.buyer,
    provider: wallet,
    reader: chain,
    client: shop.client,
    walletKind: session.kind === "web3" ? "web3" : "managed",
    relayerUrl: "https://node.test/transactions-api/v1",
    fetchImpl: relay.fetchImpl,
    gasless: true,
    // A buyer who chooses to pay the fee whenever it is asked.
    payFee: async () => wallet,
    wait: {
      timeoutMs: 30,
      pollMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  };
  const part = partitionCart([{ line: lines[0]!, offer }], session, { report: noop, everyMethod: opts.lineMethod === "mana" });
  const review = await reviewCart([{ line: lines[0]!, offer }], session, BOOK.buyer, resolvers(opts.resolvers));
  store.startCheckout(part.groups);
  return {
    deps: { ctx, store, guard: createSpendGuard() },
    store,
    group: part.groups[0]!,
    line: lines[0]!,
    offer,
    resolved: new Map(review.buyable.map((r) => [r.line.id, r])),
    shop,
    chain,
    wallet,
    relay,
    storage,
  };
}

const statusOf = (h: Harness) => h.store.getSnapshot().checkout!.groups[0]!;

describe("running a credits group through the state machine", () => {
  it("authorizes ONE credit for the group with the server's quoted cents, relays useCredits and confirms", async () => {
    const h = await harness();
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "confirmed" });
    expect(statusOf(h)).toMatchObject({ status: "confirmed", creditIds: [`0x${"a1".repeat(32)}`] });
    const auth = h.shop.log.find((r) => r.name === "authorizeCreditBatch")!;
    expect(auth.body).toEqual({ items: [{ usdPriceCents: 100, tradeId: "trade-creator-1", contractAddress: BOOK.collection, itemId: "7" }], source: "website" });
    expect(auth.req.url).toBe("https://node.test/shop-api/v1/credit-authorizations/batch");
    expect(h.relay.posts).toHaveLength(1);
    await vi.waitFor(() => expect(h.shop.log.some((r) => r.name === "reportCreditSubmission")).toBe(true));
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
  });

  it("says who sent a Credits payment, in its result and on its stored group: the relay, or the buyer's wallet", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, gasless } }, h.group, h.resolved);
      // The wallet's own transaction is still confirming when the run returns: its stored group says who sent it.
      expect(result).toMatchObject(gasless ? { status: "confirmed", sentBy: "relay" } : { status: "pending" });
      expect(statusOf(h)).toMatchObject({ sentBy: gasless ? "relay" : "wallet" });
    }
  });

  it("hands the group's credit and useCredits as built to the caller before signing, on the relay and the wallet alike", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      const seen: { creditId: string; posts: number; sent: number; maxUncredited: bigint; target: string }[] = [];
      const deps = {
        ...h.deps,
        ctx: { ...h.deps.ctx, gasless },
        onCreditsCall: ({ creditId, built }: { creditId: string; built: { args: { maxUncreditedValue: bigint; externalCall: { target: string } } } }) => {
          seen.push({ creditId, posts: h.relay.posts.length, sent: h.wallet.sent.length, maxUncredited: built.args.maxUncreditedValue, target: built.args.externalCall.target });
        },
      };
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result.status).not.toBe("failed");
      // Once, before anything went to the relay or the wallet, with the credit the node issued for it.
      expect(seen).toEqual([{ creditId: `0x${"a1".repeat(32)}`, posts: 0, sent: 0, maxUncredited: 0n, target: expect.any(String) }]);
      expect(gasless ? h.relay.posts.length : h.wallet.sent.length).toBe(1);
    }
  });

  describe("with its cart open in another tab", () => {
    /** The harness's cart in another tab, and what the wallet's next signature lets that tab do first. */
    async function twoTabs(meanwhile: (other: CartStore, h: Harness) => void) {
      const h = await harness();
      const deps: CheckoutDeps = { ...h.deps, manaEvidence: createFakeEvidence(h.chain) };
      const other = openTab(h.storage);
      const asked = h.wallet.request.bind(h.wallet);
      h.wallet.request = async (args) => {
        if (args.method === "eth_signTypedData_v4") meanwhile(other, h);
        return asked(args);
      };
      return { h, deps, other };
    }
    /** What a tab opened now finds. */
    const openTab = (storage: CartStorage) => {
      const store = createCartStore({ storage: () => storage });
      store.scopeTo(BOOK.buyer);
      return store;
    };
    const pay = (other: CartStore, h: Harness) => {
      other.dispatch(h.group.keyId, { type: "authorize" });
      other.dispatch(h.group.keyId, { type: "submit" });
    };

    it.each<[string, (other: CartStore, h: Harness) => void]>([
      ["pays for it", pay],
      ["takes the item out", (other, h) => other.remove(h.line.id)],
    ])("sends nothing and gives the credit back when that tab %s while this one signs", async (_what, meanwhile) => {
      const { h, deps } = await twoTabs(meanwhile);
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("Another tab changed this cart") }, released: [`0x${"a1".repeat(32)}`] });
      expect(h.relay.posts).toEqual([]);
      expect(h.wallet.sent).toEqual([]);
    });

    it("doesn't go from the wallet once the relay refused it either, and can be started again", async () => {
      const h = await harness({ relay: "refuse" });
      const other = openTab(h.storage);
      const relayed = h.relay.fetchImpl;
      const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
        other.remove(h.line.id);
        return relayed(...args);
      }) as typeof fetch;
      const deps: CheckoutDeps = { ...h.deps, ctx: { ...h.deps.ctx, fetchImpl }, manaEvidence: createFakeEvidence(h.chain) };
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("Another tab changed this cart") }, released: [`0x${"a1".repeat(32)}`] });
      expect(h.relay.posts).toHaveLength(1);
      expect(h.wallet.sent).toEqual([]);
      expect(openTab(h.storage).getSnapshot().checkout!.groups).toMatchObject([{ status: "failed", failure: { kind: "refused" } }]);
    });

    it("asks for no credit once that tab has paid, and shows its purchase", async () => {
      const { h, deps, other } = await twoTabs(() => {});
      pay(other, h);
      expect(await runGroup(deps, h.group, h.resolved)).toEqual({ status: "skipped", reason: AFTER_PENDING });
      expect(statusOf(h)).toEqual(other.getSnapshot().checkout!.groups[0]);
      expect(h.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    });
  });

  it("sends nothing and gives the credit back when the caller couldn't keep the group's call", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless }, onCreditsCall: () => false };
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "This browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged." } });
      expect(h.relay.posts).toHaveLength(0);
      expect(h.wallet.sent).toHaveLength(0);
      expect(h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
    }
  });

  it("a kept group's revert of the hash it was answered is its caller's to attribute: pending, nothing released", async () => {
    const h = await harness({ confirm: "reverted" });
    const deps = { ...h.deps, onCreditsCall: () => true, onCreditsEnvelope: () => true };
    const result = await runGroup(deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "pending", txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
  });

  it("hands a kept group's bytes to the caller before they go: the relayed execution, or the wallet's useCredits", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      const seen: { bytes: string; posts: number; sent: number }[] = [];
      const deps = {
        ...h.deps,
        ctx: { ...h.deps.ctx, gasless },
        onCreditsCall: () => true,
        onCreditsEnvelope: (bytes: string) => {
          seen.push({ bytes, posts: h.relay.posts.length, sent: h.wallet.sent.length });
        },
      };
      await runGroup(deps, h.group, h.resolved);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ posts: 0, sent: 0 });
      // The very bytes that went: the wallet's transaction data, or what the relay was asked to send.
      const went = gasless ? JSON.stringify(h.relay.posts[0]) : h.wallet.sent[0]!.data;
      expect(went.toLowerCase()).toContain(seen[0]!.bytes.toLowerCase().slice(2));
    }
  });

  it("sends nothing and gives the credit back when the caller couldn't keep a kept group's bytes", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless }, onCreditsCall: () => true, onCreditsEnvelope: () => false };
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused" } });
      expect(h.relay.posts).toHaveLength(0);
      expect(h.wallet.sent).toHaveLength(0);
      expect(h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
    }
  });

  it("wallet rejection: the group fails as rejected and its unbroadcast credit is released", async () => {
    const h = await harness();
    h.wallet.next = "reject";
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    expect(statusOf(h).status).toBe("failed");
    expect(h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
    expect(h.relay.posts).toHaveLength(0);
  });

  it("a review that ends while the wallet signs: the group stops as refused, nothing is sent, and its credit is released", async () => {
    const h = await harness();
    const wallet = h.deps.ctx.provider;
    // The wallet's signer finds the review over (as `intentProvider` does): it signs nothing.
    const provider = { request: async (args: { method: string; params?: unknown }) => (args.method === "eth_signTypedData_v4" ? Promise.reject(new ReviewEndedError()) : wallet.request(args as never)) };
    const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, provider } }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: new ReviewEndedError().message } });
    expect(h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
    expect(h.relay.posts).toHaveLength(0);
  });

  it("insufficient credits: a refused group with an explicit top-up, never a switch to MANA", async () => {
    const h = await harness({ handlers: { authorizeCreditBatch: () => ({ status: 402, body: { error: "Insufficient USD credits", balanceCents: 40, requiredCents: 100 } }) } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused" }, topUp: { requiredCents: 100, balanceCents: 40 } });
    expect(h.store.getSnapshot().lines[0]!.method).toBeNull();
    expect(h.relay.posts).toHaveLength(0);
  });

  describe("whose transaction reverted gives its credit back", () => {
    const listening = () => {
      const ended = vi.fn();
      onTestFinished(subscribeEndedCredits(ended));
      return ended;
    };
    const givenBack = (h: Harness) => expect(h.shop.log.filter((r) => r.name === "cancelCreditAuthorizations")).toHaveLength(1);

    it("without noting it as ended when the relay sent it: the signed call can still run", async () => {
      const ended = listening();
      const h = await harness({ confirm: "reverted" });
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      givenBack(h);
      expect(ended).not.toHaveBeenCalled();
    });

    it("nor when it is found reverted later, by a page that doesn't know who sent it", async () => {
      const ended = listening();
      const h = await harness({ confirm: "none" });
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
      h.chain.receipts.set(statusOf(h).txHash!.toLowerCase(), "reverted");
      expect(await watchGroup({ ...h.deps, guard: createSpendGuard() }, statusOf(h))).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      givenBack(h);
      expect(ended).not.toHaveBeenCalled();
    });

    it("and notes it as ended when the buyer's wallet sent it", async () => {
      const ended = listening();
      const h = await harness();
      h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "reverted");
      expect(await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, gasless: false } }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      givenBack(h);
      expect(ended).toHaveBeenCalledTimes(1);
    });
  });

  it("a mined revert fails the group and releases the credit; nothing leaves the cart", async () => {
    const h = await harness({ confirm: "reverted" });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    expect(h.store.getSnapshot().lines).toHaveLength(1);
  });

  it("no receipt in the window: pending, reservation kept; a late receipt confirms it on watch", async () => {
    const h = await harness({ confirm: "none" });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "pending" });
    expect(statusOf(h).status).toBe("pending");
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    h.chain.receipts.set(statusOf(h).txHash!.toLowerCase(), "success");
    expect(await watchGroup(h.deps, statusOf(h))).toMatchObject({ status: "confirmed" });
    expect(statusOf(h).status).toBe("confirmed");
  });

  it("a relay that gave no usable answer after the hand-off stays submitted; the credit's record settles it", async () => {
    const h = await harness({
      relay: "down",
      handlers: {
        userPurchases: () => ({ purchases: [{ id: `0x${"a1".repeat(32)}:0`, status: "SETTLED", usdCents: 100, createdAt: 1, txHash: `0x${"b".repeat(64)}` }] }),
      },
    });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "pending", txHash: null });
    expect(statusOf(h).status).toBe("submitted");
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    const sent = statusOf(h);
    expect(await watchGroup(h.deps, sent)).toMatchObject({ status: "confirmed", txHash: `0x${"b".repeat(64)}` });

    // A check of it that ends late says nothing of the same item's next purchase.
    h.store.replaceCheckout(null);
    h.store.startCheckout([h.group]);
    await runGroup(h.deps, h.group, h.resolved);
    const next = statusOf(h);
    expect(await watchGroup(h.deps, sent)).toMatchObject({ status: "skipped" });
    expect(statusOf(h)).toEqual(next);
    expect(next.status).toBe("submitted");
  });

  it.each([
    ["no key", { key: undefined }],
    ["no Credits IDs", { creditIds: undefined }],
    ["Credits IDs that aren't a list", { creditIds: `0x${"a1".repeat(32)}` }],
    ["an empty Credits ID", { creditIds: [""] }],
    ["a Credits ID that isn't one", { creditIds: [42] }],
  ])("a group restored with %s and no hash stays pending, with nothing read or changed; a whole one is still settled", async (_name, broken) => {
    const h = await harness({
      relay: "down",
      handlers: {
        userPurchases: () => ({ purchases: [{ id: `0x${"a1".repeat(32)}:0`, status: "SETTLED", usdCents: 100, createdAt: 1, txHash: `0x${"b".repeat(64)}` }] }),
      },
    });
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending", txHash: null });
    const read = () => h.shop.log.filter((r) => r.name === "userPurchases").length;
    const before = read();
    const dispatch = vi.spyOn(h.store, "dispatch");
    expect(await watchGroup(h.deps, { ...statusOf(h), ...broken } as GroupProgress)).toEqual({ status: "pending", txHash: null });
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockRestore();
    expect(read()).toBe(before);
    expect(statusOf(h).status).toBe("submitted");
    expect(await watchGroup(h.deps, statusOf(h))).toMatchObject({ status: "confirmed", txHash: `0x${"b".repeat(64)}` });
    expect(read()).toBe(before + 1);
  });

  // Failures after a send, none carrying the relay's evidence that nothing was sent: a 500 from an
  // earlier version of this relay (the hash not recorded) or from a transactions-server after its
  // submission, an upstream's 502, and this relay's 504 for a send whose outcome it does not know.
  it.each([
    { failStatus: 500, failBody: { ok: false, error: "unknown", message: "Unknown error" } },
    { failStatus: 500, failBody: { ok: false, message: "Transaction failed: execution reverted", code: "expectation_failed" } },
    { failStatus: 502, failBody: { ok: false, message: "The relayer service is temporarily unavailable.", code: "unknown" } },
    { failStatus: 504, failBody: { ok: false, error: "unknown", message: "transaction may have been broadcast" } },
  ])("a relay $failStatus after it broadcast keeps the credit until the server reconciles it, and signs nothing again", async ({ failStatus, failBody }) => {
    const settled = {
      userPurchases: () => ({ purchases: [{ id: `0x${"a1".repeat(32)}:0`, status: "SETTLED", usdCents: 100, createdAt: 1, txHash: `0x${"b".repeat(64)}` }] }),
    };
    const authorizations = (h: Harness) => h.shop.log.filter((r) => r.name === "authorizeCreditBatch").length;
    // An in-app wallet: a released credit would let TRY AGAIN sign a second one while the first lands.
    const inApp = await harness({ session: web2(), relay: "fail-after-send", failStatus, failBody, handlers: settled });
    expect(await runGroup(inApp.deps, inApp.group, inApp.resolved)).toMatchObject({ status: "pending", txHash: null });
    expect(statusOf(inApp).status).toBe("submitted");
    expect(inApp.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    // Running the group again is refused while it is unsettled: no second credit, no second signature.
    expect(await runGroup(inApp.deps, inApp.group, inApp.resolved)).toMatchObject({ status: "skipped", reason: "submitted" });
    expect(authorizations(inApp)).toBe(1);
    expect(inApp.relay.posts).toHaveLength(1);
    // The server's record of the same credit settles it.
    expect(await watchGroup(inApp.deps, statusOf(inApp))).toMatchObject({ status: "confirmed", txHash: `0x${"b".repeat(64)}` });

    // A web3 wallet: no fallback to sending the same credit from the wallet.
    const web3Wallet = await harness({ relay: "fail-after-send", failStatus, failBody, handlers: settled });
    expect(await runGroup(web3Wallet.deps, web3Wallet.group, web3Wallet.resolved)).toMatchObject({ status: "pending", txHash: null });
    expect(web3Wallet.relay.posts).toHaveLength(1);
    expect(web3Wallet.wallet.sent).toHaveLength(0);
    expect(web3Wallet.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
  });
});

describe("a Credits payment whose answer was lost, checked in the buyer's purchases", () => {
  const CREDIT = `0x${"a1".repeat(32)}`;
  const HASH = `0x${"b".repeat(64)}`;
  const line = (status: string, more: Record<string, unknown> = {}) => ({ id: `${CREDIT}:0`, status, usdCents: 100, createdAt: 1, ...more });
  /** `count` lines of other purchases, none of them this one's. */
  const others = (count: number) => Array.from({ length: count }, (_, n) => ({ id: `0x${(n + 1).toString(16).padStart(64, "0")}:0`, status: "SETTLED", usdCents: 10, createdAt: 2, txHash: null }));
  /** The node's history route over `lines`: its pages by offset and limit, and the total. */
  const history = (lines: unknown[]) => ({ query }: { query: URLSearchParams }) => {
    const from = Number(query.get("offset") ?? 0);
    return { purchases: lines.slice(from, from + Number(query.get("limit"))), total: lines.length };
  };

  /** The group paid with its answer lost, then checked once against what the node lists by then. */
  async function check(userPurchases: NonNullable<FakeHandlers["userPurchases"]>) {
    const h = await harness({ relay: "down", handlers: { userPurchases } });
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending", txHash: null });
    const result = await watchGroup(h.deps, statusOf(h));
    const asked = (name: string) => h.shop.log.filter((r) => r.name === name).length;
    // Whatever the check finds, it asks for no other credit, sends nothing and gives nothing back.
    expect({ credits: asked("authorizeCreditBatch"), relayed: h.relay.posts.length, sent: h.wallet.sent.length, released: asked("cancelCreditAuthorizations") }).toEqual({ credits: 1, relayed: 1, sent: 0, released: 0 });
    return { h, result };
  }

  it("is bought once its credit was spent, however many purchases are listed before it", async () => {
    const { h, result } = await check(history([...others(450), line("SETTLED", { txHash: HASH })]));
    expect(result).toEqual({ status: "confirmed", txHash: HASH });
    expect(statusOf(h)).toMatchObject({ status: "confirmed", txHash: HASH });
  });

  it("ends as not bought once its credit expired unspent, and the buyer can pay again with another", async () => {
    const { h, result } = await check(history([line("EXPIRED")]));
    expect(result).toMatchObject({ status: "failed", failure: { kind: "rejected", message: expect.stringContaining("Nothing was bought") } });
    expect(statusOf(h).status).toBe("failed");
    h.relay.state.mode = "ok";
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(h.shop.log.filter((r) => r.name === "authorizeCreditBatch")).toHaveLength(2);
  });

  it.each<[string, NonNullable<FakeHandlers["userPurchases"]>]>([
    ["its credit is still reserved", history([line("PENDING")])],
    ["only one of its lines reads as expired", history([line("EXPIRED"), { ...line("PENDING"), id: `${CREDIT}:1` }])],
    ["its credit isn't listed", history(others(3))],
    ["the history doesn't reach its end", () => ({ purchases: others(200), total: 900 })],
    ["the history can't be read", () => ({ status: 503, body: { error: "try again" } })],
  ])("stays pending, and can't be paid again, while %s", async (_case, purchases) => {
    const { h, result } = await check(purchases);
    expect(result).toEqual({ status: "pending", txHash: null });
    expect(statusOf(h).status).toBe("submitted");
    expect(await runGroup(h.deps, h.group, h.resolved)).toEqual({ status: "skipped", reason: "submitted" });
    expect(h.relay.posts).toHaveLength(1);
  });
});

describe("a Credits payment whose transaction has no receipt, checked in the buyer's purchases", () => {
  const CREDIT = `0x${"a1".repeat(32)}`;
  const HASH = `0x${"b".repeat(64)}`;
  const START = Date.UTC(2026, 0, 1);
  const MINUTE = 60_000;
  /** The fake node's credit expires this long after it was authorized. */
  const EXPIRY = 15 * MINUTE;
  const line = (status: string, more: Record<string, unknown> = {}) => ({ id: `${CREDIT}:0`, status, usdCents: 100, createdAt: 1, submittedTxHash: `0x${"f".repeat(64)}`, ...more });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The group paid, its transaction never mined; `node` is what the node lists of it, or how its history fails. */
  async function sent() {
    const node: { lines: unknown[]; down: boolean } = { lines: [line("PENDING")], down: false };
    const h = await harness({ confirm: "none", handlers: { userPurchases: () => (node.down ? { status: 503, body: { error: "try again" } } : { purchases: node.lines, total: node.lines.length }) } });
    const evidence = createFakeEvidence(h.chain);
    const finalizedTime = vi.spyOn(evidence, "finalizedTime");
    const deps: CheckoutDeps = { ...h.deps, manaEvidence: evidence };
    const paid = await runGroup(deps, h.group, h.resolved);
    expect(paid).toEqual({ status: "pending", txHash: expect.stringMatching(/^0x/) });
    /** The same cart in another tab, or after a reload. */
    const tab = () => {
      const store = createCartStore({ storage: () => h.storage });
      store.scopeTo(BOOK.buyer);
      const tabDeps = { ...deps, store };
      const group = () => store.getSnapshot().checkout!.groups[0]!;
      return { store, group, pay: () => runGroup(tabDeps, h.group, h.resolved), check: () => watchGroup(tabDeps, group()) };
    };
    const asked = (name: string) => h.shop.log.filter((r) => r.name === name).length;
    return { h, deps, node, finalizedTime, paid, tab, asked, group: () => statusOf(h), check: () => watchGroup(deps, statusOf(h)) };
  }

  it("is bought once its credit was spent, in the transaction that spent it", async () => {
    const s = await sent();
    s.node.lines = [line("SETTLED", { txHash: HASH })];
    expect(await s.check()).toEqual({ status: "confirmed", txHash: HASH });
    expect(s.group()).toMatchObject({ status: "confirmed", txHash: HASH });
  });

  it("ends as not bought 15 minutes after the chain proved its credit expired unspent, and the buyer can pay again with another", async () => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    later(EXPIRY);
    expect(await s.check()).toEqual(s.paid);
    later(15 * MINUTE - 1);
    expect(await s.check()).toEqual(s.paid);
    expect(await runGroup(s.deps, s.h.group, s.h.resolved)).toEqual({ status: "skipped", reason: "pending" });
    later(1);
    expect(await s.check()).toMatchObject({ status: "failed", failure: { kind: "reverted", message: expect.stringContaining("Nothing was bought") }, released: [] });
    expect(s.group().status).toBe("failed");
    expect(s.asked("cancelCreditAuthorizations")).toBe(0);
    expect(s.h.relay.posts).toHaveLength(1);
    await runGroup(s.deps, s.h.group, s.h.resolved);
    expect(s.asked("authorizeCreditBatch")).toBe(2);
    // The next payment waits for its own credit's expiry, not the last one's.
    expect(s.group()).toMatchObject({ status: "pending", creditExpiresAt: (Date.now() + EXPIRY) / 1000 });
    expect(s.group().creditOverAt).toBeUndefined();
  });

  it("keeps what an earlier check saw across a reload", async () => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    later(EXPIRY);
    expect(await s.tab().check()).toEqual(s.paid);
    later(15 * MINUTE);
    expect(await s.tab().check()).toMatchObject({ status: "failed" });
  });

  it("is still confirmed by a late receipt while it waits", async () => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    later(EXPIRY);
    await s.check();
    s.h.chain.receipts.set(s.group().txHash!.toLowerCase(), "success");
    later(15 * MINUTE);
    expect(await s.check()).toMatchObject({ status: "confirmed" });
  });

  it("asks for its purchases once a check, and for the chain's time only once they read as expired past its expiry", async () => {
    const s = await sent();
    await s.check();
    expect([s.asked("userPurchases"), s.finalizedTime.mock.calls.length]).toEqual([1, 0]);
    s.node.lines = [line("EXPIRED")];
    await s.check();
    expect([s.asked("userPurchases"), s.finalizedTime.mock.calls.length]).toEqual([2, 0]);
    later(EXPIRY);
    await s.check();
    expect([s.asked("userPurchases"), s.finalizedTime.mock.calls.length]).toEqual([3, 1]);
  });

  /** What stands in the way of an ending, seen at the expiry and again long after. */
  it.each<[string, (s: Awaited<ReturnType<typeof sent>>) => void]>([
    ["its credit is still reserved", (s) => void (s.node.lines = [line("PENDING")])],
    ["only one of its lines reads as expired", (s) => void (s.node.lines = [line("EXPIRED"), { ...line("PENDING"), id: `${CREDIT}:1` }])],
    ["its credit isn't listed", (s) => void (s.node.lines = [])],
    ["the history can't be read", (s) => void (s.node.down = true)],
    ["the chain's finalized block is before the expiry", (s) => void (s.h.chain.chainTime = (START + EXPIRY) / 1000 - 1)],
    ["the chain's time can't be read", (s) => void s.finalizedTime.mockRejectedValue(new Error("RPC down"))],
    ["its credit's expiry was never stored", (s) => s.h.store.replaceCheckout({ ...s.h.store.getSnapshot().checkout!, groups: [{ ...s.group(), creditExpiresAt: undefined }] })],
  ])("stays pending, and can't be paid again, while %s", async (_case, arrange) => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    arrange(s);
    for (const wait of [EXPIRY, 60 * MINUTE]) {
      later(wait);
      expect(await s.check()).toEqual(s.paid);
    }
    expect(s.group().status).toBe("pending");
    expect(s.group().creditOverAt).toBeUndefined();
    expect(await runGroup(s.deps, s.h.group, s.h.resolved)).toEqual({ status: "skipped", reason: "pending" });
  });

  it("ended by another tab, ends the same here, and isn't written back once that tab let it go", async () => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    const [other, late] = [s.tab(), s.tab()];
    later(EXPIRY);
    await s.check();
    later(15 * MINUTE);
    const ended = await s.check();
    expect(ended).toMatchObject({ status: "failed" });
    expect(await other.check()).toEqual(ended);
    s.h.store.replaceCheckout(null);
    expect((await late.check()).status).not.toBe("failed");
    expect([...s.h.storage.data.keys()].filter((k) => k.includes("checkout"))).toEqual([]);
  });

  it("ended and paid for again by another tab, isn't ended or paid for from this one's copy", async () => {
    const s = await sent();
    s.node.lines = [line("EXPIRED")];
    later(EXPIRY);
    await s.check();
    // Both hold what the first check saw.
    const [other, stale] = [s.tab(), s.tab()];
    later(15 * MINUTE);
    expect(await other.check()).toMatchObject({ status: "failed" });
    s.h.relay.state.confirm = "success";
    const relayed = s.h.relay.posts.length;
    await other.pay();
    s.h.chain.receipts.set(other.group().txHash!.toLowerCase(), "success");
    expect(await other.check()).toMatchObject({ status: "confirmed" });
    other.store.removeLines(other.group().lineIds);
    other.store.replaceCheckout(null);
    expect(s.h.relay.posts).toHaveLength(relayed + 1);
    expect(await stale.check()).toEqual(s.paid);
    expect([...s.h.storage.data.keys()].filter((k) => k.includes("checkout"))).toEqual([]);
    expect(await stale.pay()).toMatchObject({ status: "skipped" });
    expect(s.asked("authorizeCreditBatch")).toBe(2);
    expect(s.h.relay.posts).toHaveLength(relayed + 1);
  });

  it("is left to a caller that reads the credit's record itself", async () => {
    const s = await sent();
    s.node.lines = [line("SETTLED", { txHash: HASH })];
    expect(await watchGroup(s.h.deps, s.group())).toEqual(s.paid);
    expect(s.asked("userPurchases")).toBe(0);
  });
});

/** Two credits groups through the one CreditsManager (a store mint and a creator order), each credit its own. */
async function pairHarness(opts: { confirm?: "success" | "none" } = {}) {
  const session = web3();
  const offers = [
    { offer: storeMint(session), name: "Hat" },
    { offer: creatorOrder(session), tradeId: "trade-creator-1", name: "Order" },
  ];
  const { store, lines, storage } = cartWith(offers);
  const chain = createFakeChain();
  let confirm = opts.confirm ?? "success";
  const relay = createFakeRelay({ mode: "ok", onRelay: (hash) => void (confirm === "success" && chain.receipts.set(hash.toLowerCase(), "success")) });
  let credits = 0;
  const shop = createFakeShop({
    authorizeCreditBatch: ({ body }) => batchAuthorization((body as { items: { usdPriceCents: number }[] }).items, `0x${(++credits).toString(16).padStart(2, "0").repeat(32)}`),
    cancelCreditAuthorizations: ({ body }) => ({ released: (body as { salts: string[] }).salts.length, retired: 0, spendableAtSeconds: null }),
    reportCreditSubmission: () => ({ recorded: 1 }),
  });
  let clock = 0;
  const ctx: RailContext = {
    review: freshReview(),
    buyer: BOOK.buyer,
    provider: createFakeWallet(),
    reader: chain,
    client: shop.client,
    walletKind: "web3",
    relayerUrl: "https://node.test/transactions-api/v1",
    fetchImpl: relay.fetchImpl,
    gasless: true,
    wait: { timeoutMs: 30, pollMs: 10, now: () => clock, sleep: async (ms) => void (clock += ms) },
  };
  const pairs = lines.map((line, i) => ({ line, offer: offers[i]!.offer }));
  const part = partitionCart(pairs, session, { report: noop });
  const review = await reviewCart(pairs, session, BOOK.buyer, resolvers());
  store.startCheckout(part.groups);
  return {
    deps: { ctx, store, guard: createSpendGuard() } as CheckoutDeps,
    store,
    groups: part.groups,
    resolved: new Map(review.buyable.map((r) => [r.line.id, r])),
    shop,
    chain,
    relay,
    storage,
    confirmFromNowOn: () => void (confirm = "success"),
  };
}

const authorizations = (shop: ReturnType<typeof createFakeShop>) => shop.log.filter((r) => r.name === "authorizeCreditBatch").length;

describe("a credits group whose authorization names its purchase (operationId)", () => {
  const OP = "0b5c2f4e-8a1d-4c3b-9e7f-1a2b3c4d5e6f";
  const SALT = `0x${"a1".repeat(32)}`;
  type Dispatched = { attempt: 1 | 2; body: unknown; posted: number };
  const ok = ({ body }: { body: unknown }) => batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
  const lost = () => {
    throw new Error("the connection dropped");
  };
  const answer = (status: number, body: unknown) => () => ({ status, body });
  /** A refusal in the node's own envelope, as its credits routes answer one. */
  const refusedBy = (status: number, error: string, extra: Record<string, unknown> = {}) => answer(status, { ok: false, error, message: error, ...extra });
  const PRICE_CHANGED = refusedBy(409, "Price changed", { lines: [{ index: 0, quotedCents: 120, requestedCents: 100 }] });
  const aborted = () => {
    const e = new Error("The operation was aborted.");
    e.name = "AbortError";
    throw e;
  };
  /** A harness whose batch route answers each post in turn, and a record of what the caller was handed before each. */
  async function named(answers: ((r: { body: unknown }) => unknown)[], extra: Partial<CheckoutDeps> = {}) {
    let n = 0;
    const h = await harness({ handlers: { authorizeCreditBatch: (r) => answers[Math.min(n++, answers.length - 1)]!(r) } });
    const dispatched: Dispatched[] = [];
    const posts = () => h.shop.log.filter((r) => r.name === "authorizeCreditBatch");
    const deps: CheckoutDeps = {
      ...h.deps,
      operationId: OP,
      onAuthorizeDispatch: ({ attempt, body }) => {
        dispatched.push({ attempt, body, posted: posts().length });
      },
      ...extra,
    };
    return { h, deps, dispatched, posts };
  }

  it("hands the exact request to the caller before it is posted, and posts that body with the id at its top level", async () => {
    const { h, deps, dispatched, posts } = await named([ok]);
    const result = await runGroup(deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "confirmed" });
    const body = { items: [{ usdPriceCents: 100, tradeId: "trade-creator-1", contractAddress: BOOK.collection, itemId: "7" }], source: "website", operationId: OP };
    expect(dispatched).toEqual([{ attempt: 1, body, posted: 0 }]);
    expect(posts().map((r) => r.body)).toEqual([body]);
  });

  it("keeps the in-world origin on the recorded request and both authorization attempts", async () => {
    const { h, deps, dispatched, posts } = await named([lost, ok], { creditSurface: "in_world", shopCheckout: "cart" });
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(posts()).toHaveLength(2);
    expect(posts()[0]!.body).toMatchObject({ source: "client", shopSurface: "in_world", shopCheckout: "cart", operationId: OP });
    expect(posts().map((r) => r.body)).toEqual(dispatched.map((d) => d.body));
    expect(posts()[1]!.body).toEqual(posts()[0]!.body);
  });

  it("posts nothing when the caller couldn't keep the request", async () => {
    const { h, deps, posts } = await named([ok], { onAuthorizeDispatch: () => false });
    const result = await runGroup(deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(posts()).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("posts the same request once more when no answer was read, and goes on with the credit the node keys by the id", async () => {
    for (const first of [lost, answer(503, { error: "unavailable" }), answer(200, { nothing: true })]) {
      const { h, deps, dispatched, posts } = await named([first, ok]);
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "confirmed" });
      expect(dispatched.map((d) => [d.attempt, d.posted])).toEqual([
        [1, 0],
        [2, 1],
      ]);
      expect(posts().map((r) => r.body)).toEqual([posts()[0]!.body, posts()[0]!.body]);
      expect(h.relay.posts).toHaveLength(1);
    }
  });

  it("ends authUnknown when the retry is unanswered too, with nothing signed, sent or released", async () => {
    const { h, deps, posts } = await named([lost, answer(502, null)]);
    const result = await runGroup(deps, h.group, h.resolved);
    expect(result).toEqual({ status: "authUnknown", operationId: OP });
    expect(posts()).toHaveLength(2);
    expect(h.relay.posts).toHaveLength(0);
    expect(h.wallet.sent).toHaveLength(0);
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
  });

  it("stays authUnknown when the retry is refused: the refusal speaks of the retry, and the first post may have reserved", async () => {
    for (const refusal of [PRICE_CHANGED, refusedBy(402, "Insufficient credits", { balanceCents: 0, requiredCents: 100 }), refusedBy(400, "credits_mana_split_off")]) {
      const { h, deps, posts } = await named([lost, refusal]);
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toEqual({ status: "authUnknown", operationId: OP });
      expect(posts()).toHaveLength(2);
      expect(h.relay.posts).toHaveLength(0);
    }
  });

  it("doesn't retry once the buyer's confirmation ended while the first post was out, and leaves it unknown", async () => {
    const review = freshReview();
    const { h, deps, posts } = await named([
      () => {
        // The confirmation ends while the node holds the first post, whose answer is then lost.
        review.revoke();
        return lost();
      },
      ok,
    ]);
    const result = await runGroup({ ...deps, ctx: { ...deps.ctx, review } }, h.group, h.resolved);
    expect(result).toEqual({ status: "authUnknown", operationId: OP });
    expect(posts()).toHaveLength(1);
  });

  it("tells the node's refusals of a first post apart, and never retries one", async () => {
    const cases: [ReturnType<typeof answer>, string, RegExp][] = [
      [PRICE_CHANGED, "priceChanged", /price changed/i],
      [refusedBy(409, "This purchase was already authorized for other items.", { code: "operation_reused" }), "operationReused", /already started/i],
      [refusedBy(409, "Too many purchases in progress.", { balanceCents: 500 }), "tooManyLive", /too many purchases/i],
    ];
    for (const [refusal, kind, message] of cases) {
      const { h, deps, posts } = await named([refusal, ok]);
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", refusal: kind, failure: { kind: "refused", message: expect.stringMatching(message) } });
      expect(posts()).toHaveLength(1);
    }
  });

  it("hands the credit to the caller before anything is signed, and releases it when the caller couldn't keep it", async () => {
    const seen: { id: string; posts: number }[] = [];
    const kept = await named([ok]);
    await runGroup({ ...kept.deps, onAuthorized: ({ id }) => void seen.push({ id, posts: kept.h.relay.posts.length }) }, kept.h.group, kept.h.resolved);
    expect(seen).toEqual([{ id: SALT, posts: 0 }]);
    const ended = vi.fn();
    onTestFinished(subscribeEndedCredits(ended));
    const unkept = await named([ok], { onAuthorized: () => false });
    const result = await runGroup(unkept.deps, unkept.h.group, unkept.h.resolved);
    // Another try may be given this same credit.
    expect(ended).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "failed", released: [SALT] });
    expect(unkept.h.relay.posts).toHaveLength(0);
    expect(unkept.h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: [SALT] });
  });

  it("takes an abort, or an answer that isn't the node's, as no answer: the same request goes again", async () => {
    for (const first of [aborted, answer(409, "<html>conflict</html>"), answer(400, { error: "no envelope" })]) {
      const { h, deps, posts } = await named([first, ok]);
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "confirmed" });
      expect(posts()).toHaveLength(2);
    }
    const twice = await named([aborted, aborted]);
    expect(await runGroup(twice.deps, twice.h.group, twice.h.resolved)).toEqual({ status: "authUnknown", operationId: OP });
    expect(twice.h.relay.posts).toHaveLength(0);
  });

  it("reads a credit that isn't as the node issues it as no answer, never handing it to the caller", async () => {
    const issued = batchAuthorization([{ usdPriceCents: 100 }]);
    for (const bad of [{ ...issued, credit: { ...issued.credit, expiresAt: null } }, { ...issued, credit: { ...issued.credit, expiresAt: "1900000000" } }, { ...issued, credit: { ...issued.credit, id: "0x1234" } }]) {
      const seen: string[] = [];
      const { h, deps, posts } = await named([() => bad, () => bad], { onAuthorized: ({ id }) => void seen.push(id) });
      expect(await runGroup(deps, h.group, h.resolved)).toEqual({ status: "authUnknown", operationId: OP });
      expect(posts()).toHaveLength(2);
      expect(seen).toEqual([]);
    }
  });

  it("bounds each post through its answer: two stalls end authUnknown, and a late first answer is never used", async () => {
    const never = () => new Promise<never>(() => {});
    const stalled = await named([never, never], { authorizeTimeoutMs: 5 });
    expect(await runGroup(stalled.deps, stalled.h.group, stalled.h.resolved)).toEqual({ status: "authUnknown", operationId: OP });
    expect(stalled.posts()).toHaveLength(2);
    expect(stalled.h.relay.posts).toHaveLength(0);
    const slow = (r: { body: unknown }) => new Promise((resolve) => setTimeout(() => resolve(ok(r)), 30));
    const late = await named([slow, ok], { authorizeTimeoutMs: 5 });
    expect(await runGroup(late.deps, late.h.group, late.h.resolved)).toMatchObject({ status: "confirmed" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(late.h.relay.posts).toHaveLength(1);
  });

  it("takes a checkpoint that throws as one that didn't keep it, at that very step", async () => {
    const retry = await named([lost, ok], {
      onAuthorizeDispatch: ({ attempt }) => {
        if (attempt === 2) throw new Error("storage gone");
      },
    });
    expect(await runGroup(retry.deps, retry.h.group, retry.h.resolved)).toEqual({ status: "authUnknown", operationId: OP });
    expect(retry.posts()).toHaveLength(1);
    const issued = await named([ok], {
      onAuthorized: () => {
        throw new Error("storage gone");
      },
    });
    expect(await runGroup(issued.deps, issued.h.group, issued.h.resolved)).toMatchObject({ status: "failed", released: [SALT] });
    expect(issued.h.relay.posts).toHaveLength(0);
  });

  it("runs no group of a batch or a resume under a named authorization, dispatching nothing", async () => {
    const { h, deps, dispatched, posts } = await named([lost, lost, ok]);
    const results = await runGroups(deps, [h.group, h.group], h.resolved);
    expect(Object.values(results)).toEqual([{ status: "skipped", reason: NAMED_ONE_AT_A_TIME }]);
    const resumed = await resumeCheckout(deps, h.store.getSnapshot().checkout!, [h.group], h.resolved);
    expect(Object.values(resumed)).toEqual([{ status: "skipped", reason: NAMED_ONE_AT_A_TIME }]);
    expect(dispatched).toEqual([]);
    expect(posts()).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("starts nothing for an empty or malformed id, or a dispatch hook without an id, rather than run unnamed", async () => {
    for (const extra of [{ operationId: "" }, { operationId: "not-a-uuid" }, { operationId: undefined }] as Partial<CheckoutDeps>[]) {
      const { h, deps, posts } = await named([ok], { onAuthorizeDispatch: () => false, ...extra });
      const result = await runGroup(deps, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused" } });
      expect(posts()).toHaveLength(0);
      expect(h.relay.posts).toHaveLength(0);
    }
  });

  it("never sends an attempt given up while it was being signed, even once the signature comes, the confirmation ended or not", async () => {
    for (const revoke of [true, false]) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const review = freshReview();
      const { h, deps, posts } = await named([ok], { authorizeTimeoutMs: 5, onAuthorizeDispatch: ({ attempt }) => attempt === 1 });
      const signer = { address: BOOK.buyer, sign: async () => (await gate, { "x-identity-auth-chain-0": "fake" }) };
      const client = createShopClient({ base: "https://node.test", mode: "canonical", transport: h.shop.transport, signer });
      const result = await runGroup({ ...deps, ctx: { ...deps.ctx, client, review } }, h.group, h.resolved);
      expect(result).toEqual({ status: "authUnknown", operationId: OP });
      if (revoke) review.revoke();
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posts()).toHaveLength(0);
      expect(h.relay.posts).toHaveLength(0);
    }
  });

  it("takes a remote 401 or a 408 as no answer, whatever they say, and the client's own missing sign-in as nothing sent", async () => {
    for (const first of [answer(401, { error: "signInRequired" }), refusedBy(408, "Request Timeout")]) {
      const { h, deps, posts } = await named([first, ok]);
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(posts()).toHaveLength(2);
    }
    const { h, deps, posts } = await named([ok]);
    const unsigned = createShopClient({ base: "https://node.test", mode: "canonical", transport: h.shop.transport, signer: null });
    const result = await runGroup({ ...deps, ctx: { ...deps.ctx, client: unsigned } }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed" });
    expect(posts()).toHaveLength(0);
  });

  it("stops on a first signing failure as nothing sent, and keeps a retry's signing failure unknown", async () => {
    const expired = () => {
      throw new Error("The sign-in has expired. Sign in again to continue.");
    };
    const first = await named([ok]);
    let signs = 0;
    const failing = createShopClient({
      base: "https://node.test",
      mode: "canonical",
      transport: first.h.shop.transport,
      signer: { address: BOOK.buyer, sign: async () => (signs++, expired()) },
    });
    const stopped = await runGroup({ ...first.deps, ctx: { ...first.deps.ctx, client: failing } }, first.h.group, first.h.resolved);
    expect(stopped).toMatchObject({ status: "failed" });
    expect(signs).toBe(1);
    expect(first.posts()).toHaveLength(0);
    // The first post went and its answer was lost; signing the retry fails: the first may still have reserved.
    const retry = await named([lost, ok]);
    let calls = 0;
    const second = createShopClient({
      base: "https://node.test",
      mode: "canonical",
      transport: retry.h.shop.transport,
      signer: { address: BOOK.buyer, sign: async () => (++calls === 2 ? expired() : { "x-identity-auth-chain-0": "fake" }) },
    });
    const unknown = await runGroup({ ...retry.deps, ctx: { ...retry.deps.ctx, client: second } }, retry.h.group, retry.h.resolved);
    expect(unknown).toEqual({ status: "authUnknown", operationId: OP });
    expect(retry.posts()).toHaveLength(1);
  });

  it("without an operationId, an unanswered post fails as it always did, posted once and never retried", async () => {
    const h = await harness({ handlers: { authorizeCreditBatch: answer(503, { error: "unavailable" }) } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed" });
    expect(h.shop.log.filter((r) => r.name === "authorizeCreditBatch")).toHaveLength(1);
    expect(h.shop.log.find((r) => r.name === "authorizeCreditBatch")!.body).not.toHaveProperty("operationId");
  });
});

describe("a credits group whose request is kept until its credit comes back (keepCreditRequests)", () => {
  const ok = ({ body }: { body: unknown }) => batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
  const lost = () => {
    throw new Error("the connection dropped");
  };
  /** A harness whose batch route answers each post in turn, and the ids it was asked under. */
  async function kept(answers: ((r: { body: unknown }) => unknown)[]) {
    let n = 0;
    const h = await harness({ handlers: { authorizeCreditBatch: (r) => answers[Math.min(n++, answers.length - 1)]!(r) } });
    const run = () => runGroup({ ...h.deps, keepCreditRequests: true }, h.group, h.resolved);
    const asked = () => h.shop.log.filter((r) => r.name === "authorizeCreditBatch").map((r) => (r.body as { operationId?: string }).operationId);
    return { h, run, asked };
  }

  it("fails when no answer is read, and asks under the same id on the next try", async () => {
    const { h, run, asked } = await kept([lost, lost, ok]);
    expect(await run()).toMatchObject({ status: "failed", released: [], failure: { kind: "error", message: expect.stringMatching(/didn't get an answer about your Credits/) } });
    expect(statusOf(h)).toMatchObject({ status: "failed", creditIds: [] });
    expect(h.relay.posts).toHaveLength(0);
    expect(await run()).toMatchObject({ status: "confirmed" });
    expect(asked()).toHaveLength(3);
    expect(new Set(asked()).size).toBe(1);
    expect(asked()[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.relay.posts).toHaveLength(1);
  });

  it("keeps the id when the node refuses the next try: the first request may still hold a credit", async () => {
    const busy = () => ({ status: 429, body: { ok: false, error: "Too many requests" } });
    const { run, asked } = await kept([lost, lost, busy, ok]);
    await run();
    expect(await run()).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(await run()).toMatchObject({ status: "confirmed" });
    expect(new Set(asked()).size).toBe(1);
  });

  it("asks under another id after too few Credits: the node holds none under the first", async () => {
    const short = () => ({ status: 402, body: { ok: false, error: "Insufficient credits", balanceCents: 0, requiredCents: 100 } });
    const { h, run, asked } = await kept([short, ok]);
    expect(await run()).toMatchObject({ status: "failed", topUp: { requiredCents: 100, balanceCents: 0 } });
    expect(h.store.creditsAsked([h.group])).toBe(0);
    expect(await run()).toMatchObject({ status: "confirmed" });
    expect(new Set(asked()).size).toBe(2);
  });

  it("says what the node said when it can't serve it now, and keeps the id", async () => {
    const off = () => ({ status: 503, body: { ok: false, error: "The index is not ready" } });
    const { run, asked } = await kept([off, off, ok]);
    expect(await run()).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.not.stringMatching(/didn't get an answer/) } });
    expect(await run()).toMatchObject({ status: "confirmed" });
    expect(asked()).toHaveLength(3);
    expect(new Set(asked()).size).toBe(1);
  });

  it("asks under another id once a credit came back, whatever became of it", async () => {
    const { h, run, asked } = await kept([ok]);
    h.wallet.next = "reject";
    expect(await run()).toMatchObject({ status: "failed", failure: { kind: "rejected" }, released: [`0x${"a1".repeat(32)}`] });
    expect(await run()).toMatchObject({ status: "confirmed" });
    expect(new Set(asked()).size).toBe(2);
  });
});

describe("a checkout's groups, while one of them is in flight", () => {
  it("holds the next group while the first is handed off but not mined: no second credit, no second signature", async () => {
    const h = await pairHarness({ confirm: "none" });
    expect(h.groups.map((g) => g.key.method)).toEqual(["credits", "credits"]);
    const [first, second] = h.groups as [CartGroup, CartGroup];
    const seen: string[] = [];
    const results = await runGroups(h.deps, h.groups, h.resolved, (group, result) => seen.push(`${group.keyId}:${result.status}`));
    expect(results[first.keyId]).toMatchObject({ status: "pending" });
    expect(results[second.keyId]).toEqual({ status: "skipped", reason: AFTER_PENDING });
    expect(seen).toEqual([`${first.keyId}:pending`, `${second.keyId}:skipped`]);
    expect(authorizations(h.shop)).toBe(1);
    expect(h.relay.posts).toHaveLength(1);
    // The held group is still ready to run: nothing was reserved for it.
    expect(h.store.getSnapshot().checkout!.groups.find((g) => g.keyId === second.keyId)!.status).toBe("idle");

    // Confirmed again while the first is still in flight, in either order: the held group waits again.
    expect((await runGroups(h.deps, [second, first], h.resolved))[second.keyId]).toEqual({ status: "skipped", reason: AFTER_PENDING });
    expect(authorizations(h.shop)).toBe(1);

    // Once the first is mined and seen, the next confirmation runs the second.
    const progress = h.store.getSnapshot().checkout!.groups.find((g) => g.keyId === first.keyId)!;
    h.chain.receipts.set(progress.txHash!.toLowerCase(), "success");
    expect(await watchGroup(h.deps, progress)).toMatchObject({ status: "confirmed" });
    h.confirmFromNowOn();
    expect((await runGroups(h.deps, [second], h.resolved))[second.keyId]).toMatchObject({ status: "confirmed" });
    expect(authorizations(h.shop)).toBe(2);
    expect(h.relay.posts).toHaveLength(2);
  });

  it("runs every group in turn when none is left in flight", async () => {
    const h = await pairHarness();
    const results = await runGroups(h.deps, h.groups, h.resolved);
    expect(Object.values(results).map((r) => r.status)).toEqual(["confirmed", "confirmed"]);
    expect(authorizations(h.shop)).toBe(2);
  });

  it("on resume, runs nothing new while a watched group is still in flight", async () => {
    const h = await pairHarness({ confirm: "none" });
    const [first, second] = h.groups as [CartGroup, CartGroup];
    await runGroup(h.deps, first, h.resolved);
    const results = await resumeCheckout(h.deps, h.store.getSnapshot().checkout!, h.groups, h.resolved);
    expect(results[first.keyId]).toMatchObject({ status: "pending" });
    expect(results[second.keyId]).toEqual({ status: "skipped", reason: AFTER_PENDING });
    expect(authorizations(h.shop)).toBe(1);
    expect(h.relay.posts).toHaveLength(1);
  });
});

describe("process death between boundaries, then resume", () => {
  it("a reloaded page reads the persisted checkout; resume releases an authorizing group's credit and re-runs it", async () => {
    const h = await harness();
    h.store.dispatch(h.group.keyId, { type: "authorize" });
    h.store.dispatch(h.group.keyId, { type: "authorized", creditIds: ["0xdead"] });
    const reloaded = createCartStore({ storage: () => h.storage });
    reloaded.scopeTo(BOOK.buyer);
    const persisted = reloaded.getSnapshot().checkout!;
    expect(persisted.groups[0]).toMatchObject({ status: "authorizing", creditIds: ["0xdead"] });
    const deps = { ...h.deps, store: reloaded };
    const ended = vi.fn();
    onTestFinished(subscribeEndedCredits(ended));
    const results = await resumeCheckout(deps, persisted, [h.group], h.resolved);
    // Another tab may still have been asking the wallet to sign it.
    expect(ended).not.toHaveBeenCalled();
    expect(h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body).toEqual({ salts: ["0xdead"] });
    expect(results[h.group.keyId]).toMatchObject({ status: "confirmed" });
    expect(reloaded.getSnapshot().checkout!.groups[0]!.attempts).toBe(2);
  });

  it("a group that may have been broadcast is only watched on resume, never re-run", async () => {
    const h = await harness({ confirm: "none" });
    await runGroup(h.deps, h.group, h.resolved);
    const before = h.relay.posts.length;
    const state = h.store.getSnapshot().checkout!;
    const results = await resumeCheckout(h.deps, state, [h.group], h.resolved);
    expect(results[h.group.keyId]).toMatchObject({ status: "pending" });
    expect(h.relay.posts).toHaveLength(before);
  });
});

describe("a credits group the relay refuses for its limits", () => {
  const released = (h: Harness) => h.shop.log.find((r) => r.name === "cancelCreditAuthorizations")?.body;

  it("an in-app wallet's spent quota fails the group with the quota's copy and gives the credit back, whatever time it names", async () => {
    // A time no date can hold must not stop the credit from being released.
    const h = await harness({ session: web2(), relay: "refuse", refuseStatus: 429, refuseBody: { error: "quota_reached", message: "Quota: 30", quota: 30, retryAt: Number.MAX_SAFE_INTEGER } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { message: "You've used all 30 fee-free transactions this account gets in 24 hours. Try again later." } });
    expect(released(h)).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
  });

  it("reads a refusal marked as not sent by its code alone (upstream's shape)", async () => {
    const h = await harness({ session: web2(), relay: "refuse", refuseStatus: 429, refuseBody: { error: undefined, code: "quota_reached", message: "Quota: 30", quota: 30 } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { message: "You've used all 30 fee-free transactions this account gets in 24 hours. Try again later." } });
    expect(released(h)).toEqual({ salts: [`0x${"a1".repeat(32)}`] });
  });

  it.each([true, false])("never charges the wallet on a throttle (not_sent %s)", async (refuseEvidence) => {
    const h = await harness({ relay: "refuse", refuseStatus: 429, refuseEvidence, refuseBody: { code: "rate_limited" } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(h.wallet.sent).toHaveLength(0);
    if (refuseEvidence) expect(result).toMatchObject({ status: "failed", failure: { message: expect.stringContaining("Too many fee-free requests") } });
    else {
      expect(result).toMatchObject({ status: "pending", wait: expect.stringContaining("Too many fee-free requests") });
      expect(released(h)).toBeUndefined();
    }
  });

  it("keeps the credit for a forwarded 429 not marked as not sent, whatever its code says", async () => {
    const h = await harness({ session: web2(), relay: "refuse", refuseStatus: 429, refuseEvidence: false, refuseBody: { code: "quota_reached", message: "Quota: 30" } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "pending" });
    expect(released(h)).toBeUndefined();
  });
});

describe("a credits group of one unit paid with Credits and MANA together", () => {
  // The harness's creator listing is quoted 100 cents; its MANA price is the sale's, read from the resolved line.
  const PART = 40;
  const relayedUseCredits = (body: unknown) => {
    const data = (body as { transactionData: { params: [string, Hex] } }).transactionData.params[1];
    const meta = decodeFunctionData({ abi: OFFCHAIN_META_TX_ABI, data });
    return decodeFunctionData({ abi: CREDITS_MANAGER_ABI, data: meta.args[1] as Hex }).args[0] as { maxCreditedValue: bigint; maxUncreditedValue: bigint };
  };
  /** A harness whose node signs `credit(share)` for the Credits part, and the split terms the buyer confirmed. */
  async function splitHarness(opts: { credit?: (share: bigint) => bigint; confirmed?: (gap: bigint) => bigint; relay?: "ok" | "refuse" } = {}) {
    let price = 0n;
    // A creator listing priced in MANA itself (a USD-pegged one has no split): 2.3 MANA, the MANA its offer quotes.
    const listing = creatorTrade({ received: [{ assetType: ASSET_TYPE.ERC20, contractAddress: BOOK.mana, amount: (23n * 10n ** 17n).toString(), extra: "0x", beneficiary: BOOK.creator }] });
    const quoted = creatorOrder(web3());
    const offer = { ...quoted, quotes: quoted.quotes.map((q) => (q.method === "mana" ? { method: "mana" as const, amount: (23n * 10n ** 17n) as ManaWei } : q)) };
    const h = await harness({
      offer,
      relay: opts.relay,
      resolvers: { trade: async () => listing },
      handlers: {
        authorizeCreditBatch: ({ body }) => {
          const share = (price * BigInt(PART)) / 100n;
          const value = (opts.credit ?? ((x) => x))(share).toString();
          const answer = batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
          return { ...answer, credit: { ...answer.credit, amount: value, availableAmount: value }, maxCreditedValue: value };
        },
      },
    });
    const unit = [...h.resolved.values()][0]!;
    price = splitPriceOf(unit)!;
    const share = (price * BigInt(PART)) / 100n;
    const gap = price - share;
    h.deps.split = { creditsCents: PART, confirmedWei: (opts.confirmed ?? ((g) => g))(gap), session: { walletKind: "web3" } };
    return { h, price, share, gap };
  }

  it("a listing that ended holds no credit, and one that ends after sends nothing and says what was authorized", async () => {
    const end = (h: Harness) => h.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
    const { h: before } = await splitHarness();
    end(before);
    expect(await runGroup(before.deps, before.group, before.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: "This item is no longer available, so nothing was bought.", final: true } });
    expect(authorizations(before.shop)).toBe(0);
    const { h: after } = await splitHarness();
    after.deps.split = { ...after.deps.split!, authorized: true, onCredit: () => (end(after), true) };
    expect(await runGroup(after.deps, after.group, after.resolved)).toMatchObject({
      status: "failed",
      failure: { kind: "refused", message: "Your MANA is authorized, but this item is no longer available, so nothing was bought. The Credits it held come back on their own.", final: true },
      released: [expect.any(String)],
    });
    expect([before, after].flatMap((h) => [...h.wallet.requests, ...h.relay.posts])).toEqual([]);
  });

  it("on a deployment whose relay runs on another chain, it is refused before a credit is asked for", async () => {
    const { h } = await splitHarness();
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: CHAIN.AMOY };
    try {
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    } finally {
      delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__;
    }
    expect(authorizations(h.shop)).toBe(0);
    expect(h.wallet.requests).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("asks for a credit for the Credits part alone, at the whole price, and relays one useCredits with the credit and the gap as its caps", async () => {
    const { h, share, gap } = await splitHarness();
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    const auth = h.shop.log.find((r) => r.name === "authorizeCreditBatch")!;
    expect(auth.body).toMatchObject({ items: [{ usdPriceCents: 100, creditsCents: PART }], source: "website" });
    expect(h.relay.posts).toHaveLength(1);
    expect(relayedUseCredits(h.relay.posts[0])).toMatchObject({ maxCreditedValue: share, maxUncreditedValue: gap });
  });

  it.each([
    ["a credit above its share", (s: bigint) => s + 1n],
    ["a credit below its share", (s: bigint) => s - 1n],
  ])("refuses %s before anything is signed, and releases it", async (_, credit) => {
    const { h } = await splitHarness({ credit });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(h.relay.posts).toHaveLength(0);
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
  });

  it("refuses a gap above what the buyer confirmed, before anything is signed", async () => {
    const { h } = await splitHarness({ confirmed: (g) => g - 1n });
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(h.relay.posts).toHaveLength(0);
  });

  it("never falls back to the wallet when the relay refuses it", async () => {
    const { h } = await splitHarness({ relay: "refuse" });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result.status).not.toBe("confirmed");
    expect(h.wallet.requests.some((q) => q.method === "eth_sendTransaction")).toBe(false);
  });

  it("asks for no credit for a USD-pegged listing", async () => {
    const h = await harness();
    h.deps.split = { creditsCents: PART, confirmedWei: 10n ** 18n, session: { walletKind: "web3" } };
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(h.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
  });

  it("asks for no credit without the fee-free relay", async () => {
    const { h } = await splitHarness();
    h.deps.ctx.gasless = false;
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(h.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
  });
});

describe("a credits group the relay refuses", () => {
  it("without the relay's evidence that nothing was sent, a refusal is not trusted: the credit is kept", async () => {
    // An earlier version of this relay answered a revert to the send as a 400, after sending.
    const inApp = await harness({ session: web2(), relay: "refuse", refuseEvidence: false });
    expect(await runGroup(inApp.deps, inApp.group, inApp.resolved)).toMatchObject({ status: "pending", txHash: null });
    expect(inApp.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    const web3Wallet = await harness({ relay: "refuse", refuseEvidence: false });
    expect(await runGroup(web3Wallet.deps, web3Wallet.group, web3Wallet.resolved)).toMatchObject({ status: "pending", txHash: null });
    expect(web3Wallet.wallet.sent).toHaveLength(0);
  });

  it("with it, the in-app wallet's credit is given back and a web3 wallet sends the same credit itself", async () => {
    const inApp = await harness({ session: web2(), relay: "refuse", refuseStatus: 503 });
    expect(await runGroup(inApp.deps, inApp.group, inApp.resolved)).toMatchObject({ status: "failed" });
    expect(inApp.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    const web3Wallet = await harness({ relay: "refuse", refuseStatus: 503 });
    web3Wallet.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
    expect(await runGroup(web3Wallet.deps, web3Wallet.group, web3Wallet.resolved)).toMatchObject({ status: "confirmed" });
    expect(web3Wallet.wallet.sent).toHaveLength(1);
    expect(web3Wallet.shop.log.filter((r) => r.name === "authorizeCreditBatch")).toHaveLength(1);
  });
});

describe("a kept credits group the wallet was handed", () => {
  const kept = (h: Harness, over: Partial<CheckoutDeps["ctx"]> = {}) => ({ ...h.deps, ctx: { ...h.deps.ctx, ...over }, onCreditsCall: () => true, onCreditsEnvelope: () => true });
  const cancels = (h: Harness) => h.shop.log.filter((r) => r.name === "cancelCreditAuthorizations").length;

  it("sent, then a disconnect before its hash: held without a hash, its credit kept, nothing sent again", async () => {
    // Its own transaction from the start, and the wallet's fallback after the relay proved it sent nothing.
    const direct = await harness();
    direct.wallet.next = "lost";
    const fallback = await harness({ relay: "refuse", refuseStatus: 503 });
    fallback.wallet.next = "lost";
    for (const [h, deps] of [
      [direct, kept(direct, { gasless: false })],
      [fallback, kept(fallback)],
    ] as const) {
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "pending", txHash: null });
      expect(h.wallet.sent).toHaveLength(1);
      expect(cancels(h)).toBe(0);
      expect(h.shop.log.filter((r) => r.name === "authorizeCreditBatch")).toHaveLength(1);
    }
  });

  /** The wallet sends the transaction, then answers `error` instead of its hash. */
  const sendsThenThrows = (h: Harness, error: unknown) => {
    const original = h.wallet.request.bind(h.wallet);
    h.wallet.request = (async (args: { method: string; params?: unknown[] }) => {
      const answer = await original(args as never);
      if (args.method === "eth_sendTransaction") throw error;
      return answer;
    }) as typeof h.wallet.request;
  };
  const abort = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
  const cancelledAfter = () => Object.assign(new Error("Request cancelled after broadcast"), { code: 4900 });
  // A wallet's own 4100 after it sent proves nothing: only the page's guard refusing before the wallet does, and a wallet's
  // error named as the guard's, with its code, is still the wallet's.
  const walletUnauthorized = () => Object.assign(new Error("Unauthorized"), { code: 4100 });
  const namedAsTheGuard = () => Object.assign(new Error("Refused"), { name: "WalletRefusal", code: 4100 });

  it.each([
    ["an abort", abort],
    ["a 4900 that says cancelled", cancelledAfter],
    ["a wallet's own 4100", walletUnauthorized],
    ["a wallet's error named and coded as the guard's", namedAsTheGuard],
    ["a disconnect whose cause says rejected", () => Object.assign(new Error("The wallet disconnected."), { code: 4900, cause: { code: 4001 } })],
    ["an RPC error whose cause says rejected", () => Object.assign(new Error("Internal error"), { code: -32603, cause: { code: 4001 } })],
  ])("sent, then %s instead of its hash: held, its credit kept, on its own transaction and after the relay's refusal", async (_, error) => {
    const direct = await harness();
    sendsThenThrows(direct, error());
    const fallback = await harness({ relay: "refuse", refuseStatus: 503 });
    sendsThenThrows(fallback, error());
    for (const [h, deps] of [
      [direct, kept(direct, { gasless: false })],
      [fallback, kept(fallback)],
    ] as const) {
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "pending", txHash: null });
      expect(h.wallet.sent).toHaveLength(1);
      expect(cancels(h)).toBe(0);
    }
  });

  it.each<[string, () => Error, object]>([
    ["with its own refusal", () => Object.assign(new RefusedBeforeWallet("Your sign-in changed meanwhile."), { code: 4100 }), {}],
    ["on another network", () => refusedBeforeWallet(new WrongNetworkError(1, 137)), { switchTo: 137 }],
    ["once the purchase ended", () => refusedBeforeWallet(new ReviewEndedError()), { kind: "refused", message: new ReviewEndedError().message }],
  ])("the page's guard refusing before the wallet still fails it and gives its credit back: %s", async (_what, error, failure) => {
    const h = await harness();
    const original = h.wallet.request.bind(h.wallet);
    h.wallet.request = (async (args: { method: string; params?: unknown[] }) => {
      if (args.method === "eth_sendTransaction") throw error();
      return original(args as never);
    }) as typeof h.wallet.request;
    expect(await runGroup(kept(h, { gasless: false }), h.group, h.resolved)).toMatchObject({ status: "failed", failure });
    expect(statusOf(h)).toMatchObject({ status: "failed", txHash: null });
    expect(h.wallet.sent).toHaveLength(0);
    expect(cancels(h)).toBe(1);
  });

  it("the page's guard refusing the relayed signature gives its credit back too, and never sends it from the wallet", async () => {
    const h = await harness();
    const original = h.wallet.request.bind(h.wallet);
    h.wallet.request = (async (args: { method: string; params?: unknown[] }) => {
      if (args.method === "eth_signTypedData_v4") throw Object.assign(new RefusedBeforeWallet("On another account."), { name: "WalletAccountChangedError" });
      return original(args as never);
    }) as typeof h.wallet.request;
    expect(await runGroup(kept(h), h.group, h.resolved)).toMatchObject({ status: "failed", failure: { message: ERROR_COPY.otherAccount } });
    expect(h.wallet.sent).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
    expect(cancels(h)).toBe(1);
  });

  it("a smart wallet's purchase is unkept before its wallet sends it: after the relay's refusal and on its own transaction", async () => {
    for (const gasless of [true, false]) {
      const h = await harness();
      // A contract account: the relay refuses it, and its transaction is a call to itself.
      h.chain.code = async () => "0x6080604052";
      const calls: string[] = [];
      const deps = {
        ...h.deps,
        ctx: { ...h.deps.ctx, gasless },
        onCreditsCall: () => void calls.push(`kept:${h.wallet.sent.length}`),
        onCreditsEnvelope: () => void calls.push("envelope"),
        onCreditsUnkept: () => void calls.push(`unkept:${h.wallet.sent.length}`),
      };
      await runGroup(deps, h.group, h.resolved);
      // Unkept before the wallet was handed anything, and never kept again for the wallet's own transaction.
      expect(calls).toEqual(gasless ? ["kept:0", "unkept:0"] : ["unkept:0"]);
      expect(h.wallet.sent).toHaveLength(1);
      expect(h.relay.posts).toHaveLength(0);
    }
  });

  it("takes the relay's word that the account is a contract: a later read that fails or says empty changes nothing", async () => {
    for (const later of [async () => { throw new Error("rpc down"); }, async () => "0x"] as const) {
      const h = await harness();
      let reads = 0;
      // The relay's read finds bytecode; any read after it fails, or answers empty.
      h.chain.code = (async () => (++reads === 1 ? "0x6080604052" : later())) as typeof h.chain.code;
      const calls: string[] = [];
      const deps = {
        ...h.deps,
        onCreditsCall: () => void calls.push("kept"),
        onCreditsEnvelope: () => void calls.push("envelope"),
        onCreditsUnkept: () => void calls.push("unkept"),
      };
      await runGroup(deps, h.group, h.resolved);
      expect(calls).toEqual(["kept", "unkept"]);
      expect(reads).toBe(1);
      expect(h.wallet.sent).toHaveLength(1);
    }
  });

  it("stops before the wallet when its account can't be read, gives the credit back, and lets it be tried again", async () => {
    const h = await harness();
    h.chain.code = async () => {
      throw new Error("rpc down");
    };
    const calls: string[] = [];
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless: false }, onCreditsCall: () => void calls.push("kept"), onCreditsEnvelope: () => void calls.push("envelope"), onCreditsUnkept: () => void calls.push("unkept") };
    // Not refused for good: an error, which the shell offers TRY AGAIN for.
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "error" } });
    expect(calls).toEqual([]);
    expect(h.wallet.sent).toHaveLength(0);
    expect(cancels(h)).toBe(1);
  });

  it("stops the same way when the read of its account doesn't answer in time", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness();
      h.chain.code = () => new Promise(() => {});
      const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless: false }, onCreditsCall: () => true, onCreditsEnvelope: () => true, onCreditsUnkept: () => true };
      const running = runGroup(deps, h.group, h.resolved);
      await vi.advanceTimersByTimeAsync(ACCOUNT_READ_MS);
      expect(await running).toMatchObject({ status: "failed", failure: { kind: "error" } });
      expect(h.wallet.sent).toHaveLength(0);
      expect(cancels(h)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never takes half a byte, or what isn't bytecode, for a smart wallet: stopped before the wallet, the credit given back", async () => {
    for (const code of ["0x0", "not-bytecode"]) {
      for (const route of ["direct", "fallback"] as const) {
        // Fallback: the relay tries it as ever, then refuses it as not sent; the wallet's way reads the account again.
        const h = await harness(route === "fallback" ? { relay: "refuse", refuseStatus: 503 } : {});
        h.chain.code = (async () => code) as unknown as typeof h.chain.code;
        const calls: string[] = [];
        const deps = {
          ...h.deps,
          ctx: { ...h.deps.ctx, gasless: route === "fallback" },
          onCreditsCall: () => void calls.push("kept"),
          onCreditsEnvelope: () => void calls.push("envelope"),
          onCreditsUnkept: () => void calls.push("unkept"),
        };
        expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "error" } });
        expect(calls).not.toContain("unkept");
        expect(h.wallet.sent).toHaveLength(0);
        expect(cancels(h)).toBe(1);
      }
    }
  });

  it("relays a group whose account read isn't bytecode as ever, kept and attributable", async () => {
    const h = await harness();
    h.chain.code = (async () => "not-bytecode") as unknown as typeof h.chain.code;
    const calls: string[] = [];
    const deps = { ...h.deps, onCreditsCall: () => void calls.push("kept"), onCreditsEnvelope: () => void calls.push("envelope"), onCreditsUnkept: () => void calls.push("unkept") };
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(calls).toEqual(["kept", "envelope"]);
    expect(h.relay.posts).toHaveLength(1);
    expect(h.wallet.sent).toHaveLength(0);
  });

  it("keeps an account read as empty as the buyer's own: kept, its bytes too", async () => {
    const h = await harness();
    const calls: string[] = [];
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless: false }, onCreditsCall: () => void calls.push("kept"), onCreditsEnvelope: () => void calls.push("envelope"), onCreditsUnkept: () => void calls.push("unkept") };
    await runGroup(deps, h.group, h.resolved);
    expect(calls).toEqual(["kept", "envelope"]);
    expect(h.wallet.sent).toHaveLength(1);
  });

  it("sends nothing when the caller couldn't unkeep a smart wallet's purchase", async () => {
    const h = await harness();
    h.chain.code = async () => "0x6080604052";
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, gasless: false }, onCreditsCall: () => true, onCreditsEnvelope: () => true, onCreditsUnkept: () => false };
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(h.wallet.sent).toHaveLength(0);
    expect(cancels(h)).toBe(1);
  });

  it("a rejection WalletConnect reports as its own still fails it and gives its credit back", async () => {
    for (const error of [Object.assign(new Error("User rejected."), { code: 5000 })]) {
      const h = await harness();
      const original = h.wallet.request.bind(h.wallet);
      h.wallet.request = (async (args: { method: string; params?: unknown[] }) => {
        if (args.method === "eth_sendTransaction") throw error;
        return original(args as never);
      }) as typeof h.wallet.request;
      expect(await runGroup(kept(h, { gasless: false }), h.group, h.resolved)).toMatchObject({ status: "failed" });
      expect(cancels(h)).toBe(1);
    }
  });

  it("an explicit refusal in the wallet still fails it and gives its credit back", async () => {
    const h = await harness();
    h.wallet.next = "reject";
    expect(await runGroup(kept(h, { gasless: false }), h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    expect(h.wallet.sent).toHaveLength(0);
    expect(cancels(h)).toBe(1);
  });

  it("a group nobody kept keeps today's answer to the same disconnect", async () => {
    const h = await harness();
    h.wallet.next = "lost";
    const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, gasless: false } }, h.group, h.resolved);
    expect(result.status).toBe("failed");
  });
});

describe("a purchase the relay turns down on its own chain", () => {
  const sent = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_sendTransaction");
  const cover = (h: Harness) => h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
  const cancels = (h: Harness) => h.shop.log.filter((r) => r.name === "cancelCreditAuthorizations");
  const paidWith = (method: "credits" | "mana", over: Parameters<typeof harness>[0] = {}) => harness({ method, relay: "refuse", refuseStatus: 503, ...over });
  const run = (h: Harness, payFee: RailContext["payFee"]) => runGroup({ ...h.deps, ctx: { ...h.deps.ctx, payFee } }, h.group, h.resolved);

  describe.each(["credits", "mana"] as const)("paid in %s", (method) => {
    it("asks the wallet nothing where no one can choose to pay the fee", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      expect(await run(h, undefined)).toMatchObject({ status: "failed" });
      expect(sent(h)).toEqual([]);
      expect(cancels(h)).toHaveLength(method === "credits" ? 1 : 0);
    });

    it("left for later: nothing is sent, and the Credits held are asked to be released", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      const payFee = vi.fn(async () => null);
      expect(await run(h, payFee)).toMatchObject({ status: "failed", failure: { kind: "rejected", message: "This payment wasn't sent." } });
      expect(payFee).toHaveBeenCalledOnce();
      expect(sent(h)).toEqual([]);
      expect(cancels(h)).toHaveLength(method === "credits" ? 1 : 0);
      expect(h.store.getSnapshot().checkout?.groups[0]).toMatchObject({ status: "failed", txHash: null });
    });

    it("sends the very call the buyer was asked to pay for, once", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      let asked: FeeRequest | undefined;
      const result = await run(h, async (request) => ((asked = request), h.wallet));
      expect(result.status).not.toBe("failed");
      expect(sent(h)).toHaveLength(1);
      expect(sent(h)[0]!.params).toEqual([expect.objectContaining({ from: asked!.error.call.from, to: asked!.error.call.to, data: asked!.error.call.data })]);
    });

    it("isn't on its way while the buyer chooses", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      let meanwhile: unknown;
      await run(h, async () => ((meanwhile = h.store.getSnapshot().checkout?.groups[0]), null));
      expect(meanwhile).toMatchObject({ status: "authorizing", txHash: null });
    });

    it("asks no one once its page went before the relay turned it down", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      const review = freshReview();
      const payFee = vi.fn(async () => h.wallet);
      const ctx = { ...h.deps.ctx, review: { ...review, live: () => h.relay.posts.length === 0 && review.live() }, payFee };
      expect(await runGroup({ ...h.deps, ctx }, h.group, h.resolved)).toMatchObject({ status: "failed" });
      expect(h.relay.posts).toHaveLength(1);
      expect(payFee).not.toHaveBeenCalled();
      expect(sent(h)).toEqual([]);
      expect(cancels(h)).toHaveLength(method === "credits" ? 1 : 0);
    });

    it("sends nothing once its page went while the buyer chose", async () => {
      const h = await paidWith(method);
      if (method === "mana") cover(h);
      const review = freshReview();
      let live = true;
      const ctx = { ...h.deps.ctx, review: { ...review, live: () => live && review.live() }, payFee: async () => ((live = false), h.wallet) };
      expect(await runGroup({ ...h.deps, ctx }, h.group, h.resolved)).toMatchObject({ status: "failed" });
      expect(sent(h)).toEqual([]);
      expect(cancels(h)).toHaveLength(method === "credits" ? 1 : 0);
    });

    it.each([
      ["may have sent it", { refuseEvidence: false }],
      ["only asks to wait", { refuseStatus: 429, refuseBody: { code: "rate_limited" } }],
      ["says that it would fail", { refuseStatus: 400, refuseBody: { code: "invalid_transaction" } }],
    ])("isn't offered for a fee when the relay %s", async (_what, refusal) => {
      const h = await paidWith(method, refusal);
      if (method === "mana") cover(h);
      const payFee = vi.fn(async () => h.wallet);
      await run(h, payFee);
      expect(payFee).not.toHaveBeenCalled();
      expect(sent(h)).toEqual([]);
    });
  });

  it("sends nothing for Credits that expired while the buyer chose", async () => {
    const h = await paidWith("credits");
    const now = vi.spyOn(Date, "now");
    try {
      const result = await run(h, async () => (now.mockReturnValue(Number.MAX_SAFE_INTEGER), h.wallet));
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("expired before it was sent") } });
    } finally {
      now.mockRestore();
    }
    expect(sent(h)).toEqual([]);
  });
});

describe("a relayed MANA group the relay answers", () => {
  const approved = (h: Harness) => h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);

  // A MANA group has no credit to expire and no server record: a refusal read as "maybe sent"
  // would leave it pending for good.
  it("a refusal the relay marks as not sent (fees above its cap): an in-app wallet fails it, a web3 wallet sends it itself", async () => {
    const inApp = await harness({ method: "mana", session: web2(), relay: "refuse", refuseStatus: 503 });
    approved(inApp);
    expect(await runGroup(inApp.deps, inApp.group, inApp.resolved)).toMatchObject({ status: "failed" });
    expect(statusOf(inApp).status).toBe("failed");

    const web3Wallet = await harness({ method: "mana", relay: "refuse", refuseStatus: 503 });
    approved(web3Wallet);
    web3Wallet.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
    expect(await runGroup(web3Wallet.deps, web3Wallet.group, web3Wallet.resolved)).toMatchObject({ status: "confirmed" });
    expect(web3Wallet.relay.posts).toHaveLength(1);
    expect(web3Wallet.wallet.sent).toHaveLength(1);
  });

  it("a managed wallet's approval signed after the review ended is never relayed, and neither is the sale", async () => {
    const h = await harness({ method: "mana", session: web2() });
    // No allowance: the in-app wallet signs the approve itself, with no step of ours.
    const review = freshReview();
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, review } };
    h.wallet.next = "hold";
    const run = runGroup(deps, h.group, h.resolved);
    await vi.waitFor(() => expect(h.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(true));
    review.revoke();
    h.wallet.release();
    const result = await run;
    expect(result).toMatchObject({ status: "failed" });
    // Zero approval posts as well as zero sales.
    expect(h.relay.posts).toHaveLength(0);
    expect(h.wallet.sent).toHaveLength(0);
  });

  it("a relay-only rail's in-app approval with its own relay off is neither signed, posted nor sent from the wallet", async () => {
    const h = await harness({ method: "mana", session: web2() });
    // No allowance: the in-app wallet would sign the approve itself, with no step of ours. The deployment's relay is on.
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, relayOnly: true, gasless: false } };
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed" });
    expect(h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction")).toEqual([]);
    expect(h.relay.posts).toHaveLength(0);
    expect(h.wallet.sent).toHaveLength(0);
  });

  it.each([
    { what: "refuses it, proving nothing went", opts: { relay: "refuse" as const, refuseStatus: 503 } },
    { what: "never answers", opts: { relay: "down" as const } },
  ])("a relay-only rail's in-app approval the relay $what is never sent from the wallet instead, and no sale goes", async ({ opts }) => {
    // No allowance: the in-app wallet signs the approve with no step of ours (a self-custody wallet's goes through its
    // own step, `requestApproval`), and the relay is all it may go through.
    const h = await harness({ method: "mana", session: web2(), ...opts });
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, relayOnly: true, gasless: true } };
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed" });
    expect(h.wallet.requests.filter((r) => r.method === "eth_sendTransaction")).toEqual([]);
    expect(h.wallet.sent).toHaveLength(0);
    // What reached the relay was the approval alone, once: no sale.
    expect(h.relay.posts).toHaveLength(1);
    expect(relayedApproval(h.relay.posts[0])).not.toBeNull();
  });

  it("control: the same in-app approval with its rail's relay on goes through the relay, then the sale", async () => {
    const h = await harness({ method: "mana", session: web2() });
    const deps = { ...h.deps, ctx: { ...h.deps.ctx, relayOnly: true, gasless: true } };
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
    try {
      await runGroup(deps, h.group, h.resolved);
    } finally {
      delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__;
    }
    // Relayed (this fake relay never sets the allowance, so the sale's own check approves again, through the relay too).
    expect(h.relay.posts.map(relayedApproval).filter((a) => a !== null).length).toBeGreaterThan(0);
    expect(h.wallet.sent).toHaveLength(0);
  });

  it("an answer after a send attempt (504): it stays pending, and nothing is sent from the wallet", async () => {
    const h = await harness({ method: "mana", relay: "fail-after-send", failStatus: 504, confirm: "none" });
    approved(h);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending", txHash: null });
    expect(h.relay.posts).toHaveLength(1);
    expect(h.wallet.sent).toHaveLength(0);
  });
});

describe("running a MANA group", () => {
  it("a self-custody wallet approves MANA spending explicitly; declining buys nothing", async () => {
    const h = await harness({ method: "mana" });
    const requestApproval = vi.fn(async () => false);
    const result = await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ index: 1, total: 1, auth: expect.objectContaining({ spenderAddress: BOOK.marketplace.contract }) }));
    expect(result).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    expect(h.relay.posts).toHaveLength(0);
  });

  it("approved, the accept is relayed and confirmed; a sold listing reverts and fails the group", async () => {
    const h = await harness({ method: "mana" });
    const requestApproval = vi.fn(async ({ auth, requiredWei }: { auth: { contractAddress: string; spenderAddress: string; chainId: number }; requiredWei: bigint }) => {
      h.chain.allowances.set(`${auth.chainId}:${BOOK.buyer}:${auth.spenderAddress}`, requiredWei);
      return true;
    });
    expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    const sold = await harness({ method: "mana", confirm: "reverted" });
    sold.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
    expect(await runGroup(sold.deps, sold.group, sold.resolved)).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
  });
});

describe("when the relay's minimum is above a MANA line's price", () => {
  const SENT = `0x${"1".padStart(64, "0")}`;
  /** The offer as the server prices it below the relay's minimum: the buyer's own wallet pays the network fee. */
  const tooLow = (session: Session): PurchaseOffer => ({ ...wearableResale(session), mana: { nativeGasRequired: true } });
  const signatures = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4");
  let h: Harness;
  let requestApproval: ReturnType<typeof vi.fn<(request: ApprovalRequest) => Promise<boolean>>>;

  beforeEach(() => {
    requestApproval = vi.fn(async () => true);
  });

  describe("and a web3 wallet pays", () => {
    beforeEach(async () => {
      h = await harness({ method: "mana", offer: tooLow(web3()) });
      h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
      h.chain.receipts.set(SENT, "success");
    });

    it("should send the sale from the wallet, with nothing signed for the relay", async () => {
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(h.wallet.sent).toHaveLength(1);
      expect(signatures(h)).toEqual([]);
      expect(h.relay.posts).toEqual([]);
    });

    it("should ask for the approval first, and only then whether to pay the fee", async () => {
      h.chain.allowances.clear();
      const order: string[] = [];
      requestApproval.mockImplementation(async () => (order.push("approval"), h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n), true));
      const payFee = async ({ error }: FeeRequest) => (order.push(error.refusal.error!), h.wallet);
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, payFee }, requestApproval, approvalStepAlways: true }, h.group, h.resolved);
      expect(result).toMatchObject({ status: "confirmed" });
      expect(order).toEqual(["approval", "sale_price_too_low"]);
      expect(signatures(h)).toEqual([]);
    });

    it("should ask for nothing where no one can choose to pay the fee", async () => {
      h.chain.allowances.clear();
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, payFee: undefined }, requestApproval, approvalStepAlways: true }, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: ERROR_COPY.tooLowToRelay } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(h.wallet.sent).toEqual([]);
    });

    it("should say that the wallet can't pay the network fee, and nothing of Credits", async () => {
      const original = h.wallet.request.bind(h.wallet);
      h.wallet.request = (async (args: { method: string; params?: unknown[] }) => {
        if (args.method === "eth_sendTransaction") throw new Error("insufficient funds for gas * price + value: have 0 want 1");
        return original(args as never);
      }) as typeof h.wallet.request;
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { message: ERROR_COPY.noFundsForFee } });
      expect(h.wallet.sent).toEqual([]);
    });

    it("should not wait on the chain's checkpoint, which only a relayed payment needs", async () => {
      const manaEvidence = createFakeEvidence(h.chain);
      const finalized = vi.spyOn(manaEvidence, "finalized");
      expect(await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, locks: createFakeLocks() }, manaEvidence }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(finalized).not.toHaveBeenCalled();
      expect(h.wallet.sent).toHaveLength(1);
    });

    it("should refuse it where only the relay may send, before any approval", async () => {
      h.chain.allowances.clear();
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, relayOnly: true }, requestApproval }, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: ERROR_COPY.tooLowToRelay } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(h.wallet.requests).toEqual([]);
      expect(h.relay.posts).toEqual([]);
    });
  });

  describe("and an email account pays", () => {
    beforeEach(async () => {
      h = await harness({ method: "mana", session: web2(), offer: tooLow(web2()) });
    });

    it("should refuse it with the reason, before any approval or signature", async () => {
      const result = await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: ERROR_COPY.tooLowToRelay } });
      expect(statusOf(h).status).toBe("failed");
      expect(requestApproval).not.toHaveBeenCalled();
      expect(h.wallet.requests).toEqual([]);
      expect(h.relay.posts).toEqual([]);
    });
  });

  describe("and only the relay knows it, the price having moved since the quote", () => {
    const refusal = { method: "mana" as const, relay: "refuse" as const, refuseBody: { code: "sale_price_too_low" } };

    it("should tell an email account why", async () => {
      h = await harness({ ...refusal, session: web2() });
      h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { message: ERROR_COPY.tooLowToRelay } });
      expect(h.relay.posts).toHaveLength(1);
    });

    it("should let a web3 wallet send it", async () => {
      h = await harness(refusal);
      h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
      h.chain.receipts.set(SENT, "success");
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(h.wallet.sent).toHaveLength(1);
    });
  });
});

describe("a resale whose seller stopped letting the marketplace take it", () => {
  const COVERED = `137:${BOOK.buyer}:${BOOK.marketplace.contract}`;
  const PERMISSION = `137:${BOOK.collection}:${BOOK.reseller}:${BOOK.marketplace.contract}`.toLowerCase();
  const OFF = "The seller isn't selling this item right now, so nothing was bought.";
  const UNREAD = "We couldn't check this listing, so nothing was bought. Try again in a moment.";
  const AUTHORIZED_THEN_OFF = "Your MANA is authorized, but the seller isn't selling this item right now, so nothing was bought.";
  const PERMISSION_READS = ["0x6352211e", "0xe985e9c5", "0x081812fc"];
  const turn = (h: Harness, on: boolean) => h.chain.approvals.set(PERMISSION, on);
  const cover = (h: Harness) => h.chain.allowances.set(COVERED, 10n ** 20n);
  /** The permission can't be read until the returned function says so. */
  const unreadable = (h: Harness) => {
    const read = h.chain.callAt!.bind(h.chain);
    h.deps.ctx.reader = { ...h.chain, callAt: (chainId, to, data, block, signal) => (PERMISSION_READS.includes(data.slice(0, 10)) ? Promise.reject(new Error("the RPC is down")) : read(chainId, to, data, block, signal)) };
    return () => void (h.deps.ctx.reader = h.chain);
  };
  const asked = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction");
  const nothingAsked = (h: Harness) => {
    expect(asked(h)).toEqual([]);
    expect(h.relay.posts).toEqual([]);
    expect(h.wallet.sent).toEqual([]);
  };
  const SESSIONS_HERE = [["an email account", web2()], ["a web3 wallet", web3()]] as const;

  it.each(SESSIONS_HERE)("asks %s for nothing, authorized or not, and buys once the seller sells it again", async (_who, session) => {
    for (const authorized of [true, false]) {
      const h = await harness({ method: "mana", session });
      if (authorized) cover(h);
      turn(h, false);
      const requestApproval = vi.fn(async () => (cover(h), true));
      const deps = { ...h.deps, requestApproval, approvalStepAlways: true };
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: OFF, final: true } });
      expect(requestApproval).not.toHaveBeenCalled();
      nothingAsked(h);
      turn(h, true);
      h.store.startCheckout([h.group]);
      expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(h.relay.posts).toHaveLength(1);
    }
  });

  it.each(SESSIONS_HERE)("asks %s for nothing while it can't be read, and buys once it can", async (_who, session) => {
    const h = await harness({ method: "mana", session });
    cover(h);
    const answers = unreadable(h);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: UNREAD } });
    nothingAsked(h);
    answers();
    h.store.startCheckout([h.group]);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
  });

  it("says it is no longer available once somebody else holds it", async () => {
    const h = await harness({ method: "mana" });
    cover(h);
    h.chain.owners.set(`137:${BOOK.collection.toLowerCase()}:${TOKEN}`, BOOK.creator);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: "This item is no longer available, so nothing was bought." } });
    nothingAsked(h);
  });

  it.each(SESSIONS_HERE)("turned off while %s authorizes its MANA: the grant's own check stops it, and one given buys nothing", async (_who, session) => {
    const h = await harness({ method: "mana", session });
    const requestApproval = vi.fn(async ({ check }: ApprovalRequest) => {
      turn(h, false);
      await expect(check!()).rejects.toThrow(OFF);
      await expect(check!("cleared")).rejects.toThrow("Your earlier MANA authorization was turned off, but the seller isn't selling this item right now, so nothing was bought.");
      cover(h);
      return true;
    });
    expect(await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: AUTHORIZED_THEN_OFF, final: true } });
    nothingAsked(h);
  });

  it("an email account's own approval, turned off while it signs, isn't sent", async () => {
    const h = await harness({ method: "mana", session: web2() });
    h.wallet.next = "hold";
    const run = runGroup(h.deps, h.group, h.resolved);
    await vi.waitFor(() => expect(asked(h)).toHaveLength(1));
    turn(h, false);
    h.wallet.release();
    expect(await run).toMatchObject({ status: "failed", failure: { kind: "refused", message: OFF, final: true } });
    expect(h.relay.posts).toEqual([]);
    expect(h.wallet.sent).toEqual([]);
  });

  it.each(SESSIONS_HERE)("turned off while %s signs the purchase: the signature goes nowhere", async (_who, session) => {
    const h = await harness({ method: "mana", session });
    cover(h);
    h.wallet.next = "hold";
    const run = runGroup(h.deps, h.group, h.resolved);
    await vi.waitFor(() => expect(asked(h)).toHaveLength(1));
    turn(h, false);
    h.wallet.release();
    expect(await run).toMatchObject({ status: "failed", failure: { kind: "refused", message: OFF, final: true } });
    expect(asked(h)).toHaveLength(1);
    expect(h.relay.posts).toEqual([]);
    expect(h.wallet.sent).toEqual([]);
    expect(statusOf(h).status).toBe("failed");
  });

  it.each([
    ["with no relay", undefined, { gasless: false }],
    ["below what the relay takes", { ...wearableResale(web3()), mana: { nativeGasRequired: true } } as PurchaseOffer, {}],
  ])("asks a wallet that pays its own network fee for nothing (%s)", async (_when, offer, ctx) => {
    const h = await harness({ method: "mana", offer });
    cover(h);
    turn(h, false);
    expect(await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, ...ctx } }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: OFF, final: true } });
    nothingAsked(h);
  });

  it("an item not minted yet reads no permission", async () => {
    const h = await harness({ lineMethod: "mana" });
    cover(h);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(h.chain.calls.filter((c) => PERMISSION_READS.includes(c.data.slice(0, 10)))).toEqual([]);
  });
});

describe("a listing that ended after an earlier try the wallet may have sent", () => {
  const CHECK = "Your earlier try may have gone through, so check My Items before you try again.";
  const GONE = `This item is no longer available. ${CHECK}`;
  const LOST = "Your wallet didn't say whether it sent this purchase, so it may have gone through. Check My Items before you try again.";
  const OWNER = `137:${BOOK.collection}:${TOKEN}`.toLowerCase();
  const cover = (h: Harness) => h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
  const end = (h: Harness) => h.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
  const requests = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction").length;
  const fromTheWallet = (h: Harness) => ({ ...h.deps, ctx: { ...h.deps.ctx, gasless: false } });
  /** A first try the wallet answers as `next` says, and the checkout started again after it, as Try again does. */
  const tried = async (opts: Parameters<typeof harness>[0], next: Harness["wallet"]["next"]) => {
    const h = await harness(opts);
    cover(h);
    h.wallet.next = next;
    const first = await runGroup(fromTheWallet(h), h.group, h.resolved);
    h.store.replaceCheckout(null);
    h.store.startCheckout([h.group]);
    h.wallet.next = "ok";
    return { h, first, asked: requests(h) };
  };

  it("says of the lost try itself that it may have gone through", async () => {
    for (const opts of [{ method: "mana" }, { lineMethod: "mana" }] as const) {
      expect((await tried(opts, "lost")).first).toMatchObject({ status: "failed", failure: { kind: "rejected", message: LOST, maybeSent: true } });
    }
    expect((await tried({}, "lost")).first).toMatchObject({ status: "failed", failure: { message: `${LOST} Any Credits it held come back on their own.`, maybeSent: true } });
  });

  it("notes its credit as ended only when the wallet refused it, never when its answer was lost", async () => {
    const ended: string[] = [];
    onTestFinished(subscribeEndedCredits((ids) => void ended.push(...ids)));
    await tried({}, "lost");
    expect(ended).toEqual([]);
    await tried({}, "reject");
    expect(ended).toHaveLength(1);
  });

  it("has an email account's signer send nothing itself while the relay is off", async () => {
    for (const opts of [{ method: "mana" }, { lineMethod: "mana" }, {}] as const) {
      const { h, first } = await tried({ ...opts, session: web2() }, "lost");
      expect(h.wallet.sent).toEqual([]);
      expect(first).toMatchObject({ status: "failed" });
      expect((first as { failure: { message: string } }).failure.message).not.toMatch(/wallet/i);
    }
  });

  it("a creator's item: doesn't say that nothing was bought, and asks the wallet for nothing", async () => {
    for (const opts of [{ lineMethod: "mana" }, {}] as const) {
      const { h, asked } = await tried(opts, "lost");
      end(h);
      expect(await runGroup(fromTheWallet(h), h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true, gone: true, maybeSent: true } });
      expect(requests(h)).toBe(asked);
    }
  });

  it("a token: bought when its buyer holds it by now, else to be checked", async () => {
    const { h, asked } = await tried({ method: "mana" }, "lost");
    h.chain.owners.set(OWNER, BOOK.buyer);
    end(h);
    expect(await runGroup(fromTheWallet(h), h.group, h.resolved)).toEqual({ status: "confirmed", txHash: null });
    expect(statusOf(h)).toMatchObject({ status: "confirmed", txHash: null, failure: null });
    expect(requests(h)).toBe(asked);

    const other = await tried({ method: "mana" }, "lost");
    other.h.chain.owners.set(OWNER, BOOK.creator);
    expect(await runGroup(fromTheWallet(other.h), other.h.group, other.h.resolved)).toMatchObject({ status: "failed", failure: { message: GONE } });
    expect(requests(other.h)).toBe(other.asked);
  });

  it("still says so after a try in between that the buyer declined, and after a reload", async () => {
    const { h } = await tried({ lineMethod: "mana" }, "lost");
    h.wallet.next = "reject";
    expect(await runGroup(fromTheWallet(h), h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    const store = createCartStore({ storage: () => h.storage });
    store.scopeTo(BOOK.buyer);
    store.startCheckout([h.group]);
    end(h);
    expect(await runGroup({ ...fromTheWallet(h), store }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { message: GONE } });
  });

  it("says that nothing was bought when the earlier try wasn't sent, was bought since, or was another account's", async () => {
    const NOTHING = "This item is no longer available, so nothing was bought.";
    const declined = await tried({ lineMethod: "mana" }, "reject");
    end(declined.h);
    expect(await runGroup(fromTheWallet(declined.h), declined.h.group, declined.h.resolved)).toMatchObject({ failure: { message: NOTHING } });

    const { h: bought } = await tried({ lineMethod: "mana" }, "lost");
    bought.chain.receipts.set(`0x${"2".padStart(64, "0")}`, "success");
    expect(await runGroup(fromTheWallet(bought), bought.group, bought.resolved)).toMatchObject({ status: "confirmed" });
    bought.store.startCheckout([bought.group]);
    end(bought);
    expect(await runGroup(fromTheWallet(bought), bought.group, bought.resolved)).toMatchObject({ failure: { message: NOTHING } });

    const { h: left } = await tried({ lineMethod: "mana" }, "lost");
    left.store.scopeTo(BOOK.reseller);
    left.store.startCheckout([left.group]);
    end(left);
    expect(await runGroup(fromTheWallet(left), left.group, left.resolved)).toMatchObject({ failure: { message: NOTHING } });
  });
});

describe("a listing that ended while its purchase was open", () => {
  const COVERED = `137:${BOOK.buyer}:${BOOK.marketplace.contract}`;
  const GONE = "This item is no longer available, so nothing was bought.";
  const AUTHORIZED_THEN_GONE = "Your MANA is authorized, but this item is no longer available, so nothing was bought.";
  const cover = (h: Harness) => h.chain.allowances.set(COVERED, 10n ** 20n);
  const end = (h: Harness, contract: string = BOOK.marketplace.contract) => h.chain.signatures.push({ functionName: "cancelledSignatures", contract, result: true });
  const asked = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction");
  const nothingSent = (h: Harness) => {
    expect(h.relay.posts).toEqual([]);
    expect(h.wallet.sent).toEqual([]);
  };
  const WHAT = [
    ["a resale", { method: "mana" }],
    ["a creator's item", { lineMethod: "mana" }],
  ] as const;
  const CASES = WHAT.flatMap(([what, line]) => ([["an email account", web2()], ["a web3 wallet", web3()]] as const).map(([who, session]) => [what, who, { ...line, session }] as const));

  it.each(CASES)("%s: asks %s for nothing, authorized or not", async (_what, _who, opts) => {
    for (const authorized of [true, false]) {
      const h = await harness(opts);
      if (authorized) cover(h);
      end(h);
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(asked(h)).toEqual([]);
      nothingSent(h);
    }
  });

  it.each(CASES)("%s: ended while %s authorizes its MANA, the grant's own check stops it, and one given buys nothing", async (_what, _who, opts) => {
    const h = await harness(opts);
    const requestApproval = vi.fn(async ({ check }: ApprovalRequest) => {
      end(h);
      await expect(check!()).rejects.toThrow(GONE);
      cover(h);
      return true;
    });
    expect(await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: AUTHORIZED_THEN_GONE, final: true } });
    expect(asked(h)).toEqual([]);
    nothingSent(h);
  });

  it.each(CASES)("%s: ended while %s signs the purchase, the signature goes nowhere", async (_what, _who, opts) => {
    const h = await harness(opts);
    cover(h);
    h.wallet.next = "hold";
    const run = runGroup(h.deps, h.group, h.resolved);
    await vi.waitFor(() => expect(asked(h)).toHaveLength(1));
    end(h);
    h.wallet.release();
    expect(await run).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true } });
    expect(asked(h)).toHaveLength(1);
    nothingSent(h);
  });

  it.each(WHAT)("%s: ended as the relay refuses it, the wallet isn't asked to send it instead and pay the fee", async (_what, line) => {
    const h = await harness({ ...line, relay: "refuse" });
    cover(h);
    const relay = h.deps.ctx.fetchImpl!;
    h.deps.ctx.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const answer = await relay(...args);
      end(h);
      return answer;
    }) as typeof fetch;
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { message: GONE, final: true } });
    expect(h.relay.posts).toHaveLength(1);
    expect(asked(h).map((r) => r.method)).toEqual(["eth_signTypedData_v4"]);
    expect(h.wallet.sent).toEqual([]);
  });

  it("asks a wallet that pays its own network fee for nothing", async () => {
    const h = await harness({ lineMethod: "mana" });
    cover(h);
    end(h);
    expect(await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, gasless: false } }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE } });
    expect(asked(h)).toEqual([]);
    nothingSent(h);
  });

  it("a resale on Ethereum: asks its buyer for nothing once it ended, authorized or not", async () => {
    Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "locks"));
    const chainId = CHAIN.ETHEREUM;
    const contract = evmAddress(getLatestOffChainMarketplaceContract(chainId).address);
    const manaWei = (10n ** 18n) as ManaWei;
    const offer = serverOffer({ asset: tokenAsset(chainId, BOOK.collection, TOKEN), kind: "wearable", sale: "secondary", price: { manaWei }, venues: { mana: { chainId, contract } }, call: { kind: "accept" } }, web3());
    const received = [{ assetType: ASSET_TYPE.ERC20, contractAddress: requireContracts(chainId).mana.address, amount: String(manaWei), extra: "0x" as const, beneficiary: BOOK.reseller }];
    const trade = resaleTrade({ chainId, contract, network: "ETHEREUM", received });
    const open = async (authorized: boolean) => {
      const h = await harness({ method: "mana", offer, resolvers: { trade: async () => trade } });
      h.wallet.chainId = chainId;
      if (authorized) h.chain.allowances.set(`${chainId}:${BOOK.buyer}:${contract}`, 10n ** 20n);
      return h;
    };
    // While it stands, the buyer's wallet is asked to send it.
    const standing = await open(true);
    standing.wallet.next = "reject";
    expect(await runGroup(standing.deps, standing.group, standing.resolved)).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    expect(asked(standing).map((r) => r.method)).toEqual(["eth_sendTransaction"]);
    for (const authorized of [true, false]) {
      const h = await open(authorized);
      end(h, contract);
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true } });
      expect(h.chain.calls.filter((c) => c.to === MULTICALL3).map((c) => c.chainId)).toEqual([chainId]);
      expect(requestApproval).not.toHaveBeenCalled();
      expect(asked(h)).toEqual([]);
      nothingSent(h);
    }
  });

  it.each([false, true])("stops a discounted item whose discount ended, its listing too: %s", async (listingToo) => {
    const h = await harness({ lineMethod: "mana" });
    const manager = getCouponManagerForTrade(creatorTrade())!;
    for (const line of h.resolved.values()) {
      if (line.acquisition === "trade") line.coupon = { id: "sale-1", signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: creatorTrade().checks, discountType: 1, discount: 100_000, root: "0x", signature: `0x${"bb".repeat(65)}`, proof: [] } as unknown as ListingCoupon;
    }
    cover(h);
    end(h, manager);
    if (listingToo) end(h);
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true, gone: true } });
    expect(statusOf(h).failure?.discountEnded).toBe(listingToo ? undefined : true);
    expect(asked(h)).toEqual([]);
    nothingSent(h);
  });

  it.each([0, 1])("two discounted items: stops when discount %i of the two, signed for the same terms, was taken down", async (gone) => {
    const market = "0xa40b1d129b8906888720686f3a01921ddf37716f";
    const h = await harness({ lineMethod: "mana" });
    const [first] = [...h.resolved.values()];
    if (first?.acquisition !== "trade") throw new Error("The harness's line is a trade");
    const trade = { ...first.trade, contract: market, checks: { ...first.trade.checks, uses: 9 } };
    const manager = getCouponManagerForTrade(trade)!;
    const signatures = [`0x${"bb".repeat(65)}`, `0x${"cc".repeat(65)}`] as const;
    const lines = signatures.map((signature, i): ResolvedLine => {
      const coupon = { id: `sale-${i}`, signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: { ...trade.checks, uses: 2 }, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature, proof: [] } as unknown as ListingCoupon;
      return { ...first, line: i === 0 ? first.line : { ...first.line, id: "second" }, trade, coupon };
    });
    h.resolved = new Map(lines.map((line) => [line.line.id, line]));
    h.group = { ...h.group, lineIds: lines.map((line) => line.line.id) };
    const signer = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [BOOK.creator as Hex, keccak256(signatures[gone]!)]);
    h.chain.signatures.push({ functionName: "cancelledSignatures", contract: manager, arg: keccak256(signer), result: true });
    const requestApproval = vi.fn(async () => true);
    expect(await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GONE, final: true, discountEnded: true } });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(asked(h)).toEqual([]);
    nothingSent(h);
  });

  it.each([
    ["listing", (line: ResolvedLine) => line.acquisition === "trade" && (line.trade = { ...line.trade, checks: { ...line.trade.checks, uses: undefined as unknown as number } })],
    [
      "discount",
      (line: ResolvedLine) =>
        line.acquisition === "trade" &&
        (line.coupon = { id: "sale-1", signer: BOOK.creator, couponManager: getCouponManagerForTrade(creatorTrade())!, couponAddress: CREATOR_COUPON_ADDRESS, checks: creatorTrade().checks, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature: `0x${"bb".repeat(65)}`, proof: ["0x12"] } as unknown as ListingCoupon),
    ],
  ])("a %s that can't be read ends the purchase with nothing asked, and it can start again", async (_what, spoil) => {
    const h = await harness({ lineMethod: "mana" });
    for (const line of h.resolved.values()) spoil(line);
    const requestApproval = vi.fn(async () => true);
    expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "error" } });
    expect(statusOf(h).status).toBe("failed");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(asked(h)).toEqual([]);
    nothingSent(h);
  });

  it.each(CASES)("%s: goes on for %s while the chain doesn't say", async (_what, _who, opts) => {
    const h = await harness(opts);
    cover(h);
    end(h);
    h.deps.ctx.reader = { ...h.chain, call: (chainId, to, data, signal) => (to === MULTICALL3 ? Promise.reject(new Error("the RPC is down")) : h.chain.call(chainId, to, data, signal)) };
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
  });
});

describe("a listing that ended while its purchase with Credits was open", () => {
  const GONE = "This item is no longer available, so nothing was bought.";
  const GIVEN_BACK = `${GONE} The Credits it held come back on their own.`;
  const CREDIT = `0x${"a1".repeat(32)}`;
  const end = (h: Harness) => h.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
  const asked = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction");
  const WHO = [
    ["an email account", web2()],
    ["a web3 wallet", web3()],
  ] as const;

  it.each(WHO)("holds none of the Credits of %s, and asks for nothing", async (_who, session) => {
    const h = await harness({ session });
    end(h);
    expect(await runGroup(h.deps, h.group, h.resolved)).toEqual({ status: "failed", failure: { kind: "refused", message: GONE, final: true, gone: true }, released: [] });
    expect(authorizations(h.shop)).toBe(0);
    expect(asked(h)).toEqual([]);
    expect(h.relay.posts).toEqual([]);
  });

  it.each(WHO)("ended once %s holds the credit: nothing is signed, and the credit goes back", async (_who, session) => {
    const h: Harness = await harness({
      session,
      handlers: {
        authorizeCreditBatch: ({ body }) => {
          end(h);
          return batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
        },
      },
    });
    expect(await runGroup(h.deps, h.group, h.resolved)).toEqual({ status: "failed", failure: { kind: "refused", message: GIVEN_BACK, final: true, gone: true, creditsHeld: true }, released: [CREDIT] });
    expect(asked(h)).toEqual([]);
    expect(h.relay.posts).toEqual([]);
  });

  it.each(WHO)("ended while %s signs: the signature goes nowhere, and the credit goes back", async (_who, session) => {
    const h = await harness({ session });
    h.wallet.next = "hold";
    const run = runGroup(h.deps, h.group, h.resolved);
    await vi.waitFor(() => expect(asked(h)).toHaveLength(1));
    end(h);
    h.wallet.release();
    expect(await run).toEqual({ status: "failed", failure: { kind: "refused", message: GIVEN_BACK, final: true, gone: true, creditsHeld: true }, released: [CREDIT] });
    expect(asked(h)).toHaveLength(1);
    expect(h.relay.posts).toEqual([]);
  });

  /** The first request for the credit gets no answer, and the listing ends before it would go again. */
  const unanswered = async () => {
    const h: Harness = await harness({
      handlers: {
        authorizeCreditBatch: () => {
          end(h);
          throw new Error("the connection dropped");
        },
      },
    });
    return h;
  };
  const nothingAfter = (h: Harness) => {
    expect(authorizations(h.shop)).toBe(1);
    expect(asked(h)).toEqual([]);
    expect(h.relay.posts).toEqual([]);
    expect(h.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
  };

  it("ended before an unanswered request for the credit goes again: it doesn't, and its id is kept", async () => {
    const h = await unanswered();
    expect(await runGroup({ ...h.deps, keepCreditRequests: true }, h.group, h.resolved)).toEqual({
      status: "failed",
      failure: { kind: "refused", message: `${GONE} Any Credits it held come back on their own.`, final: true, gone: true },
      released: [],
    });
    nothingAfter(h);
    expect(h.store.creditsAsked([h.group])).toBeGreaterThan(0);
  });

  it("ended before an unanswered request under its caller's id goes again: it stays unknown", async () => {
    const h = await unanswered();
    const operationId = "0b5c2f4e-8a1d-4c3b-9e7f-1a2b3c4d5e6f";
    const dispatched: number[] = [];
    expect(await runGroup({ ...h.deps, operationId, onAuthorizeDispatch: ({ attempt }) => void dispatched.push(attempt) }, h.group, h.resolved)).toEqual({ status: "authUnknown", operationId });
    expect(dispatched).toEqual([1]);
    nothingAfter(h);
  });

  it("asks for the credit again while the chain doesn't say", async () => {
    let n = 0;
    const h: Harness = await harness({
      handlers: {
        authorizeCreditBatch: ({ body }) => {
          if (++n === 1) {
            end(h);
            h.deps.ctx.reader = { ...h.chain, call: (chainId, to, data, signal) => (to === MULTICALL3 ? Promise.reject(new Error("the RPC is down")) : h.chain.call(chainId, to, data, signal)) };
            throw new Error("the connection dropped");
          }
          return batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
        },
      },
    });
    expect(await runGroup({ ...h.deps, keepCreditRequests: true }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(n).toBe(2);
  });

  it("ended as the relay refuses the purchase: the wallet isn't asked to send it instead", async () => {
    const h = await harness({ relay: "refuse" });
    const relay = h.deps.ctx.fetchImpl!;
    h.deps.ctx.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      end(h);
      return relay(...args);
    }) as typeof fetch;
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused", message: GIVEN_BACK, final: true }, released: [CREDIT] });
    expect(asked(h).map((r) => r.method)).toEqual(["eth_signTypedData_v4"]);
  });

  it.each(WHO)("goes on for %s while the chain doesn't say", async (_who, session) => {
    const h = await harness({ session });
    end(h);
    h.deps.ctx.reader = { ...h.chain, call: (chainId, to, data, signal) => (to === MULTICALL3 ? Promise.reject(new Error("the RPC is down")) : h.chain.call(chainId, to, data, signal)) };
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
  });

  it("a relay's refusal that names a cancelled listing isn't told as the buyer's own", async () => {
    const h = await harness({ session: web2(), relay: "refuse", refuseBody: { message: "Error simulating transaction: the signature was cancelled" } });
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", released: [CREDIT] });
    expect((result as { failure: { message: string } }).failure.message).not.toBe(ERROR_COPY.rejected);
  });
});

describe("a relayed MANA group's approval", () => {
  const PRICE = 10n ** 20n;
  const ALLOWANCE = `137:${BOOK.buyer}:${BOOK.marketplace.contract}`;
  /** A group (an email account's by default), its allowance as `answer` gives it on each read (from 1); "unread" fails that read, "hangs" never ends it. */
  async function group(answer: (read: number) => bigint | "unread" | "hangs", session: Session = web2()) {
    const h = await harness({ method: "mana", session });
    // Of an item not minted yet: with no seller's permission to read, every read here is the allowance's.
    for (const line of h.resolved.values()) if (line.acquisition === "trade") line.trade = { ...line.trade, sent: creatorTrade().sent };
    let reads = 0;
    const waits: number[] = [];
    const sleep = h.deps.ctx.wait!.sleep!;
    h.deps.ctx.wait = { ...h.deps.ctx.wait, sleep: (ms) => (waits.push(ms), sleep(ms)) };
    h.deps.ctx.reader = {
      ...h.chain,
      // Each read is at "latest", but in the tests of the ones since a block.
      blockNumber: undefined,
      callAt: undefined,
      call: async (chainId, to, data, signal) => {
        if (data.startsWith("0xdd62ed3e")) {
          const allowance = answer(++reads);
          if (allowance === "unread") throw new Error("the RPC is down");
          if (allowance === "hangs") return new Promise(() => {});
          h.chain.allowances.set(ALLOWANCE, allowance);
        }
        return h.chain.call(chainId, to, data, signal);
      },
    };
    const requestApproval = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(async () => true);
    return { ...h, waits, reads: () => reads, requestApproval, run: () => runGroup({ ...h.deps, requestApproval, approvalStepAlways: session.kind === "web2" }, h.group, h.resolved) };
  }
  /** Nodes that also answer as of a block: `head` is the newest they have on each read, and `allowance` what they hold there. */
  function sinceBlocks(h: Harness, head: (read: number) => bigint, allowance: () => bigint) {
    let reads = 0;
    const latest = h.deps.ctx.reader;
    h.deps.ctx.reader = {
      ...latest,
      blockNumber: async () => head(++reads),
      callAt: async (chainId, to, data) => {
        h.chain.allowances.set(ALLOWANCE, allowance());
        return h.chain.call(chainId, to, data);
      },
    };
  }
  const signed = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4");

  it.each([
    ["no read answers", (read: number) => (read <= 5 ? "unread" : 0n), "refused", "We couldn't check your MANA authorization, so nothing was bought. Try again in a moment."],
    ["it reads enough, then short", (read: number) => (read === 1 ? PRICE : 0n), "rejected", "MANA spending was not approved, so nothing was bought."],
    ["it reads enough, then no read answers", (read: number) => (read === 1 ? PRICE : read <= 9 ? "unread" : 0n), "refused", "We couldn't check your MANA authorization, so nothing was bought. Try again in a moment."],
  ] as const)("signs nothing without that step when %s: nothing is bought, and the next try asks", async (_when, answer, kind, message) => {
    const h = await group(answer);
    expect(await h.run()).toMatchObject({ status: "failed", failure: { kind, message } });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.wallet.requests).toEqual([]);
    expect(h.relay.posts).toEqual([]);
    h.store.startCheckout([h.group]);
    await h.run();
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
  });

  it("asks when the first read fails and the next one is short", async () => {
    let approved = false;
    const h = await group((read) => (read === 1 ? "unread" : approved ? PRICE : 0n));
    h.requestApproval.mockImplementation(async () => (approved = true));
    expect(await h.run()).toMatchObject({ status: "confirmed" });
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
  });

  it("buys when the first read fails and the next one covers it, with nothing asked", async () => {
    const h = await group((read) => (read === 1 ? "unread" : PRICE));
    expect(await h.run()).toMatchObject({ status: "confirmed" });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(signed(h)).toHaveLength(1);
    expect(h.relay.posts).toHaveLength(1);
  });

  it("a web3 wallet, asked by itself, still approves it right before the sale when no read answers before", async () => {
    const h = await group((read) => (read <= 5 ? "unread" : 0n), web3());
    expect(await h.run()).toMatchObject({ status: "confirmed" });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.relay.posts.map(relayedApproval).map((a) => a?.amount ?? null)).toEqual([maxUint256, null]);
  });

  it.each([
    ["approved right then", 0n, "Your MANA is authorized, but this item is no longer available, so nothing was bought.", 1],
    ["covered already", PRICE, "This item is no longer available, so nothing was bought.", 0],
  ] as const)("a web3 wallet's listing that ends before the sale says what was authorized: %s", async (_what, allowance, message, approvals) => {
    const h = await group((read) => (read <= 5 ? "unread" : allowance), web3());
    const end = () => h.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
    if (approvals === 0) end();
    else {
      const relay = h.deps.ctx.fetchImpl!;
      h.deps.ctx.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
        const answer = await relay(...args);
        end();
        return answer;
      }) as typeof fetch;
    }
    expect(await h.run()).toMatchObject({ status: "failed", failure: { kind: "refused", message } });
    expect(h.relay.posts.map(relayedApproval).map((a) => a?.amount ?? null)).toEqual(approvals ? [maxUint256] : []);
    expect(signed(h)).toHaveLength(approvals);
  });

  it.each([
    ["an email account, the step waits for it", web2(), true],
    ["an email account, the step doesn't", web2(), false],
    ["a web3 wallet, the step waits for it", web3(), true],
    ["a web3 wallet, the step doesn't", web3(), false],
  ] as const)("goes on when the approval appears on the third read after it, and approves nothing again (%s)", async (_who, session, stepWaits) => {
    // The first read is the plan's.
    const h = await group((read) => (read < 4 ? 0n : PRICE), session);
    let seenByStep: number | null = null;
    h.requestApproval.mockImplementation(async ({ inEffect }) => {
      if (stepWaits) {
        await inEffect!();
        seenByStep = h.reads();
      }
      return true;
    });
    expect(await h.run()).toMatchObject({ status: "confirmed" });
    expect(seenByStep).toBe(stepWaits ? 4 : null);
    expect(h.waits.slice(0, 2)).toEqual([500, 1_000]);
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
    expect(signed(h)).toHaveLength(1);
  });

  it.each([
    ["an email account", web2()],
    ["a web3 wallet", web3()],
  ] as const)("waits again right before the sale when another node, behind the approval, answers then (%s)", async (_who, session) => {
    // The plan's read, the step's, two of a node behind, and one of a node that has it.
    const h = await group((read) => (read === 2 || read >= 5 ? PRICE : 0n), session);
    expect(await h.run()).toMatchObject({ status: "confirmed" });
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
  });

  it.each([
    ["it still reads short", (): bigint | "unread" => 0n, "Your MANA authorization hasn't taken effect yet, so nothing was bought. Try again in a moment."],
    ["it read short once and no read answers since", (read: number): bigint | "unread" => (read <= 2 ? 0n : "unread"), "Your MANA authorization hasn't taken effect yet, so nothing was bought. Try again in a moment."],
    ["no read answers", (read: number): bigint | "unread" => (read === 1 ? 0n : "unread"), "We couldn't check your MANA authorization, so nothing was bought. Try again in a moment."],
  ].flatMap(([when, answer, message]) => [web2(), web3()].map((session) => [when, session.kind, answer, message, session] as const)) as [string, string, (read: number) => bigint | "unread", string, Session][])("buys nothing and approves nothing when %s 15 seconds after the step (%s)", async (_when, _who, answer, message, session) => {
    const h = await group(answer, session);
    h.requestApproval.mockImplementation(async ({ inEffect }) => {
      await inEffect!();
      return true;
    });
    expect(await h.run()).toMatchObject({ status: "failed", failure: { kind: "refused", message } });
    expect(h.waits.reduce((sum, ms) => sum + ms, 0)).toBe(15_000);
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect([h.wallet.requests, h.relay.posts]).toEqual([[], []]);
  });

  it.each([
    ["goes on with the next read when one hangs", (read: number): bigint | "hangs" => (read === 1 ? 0n : read === 2 ? "hangs" : PRICE), 5_000, { status: "confirmed" }],
    ["stops when every read hangs", (read: number): bigint | "hangs" => (read === 1 ? 0n : "hangs"), 20_000, { status: "failed", failure: { kind: "refused", message: "We couldn't check your MANA authorization, so nothing was bought. Try again in a moment." } }],
  ] as const)("%s after the step", async (_what, answer, withinMs, result) => {
    const h = await group(answer);
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    h.deps.ctx.wait = { sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
    let ended: unknown = null;
    void h.run().then((r) => (ended = r));
    await vi.advanceTimersByTimeAsync(withinMs);
    expect(ended).toMatchObject(result);
  });

  it("buys nothing and approves nothing when it was turned off once the step saw it", async () => {
    const h = await group((read) => (read === 2 ? PRICE : 0n));
    expect(await h.run()).toMatchObject({ status: "failed", failure: { kind: "refused", message: "Your MANA authorization hasn't taken effect yet, so nothing was bought. Try again in a moment." } });
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect([h.wallet.requests, h.relay.posts]).toEqual([[], []]);
  });

  describe.each([
    ["an email account", web2()],
    ["a web3 wallet", web3()],
  ] as const)("once this page saw it mined (%s)", (_who, session) => {
    // The block of every receipt of the fake chain.
    beforeEach(() => noteMined(CHAIN.POLYGON, 1n));

    it("buys at once when a read at latest is still from before it but its block says it is there", async () => {
      let approved = false;
      const h = await group(() => 0n, session);
      sinceBlocks(h, () => 1n, () => (approved ? PRICE : 0n));
      h.requestApproval.mockImplementation(async ({ inEffect }) => {
        approved = true;
        await inEffect!();
        return true;
      });
      expect(await h.run()).toMatchObject({ status: "confirmed" });
      expect([h.reads(), h.waits]).toEqual([0, []]);
      expect(h.requestApproval).toHaveBeenCalledTimes(1);
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
      expect(signed(h)).toHaveLength(1);
    });

    it("asks for no other approval on the next try, when the first node to answer is behind it", async () => {
      const h = await group(() => 0n, session);
      sinceBlocks(h, (read) => (read === 1 ? 0n : 1n), () => PRICE);
      expect(await h.run()).toMatchObject({ status: "confirmed" });
      expect(h.requestApproval).not.toHaveBeenCalled();
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
      expect(signed(h)).toHaveLength(1);
    });

    it("asks for it at once when its block says it isn't there", async () => {
      const h = await group(() => 0n, session);
      sinceBlocks(h, () => 2n, () => 0n);
      let waited: number[] = [];
      h.requestApproval.mockImplementation(async () => ((waited = [...h.waits]), false));
      expect(await h.run()).toMatchObject({ status: "failed", failure: { kind: "rejected", message: "MANA spending was not approved, so nothing was bought." } });
      expect([h.requestApproval.mock.calls.length, h.reads(), waited]).toEqual([1, 0, []]);
      expect(h.relay.posts).toEqual([]);
    });

    it("asks for it at once with a reader that can't read as of a block", async () => {
      const h = await group(() => 0n, session);
      let waited: number[] = [];
      h.requestApproval.mockImplementation(async () => ((waited = [...h.waits]), false));
      await h.run();
      expect([h.requestApproval.mock.calls.length, h.reads(), waited]).toEqual([1, 1, []]);
    });

    it("still reads it at latest while no node answers as of that block, and takes what covers the sale", async () => {
      // The plan's five reads, one more of a node behind, and one of a node that has it.
      const h = await group((read) => (read < 7 ? 0n : PRICE), session);
      sinceBlocks(h, () => 0n, () => 0n);
      expect(await h.run()).toMatchObject({ status: "confirmed" });
      expect(h.requestApproval).toHaveBeenCalledTimes(1);
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
    });

    /** A chain where the read at latest says `latest` and the one as of a block `since`, each request taking `ms` (null: it never answers). `late`: how much later than asked the page's waits of a second end. */
    async function slowly({ latest, since, ms }: { latest: bigint; since: bigint; ms: { block: number | null; latest: number; late?: number } }) {
      const h = await group(() => latest, session);
      const after = <T>(wait: number | null, answer: () => T | Promise<T>) => new Promise<T>((resolve) => (wait === null ? undefined : setTimeout(() => resolve(answer()), wait)));
      sinceBlocks(h, () => 1n, () => since);
      const { call, callAt } = h.deps.ctx.reader;
      const isAllowance = (data: string) => data.startsWith("0xdd62ed3e");
      h.deps.ctx.reader = {
        ...h.deps.ctx.reader,
        blockNumber: () => after(ms.block, () => 1n),
        callAt: (...args) => after(ms.block, () => callAt!(...args)),
        call: (...args) => (isAllowance(args[2]) ? after(ms.latest, () => call(...args)) : call(...args)),
      };
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const start = globalThis.setTimeout;
      vi.stubGlobal("setTimeout", (run: () => void, wait?: number) => start(run, wait === 1_000 ? wait + (ms.late ?? 0) : wait));
      onTestFinished(() => void vi.unstubAllGlobals());
      h.deps.ctx.wait = { sleep: (wait) => new Promise<void>((resolve) => setTimeout(resolve, wait)) };
      let ended: unknown = null;
      void h.run().then((r) => (ended = r));
      return { ...h, ended: () => ended };
    }

    it.each([
      ["never answers", null, 0],
      ["takes 2.5 seconds, as each request does", 2_500, 2_500],
    ])("reads it at latest in the same try when the node's newest block %s", async (_when, block, latest) => {
      const h = await slowly({ latest: PRICE, since: PRICE, ms: { block, latest } });
      // The plan's read and the sale's own, each within one try of 4 seconds.
      await vi.advanceTimersByTimeAsync(8_000);
      expect(h.ended()).toMatchObject({ status: "confirmed" });
      expect(h.requestApproval).not.toHaveBeenCalled();
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
    });

    it("waits for what its block says when the read at latest answers first, from a node behind the approval", async () => {
      const h = await slowly({ latest: 0n, since: PRICE, ms: { block: 1_200, latest: 1_200 } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.ended()).toMatchObject({ status: "confirmed" });
      expect(h.requestApproval).not.toHaveBeenCalled();
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
    });

    it("asks for it when it isn't there at latest and the node's newest block never answers", async () => {
      const h = await slowly({ latest: 0n, since: 0n, ms: { block: null, latest: 0 } });
      h.requestApproval.mockImplementation(async () => false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.requestApproval).toHaveBeenCalledTimes(1);
      expect(h.ended()).toMatchObject({ status: "failed", failure: { kind: "rejected", message: "MANA spending was not approved, so nothing was bought." } });
      expect(h.relay.posts).toEqual([]);
    });

    it("still asks for it when a busy page starts the read at latest late", async () => {
      const h = await slowly({ latest: 0n, since: 0n, ms: { block: null, latest: 0, late: 500 } });
      h.requestApproval.mockImplementation(async () => false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.requestApproval).toHaveBeenCalledTimes(1);
      expect(h.ended()).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
    });

    it("still takes what its block says when that answers before the read at latest beside it", async () => {
      const h = await slowly({ latest: 0n, since: PRICE, ms: { block: 700, latest: 1_000 } });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(h.ended()).toMatchObject({ status: "confirmed" });
      expect(h.requestApproval).not.toHaveBeenCalled();
      expect(h.relay.posts.map(relayedApproval)).toEqual([null]);
    });
  });

  it("reads it no more once the purchase isn't its caller's", async () => {
    const review = freshReview();
    let reads = 0;
    // Closed while the sale waits for the node, after the plan's read and its own first one.
    const h = await group((read) => {
      if ((reads = read) === 2) review.revoke();
      return 0n;
    });
    h.deps.ctx.review = review;
    expect(await h.run()).toMatchObject({ status: "failed" });
    expect([reads, h.relay.posts]).toEqual([2, []]);
  });
});

describe("a group on a chain the relay doesn't run: a Polygon line on an Amoy deployment", () => {
  // Its approval and its sale run under the browser's Web Locks, which jsdom has none of.
  const amoyDeployment = () => {
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: CHAIN.AMOY };
    Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true });
  };
  afterEach(() => {
    delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__;
    Reflect.deleteProperty(navigator, "locks");
    localStorage.clear();
  });

  it("an email account's MANA group is refused before any approval: nothing is signed, sent or posted", async () => {
    const h = await harness({ method: "mana", session: web2() });
    amoyDeployment();
    const requestApproval = vi.fn(async () => true);
    const result = await runGroup({ ...h.deps, requestApproval, approvalStepAlways: true }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("pays its own network fee") } });
    expect(statusOf(h).status).toBe("failed");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(h.wallet.requests).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("a web3 wallet's MANA group leaves from the wallet, never as a relayed meta-transaction", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
    h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(h.wallet.sent).toHaveLength(1);
    expect(h.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(false);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("its approval is asked for as the sale's own, at the most it can pull (a USD-pegged price's 2% more), before anything is sent", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
    const requestApproval = vi.fn(async ({ auth, requiredWei }: ApprovalRequest) => {
      expect(h.wallet.sent).toHaveLength(0);
      h.chain.allowances.set(`${auth.chainId}:${BOOK.buyer}:${auth.spenderAddress}`, requiredWei);
      return true;
    });
    expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    const quoted = [...h.resolved.values()][0]!.quote;
    expect(quoted.method).toBe("mana");
    const amount = quoted.method === "mana" ? quoted.amount : 0n;
    expect(requestApproval).toHaveBeenCalledOnce();
    // The resale is priced in US dollars: its MANA is fixed at settlement, so the most it can pull is 2% more.
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ direct: { usdPegged: true }, requiredWei: manaAllowance(amount, true) }));
    expect(manaAllowance(amount, true)).toBe((amount * 102n) / 100n);
    expect(h.wallet.sent.map((tx) => decodeFunctionData({ abi: MARKETPLACE_ABI, data: tx.data }).functionName)).toEqual(["accept"]);
  });

  it("tells its step the short allowance the wallet first clears (so it asks twice), and none when it is zero", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 7n);
    const requestApproval = vi.fn(async () => false);
    await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ direct: { usdPegged: true, replaces: 7n } }));
    expect(h.wallet.requests.filter((r) => r.method === "eth_sendTransaction")).toHaveLength(0);
  });

  it("a purchase that ends while its approval is granted keeps the approval and sends no sale", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    const review = freshReview();
    const requestApproval = vi.fn(async ({ auth, requiredWei }: ApprovalRequest) => {
      h.chain.allowances.set(`${auth.chainId}:${BOOK.buyer}:${auth.spenderAddress}`, requiredWei);
      review.revoke();
      return true;
    });
    const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, review }, requestApproval }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed" });
    expect(h.wallet.requests.filter((r) => r.method === "eth_sendTransaction")).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
    expect(h.chain.allowances.get(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`)).toBeGreaterThan(0n);
  });

  it("an allowance it can't read is refused before any approval: nothing asked for, signed or sent", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    const reader = { ...h.chain, call: () => Promise.reject(new Error("the RPC is down")) };
    const requestApproval = vi.fn(async () => true);
    const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "We couldn't read your MANA approval, so nothing was sent." } });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(h.wallet.requests).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("an approval that hasn't taken effect by the sale buys nothing, and asks for no second one", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    // The step says yes, and the allowance stays short.
    const requestApproval = vi.fn(async () => true);
    const result = await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "Your MANA authorization hasn't taken effect yet, so nothing was bought. Try again in a moment." } });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(h.wallet.requests.filter((r) => r.method === "eth_sendTransaction")).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("an allowance no read answers at the sale buys nothing, and says it couldn't be checked, not that it is short", async () => {
    const h = await harness({ method: "mana" });
    amoyDeployment();
    let down = false;
    const reader = {
      ...h.chain,
      call: (...a: Parameters<typeof h.chain.call>) => (down && a[2].startsWith("0xdd62ed3e") ? Promise.reject(new Error("the RPC is down")) : h.chain.call(...a)),
    };
    const requestApproval = vi.fn(async ({ auth, requiredWei }: ApprovalRequest) => {
      h.chain.allowances.set(`${auth.chainId}:${BOOK.buyer}:${auth.spenderAddress}`, requiredWei);
      down = true;
      return true;
    });
    const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "We couldn't check your MANA authorization, so nothing was bought. Try again in a moment." } });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(h.wallet.requests.filter((r) => r.method === "eth_sendTransaction")).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });

  describe("a sale of no MANA off the relay's chain", () => {
    /**
     * A store mint on Polygon, off the relay's chain on an Amoy deployment, resolved at a price of zero. The cart takes a
     * listing of no MANA for unavailable, so the line is set to zero once resolved: what planning and the sale then agree on.
     */
    async function free() {
      const h = await harness({ method: "mana", lineMethod: "mana", offer: storeMint(web3()), tradeId: null });
      amoyDeployment();
      for (const [id, r] of h.resolved) h.resolved.set(id, { ...r, priceWei: "0", quote: { ...r.quote, amount: 0n } } as typeof r);
      return h;
    }
    const storeKey = () =>
      directGrantKey({ chainId: CHAIN.POLYGON, contractAddress: requireContracts(CHAIN.POLYGON).mana.address, spenderAddress: requireContracts(CHAIN.POLYGON).collectionStore!.address.toLowerCase() }, BOOK.buyer);
    const sales = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_sendTransaction");

    it("asks for no approval and, with no allowance at all, reaches the wallet once", async () => {
      const h = await free();
      expect(h.group.key).toMatchObject({ method: "mana", chainId: CHAIN.POLYGON, call: { kind: "storeBuy" } });
      h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(sales(h)).toHaveLength(1);
    });

    it("beside a clearing this browser holds, offers no approval of nothing to reconcile it: refused, nothing asked or sent", async () => {
      const h = await free();
      localStorage.setItem(storeKey(), JSON.stringify({ at: Date.now(), attempt: "earlier", leg: "reset", hash: `0x${"9".repeat(64)}` }));
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "failed", failure: { kind: "refused" } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(h.wallet.requests).toHaveLength(0);
    });

    it("still asks for its approval when the price is above zero and the allowance short", async () => {
      const h = await harness({ method: "mana", lineMethod: "mana", offer: storeMint(web3()), tradeId: null });
      amoyDeployment();
      const requestApproval = vi.fn(async () => false);
      await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
      expect(requestApproval).toHaveBeenCalledOnce();
      expect(sales(h)).toHaveLength(0);
    });
  });

  describe("beside a clearing this browser holds, which Ethereum's MANA would mine before the sale", () => {
    const KEY = () => directGrantKey({ chainId: CHAIN.POLYGON, contractAddress: requireContracts(CHAIN.POLYGON).mana.address, spenderAddress: BOOK.marketplace.contract }, BOOK.buyer);
    const hold = (leg: "reset" | "cap") => localStorage.setItem(KEY(), JSON.stringify({ at: Date.now(), attempt: "earlier", leg, hash: `0x${"9".repeat(64)}` }));
    const ALLOWANCE = `137:${BOOK.buyer}:${BOOK.marketplace.contract}`;
    const sales = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_sendTransaction");
    /** The chain's reader, counting its allowance reads and running `onRead` before each (given its count, from 1). */
    function counted(h: Harness, onRead: (n: number) => void = () => {}) {
      let n = 0;
      const reader = {
        ...h.chain,
        call: (...a: Parameters<typeof h.chain.call>) => {
          if (a[2].startsWith("0xdd62ed3e")) onRead(++n);
          return h.chain.call(...a);
        },
      };
      return { reader, reads: () => n };
    }

    it("sends a purchase the allowance covers to its step first, naming no allowance to clear nor a count of prompts", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      hold("reset");
      const requestApproval = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(async () => false);
      const result = await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
      expect(requestApproval).toHaveBeenCalledOnce();
      expect(requestApproval.mock.calls[0]![0].direct).toEqual({ usdPegged: true, heldClearing: "covered" });
      expect(result).toMatchObject({ status: "failed" });
      expect(sales(h)).toHaveLength(0);
    });

    it("tells its step a short allowance beside a held clearing as that, not as one the wallet clears", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 7n);
      hold("reset");
      const requestApproval = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(async () => false);
      await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved);
      expect(requestApproval.mock.calls[0]![0].direct).toEqual({ usdPegged: true, heldClearing: "short" });
      expect(sales(h)).toHaveLength(0);
    });

    it("buys a purchase the allowance covers beside a held cap, which can only set the cap, and leaves its record", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
      hold("cap");
      const kept = localStorage.getItem(KEY());
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...h.deps, requestApproval }, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(h.wallet.sent.map((tx) => decodeFunctionData({ abi: MARKETPLACE_ABI, data: tx.data }).functionName)).toEqual(["accept"]);
      // Kept as it was, with the sale's receipt block as its floor.
      expect(JSON.parse(localStorage.getItem(KEY())!)).toEqual({ ...JSON.parse(kept!), floor: "1" });
    });

    it("plans by an allowance no older than the block an approval this browser saw confirmed: behind it, nothing is asked for or sent", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      // The fake chain's nodes are all at block 1.
      localStorage.setItem(KEY(), JSON.stringify({ floor: "5" }));
      const { reader, reads } = counted(h);
      const requestApproval = vi.fn(async () => true);
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "We couldn't read your MANA approval, so nothing was sent." } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(reads()).toBe(0);
      expect(sales(h)).toHaveLength(0);
    });

    it("refuses before any step when the record can't be read, which may hold a clearing: nothing read or sent", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      localStorage.setItem(KEY(), "{held");
      const { reader, reads } = counted(h);
      const requestApproval = vi.fn(async () => true);
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
      expect(result).toMatchObject({
        status: "failed",
        failure: { kind: "refused", message: "This browser's record of an earlier MANA approval couldn't be read, so the purchase wasn't submitted." },
      });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(reads()).toBe(0);
      expect(h.wallet.requests).toHaveLength(0);
    });

    it("refuses before any step when storage holding a clearing can no longer be read, and says so: nothing read, sent or written", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      hold("reset");
      const kept = localStorage.getItem(KEY());
      const { reader, reads } = counted(h);
      const requestApproval = vi.fn(async () => true);
      const getItem = Storage.prototype.getItem;
      const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
        if (key === KEY()) throw new DOMException("The operation is insecure.", "SecurityError");
        return getItem.call(this, key);
      });
      let result;
      try {
        result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
      } finally {
        read.mockRestore();
      }
      expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: "This browser couldn't read this site's storage, where it keeps track of your earlier MANA approvals, so the purchase wasn't submitted. Check that your browser lets this site store data, then try again." } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(reads()).toBe(0);
      expect(h.wallet.requests).toHaveLength(0);
      expect(localStorage.getItem(KEY())).toBe(kept);
    });

    it("stops the sale at its wallet hand-off when a clearing is recorded after it was planned: nothing sent or marked submitted", async () => {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      // Another window hands its wallet a clearing while this sale reads its allowance.
      const { reader, reads } = counted(h, (n) => n === 2 && hold("reset"));
      const dispatch = vi.spyOn(h.store, "dispatch");
      const requestApproval = vi.fn(async () => true);
      const result = await runGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader }, requestApproval }, h.group, h.resolved);
      expect(result).toMatchObject({
        status: "failed",
        failure: {
          kind: "refused",
          message:
            "Your earlier request to clear your MANA approval may still go through, and this purchase would fail after it, so it wasn't submitted. Try again: the approval step checks how that request ended first.",
        },
      });
      expect(reads()).toBe(2);
      expect(requestApproval).not.toHaveBeenCalled();
      expect(sales(h)).toHaveLength(0);
      expect(dispatch.mock.calls.map(([, event]) => event.type)).not.toContain("submit");
    });
  });

  describe("a sale seen confirmed only once its own wait ended", () => {
    const AUTH = (): ShopAuthorization => ({ kind: AuthorizationKind.Allowance, chainId: CHAIN.POLYGON, contractAddress: requireContracts(CHAIN.POLYGON).mana.address, spenderAddress: BOOK.marketplace.contract });
    const KEY = () => directGrantKey(AUTH(), BOOK.buyer);
    const LOCK = () => exactGrantLock(AUTH(), BOOK.buyer);
    const ALLOWANCE = `137:${BOOK.buyer}:${BOOK.marketplace.contract}`;
    const sales = (h: Harness) => h.wallet.requests.filter((r) => r.method === "eth_sendTransaction");
    const directRecords = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter((k) => k.startsWith("dcl-shop-direct-grant"));
    /** The chain as nodes at block `head` answer it, every receipt in block `mined`, counting allowance reads. */
    function node(h: Harness, head: bigint, mined: bigint) {
      let reads = 0;
      const reader: ChainReader = {
        ...h.chain,
        blockNumber: async () => head,
        receipt: async (chainId, hash) => {
          const receipt = await h.chain.receipt(chainId, hash);
          return receipt && { ...receipt, blockNumber: mined };
        },
        call: (...a: Parameters<typeof h.chain.call>) => {
          if (a[2].startsWith("0xdd62ed3e")) reads++;
          return h.chain.call(...a);
        },
      };
      return { reader, reads: () => reads };
    }
    /**
     * A sale the wallet sent, with no receipt within its own wait (pending), whose receipt is then found in block 20 (after
     * `meanwhile`).
     */
    async function late(h: Harness, deps: Partial<RailContext> = {}, meanwhile: () => Promise<void> = async () => {}) {
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
      const progress = statusOf(h);
      expect(progress.txHash).toMatch(/^0x/);
      await meanwhile();
      h.chain.receipts.set(progress.txHash!.toLowerCase(), "success");
      const dispatch = vi.spyOn(h.store, "dispatch");
      const result = await watchGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 20n, 20n).reader, ...deps } }, progress);
      const confirmed = dispatch.mock.calls.filter(([, event]) => event.type === "confirmed").length;
      dispatch.mockRestore();
      return { result, confirmed, txHash: progress.txHash };
    }
    async function manaSale() {
      const h = await harness({ method: "mana" });
      amoyDeployment();
      h.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      return h;
    }

    it("raises the floor to its receipt's block: the next purchase reads no node behind it, which would answer what it spent", async () => {
      const h = await manaSale();
      const { result, confirmed, txHash } = await late(h);
      expect(result).toEqual({ status: "confirmed", txHash });
      expect(confirmed).toBe(1);
      expect(localStorage.getItem(KEY())).toBe(JSON.stringify({ floor: "20" }));
      // The next purchase of the same scope, on nodes a block behind it: nothing is read, asked for or sent.
      const next = await harness({ method: "mana" });
      next.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      const behind = node(next, 19n, 19n);
      const requestApproval = vi.fn(async () => true);
      expect(await runGroup({ ...next.deps, ctx: { ...next.deps.ctx, reader: behind.reader }, requestApproval }, next.group, next.resolved)).toMatchObject({
        status: "failed",
        failure: { kind: "refused", message: "We couldn't read your MANA approval, so nothing was sent." },
      });
      expect(behind.reads()).toBe(0);
      expect(requestApproval).not.toHaveBeenCalled();
      expect(sales(next)).toHaveLength(0);
      // Caught up: read as of that block, and bought.
      next.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
      const caught = node(next, 20n, 20n);
      expect(await runGroup({ ...next.deps, ctx: { ...next.deps.ctx, reader: caught.reader }, requestApproval }, next.group, next.resolved)).toMatchObject({ status: "confirmed" });
      // Its planning's read and the sale's own.
      expect(caught.reads()).toBe(2);
      expect(sales(next)).toHaveLength(1);
    });

    it("waits behind another window holding its approval's lock, writes nothing beside it, and keeps what that window wrote", async () => {
      const h = await manaSale();
      const locks = navigator.locks as ReturnType<typeof createFakeLocks>;
      const other: { release: (() => void) | null } = { release: null };
      // Another window takes it once the sale's own wait ended.
      const { result, confirmed, txHash } = await late(h, {}, async () => {
        other.release = await webLock(locks, LOCK());
        expect(other.release).not.toBeNull();
      });
      // Confirmed at once, not behind that window: the floor waits instead.
      expect(result).toEqual({ status: "confirmed", txHash });
      expect(confirmed).toBe(1);
      expect(localStorage.getItem(KEY())).toBeNull();
      expect(locks.waiting(LOCK())).toBe(1);
      // Before letting it go, that window records an approval it hands its wallet, with a floor of its own.
      const newer = { at: 1, attempt: "other", leg: "cap", hash: `0x${"9".repeat(64)}`, floor: "3" };
      localStorage.setItem(KEY(), JSON.stringify(newer));
      other.release!();
      await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(KEY())!)).toEqual({ ...newer, floor: "20" }));
      expect(locks.waiting(LOCK())).toBe(0);
      expect(locks.held.has(LOCK())).toBe(false);
    });

    it("never lowers a newer floor", async () => {
      const h = await manaSale();
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
      const progress = statusOf(h);
      h.chain.receipts.set(progress.txHash!.toLowerCase(), "success");
      localStorage.setItem(KEY(), JSON.stringify({ floor: "30" }));
      expect(await watchGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 30n, 20n).reader } }, progress)).toMatchObject({ status: "confirmed" });
      expect(localStorage.getItem(KEY())).toBe(JSON.stringify({ floor: "30" }));
    });

    it("writes nothing without Web Locks, never unlocked: the sale is confirmed all the same, once", async () => {
      const h = await manaSale();
      const { result, confirmed } = await late(h, { locks: null });
      expect(result).toMatchObject({ status: "confirmed" });
      expect(confirmed).toBe(1);
      expect(directRecords()).toEqual([]);
    });

    it("leaves a record it can't read as it is: the sale is confirmed all the same, once", async () => {
      const h = await manaSale();
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
      const progress = statusOf(h);
      h.chain.receipts.set(progress.txHash!.toLowerCase(), "success");
      localStorage.setItem(KEY(), "{held");
      const dispatch = vi.spyOn(h.store, "dispatch");
      expect(await watchGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 20n, 20n).reader } }, progress)).toMatchObject({ status: "confirmed" });
      expect(dispatch.mock.calls.filter(([, event]) => event.type === "confirmed")).toHaveLength(1);
      expect(localStorage.getItem(KEY())).toBe("{held");
    });

    it("confirms it once, with no rejection left unhandled, when the request queued behind another window fails", async () => {
      const h = await manaSale();
      const refusing = {
        request: (_name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) =>
          options.ifAvailable ? Promise.resolve(callback(null)) : Promise.reject(new DOMException("The request was aborted.", "AbortError")),
      } as unknown as LockManager;
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const { result, confirmed } = await late(h, { locks: refusing });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result).toMatchObject({ status: "confirmed" });
        expect(confirmed).toBe(1);
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
      expect(directRecords()).toEqual([]);
    });

    it("raises nothing for a sale still pending, nor one that reverted", async () => {
      const h = await manaSale();
      expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
      const progress = statusOf(h);
      const at20 = { ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 20n, 20n).reader } };
      expect(await watchGroup(at20, progress)).toMatchObject({ status: "pending" });
      h.chain.receipts.set(progress.txHash!.toLowerCase(), "reverted");
      expect(await watchGroup(at20, progress)).toMatchObject({ status: "failed" });
      expect(directRecords()).toEqual([]);
    });

    it("raises nothing for a MANA sale the relay runs, nor for a Credits purchase", async () => {
      // On a Polygon deployment the relay runs the Polygon sale.
      const relayed = await harness({ method: "mana", confirm: "none" });
      relayed.chain.allowances.set(ALLOWANCE, 10n ** 20n);
      Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true });
      expect(await runGroup(relayed.deps, relayed.group, relayed.resolved)).toMatchObject({ status: "pending" });
      const sent = statusOf(relayed);
      relayed.chain.receipts.set(sent.txHash!.toLowerCase(), "success");
      expect(await watchGroup({ ...relayed.deps, ctx: { ...relayed.deps.ctx, reader: node(relayed, 20n, 20n).reader } }, sent)).toMatchObject({ status: "confirmed" });
      expect(directRecords()).toEqual([]);
      // A Credits purchase off the relay's chain, sent from the wallet.
      const credits = await harness();
      amoyDeployment();
      expect(await runGroup(credits.deps, credits.group, credits.resolved)).toMatchObject({ status: "pending" });
      const used = statusOf(credits);
      credits.chain.receipts.set(used.txHash!.toLowerCase(), "success");
      expect(await watchGroup({ ...credits.deps, ctx: { ...credits.deps.ctx, reader: node(credits, 20n, 20n).reader } }, used)).toMatchObject({ status: "confirmed" });
      expect(directRecords()).toEqual([]);
    });

    it("raises the floor of a store mint's own approval, the store's, and leaves the marketplace's alone", async () => {
      // The line set to MANA: a store sale.
      const h = await harness({ method: "mana", lineMethod: "mana", offer: storeMint(web3()), tradeId: null });
      amoyDeployment();
      const store = requireContracts(CHAIN.POLYGON).collectionStore!.address.toLowerCase();
      expect(h.group.key).toMatchObject({ method: "mana", chainId: CHAIN.POLYGON, call: { kind: "storeBuy" } });
      expect(h.group.key.contract.toLowerCase()).toBe(store);
      h.chain.allowances.set(`137:${BOOK.buyer}:${store}`, 10n ** 20n);
      const { result, confirmed, txHash } = await late(h);
      expect(result).toEqual({ status: "confirmed", txHash });
      expect(confirmed).toBe(1);
      const storeAuth: ShopAuthorization = { ...AUTH(), spenderAddress: store };
      expect(localStorage.getItem(directGrantKey(storeAuth, BOOK.buyer))).toBe(JSON.stringify({ floor: "20" }));
      expect(localStorage.getItem(KEY())).toBeNull();
    });

    describe("a group restored from storage that names no approval here", () => {
      /** A pending MANA sale off the relay's chain, its group's key as `key` makes it, once its receipt `ends` (or never). */
      async function restored(key: (k: GroupProgress["key"]) => unknown, ends: "success" | "reverted" | null) {
        const h = await manaSale();
        expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "pending" });
        const sent = statusOf(h);
        if (ends) h.chain.receipts.set(sent.txHash!.toLowerCase(), ends);
        const progress = { ...sent, key: key(sent.key) } as GroupProgress;
        const asked = h.wallet.requests.length;
        const dispatch = vi.spyOn(h.store, "dispatch");
        const result = await watchGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 20n, 20n).reader } }, progress);
        const terminal = dispatch.mock.calls.filter(([, event]) => event.type === "confirmed" || event.type === "failed").map(([, event]) => event.type);
        dispatch.mockRestore();
        expect(h.wallet.requests).toHaveLength(asked);
        expect(directRecords()).toEqual([]);
        return { h, sent, result, terminal };
      }
      const unknownChain = (k: GroupProgress["key"]) => ({ ...k, chainId: 999 });
      const notAString = (k: GroupProgress["key"]) => ({ ...k, contract: 42 });
      const noContract = (k: GroupProgress["key"]) => ({ ...k, contract: undefined });

      it.each([
        ["a chain the book doesn't have", unknownChain],
        ["a spender that isn't a string", notAString],
        ["no spender", noContract],
      ])("follows %s to its receipt all the same, its floor alone skipped: confirmed, reverted or pending", async (_name, key) => {
        const ok = await restored(key, "success");
        expect(ok.result).toEqual({ status: "confirmed", txHash: ok.sent.txHash });
        expect(ok.terminal).toEqual(["confirmed"]);
        const bad = await restored(key, "reverted");
        expect(bad.result).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
        expect(bad.terminal).toEqual(["failed"]);
        const open = await restored(key, null);
        expect(open.result).toEqual({ status: "pending", txHash: open.sent.txHash });
        expect(open.terminal).toEqual([]);
      });

      it.each([
        ["no key", () => undefined],
        ["a chain that isn't a number", (k: GroupProgress["key"]) => ({ ...k, chainId: "137" })],
      ])("leaves %s pending, no chain guessed, and a valid group after it is still followed", async (_name, key) => {
        const { h, sent, result, terminal } = await restored(key, "success");
        expect(result).toEqual({ status: "pending", txHash: sent.txHash });
        expect(terminal).toEqual([]);
        expect(await watchGroup({ ...h.deps, ctx: { ...h.deps.ctx, reader: node(h, 20n, 20n).reader } }, sent)).toEqual({ status: "confirmed", txHash: sent.txHash });
        expect(localStorage.getItem(KEY())).toBe(JSON.stringify({ floor: "20" }));
      });
    });
  });

  it("a web3 wallet's Credits group sends its useCredits from the wallet, never relayed", async () => {
    const h = await harness();
    amoyDeployment();
    h.chain.receipts.set(`0x${"1".padStart(64, "0")}`, "success");
    expect(await runGroup(h.deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(authorizations(h.shop)).toBe(1);
    expect(h.wallet.sent).toHaveLength(1);
    expect(decodeFunctionData({ abi: CREDITS_MANAGER_ABI, data: h.wallet.sent[0]!.data }).functionName).toBe("useCredits");
    expect(h.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(false);
    expect(h.relay.posts).toHaveLength(0);
  });

  it("an email account's Credits group asks for no credit and sends nothing", async () => {
    const h = await harness({ session: web2() });
    amoyDeployment();
    const result = await runGroup(h.deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("pays its own network fee") } });
    expect(authorizations(h.shop)).toBe(0);
    expect(h.wallet.requests).toHaveLength(0);
    expect(h.relay.posts).toHaveLength(0);
  });
});

describe("an email account's purchase, signed only against what the buyer confirmed", () => {
  // The rails' own encoders under the in-app wallet's bound entry: each call they sign is one the confirmed units hold,
  // and a call the units don't hold is refused before the signer is asked.
  function boundTo(h: Harness, split?: ReviewedSplit, line = h.line) {
    const signBound = vi.fn(async () => `0x${"11".repeat(64)}1b`);
    registerBoundSigner(h.wallet, signBound);
    const confirmed = confirmIntent(purchaseIntent(BOOK.buyer, h.group.key.chainId, [{ key: h.group.key, priced: [{ line, offer: h.offer }] }], split));
    const deps: CheckoutDeps = { ...h.deps, ctx: { ...h.deps.ctx, provider: intentProvider(h.wallet, confirmed, () => true) } };
    return { deps, signBound };
  }
  const relayedUseCredits = (body: unknown) => {
    const data = (body as { transactionData: { params: [string, Hex] } }).transactionData.params[1];
    const meta = decodeFunctionData({ abi: OFFCHAIN_META_TX_ABI, data });
    return decodeFunctionData({ abi: CREDITS_MANAGER_ABI, data: meta.args[1] as Hex }).args[0] as { maxCreditedValue: bigint; maxUncreditedValue: bigint };
  };

  it("Credits alone: one useCredits, signed through the bound entry, that takes nothing from the wallet", async () => {
    const h = await harness({ session: web2() });
    const { deps, signBound } = boundTo(h);
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(signBound).toHaveBeenCalledTimes(1);
    expect(h.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(false);
    expect(h.relay.posts).toHaveLength(1);
    expect(relayedUseCredits(h.relay.posts[0]).maxUncreditedValue).toBe(0n);
  });

  it("MANA: the marketplace's accept, signed through the bound entry", async () => {
    const h = await harness({ method: "mana", session: web2() });
    h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
    const { deps, signBound } = boundTo(h);
    // A resale priced in USD, with no Credits quote: its MANA quote's own USD price holds it, as settlement holds it.
    expect(h.offer.quotes).toEqual([expect.objectContaining({ method: "mana", usdCents: 100 })]);
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(signBound).toHaveBeenCalledTimes(1);
    expect(h.relay.posts).toHaveLength(1);
  });

  it("MANA, from a node that quotes no USD price with it: refused before signing, though settlement takes the named listing", async () => {
    const resale = wearableResale(web2());
    const older = { ...resale, quotes: resale.quotes.map((q) => (q.method === "mana" ? { method: "mana", amount: q.amount } : q)) } as PurchaseOffer;
    const h = await harness({ method: "mana", session: web2(), offer: older });
    h.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 20n);
    // Settlement still takes the listing the line named (its fallback for such a node)...
    expect(h.resolved.size).toBe(1);
    const { deps, signBound } = boundTo(h);
    // ...but the signer can't tell which listing that was, so it signs none.
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "failed" });
    expect(signBound).not.toHaveBeenCalled();
    expect(h.relay.posts).toHaveLength(0);
  });

  it("Credits alone with a credit worth less than the call credits: refused before signing, as MANA nobody confirmed", async () => {
    // The node issues a credit worth exactly what it authorizes (available = amount = maxCreditedValue); were it ever
    // less, useCredits would take the rest from the wallet, which a Credits-only purchase never confirmed.
    const h = await harness({
      session: web2(),
      handlers: {
        authorizeCreditBatch: ({ body }) => {
          const answer = batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
          const short = (BigInt(answer.maxCreditedValue) - 1n).toString();
          return { ...answer, credit: { ...answer.credit, availableAmount: short } };
        },
      },
    });
    const { deps, signBound } = boundTo(h);
    // The refusal is the bound wallet's own, for the call it was asked to sign.
    const refusals: unknown[] = [];
    const bound = deps.ctx.provider;
    const provider = { request: (args: Parameters<typeof bound.request>[0]) => bound.request(args).catch((error: unknown) => Promise.reject(refusals.push(error) && error)) };
    expect(await runGroup({ ...deps, ctx: { ...deps.ctx, provider } }, h.group, h.resolved)).toMatchObject({ status: "failed" });
    expect(refusals.some((error) => error instanceof IntentRefusedError)).toBe(true);
    expect(signBound).not.toHaveBeenCalled();
    expect(h.relay.posts).toHaveLength(0);
  });

  it("a store mint with Credits: the store's buy inside one useCredits", async () => {
    // A store mint names no trade.
    const h = await harness({ session: web2(), offer: storeMint(web2()), tradeId: null });
    expect(h.group.key.call.kind).toBe("storeBuy");
    const { deps, signBound } = boundTo(h);
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(signBound).toHaveBeenCalledTimes(1);
    expect(relayedUseCredits(h.relay.posts[0]).maxUncreditedValue).toBe(0n);
  });

  it("Credits and MANA together: the wallet's part is the gap the buyer confirmed, and not one wei more", async () => {
    const PART = 40;
    const listing = creatorTrade({ received: [{ assetType: ASSET_TYPE.ERC20, contractAddress: BOOK.mana, amount: (23n * 10n ** 17n).toString(), extra: "0x", beneficiary: BOOK.creator }] });
    let price = 0n;
    // Its offer quotes MANA at the listing's price, as the server quotes a listing priced in MANA.
    const order = creatorOrder(web2());
    const offer = { ...order, quotes: order.quotes.map((q) => (q.method === "mana" ? { method: "mana", amount: 23n * 10n ** 17n } : q)) } as PurchaseOffer;
    const split = async (confirmedGap: (gap: bigint) => bigint) => {
      const h = await harness({
        session: web2(),
        offer,
        resolvers: { trade: async () => listing },
        handlers: {
          authorizeCreditBatch: ({ body }) => {
            const value = ((price * BigInt(PART)) / 100n).toString();
            const answer = batchAuthorization((body as { items: { usdPriceCents: number }[] }).items);
            return { ...answer, credit: { ...answer.credit, amount: value, availableAmount: value }, maxCreditedValue: value };
          },
        },
      });
      price = splitPriceOf([...h.resolved.values()][0]!)!;
      const gap = price - (price * BigInt(PART)) / 100n;
      h.deps.split = { creditsCents: PART, confirmedWei: gap, session: { walletKind: "web2" } };
      // The intent's split as the screen confirmed it; the rail sends the gap it computes.
      return { h, gap, bound: boundTo(h, { lineId: h.line.id, manaWei: confirmedGap(gap) }) };
    };
    const exact = await split((gap) => gap);
    // The offer's MANA quote is the listing's price: the split unit holds the listing to it.
    expect(offerQuote(exact.h.offer, "mana")).toEqual({ method: "mana", amount: price });
    expect(await runGroup(exact.bound.deps, exact.h.group, exact.h.resolved)).toMatchObject({ status: "confirmed" });
    expect(relayedUseCredits(exact.h.relay.posts[0]).maxUncreditedValue).toBe(exact.gap);
    const short = await split((gap) => gap - 1n);
    expect(await runGroup(short.bound.deps, short.h.group, short.h.resolved)).toMatchObject({ status: "failed" });
    expect(short.bound.signBound).not.toHaveBeenCalled();
    expect(short.h.relay.posts).toHaveLength(0);
  });

  it("a discounted sale: its coupon contract, not the manager that verifies it, is the one the units hold", async () => {
    const now = Date.now();
    const live: ListingCoupon = {
      id: "sale-1",
      signer: BOOK.creator,
      couponManager: getCouponManagerForTrade(creatorTrade())!,
      couponAddress: CREATOR_COUPON_ADDRESS,
      checks: { uses: 10, expiration: now + 86_400_000, effective: now - 1_000, salt: "0x00", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      discountType: 1,
      discount: 100_000,
      root: `0x${"00".repeat(32)}`,
      collections: [],
      signature: `0x${"bb".repeat(65)}`,
      used: 0,
      proof: [],
    } as ListingCoupon;
    expect(live.couponAddress.toLowerCase()).not.toBe(live.couponManager.toLowerCase());
    const h = await harness({ session: web2(), offer: creatorOrder(web2(), "wearable", 100_000), resolvers: { coupon: async () => live } });
    expect([...h.resolved.values()][0]).toMatchObject({ coupon: { id: "sale-1", couponAddress: CREATOR_COUPON_ADDRESS } });
    const { deps, signBound } = boundTo(h);
    expect(await runGroup(deps, h.group, h.resolved)).toMatchObject({ status: "confirmed" });
    expect(signBound).toHaveBeenCalledTimes(1);
    expect(h.relay.posts).toHaveLength(1);
  });

  it("refuses the group's call under a confirmation of another item, signing and sending nothing", async () => {
    const h = await harness({ session: web2() });
    const other = { ...h.line, asset: { ...h.line.asset, token: { kind: "item", itemId: "8" } } } as CartLine;
    const { deps, signBound } = boundTo(h, undefined, other);
    const result = await runGroup(deps, h.group, h.resolved);
    expect(result).toMatchObject({ status: "failed" });
    expect(signBound).not.toHaveBeenCalled();
    expect(h.relay.posts).toHaveLength(0);
  });
});
