// Which chains and fingerprints a listing to take down may have (`matchListing`). The rest of the match is tested through the
// dialogs (routes/shop/seller-email-trading.test.tsx, seller-ethereum-removal.test.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { latestOffChainMarketplace, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI, orderMarketplaces } from "@shop/market/lib/contracts";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";

import { createManaListing, signedBySigner, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import type { RecoveryOrder, SellerOrder } from "../../market/purchase/ownListing";
import { createDollarListing, fakeChain, fakeWallet } from "../../market/testing";
import { matchListing, matchOrder } from "./emailResale";

vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("../../market/lib/trades", async (original) => {
  const trades = await original<typeof import("../../market/lib/trades")>();
  return { ...trades, signedBySigner: vi.fn(trades.signedBySigner) };
});

const FINGERPRINT = `0x${"ab".repeat(32)}` as const;
const WEARABLES = `0x${"c0".repeat(20)}`;

type ReceivedLeg = Trade["received"][number];

/** A listing at 5 MANA, or at 5 dollars, signed on `chainId`, and the row of the account's list that names it. */
async function listing(chainId: ChainId, contractAddress: string, fingerprint?: `0x${string}`, inDollars = false, paid: (price: ReceivedLeg) => ReceivedLeg = (price) => price) {
  const wallet = fakeWallet({ chainId });
  const expiresAt = Date.UTC(2099, 0, 15);
  const asked = { review: reviewAttempt(), provider: wallet, nft: { contractAddress, tokenId: "7", chainId }, expiresAtMs: expiresAt, fingerprint };
  const made = await (inDollars ? createDollarListing({ ...asked, usdCents: 500 }) : createManaListing({ ...asked, priceWei: 5n * 10n ** 18n }));
  const marketplaceAddress = latestOffChainMarketplace(chainId).address;
  const trade = { ...made, received: [paid(made.received[0]!)], id: "t-1", contract: marketplaceAddress } as Parameters<typeof matchListing>[0];
  const order = { id: "o-1", tradeId: "t-1", marketplaceAddress, contractAddress, tokenId: "7", chainId, owner: wallet.address, price: (5n * 10n ** 18n).toString(), expiresAt } as SellerOrder;
  return matchListing(trade, order, { contractAddress, tokenId: "7", chainId }, wallet.address);
}

describe("when matching an on-chain order of an email account", () => {
  const SELLER = `0x${"a1".repeat(20)}`;
  const ID = `0x${"C1".repeat(32)}`;
  const SECONDS = BigInt(Date.UTC(2099, 0, 15) / 1000);
  const TOKEN = { contractAddress: WEARABLES, tokenId: "7", chainId: CHAIN.POLYGON };
  const [BOOK, FIRST] = orderMarketplaces(CHAIN.POLYGON) as [string, string];
  const row = (over: Partial<SellerOrder> = {}) => ({ id: ID, tradeId: null, marketplaceAddress: BOOK, owner: SELLER, price: "5", expiresAt: Number(SECONDS) * 1000, ...TOKEN, ...over }) as SellerOrder;
  let restoreChain: () => void;
  let expiry: bigint;
  beforeEach(() => {
    expiry = SECONDS;
    const answer = () => [ID.toLowerCase(), SELLER, WEARABLES, 5n, expiry];
    restoreChain = fakeChain({ contracts: Object.fromEntries([...orderMarketplaces(CHAIN.POLYGON), ...orderMarketplaces(CHAIN.ETHEREUM)].map((book) => [book, { abi: LEGACY_MARKETPLACE_ABI, answer }])) });
  });
  afterEach(() => restoreChain());

  it("should take the one its book holds as its row shows it, on either book of Polygon", async () => {
    for (const marketplaceAddress of [BOOK, FIRST]) {
      expect(await matchOrder(row({ marketplaceAddress }), TOKEN, SELLER)).toMatchObject({ id: ID.toLowerCase(), trade: null, reviewed: { venue: marketplaceAddress, order: ID.toLowerCase(), priceWei: 5n, usdPegged: false, expiration: SECONDS } });
    }
  });

  it("should take the one Ethereum's marketplace holds, which its account takes down from its own address", async () => {
    const [ethereum] = orderMarketplaces(CHAIN.ETHEREUM);
    const over = { chainId: CHAIN.ETHEREUM, marketplaceAddress: ethereum! };
    expect(await matchOrder(row(over), { ...TOKEN, chainId: CHAIN.ETHEREUM }, SELLER)).toMatchObject({ id: ID.toLowerCase(), trade: null, reviewed: { venue: ethereum, priceWei: 5n, usdPegged: false } });
  });

  it("should read a date the book holds in milliseconds as its row does, and keep the one read from the book for a row its list lacks", async () => {
    expiry = SECONDS * 1000n;
    expect(await matchOrder(row(), TOKEN, SELLER)).toMatchObject({ reviewed: { expiration: expiry } });
    const found = { ...row(), expiresAt: null, rawExpiry: String(expiry) } as RecoveryOrder;
    expect(await matchOrder(found, TOKEN, SELLER)).toMatchObject({ reviewed: { expiration: expiry } });
    expect(await matchOrder({ ...found, rawExpiry: String(SECONDS) } as RecoveryOrder, TOKEN, SELLER)).toBeNull();
  });

  it.each<[string, Partial<SellerOrder>, { chainId?: number }?]>([
    ["of a signed listing", { tradeId: "t-1" }],
    ["on another contract", { marketplaceAddress: latestOffChainMarketplace(CHAIN.POLYGON).address }],
    ["on another network's marketplace", { chainId: CHAIN.ETHEREUM }, { chainId: CHAIN.ETHEREUM }],
    ["of another token", { tokenId: "8" }],
    ["of another account", { owner: WEARABLES }],
    ["with another id", { id: `0x${"c2".repeat(32)}` }],
    ["at another price", { price: "6" }],
    ["with no price to read", { price: "a lot" }],
    ["until another second", { expiresAt: (Number(SECONDS) + 1) * 1000 }],
    ["with no date", { expiresAt: null }],
  ])("should take no row %s", async (_, over, token) => {
    expect(await matchOrder(row(over), { ...TOKEN, ...token }, SELLER)).toBeNull();
  });
});

describe("when matching a listing an email account signed", () => {
  let restoreChain: () => void;
  beforeEach(() => {
    // The indexes a listing is signed with.
    const markets = [CHAIN.ETHEREUM, CHAIN.SEPOLIA, CHAIN.POLYGON].map((id) => [latestOffChainMarketplace(id).address, { abi: MARKETPLACE_ABI, answer: () => 0n }] as const);
    restoreChain = fakeChain({ contracts: Object.fromEntries(markets) });
  });
  afterEach(() => {
    restoreChain();
    vi.mocked(signedBySigner).mockReset();
  });

  it.each([
    ["on this build's Ethereum", CHAIN.ETHEREUM, landNetwork(1).land, undefined, true],
    ["on this build's Ethereum, an Estate with its fingerprint", CHAIN.ETHEREUM, landNetwork(1).estate, FINGERPRINT, true],
    ["not on the other Ethereum chain", CHAIN.SEPOLIA, landNetwork(CHAIN.SEPOLIA).land, undefined, false],
    ["on Polygon", CHAIN.POLYGON, WEARABLES, undefined, true],
    ["not on Polygon with a fingerprint", CHAIN.POLYGON, WEARABLES, FINGERPRINT, false],
  ] as const)("should take one %s", async (_, chainId, contract, fingerprint, taken) => {
    expect((await listing(chainId, contract, fingerprint)) !== null).toBe(taken);
  });

  it.each([
    ["Ethereum", CHAIN.ETHEREUM, landNetwork(1).land],
    ["Polygon", CHAIN.POLYGON, WEARABLES],
  ] as const)("should say whether the price of one on %s is in MANA or in dollars", async (_, chainId, contract) => {
    expect((await listing(chainId, contract))?.reviewed).toMatchObject({ priceWei: 5n * 10n ** 18n, usdPegged: false });
    expect((await listing(chainId, contract, undefined, true))?.reviewed).toMatchObject({ priceWei: 5n * 10n ** 18n, usdPegged: true });
  });

  it.each<[string, (price: ReceivedLeg) => ReceivedLeg]>([
    ["a token", ({ beneficiary }) => ({ assetType: TRADE_ASSET.ERC721, contractAddress: WEARABLES, tokenId: "8", extra: "0x", beneficiary })],
    ["an item", ({ beneficiary }) => ({ assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: WEARABLES, itemId: "3", extra: "0x", beneficiary })],
    ["another currency than the chain's MANA", (price) => ({ ...price, contractAddress: WEARABLES })],
  ])("should take none paid with %s, even when its signature would do", async (_, paid) => {
    // The same terms for MANA are taken, so what is refused is the payment.
    expect(await listing(CHAIN.POLYGON, WEARABLES)).not.toBeNull();
    vi.mocked(signedBySigner).mockResolvedValue(true);
    expect(await listing(CHAIN.POLYGON, WEARABLES, undefined, false, paid)).toBeNull();
  });
});
