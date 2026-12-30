// @vitest-environment jsdom
import "../../test-setup";
import { readFileSync } from "node:fs";
import { resetRelayedCallsForTests } from "@shop/checkout/chain/relayed-calls";
import { reviewAttempt } from "@shop/model/review";
import { join } from "node:path";

import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  hashTypedData,
  keccak256,
  recoverTypedDataAddress,
  toBytes,
  toFunctionSelector,
  type Abi,
  type Hex,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";

import { CHAIN, isPolygon, type ChainId } from "@shop/model/chain";
import { friendlyError } from "@shop/checkout/lib/errors";
import { inAppFailureText } from "../emailTrading";
import { createDollarListing, fakeChain, fakeWallet, noWait, type FakeWallet } from "../testing";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { setIntentMismatchReporter, type IntentMismatchReport } from "@shop/market/lib/intentReports";
import type { BidIntent, SigningIntent } from "@shop/market/lib/signingIntent";
import { collectionV2, COLLECTION_V2_ABI, COUPON_MANAGER_ABI, ERC20_ABI, ERC721_ABI, manaToken, latestOffChainMarketplace, MARKETPLACE_ABI, marketplaceForTrade } from "@shop/market/lib/contracts";
import { executeMetaTransactionData, MetaTransactionError, metaTransactionTypedData, normalizeV, sendMetaTransaction } from "./metaTx";
import { OutcomeUnknownError, ReadTimeoutError, sendCall, signTypedData, WalletAccountChangedError, type WaitOptions } from "./tx";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import {
  cancelTrade,
  createBidTrade,
  createManaListing,
  createPrimaryUsdPeggedListing,
  ApprovalNotShownError,
  ensureApproval,
  resetPendingPermissionsForTests,
  GaslessCancelFailedError,
  generateTradeValues,
  isResaleTrade,
  onChainTrade,
  OFFCHAIN_MARKETPLACE_TYPES,
  plainListing,
  primaryListingUses,
  tradePrice,
  tradeTypedData,
  TRADE_ASSET,
  usdCentsToUsdWei,
  type Trade,
} from "./trades";

const [BOOK_ITEM, SPENDER] = [`0x${"c1".repeat(20)}`, `0x${"5e".repeat(20)}`] as const;
const FIXTURES = join(__dirname, "../../../../../../../services/catalyst/tests/fixtures/shop/offchain-marketplace-contract@87350c63e/derived");
const selectors = JSON.parse(readFileSync(join(FIXTURES, "selectors.json"), "utf8")) as Record<string, { functions: Record<string, string> }>;
const eip712 = JSON.parse(readFileSync(join(FIXTURES, "eip712.json"), "utf8")) as {
  domainTypeHash: string;
  typeHashes: { constant: string; typeString: string; computed: string }[];
  domains: { contract: string; name: string; version: string }[];
};

const NOW = 1_760_000_000_000;
const deps = { now: () => NOW, salt: () => `0x${"ab".repeat(32)}` as Hex, readIndexes: async () => ({ contractSignatureIndex: 2, signerSignatureIndex: 5 }) };
const COLLECTION = "0x0000000000000000000000000000000000000c11";

function typeHash(constant: string): string {
  return eip712.typeHashes.find((t) => t.constant === constant)!.computed;
}

function selectorOf(contract: string, prefix: string): string {
  const entry = Object.entries(selectors[contract]!.functions).find(([sig]) => sig.startsWith(`${prefix}(`));
  return entry![1];
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  resetRelayedCallsForTests();
  restore = null;
});

describe("the ABIs match the pinned contracts", () => {
  it("encodes accept and cancelSignature with the marketplace's selectors", () => {
    const accept = MARKETPLACE_ABI.find((f) => f.type === "function" && f.name === "accept")!;
    const cancel = MARKETPLACE_ABI.find((f) => f.type === "function" && f.name === "cancelSignature")!;
    expect(toFunctionSelector(accept as never)).toBe(selectorOf("DecentralandMarketplacePolygon", "accept"));
    expect(toFunctionSelector(cancel as never)).toBe(selectorOf("DecentralandMarketplacePolygon", "cancelSignature"));
    expect(toFunctionSelector(MARKETPLACE_ABI.find((f) => f.type === "function" && f.name === "executeMetaTransaction") as never)).toBe(
      selectorOf("DecentralandMarketplacePolygon", "executeMetaTransaction"),
    );
    const couponCancel = COUPON_MANAGER_ABI.find((f) => f.type === "function" && f.name === "cancelSignature")!;
    expect(toFunctionSelector(couponCancel as never)).toBe(selectorOf("CouponManager", "cancelSignature"));
  });

  it("builds the EIP-712 type strings the contract hashes", () => {
    const hash = (s: string) => keccak256(toBytes(s));
    expect(hash("EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)")).toBe(eip712.domainTypeHash);
    const encodeType = (primary: keyof typeof OFFCHAIN_MARKETPLACE_TYPES) => {
      const deps = new Set<string>();
      const walk = (name: string) => {
        for (const f of OFFCHAIN_MARKETPLACE_TYPES[name as keyof typeof OFFCHAIN_MARKETPLACE_TYPES]) {
          const base = f.type.replace(/\[\]$/, "");
          if (base in OFFCHAIN_MARKETPLACE_TYPES && !deps.has(base)) {
            deps.add(base);
            walk(base);
          }
        }
      };
      walk(primary);
      const one = (name: string) =>
        `${name}(${OFFCHAIN_MARKETPLACE_TYPES[name as keyof typeof OFFCHAIN_MARKETPLACE_TYPES].map((f) => `${f.type} ${f.name}`).join(",")})`;
      return one(primary) + [...deps].sort().map(one).join("");
    };
    expect(hash(encodeType("Trade"))).toBe(typeHash("TRADE_TYPE_HASH"));
    expect(hash(encodeType("Checks"))).toBe(typeHash("CHECKS_TYPE_HASH"));
    expect(hash(encodeType("Asset"))).toBe(typeHash("ASSET_TYPE_HASH"));
  });

  it("names the marketplace's EIP-712 domain as the contract does", () => {
    const polygon = eip712.domains.find((d) => d.contract === "DecentralandMarketplacePolygon")!;
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    expect([market.name, market.version]).toEqual([polygon.name, polygon.version]);
    const eth = eip712.domains.find((d) => d.contract === "DecentralandMarketplaceEthereum")!;
    expect(latestOffChainMarketplace(CHAIN.ETHEREUM).name).toBe(eth.name);
  });
});

describe("signing listings and bids", () => {
  it("a MANA resale listing: the ERC721 for ERC20 MANA, the seller as beneficiary, recoverable signature", async () => {
    const wallet = fakeWallet();
    const trade = await createManaListing(
      { review: reviewAttempt(), provider: wallet, nft: { contractAddress: COLLECTION, tokenId: "42", chainId: CHAIN.POLYGON }, priceWei: 5n * 10n ** 18n, expiresAtMs: NOW + 86_400_000 },
      deps,
    );
    expect(trade.type).toBe("public_nft_order");
    expect(trade.network).toBe("MATIC");
    expect(trade.sent).toEqual([{ assetType: TRADE_ASSET.ERC721, contractAddress: COLLECTION, tokenId: "42", extra: "" }]);
    expect(trade.received[0]).toMatchObject({ assetType: TRADE_ASSET.ERC20, amount: "5000000000000000000", beneficiary: wallet.address });
    expect(trade.checks).toMatchObject({ uses: 1, effective: NOW, contractSignatureIndex: 2, signerSignatureIndex: 5 });
    const typed = tradeTypedData(trade, latestOffChainMarketplace(CHAIN.POLYGON));
    const signer = await recoverTypedDataAddress({ ...typed, types: OFFCHAIN_MARKETPLACE_TYPES, signature: trade.signature as Hex } as never);
    expect(signer.toLowerCase()).toBe(wallet.address);
    expect(isResaleTrade(trade)).toBe(true);
    expect(tradePrice(trade)).toEqual({ kind: "mana", wei: 5n * 10n ** 18n });
  });

  it("a USD-pegged resale stays a resale: seller beneficiary, never a treasury, MANA-only for buyers", async () => {
    const wallet = fakeWallet();
    const trade = await createDollarListing(
      { review: reviewAttempt(), provider: wallet, nft: { contractAddress: COLLECTION, tokenId: "42", chainId: CHAIN.POLYGON }, usdCents: 150, expiresAtMs: NOW + 1000 },
      deps,
    );
    expect(trade.received[0]).toMatchObject({ assetType: TRADE_ASSET.USD_PEGGED_MANA, amount: "1500000000000000000", beneficiary: wallet.address });
    expect(isResaleTrade(trade)).toBe(true);
  });

  it("a primary listing sells a COLLECTION_ITEM for USD-pegged MANA to the creator, with its uses", async () => {
    const wallet = fakeWallet();
    const trade = await createPrimaryUsdPeggedListing(
      { review: reviewAttempt(), provider: wallet, item: { contractAddress: COLLECTION, itemId: "7", chainId: CHAIN.POLYGON }, usdCents: 100, expiresAtMs: NOW + 1000, uses: 25 },
      deps,
    );
    expect(trade.type).toBe("public_item_order");
    expect(trade.checks.uses).toBe(25);
    expect(trade.sent[0]).toMatchObject({ assetType: TRADE_ASSET.COLLECTION_ITEM, itemId: "7" });
    expect(trade.received[0]?.beneficiary).toBe(wallet.address);
    expect(isResaleTrade(trade)).toBe(false);
  });

  it("a primary listing is confirmed with the uses it is signed with, when the screen counts none or a fraction left", async () => {
    const reports: IntentMismatchReport[] = [];
    setIntentMismatchReporter((report) => reports.push(report));
    try {
      const wallet = fakeWallet();
      const item = { contractAddress: COLLECTION, itemId: "7", chainId: CHAIN.POLYGON };
      const expiresAtMs = NOW + 1000;
      const confirmed = (uses: number) =>
        confirmIntent({
          kind: "listing",
          account: wallet.address,
          chainId: CHAIN.POLYGON,
          asset: { kind: "item", contract: COLLECTION, itemId: 7n },
          price: { kind: "usdPegged", wei: BigInt(usdCentsToUsdWei(150)) },
          beneficiary: wallet.address,
          uses,
          expiresAtMs,
        });
      // What PrimaryListModal and the bulk import confirm, for a browser wallet: the signed order, and no report.
      for (const left of [0, 2.5]) {
        const provider = intentProvider(wallet, confirmed(primaryListingUses(left)), () => true);
        const trade = await createPrimaryUsdPeggedListing({ review: reviewAttempt(), provider, item, usdCents: 150, uses: left, expiresAtMs }, deps);
        expect(trade.checks.uses).toBe(primaryListingUses(left));
      }
      expect([primaryListingUses(0), primaryListingUses(2.5), primaryListingUses(undefined)]).toEqual([1, 2, 1]);
      expect(reports).toEqual([]);
      // The raw count, confirmed as the screen had it, is a mismatch the browser wallet reports.
      const provider = intentProvider(wallet, confirmed(0), () => true);
      await createPrimaryUsdPeggedListing({ review: reviewAttempt(), provider, item, usdCents: 150, uses: 0, expiresAtMs }, deps);
      expect(reports).toEqual([{ intent: "listing", kind: "trade", reason: "uses" }]);
    } finally {
      setIntentMismatchReporter(null);
    }
  });

  it("a bid offers ERC20 MANA for a token or for an item", async () => {
    const wallet = fakeWallet();
    const onToken = await createBidTrade(
      { review: reviewAttempt(), provider: wallet, asset: { contractAddress: COLLECTION, chainId: CHAIN.POLYGON, tokenId: "42" }, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 },
      deps,
    );
    expect(onToken.type).toBe("bid");
    expect(onToken.sent[0]).toMatchObject({ assetType: TRADE_ASSET.ERC20, amount: "1000000000000000000" });
    expect(onToken.received[0]).toMatchObject({ assetType: TRADE_ASSET.ERC721, tokenId: "42", beneficiary: wallet.address });
    const onItem = await createBidTrade(
      { review: reviewAttempt(), provider: wallet, asset: { contractAddress: COLLECTION, chainId: CHAIN.POLYGON, itemId: "7" }, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 },
      deps,
    );
    expect(onItem.received[0]).toMatchObject({ assetType: TRADE_ASSET.COLLECTION_ITEM, itemId: "7" });
    expect(tradePrice(onItem)).toEqual({ kind: "mana", wei: 10n ** 18n });
  });

  it("a web2 account's in-app signer signs a Polygon bid: the OffChainMarketplace's typed data, for its own account, as confirmed", async () => {
    const account = fakeWallet().address;
    const asked: { domain: { name?: string; verifyingContract?: string; salt?: string }; primaryType: string }[] = [];
    const managed = managedShopProvider(account, async (typed) => {
      asked.push(typed as unknown as (typeof asked)[number]);
      return `0x${"1".repeat(130)}`;
    });
    const asset = { contractAddress: COLLECTION, chainId: CHAIN.POLYGON, tokenId: "42" } as const;
    const confirmed: BidIntent = {
      kind: "bid",
      account,
      chainId: CHAIN.POLYGON,
      asset: { kind: "token", contract: COLLECTION, tokenId: 42n },
      priceWei: 10n ** 18n,
      expiresAtMs: NOW + 1000,
    };
    // Never on a plain request, and never other terms than the ones confirmed: a higher price, another token.
    await expect(createBidTrade({ review: reviewAttempt(), provider: managed, asset, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 }, deps)).rejects.toMatchObject({ code: 4100 });
    const bound = (intent: BidIntent) => intentProvider(managed, confirmIntent(intent), () => true);
    await expect(createBidTrade({ review: reviewAttempt(), provider: bound(confirmed), asset, priceWei: 2n * 10n ** 18n, expiresAtMs: NOW + 1000 }, deps)).rejects.toMatchObject({ code: 4100 });
    await expect(
      createBidTrade({ review: reviewAttempt(), provider: bound(confirmed), asset: { ...asset, tokenId: "43" }, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 }, deps),
    ).rejects.toMatchObject({ code: 4100 });
    expect(asked).toHaveLength(0);
    const bid = await createBidTrade({ review: reviewAttempt(), provider: bound(confirmed), asset, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 }, deps);
    const marketplace = latestOffChainMarketplace(CHAIN.POLYGON);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.primaryType).toBe("Trade");
    expect(asked[0]!.domain.verifyingContract?.toLowerCase()).toBe(marketplace.address.toLowerCase());
    // The marketplace's domain names its chain in its salt.
    expect(BigInt(asked[0]!.domain.salt!)).toBe(BigInt(CHAIN.POLYGON));
    expect(bid.signer.toLowerCase()).toBe(account.toLowerCase());
    expect(bid.signature).toBe(`0x${"1".repeat(130)}`);
  });

  it("an in-app signer signs the Shop's listings and transfers as their screens confirm them, and nothing else", async () => {
    const account = fakeWallet().address;
    const friend = "0x00000000000000000000000000000000000000f1";
    const signed: unknown[] = [];
    // The page-wide contract check is managed-typed-data's own test; here, only the intents decide.
    const sign = async (typed: unknown) => {
      signed.push(typed);
      return `0x${"1".repeat(130)}`;
    };
    const managed = managedShopProvider(account, sign, async () => undefined);
    const bound = (intent: SigningIntent) => intentProvider(managed, confirmIntent(intent), () => true);
    // The web Shop's wallet, which hands it its word on a resale step (resaleAuthority.ts has its own test).
    const resale = vi.fn(async () => () => true);
    const webShop = managedShopProvider(account, sign, async () => undefined, undefined, undefined, resale);
    const onWebShop = (intent: SigningIntent) => intentProvider(webShop, confirmIntent(intent), () => true);
    const expiresAtMs = NOW + 1000;
    const listing = { kind: "listing", account, chainId: CHAIN.POLYGON, beneficiary: account, expiresAtMs } as const;
    // TokenSell: one token for MANA, a resale, signed only on the web Shop's word for the operation it belongs to.
    const nft = { contractAddress: COLLECTION, tokenId: "1", chainId: CHAIN.POLYGON };
    const onToken = { ...listing, asset: { kind: "token", contract: COLLECTION, tokenId: 1n }, price: { kind: "mana", wei: 5n * 10n ** 18n }, uses: 1 } as const;
    await expect(createManaListing({ review: reviewAttempt(), provider: bound(onToken), nft, priceWei: 5n * 10n ** 18n, expiresAtMs }, deps)).rejects.toMatchObject({ code: 4100 });
    await createManaListing({ review: reviewAttempt(), provider: onWebShop(onToken), nft, priceWei: 5n * 10n ** 18n, expiresAtMs }, deps);
    expect(resale).toHaveBeenCalledWith(account, expect.objectContaining({ kind: "listing" }), expect.anything(), expect.objectContaining({ kind: "resale", step: "list" }));
    await expect(createManaListing({ review: reviewAttempt(), provider: onWebShop(onToken), nft, priceWei: 4n * 10n ** 18n, expiresAtMs }, deps)).rejects.toMatchObject({ code: 4100 });
    // PrimaryListModal and the bulk import: every unit left of an item, priced in USD.
    const item = { contractAddress: COLLECTION, itemId: "7", chainId: CHAIN.POLYGON };
    const onItem = { ...listing, asset: { kind: "item", contract: COLLECTION, itemId: 7n }, price: { kind: "usdPegged", wei: BigInt(usdCentsToUsdWei(150)) }, uses: 25 } as const;
    await createPrimaryUsdPeggedListing({ review: reviewAttempt(), provider: bound(onItem), item, usdCents: 150, uses: 25, expiresAtMs }, deps);
    await expect(createPrimaryUsdPeggedListing({ review: reviewAttempt(), provider: bound(onItem), item, usdCents: 150, uses: 26, expiresAtMs }, deps)).rejects.toMatchObject({ code: 4100 });
    // TokenTransfer: the collection's meta-transaction, as sendMetaTransaction signs it.
    const transfer = { kind: "transfer", account, chainId: CHAIN.POLYGON, contract: COLLECTION, tokenId: 42n, to: friend, call: "safeTransferFrom" } as const;
    const call = (to: string) => encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [account as Hex, to as Hex, 42n] });
    const metaTx = (to: string) => metaTransactionTypedData(collectionV2(CHAIN.POLYGON, COLLECTION), "collection", account, 3n, call(to));
    await signTypedData(bound(transfer), account, metaTx(friend), reviewAttempt());
    await expect(signTypedData(bound(transfer), account, metaTx(COLLECTION), reviewAttempt())).rejects.toMatchObject({ code: 4100 });
    expect(signed).toHaveLength(3);
  });

  it("signs a listing or a bid only for the account that confirmed it, whatever its case, and asks another nothing", async () => {
    const wallet = fakeWallet();
    const listed = (account?: string) => createManaListing({ review: reviewAttempt(), provider: wallet, account, nft: { contractAddress: COLLECTION, tokenId: "1", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: NOW + 1000 }, deps);
    const offered = (account?: string) => createBidTrade({ review: reviewAttempt(), provider: wallet, account, asset: { contractAddress: COLLECTION, chainId: CHAIN.POLYGON, tokenId: "42" }, priceWei: 1n, expiresAtMs: NOW + 1000 }, deps);
    const another = fakeWallet({ key: `0x${"7".repeat(64)}` }).address;
    for (const make of [listed, offered]) {
      await expect(make(another)).rejects.toBeInstanceOf(WalletAccountChangedError);
      expect(wallet.signed).toHaveLength(0);
      expect((await make(`0x${wallet.address.slice(2).toUpperCase()}`)).signer).toBe(wallet.address.toLowerCase());
      expect((await make()).signer).toBe(wallet.address.toLowerCase());
      wallet.signed.length = 0;
    }
  });

  it("asks for no listing or bid once the wallet moves while the signature indexes are read", async () => {
    const other = fakeWallet({ key: `0x${"7".repeat(64)}` }).address;
    const nft = { contractAddress: COLLECTION, tokenId: "1", chainId: CHAIN.POLYGON };
    const item = { contractAddress: COLLECTION, itemId: "7", chainId: CHAIN.POLYGON };
    for (const named of [true, false]) {
      const makers = {
        listing: (opts: { provider: FakeWallet; account?: string }, d: typeof deps) => createManaListing({ ...opts, review: reviewAttempt(), nft, priceWei: 1n, expiresAtMs: NOW + 1000 }, d),
        "item listing": (opts: { provider: FakeWallet; account?: string }, d: typeof deps) => createPrimaryUsdPeggedListing({ ...opts, review: reviewAttempt(), item, usdCents: 150, expiresAtMs: NOW + 1000 }, d),
        bid: (opts: { provider: FakeWallet; account?: string }, d: typeof deps) => createBidTrade({ ...opts, review: reviewAttempt(), asset: nft, priceWei: 1n, expiresAtMs: NOW + 1000 }, d),
      };
      for (const [what, make] of Object.entries(makers)) {
        const wallet = fakeWallet();
        const account = named ? wallet.address : undefined;
        const moves = { ...deps, readIndexes: async () => ((wallet.address = other), deps.readIndexes()) };
        await expect(make({ provider: wallet, account }, moves), what).rejects.toBeInstanceOf(WalletAccountChangedError);
        expect(wallet.signed, what).toHaveLength(0);
      }
    }
  });

  it("refuses a zero price and a past expiration before asking the wallet", async () => {
    const wallet = fakeWallet();
    await expect(
      createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: COLLECTION, tokenId: "1", chainId: CHAIN.POLYGON }, priceWei: 0n, expiresAtMs: NOW + 1 }, deps),
    ).rejects.toThrow(/positive/);
    await expect(
      createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: COLLECTION, tokenId: "1", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: NOW }, deps),
    ).rejects.toThrow(/future/);
    expect(wallet.signed).toHaveLength(0);
  });

  it("the EIP-712 message uses seconds and 32-byte salts", () => {
    const values = generateTradeValues({
      signer: "0x1",
      type: "bid",
      network: "MATIC",
      chainId: CHAIN.POLYGON,
      checks: { uses: 1, expiration: 2_000_999, effective: 1_000_500, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [],
      received: [],
    });
    expect(values.checks.expiration).toBe(2000n);
    expect(values.checks.effective).toBe(1000n);
    expect(values.checks.salt).toBe(`0x${"0".repeat(63)}1`);
    expect(values.checks.allowedRoot).toBe(`0x${"0".repeat(64)}`);
  });
});

async function storedTrade(): Promise<Trade> {
  const wallet = fakeWallet();
  const creation = await createManaListing(
    { review: reviewAttempt(), provider: wallet, nft: { contractAddress: COLLECTION, tokenId: "42", chainId: CHAIN.POLYGON }, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 },
    deps,
  );
  return { ...creation, id: "t-1", contract: latestOffChainMarketplace(CHAIN.POLYGON).address };
}

describe("a listing as the Shop shows and buys it", () => {
  const OTHER_TOKEN = `0x${"5e".repeat(20)}`;
  const TOKEN = { contractAddress: COLLECTION, tokenId: "42" };
  const listed = () => createManaListing({ review: reviewAttempt(), provider: fakeWallet(), nft: { ...TOKEN, chainId: CHAIN.POLYGON }, priceWei: 5n * 10n ** 18n, expiresAtMs: NOW + 86_400_000 }, deps);

  it("is one token or item for one price in its network's MANA, or in USD paid in it", async () => {
    const mana = await listed();
    expect(plainListing(mana)).toEqual({ sold: mana.sent[0], price: mana.received[0] });
    const usd = await createDollarListing({ review: reviewAttempt(), provider: fakeWallet(), nft: { ...TOKEN, chainId: CHAIN.POLYGON }, usdCents: 250, expiresAtMs: NOW + 1000 }, deps);
    expect(plainListing(usd)?.price).toBe(usd.received[0]);
    expect(tradePrice(usd)).toEqual({ kind: "usdPegged", usdWei: 25n * 10n ** 17n });
    const primary = await createPrimaryUsdPeggedListing({ review: reviewAttempt(), provider: fakeWallet(), item: { contractAddress: COLLECTION, itemId: "7", chainId: CHAIN.POLYGON }, usdCents: 250, expiresAtMs: NOW + 1000 }, deps);
    expect(plainListing(primary)?.sold).toBe(primary.sent[0]);
  });

  it("is the token its page shows, by address in any case and by number", async () => {
    const trade = await listed();
    expect(plainListing(trade, { contractAddress: COLLECTION.toUpperCase().replace("0X", "0x"), tokenId: "042" })).not.toBeNull();
    expect(plainListing(trade, { ...TOKEN, tokenId: "43" })).toBeNull();
    expect(plainListing(trade, { ...TOKEN, contractAddress: OTHER_TOKEN })).toBeNull();
    // An item of the collection is not one of its tokens.
    expect(plainListing({ ...trade, sent: [{ assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: COLLECTION, itemId: "42", extra: "" }] }, TOKEN)).toBeNull();
  });

  it("has no price, and is no listing, with another token, a second leg on either side, or none", async () => {
    const trade = await listed();
    const sold = { assetType: TRADE_ASSET.ERC721, ...TOKEN, extra: "" } as const;
    const price = { assetType: TRADE_ASSET.ERC20, contractAddress: trade.received[0]!.contractAddress, amount: (5n * 10n ** 18n).toString(), extra: "", beneficiary: trade.signer } as const;
    expect([trade.sent, trade.received]).toEqual([[sold], [price]]);
    const others: Pick<Trade, "type" | "chainId" | "sent" | "received">[] = [
      { ...trade, received: [{ ...price, contractAddress: OTHER_TOKEN }] },
      { ...trade, received: [{ ...price, assetType: TRADE_ASSET.USD_PEGGED_MANA, contractAddress: OTHER_TOKEN }] },
      // Polygon's MANA on a trade for Ethereum.
      { ...trade, chainId: CHAIN.ETHEREUM },
      { ...trade, received: [price, price] },
      { ...trade, received: [price, { ...price, contractAddress: OTHER_TOKEN }] },
      { ...trade, received: [] },
      { ...trade, received: [{ ...price, extra: "0x01" }] },
      { ...trade, received: [{ ...sold, beneficiary: trade.signer }] },
      { ...trade, sent: [sold, { ...sold, tokenId: "43" }] },
      { ...trade, sent: [] },
      { ...trade, sent: [price] },
      { ...trade, type: "bid" },
    ];
    for (const other of others) {
      expect(plainListing(other)).toBeNull();
      if (other.type !== "bid") expect(tradePrice(other)).toBeNull();
    }
  });

  it("a bid's price is its one MANA leg, and no other token's", async () => {
    const bid = await createBidTrade({ review: reviewAttempt(), provider: fakeWallet(), asset: { ...TOKEN, chainId: CHAIN.POLYGON }, priceWei: 10n ** 18n, expiresAtMs: NOW + 1000 }, deps);
    const [paid] = bid.sent;
    expect(tradePrice(bid)).toEqual({ kind: "mana", wei: 10n ** 18n });
    expect(tradePrice({ ...bid, sent: [{ ...paid!, contractAddress: OTHER_TOKEN }] })).toBeNull();
    expect(tradePrice({ ...bid, sent: [paid!, paid!] })).toBeNull();
  });
});

describe("the on-chain trade", () => {
  it("encodes accept([trade]) with the caller as the beneficiary of the sent assets", async () => {
    const trade = await storedTrade();
    const buyer = "0x00000000000000000000000000000000000000b0";
    const data = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, buyer)]] });
    expect(data.slice(0, 10)).toBe(selectorOf("DecentralandMarketplacePolygon", "accept"));
    const decoded = decodeFunctionData({ abi: MARKETPLACE_ABI, data });
    const [trades] = decoded.args as unknown as [ReturnType<typeof onChainTrade>[]];
    expect(trades[0]!.sent[0]!.beneficiary.toLowerCase()).toBe(buyer);
    expect(trades[0]!.received[0]!.beneficiary.toLowerCase()).toBe(trade.signer);
    expect(trades[0]!.checks.expiration).toBe(BigInt(Math.floor((NOW + 1000) / 1000)));
  });

  it("resolves only a marketplace deployed on the trade's own chain", () => {
    expect(marketplaceForTrade({ contract: latestOffChainMarketplace(CHAIN.POLYGON).address, chainId: CHAIN.POLYGON })?.name).toBe("DecentralandMarketplacePolygon");
    expect(marketplaceForTrade({ contract: latestOffChainMarketplace(CHAIN.POLYGON).address, chainId: CHAIN.ETHEREUM })).toBeNull();
  });
});

describe("cancelling a listing", () => {
  it("relays cancelSignature gasless on Polygon and waits for the receipt", async () => {
    const trade = await storedTrade();
    const wallet = fakeWallet();
    const posted: { url: string; body: string }[] = [];
    restore = fakeChain({ contracts: { [trade.contract]: { abi: MARKETPLACE_ABI, answer: () => 3n } } });
    const fetchImpl = async (url: string, init?: RequestInit) => {
      posted.push({ url, body: String(init?.body) });
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"c".repeat(64)}` }));
    };
    const original = globalThis.fetch;
    globalThis.fetch = fetchImpl as typeof fetch;
    try {
      const hash = await cancelTrade({ review: reviewAttempt(), provider: wallet, trade, wait: noWait });
      expect(hash).toBe(`0x${"c".repeat(64)}`);
    } finally {
      globalThis.fetch = original;
    }
    expect(posted[0]!.url).toMatch(/\/transactions-api\/v1\/transactions$/);
    const body = JSON.parse(posted[0]!.body) as { transactionData: { from: string; params: [string, Hex] } };
    expect(body.transactionData.params[0]).toBe(trade.contract);
    expect(body.transactionData.params[1].slice(0, 10)).toBe(selectorOf("DecentralandMarketplacePolygon", "executeMetaTransaction"));
    expect(wallet.sent).toHaveLength(0);
  });

  it("asks for no relayed write once the wallet moves while the nonce is read", async () => {
    const contract = latestOffChainMarketplace(CHAIN.POLYGON)!;
    const provider = fakeWallet();
    const account = provider.address;
    const moves = () => ((provider.address = fakeWallet({ key: `0x${"7".repeat(64)}` }).address), 3n);
    restore = fakeChain({ contracts: { [contract.address]: { abi: MARKETPLACE_ABI, answer: moves } } });
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(sendMetaTransaction({ review: reviewAttempt(), provider, account, contract, kind: "offchain", functionData: "0x12", fetchImpl })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(provider.signed).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, () => { contract: ReturnType<typeof collectionV2>; abi: Abi; functionName: string; args: readonly unknown[]; other: readonly unknown[] | null }]>([
    ["an approval of a collection", () => ({ contract: collectionV2(CHAIN.POLYGON, BOOK_ITEM), abi: ERC721_ABI as Abi, functionName: "setApprovalForAll", args: [SPENDER, true], other: null })],
    ["a sellers' permission", () => ({ contract: collectionV2(CHAIN.POLYGON, BOOK_ITEM), abi: COLLECTION_V2_ABI as Abi, functionName: "setMinters", args: [[SPENDER], [true]], other: null })],
    ["an approval of MANA, for another amount", () => ({ contract: manaToken(CHAIN.POLYGON) as ReturnType<typeof collectionV2>, abi: ERC20_ABI as Abi, functionName: "approve", args: [SPENDER, 5n], other: [SPENDER, 9n] })],
  ])("never sends %s from the wallet while a lost one may still run, whatever the relay says of the next", async (_, of) => {
    const { contract, abi, functionName, args, other } = of();
    let nonce = 3n;
    restore = fakeChain({ contracts: { [contract.address]: { abi: COLLECTION_V2_ABI, answer: () => nonce } } });
    const provider = fakeWallet();
    let answer: () => Response = () => {
      throw new TypeError("Failed to fetch");
    };
    const relay = (values: readonly unknown[]) =>
      sendMetaTransaction({ review: reviewAttempt(), provider, contract, kind: "collection", functionData: encodeFunctionData({ abi, functionName, args: values }), fetchImpl: async () => answer() });
    const next = other ?? args;
    const pay = () => sendCall(provider, { review: reviewAttempt(), chainId: CHAIN.POLYGON, to: contract.address, abi, functionName, args: next });
    await expect(relay(args)).rejects.toThrow("Failed to fetch");
    answer = () => new Response(JSON.stringify({ ok: false, not_sent: true, error: "high_congestion" }), { status: 503 });
    await expect(relay(next)).rejects.toBeInstanceOf(OutcomeUnknownError);
    await expect(pay()).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(provider.sent).toHaveLength(0);
    // The lost one ran, or was replaced: its nonce is past.
    nonce = 4n;
    await expect(relay(next)).rejects.toMatchObject({ name: "MetaTransactionError", notSent: true });
    await pay();
    expect(provider.sent).toHaveLength(1);
  });

  it("never sends from the wallet while one the relay took is still confirming", async () => {
    const contract = collectionV2(CHAIN.POLYGON, BOOK_ITEM);
    restore = fakeChain({ contracts: { [contract.address]: { abi: COLLECTION_V2_ABI, answer: () => 3n } } });
    const provider = fakeWallet();
    const call = { abi: ERC721_ABI as Abi, functionName: "setApprovalForAll", args: [SPENDER, true] };
    const fetchImpl = async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"d".repeat(64)}` }));
    await sendMetaTransaction({ review: reviewAttempt(), provider, contract, kind: "collection", functionData: encodeFunctionData(call), fetchImpl });
    await expect(sendCall(provider, { review: reviewAttempt(), chainId: CHAIN.POLYGON, to: contract.address, ...call })).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(provider.sent).toHaveLength(0);
  });

  it("blocks a new seller write until Retry-After without treating the first send as refused", async () => {
    const contract = latestOffChainMarketplace(CHAIN.POLYGON)!;
    restore = fakeChain({ contracts: { [contract.address]: { abi: MARKETPLACE_ABI, answer: () => 3n } } });
    const provider = fakeWallet();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "rate_limited" }), { status: 429, headers: { "Retry-After": "5" } }));
    const send = () => sendMetaTransaction({ review: reviewAttempt(), provider, contract, kind: "offchain", functionData: "0x12", fetchImpl });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_700_000_000_000);
      await expect(send()).rejects.toMatchObject({ notSent: false, refusal: { error: "rate_limited", retryAt: 1_700_000_005 } });
      vi.advanceTimersByTime(4999);
      await expect(send()).rejects.toMatchObject({ notSent: true, code: "rate_limited" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await expect(send()).rejects.toMatchObject({ notSent: false });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the relay's own word for a refusal: its error code, and when a spent quota frees up", async () => {
    const marketplace = latestOffChainMarketplace(CHAIN.POLYGON)!;
    restore = fakeChain({ contracts: { [marketplace.address]: { abi: MARKETPLACE_ABI, answer: () => 3n } } });
    const original = globalThis.fetch;
    const body = { ok: false, error: "quota_reached", code: "quota_reached", message: "Max amount of transactions reached for address. Quota: 30", not_sent: true, retryAt: 1_767_230_000, quota: 30 };
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 429 })) as typeof fetch;
    try {
      const refused = sendMetaTransaction({ review: reviewAttempt(), provider: fakeWallet(), contract: marketplace, kind: "offchain", functionData: "0x12" });
      await expect(refused).rejects.toBeInstanceOf(MetaTransactionError);
      await expect(refused).rejects.toMatchObject({ code: "quota_reached", status: 429, refused: true, refusal: { error: "quota_reached", retryAt: 1_767_230_000, quota: 30 } });
    } finally {
      globalThis.fetch = original;
    }
  });

  it.each<[string, { error: string; not_sent?: boolean }]>([
    ["is throttled", { error: "rate_limited" }],
    ["is explicitly throttled before broadcast", { error: "rate_limited", not_sent: true }],
    ["sent nothing", { not_sent: true, error: "relay_disabled" }],
    ["can't tell", { error: "relay_unknown" }],
  ])("never goes on to the wallet by itself, whatever the relay answers: one that %s", async (_what, body) => {
    const trade = await storedTrade();
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: { [trade.contract]: { abi: MARKETPLACE_ABI, answer: () => 3n } } });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, message: "no", ...body }), { status: body.error === "rate_limited" ? 429 : 503 })) as typeof fetch;
    try {
      const cancelled = await cancelTrade({ review: reviewAttempt(), provider: wallet, trade, wait: noWait }).then(() => true, () => false);
      expect([cancelled, wallet.sent.length]).toEqual([false, 0]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("sends no cancellation from a wallet that never says which network it is on, so it can be tried again", async () => {
    const trade = await storedTrade();
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: { [trade.contract]: { abi: MARKETPLACE_ABI, answer: () => 3n } } });
    const stalled: Eip1193Provider = { request: (request) => (request.method === "eth_chainId" ? new Promise<never>(() => {}) : wallet.request(request)) };
    await expect(cancelTrade({ review: reviewAttempt(), provider: stalled, trade, mode: "direct", wait: { ...noWait, readTimeoutMs: 5 } })).rejects.toBeInstanceOf(ReadTimeoutError);
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("gasless-only reports a failed relay instead of paying gas; a stranger cannot cancel", async () => {
    const trade = await storedTrade();
    const wallet = fakeWallet();
    let nonce = 3n;
    restore = fakeChain({ contracts: { [trade.contract]: { abi: MARKETPLACE_ABI, answer: () => nonce } } });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, message: "relay down", code: "UNKNOWN" }), { status: 503 })) as typeof fetch;
    try {
      await expect(cancelTrade({ review: reviewAttempt(), provider: wallet, trade, mode: "gasless-only", wait: noWait })).rejects.toBeInstanceOf(GaslessCancelFailedError);
      expect(wallet.sent).toHaveLength(0);
      // The relay didn't say that it sent nothing: paying for it waits until that one can't run any more.
      await expect(cancelTrade({ review: reviewAttempt(), provider: wallet, trade, mode: "direct", wait: noWait })).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
      expect(wallet.sent).toHaveLength(0);
      nonce = 4n;
      const hash = await cancelTrade({ review: reviewAttempt(), provider: wallet, trade, mode: "direct", wait: noWait });
      expect(wallet.sent).toHaveLength(1);
      expect(wallet.sent[0]!.data.slice(0, 10)).toBe(selectorOf("DecentralandMarketplacePolygon", "cancelSignature"));
      expect(hash).toMatch(/^0x/);
    } finally {
      globalThis.fetch = original;
    }
    const stranger = fakeWallet({ key: `0x${"5".repeat(64)}` });
    const refused = await cancelTrade({ review: reviewAttempt(), provider: stranger, trade, wait: noWait }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(WalletAccountChangedError);
    // No wallet was asked: it never reads as its owner's no, nor as a wallet to unlock.
    expect(friendlyError(refused, "Try again in a moment.")).toBe("Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.");
    // An email account has no wallet to switch.
    expect(inAppFailureText(refused, "Try again in a moment.")).toBe("Try again in a moment.");
  });
});

describe("approvals", () => {
  it("skips an existing approval and relays setApprovalForAll on a Polygon collection otherwise", async () => {
    const wallet = fakeWallet();
    let approved = true;
    restore = fakeChain({
      contracts: {
        [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? 0n : approved) },
      },
    });
    expect(await ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait })).toBeNull();
    approved = false;
    const original = globalThis.fetch;
    let relayed: Hex | null = null;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      relayed = (JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1];
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"d".repeat(64)}` }));
    }) as typeof fetch;
    try {
      await ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait });
    } finally {
      globalThis.fetch = original;
    }
    expect(relayed!.slice(0, 10)).toBe("0x0c53c51c");
  });

  /** A missing approval on a Polygon collection, and what the relay was handed for it. */
  function missing() {
    restore = fakeChain({ contracts: { [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? 0n : false) } } });
    const posts: unknown[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      posts.push(init?.body);
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"d".repeat(64)}` }));
    }) as typeof fetch;
    const back = restore;
    restore = () => {
      globalThis.fetch = original;
      back?.();
    };
    return posts;
  }

  it.each<[string, (wallet: ReturnType<typeof fakeWallet>) => string]>([
    ["another account", () => "0x00000000000000000000000000000000000000aa"],
    ["no account", () => ""],
  ])("asks nothing of a wallet when the owner who confirmed it is %s", async (_who, account) => {
    const wallet = fakeWallet();
    const posts = missing();
    let asked = 0;
    await expect(ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: account(wallet), onAsk: () => asked++ })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([posts.length, wallet.signed.length, wallet.sent.length, asked]).toEqual([0, 0, 0, 0]);
  });

  it("asks nothing for a missing one that the owner wasn't told of", async () => {
    const wallet = fakeWallet();
    const posts = missing();
    let asked = 0;
    await expect(ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: wallet.address, shown: false, onAsk: () => asked++ })).rejects.toBeInstanceOf(ApprovalNotShownError);
    expect([posts.length, wallet.signed.length, asked]).toEqual([0, 0, 0]);
  });

  it.each<[string, () => Promise<void>, abstract new (...args: never[]) => Error]>([
    ["what rules the sale out, when something does", () => Promise.reject(new RangeError("reported")), RangeError],
    ["that it wasn't told of it, when nothing does", () => Promise.resolve(), ApprovalNotShownError],
  ])("tells an owner whose permission is missing %s", async (_what, beforeAsk, error) => {
    const wallet = fakeWallet();
    const posts = missing();
    await expect(ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: wallet.address, shown: false, beforeAsk })).rejects.toBeInstanceOf(error);
    expect([posts.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("says that the wallet is about to be asked only when one is missing", async () => {
    const wallet = fakeWallet();
    let approved = true;
    restore = fakeChain({ contracts: { [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? 0n : approved) } } });
    let asked = 0;
    expect(await ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: wallet.address, onAsk: () => asked++ })).toBeNull();
    expect(asked).toBe(0);
    approved = false;
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"d".repeat(64)}` }))) as unknown as typeof fetch;
    try {
      await ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: wallet.address, onAsk: () => asked++ });
    } finally {
      globalThis.fetch = original;
    }
    expect([asked, wallet.signed.length]).toEqual([1, 1]);
  });

  it("gives up on a wallet that never says its account, with nothing sent", async () => {
    const wallet = fakeWallet();
    const posts = missing();
    const silent = { request: (req: { method: string }) => (req.method === "eth_accounts" ? new Promise(() => {}) : wallet.request(req as never)) };
    await expect(ensureApproval({ review: reviewAttempt(), provider: silent as never, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: { ...noWait, readTimeoutMs: 5 } })).rejects.toBeInstanceOf(ReadTimeoutError);
    expect([posts.length, wallet.signed.length]).toEqual([0, 0]);
  });
});

describe("a permission still confirming", () => {
  const RELAYED = `0x${"d".repeat(64)}`;
  beforeEach(() => {
    resetPendingPermissionsForTests();
    resetApprovalQueueForTests();
  });

  /**
   * A collection whose permission is missing until `state.granted`, whose relayed permission (`RELAYED`) has no receipt while
   * `state.pending`, and whose meta-transaction nonce for the owner is `state.nonce`.
   */
  function confirming(chainId: ChainId = CHAIN.POLYGON, over: Partial<Parameters<typeof fakeChain>[0]> = {}) {
    const state = { granted: false, pending: true, reverted: false, nonce: 0n, posts: 0, counts: { latest: 0, pending: 0 } };
    const wallet = fakeWallet({ chainId });
    const pending = new Set<string>();
    const reverted = new Set<string>();
    const sync = () => {
      // The relay's hash, and the hashes the wallet gives its next sends.
      for (const hash of [RELAYED, ...[1, 2, 3, 4].map((n) => `0x${n.toString(16).padStart(64, "0")}`)]) {
        if (state.pending) pending.add(hash);
        else pending.delete(hash);
        if (state.reverted) reverted.add(hash);
        else reverted.delete(hash);
      }
    };
    const chain = fakeChain({
      contracts: { [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? state.nonce : state.granted) } },
      pending,
      reverted,
      counts: state.counts,
      ...over,
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      state.posts += 1;
      return new Response(JSON.stringify({ ok: true, txHash: RELAYED }));
    }) as unknown as typeof fetch;
    restore = () => {
      globalThis.fetch = original;
      chain();
    };
    const ask = (wait: WaitOptions = noWait) => {
      sync();
      return ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId, wait, account: wallet.address });
    };
    return { state, wallet, ask, sync };
  }

  it("asks for no second permission while the first may still confirm, and names the first", async () => {
    const { state, wallet, ask } = confirming();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it("lets it through once the permission shows, whatever gave it", async () => {
    const { state, wallet, ask } = confirming();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    state.granted = true;
    expect(await ask()).toBeNull();
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it.each<[string, number | undefined, (state: { pending: boolean; nonce: bigint }) => void]>([
    ["its receipt", 100, (s) => void (s.pending = false)],
    ["the owner's nonce", undefined, (s) => void (s.nonce = 1n)],
  ])("asks for no second one once %s says it ran, while a node behind it still answers that it is missing", async (_, minedIn, end) => {
    // The newest block of the node that answers never shows it; the block it ran in does.
    let nonce = () => 0n;
    const { state, wallet, ask } = confirming(CHAIN.POLYGON, {
      minedIn,
      contracts: { [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn, _args, block) => (fn === "getNonce" ? nonce() : block !== null && block >= 100) } },
    });
    nonce = () => state.nonce;
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    end(state);
    expect(await ask()).toBeNull();
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it.each<[string, (state: { pending: boolean; reverted: boolean; nonce: bigint }) => void]>([
    ["it reverted", (s) => Object.assign(s, { pending: false, reverted: true })],
    ["the owner's nonce moved past the one it signed", (s) => void (s.nonce = 1n)],
  ])("asks for it again once %s", async (_, end) => {
    const { state, wallet, ask } = confirming();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    end(state);
    await ask().catch(() => {});
    expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
  });

  /** A relay that refuses a signature at a nonce already used, counting each post. */
  const refusing = (state: { posts: number }) =>
    (async () => {
      state.posts += 1;
      return new Response(JSON.stringify({ ok: false, message: "nonce already used" }), { status: 400 });
    }) as unknown as typeof fetch;

  /** Holds each relay post, or each wallet send on Ethereum, until `open`, counting the ones that came. */
  function held(wallet: ReturnType<typeof fakeWallet>, chainId: ChainId) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const came = { count: 0 };
    if (isPolygon(chainId)) {
      const relay = globalThis.fetch;
      globalThis.fetch = (async (...request: Parameters<typeof fetch>) => {
        came.count += 1;
        await gate;
        return relay(...request);
      }) as typeof fetch;
    } else {
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        if (args.method === "eth_sendTransaction") {
          came.count += 1;
          await gate;
        }
        return request(args);
      };
    }
    return { came, open };
  }

  it.each([CHAIN.POLYGON, CHAIN.ETHEREUM])("asks once when two calls on chain %s overlap, and the second names the first", async (chainId) => {
    const { state, wallet, ask } = confirming(chainId);
    const { came, open } = held(wallet, chainId);
    const first = ask().catch((e: unknown) => e);
    await vi.waitFor(() => expect(came.count).toBe(1));
    const second = ask().catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second waits while the first's permission is on its way, and reads nothing.
    expect(came.count).toBe(1);
    open();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ name: "TxPendingError" });
    expect(b).toMatchObject({ name: "TxPendingError", txHash: (a as { txHash: string }).txHash });
    expect(isPolygon(chainId) ? [state.posts, wallet.signed.length] : [wallet.sent.length]).toEqual(isPolygon(chainId) ? [1, 1] : [1]);
  });

  it("answers the next call at once while the first still waits for its receipt", async () => {
    const { state, wallet, ask, sync } = confirming();
    const first = ask({ sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 5)), pollMs: 5, timeoutMs: 60_000 });
    await vi.waitFor(() => expect(state.posts).toBe(1));
    const late = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000));
    expect(await Promise.race([ask().catch((e: unknown) => e), late])).toMatchObject({ name: "TxPendingError", txHash: RELAYED });
    state.pending = false;
    sync();
    expect(await first).toBe(RELAYED);
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it("lets the next call ask once the overlapping one was declined, as that sent nothing", async () => {
    const { wallet, ask } = confirming(CHAIN.ETHEREUM);
    const request = wallet.request.bind(wallet);
    let sends = 0;
    wallet.request = async (args) => {
      if (args.method === "eth_sendTransaction" && sends++ === 0) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return request(args);
    };
    const [a, b] = await Promise.all([ask().catch((e: unknown) => e), ask().catch((e: unknown) => e)]);
    expect([(a as Error).name, (b as Error).name]).toEqual([expect.not.stringMatching(/TxPending|OutcomeUnknown/), "TxPendingError"]);
    expect([sends, wallet.sent.length]).toEqual([2, 1]);
  });

  describe("whose answer was lost before its hash", () => {
    it("asks for one the relay was handed again at the nonce it was signed with, so at most one of the two can run", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      // Nothing holds it until a reload: the next call signs it again, at the first one's nonce, and names what it relayed.
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect([state.posts, nonces]).toEqual([2, ["0", "0"]]);
      // That one is kept by its hash now: no third signature.
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
    });

    it("signs it again at the first one's nonce, even when the owner's nonce moves while it is asked", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      // The next call's read of the nonce still finds the first one's; any read after it would find the next one.
      let reads = 0;
      Object.defineProperty(state, "nonce", { get: () => (reads++ < 1 ? 0n : 1n) });
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect(nonces).toEqual(["0", "0"]);
    });

    it("signs nothing more when the first one lands while the next call reads the chain", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      // The first one runs right after the next call's first read: from then on the nonce is past it and the permission shows.
      let reads = 0;
      const landed = () => reads++ > 0;
      Object.defineProperty(state, "nonce", { get: () => (landed() ? 1n : 0n) });
      Object.defineProperty(state, "granted", { get: () => landed() });
      expect(await ask()).toBeNull();
      expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
    });

    it.each<[string, ("nonce" | "granted")[]]>([
      ["the owner's nonce", ["nonce"]],
      ["the permission", ["granted"]],
      ["both", ["nonce", "granted"]],
    ])("stays unknown, asking nothing, while the read of %s fails, and asks again once the reads answer", async (_, failing) => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      const answers = { nonce: state.nonce, granted: state.granted };
      let down = true;
      for (const name of ["nonce", "granted"] as const) {
        Object.defineProperty(state, name, {
          get: () => {
            if (down && failing.includes(name)) throw new Error("The node didn't answer.");
            return answers[name];
          },
        });
      }
      await expect(ask()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
      expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
      down = false;
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
    });

    it("stays unknown, asking nothing, while a node behind reads the owner's nonce below the one it signed", async () => {
      const { state, wallet, ask } = confirming();
      state.nonce = 5n;
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      state.nonce = 4n;
      await expect(ask()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
      expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
      state.nonce = 5n;
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect([state.posts, nonces]).toEqual([2, ["5", "5"]]);
    });

    it.each<[string, (state: ReturnType<typeof confirming>["state"]) => void, string]>([
      ["its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED],
      ["the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), ""],
    ])("says the permission is there, and that the wallet was asked, when the second signature at that nonce fails because the first ran: %s", async (_, fail, asked) => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      fail(state);
      // The first one runs while the second is asked for: the permission shows after the next call's first read.
      let reads = 0;
      Object.defineProperty(state, "granted", { get: () => reads++ > 0 });
      // Not null: the wallet was asked, so a caller reads again what the wait may have changed.
      expect(await ask()).toBe(asked);
      expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
    });

    it.each<[string, (state: ReturnType<typeof confirming>["state"]) => void, Record<string, unknown>]>([
      ["its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), { name: "TxRevertedError" }],
      [
        "the relay refuses it",
        (s) =>
          void (globalThis.fetch = (async () => {
            s.posts += 1;
            return new Response(JSON.stringify({ ok: false, message: "refused" }), { status: 400 });
          }) as unknown as typeof fetch),
        { name: "MetaTransactionError", notSent: false },
      ],
    ])("fails as it failed when the second signature at that nonce fails and the permission doesn't show: %s", async (_, fail, failure) => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      fail(state);
      await expect(ask()).rejects.toMatchObject(failure);
      expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
    });

    it("keeps the nonce it signed when the relay refuses the second signature without saying it sent nothing", async () => {
      const { state, wallet, ask } = confirming();
      state.nonce = 5n;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = (async () => {
        state.posts += 1;
        return new Response(JSON.stringify({ ok: false, message: "refused" }), { status: 400 });
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toMatchObject({ name: "MetaTransactionError", notSent: false });
      // It may still run at that nonce: a node behind it tells nothing, and nothing is asked.
      state.nonce = 4n;
      await expect(ask()).rejects.toBeInstanceOf(OutcomeUnknownError);
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect([state.posts, nonces]).toEqual([2, ["5", "5"]]);
    });

    it("keeps the first one's nonce when the relay says it sent nothing of the second signature", async () => {
      const { state, wallet, ask } = confirming();
      state.nonce = 5n;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = (async () => {
        state.posts += 1;
        return new Response(JSON.stringify({ ok: false, not_sent: true, message: "refused" }), { status: 400 });
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
      // The first may still run at that nonce: a node behind it tells nothing, and nothing is asked.
      state.nonce = 4n;
      await expect(ask()).rejects.toBeInstanceOf(OutcomeUnknownError);
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect([state.posts, nonces]).toEqual([2, ["5", "5"]]);
    });

    it("asks for it as any other once the owner's nonce stayed below the one it signed for longer than a node lags", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { state, wallet, ask } = confirming();
        state.nonce = 5n;
        const relay = globalThis.fetch;
        globalThis.fetch = (async () => {
          state.posts += 1;
          throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch;
        await expect(ask()).rejects.toBeInstanceOf(TypeError);
        globalThis.fetch = relay;
        // A nonce the chain never reached (read from a node ahead, or reorganized away): the chain stays below it.
        state.nonce = 4n;
        vi.advanceTimersByTime(119_000);
        await expect(ask()).rejects.toBeInstanceOf(OutcomeUnknownError);
        vi.advanceTimersByTime(1_000);
        await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
        const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
        expect([state.posts, nonces]).toEqual([2, ["5", "4"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each<[string, (state: ReturnType<typeof confirming>["state"]) => void, string]>([
      ["its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED],
      ["the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), ""],
    ])("says the permission is there when it is asked for afresh at the lost one's nonce and fails because the first ran: %s", async (_, fail, asked) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { state, wallet, ask } = confirming();
        state.nonce = 5n;
        const relay = globalThis.fetch;
        globalThis.fetch = (async () => {
          state.posts += 1;
          throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch;
        await expect(ask()).rejects.toBeInstanceOf(TypeError);
        globalThis.fetch = relay;
        fail(state);
        // Past the limit the nonce reads 4, and 5 again by the time it is signed. The first runs at 5 meanwhile: the
        // permission shows once the second has failed.
        vi.advanceTimersByTime(120_000);
        let nonceReads = 0;
        Object.defineProperty(state, "nonce", { get: () => (nonceReads++ === 0 ? 4n : 5n) });
        let grantReads = 0;
        Object.defineProperty(state, "granted", { get: () => grantReads++ > 1 });
        expect(await ask()).toBe(asked);
        const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
        expect([state.posts, nonces]).toEqual([2, ["5", "5"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each<[string, string, (state: ReturnType<typeof confirming>["state"]) => void, string, string[], number]>([
      ["declines it", "its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED, ["5", "5"], 2],
      ["declines it", "the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), "", ["5", "5"], 2],
      ["is told the relay sent nothing", "its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED, ["5", "4", "5"], 3],
      ["is told the relay sent nothing", "the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), "", ["5", "4", "5"], 3],
    ])(
      "keeps the lost one's nonce when an attempt past the limit %s, so a later signature at it that fails because the first ran says the permission is there: %s",
      async (first, _, fail, asked, nonces, posts) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const { state, wallet, ask } = confirming();
          state.nonce = 5n;
          const relay = globalThis.fetch;
          globalThis.fetch = (async () => {
            state.posts += 1;
            throw new TypeError("Failed to fetch");
          }) as unknown as typeof fetch;
          await expect(ask()).rejects.toBeInstanceOf(TypeError);
          // Past the limit the nonce reads 4, and that attempt ends with nothing sent.
          vi.advanceTimersByTime(120_000);
          state.nonce = 4n;
          if (first === "declines it") {
            globalThis.fetch = relay;
            wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
            await expect(ask()).rejects.toMatchObject({ code: 4001 });
          } else {
            globalThis.fetch = (async () => {
              state.posts += 1;
              return new Response(JSON.stringify({ ok: false, not_sent: true, message: "refused" }), { status: 400 });
            }) as unknown as typeof fetch;
            await expect(ask()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
          }
          // The next call reads 5 and signs there. The first runs at 5 meanwhile: the permission shows once this one failed.
          globalThis.fetch = relay;
          fail(state);
          state.nonce = 5n;
          let grantReads = 0;
          Object.defineProperty(state, "granted", { get: () => grantReads++ > 0 });
          expect(await ask()).toBe(asked);
          const signed = (wallet.signed as { message: { nonce: unknown } }[]).map((entry) => String(entry.message.nonce));
          expect([state.posts, signed]).toEqual([posts, nonces]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    /** A lost permission at nonce 5, and the limit past: what the next call reads is up to the test. */
    async function lostAtFive() {
      const harness = confirming();
      const { state, ask } = harness;
      state.nonce = 5n;
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      vi.advanceTimersByTime(120_000);
      return { ...harness, relay };
    }

    /** Makes every read of the owner's nonce fail, counting them. */
    function nonceDown(state: ReturnType<typeof confirming>["state"]) {
      const reads = { count: 0 };
      Object.defineProperty(state, "nonce", {
        get: () => {
          reads.count += 1;
          throw new Error("The node didn't answer.");
        },
      });
      return reads;
    }

    it("lets a permission that shows through while the owner's nonce can't be read, with a lost one kept past the limit, and forgets that one", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { state, wallet, ask } = await lostAtFive();
        // The nonce reads 4, and the owner declines: the lost one is kept.
        state.nonce = 4n;
        wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
        await expect(ask()).rejects.toMatchObject({ code: 4001 });
        // The first one lands, while the node can't read the owner's nonce.
        state.granted = true;
        const reads = nonceDown(state);
        expect(await ask()).toBeNull();
        // Forgotten: the next call reads the permission alone.
        reads.count = 0;
        expect(await ask()).toBeNull();
        expect([reads.count, state.posts]).toEqual([0, 1]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("forgets a lost one kept below its nonce once the permission shows, so a later failed nonce read doesn't hold it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { state, ask } = await lostAtFive();
        // The nonce reads 4 with the permission missing, and the permission shows on the read after.
        state.nonce = 4n;
        let grantReads = 0;
        Object.defineProperty(state, "granted", { get: () => grantReads++ > 0 });
        expect(await ask()).toBeNull();
        const reads = nonceDown(state);
        expect(await ask()).toBeNull();
        expect([reads.count, state.posts]).toEqual([0, 1]);
      } finally {
        vi.useRealTimers();
      }
    });

    // `before`: the permission's reads before the call at 5 signs. A record kept at 4 adds one.
    it.each<[string, string, (state: ReturnType<typeof confirming>["state"]) => void, string, number]>([
      ["the relay refuses it", "its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED, 1],
      ["the relay refuses it", "the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), "", 1],
      ["its receipt reverts", "its receipt reverts", (s) => Object.assign(s, { pending: false, reverted: true }), RELAYED, 0],
      ["its receipt reverts", "the relay refuses it", (s) => void (globalThis.fetch = refusing(s)), "", 0],
    ])(
      "says the permission is there when an attempt past the limit at a lower nonce %s, and the next, at the lost one's, fails because the first ran: %s",
      async (second, _, fail, asked, before) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const { state, wallet, ask, relay } = await lostAtFive();
          // A node behind reads 4: that one is sent, and fails.
          state.nonce = 4n;
          if (second === "the relay refuses it") {
            globalThis.fetch = refusing(state);
            await expect(ask()).rejects.toMatchObject({ name: "MetaTransactionError" });
          } else {
            Object.assign(state, { pending: false, reverted: true });
            await expect(ask()).rejects.toMatchObject({ name: "TxRevertedError" });
            Object.assign(state, { pending: true, reverted: false });
          }
          // The next call reads 5 and signs there. The first runs at 5 meanwhile: the permission shows once this one failed.
          globalThis.fetch = relay;
          fail(state);
          state.nonce = 5n;
          let grantReads = 0;
          Object.defineProperty(state, "granted", { get: () => grantReads++ > before });
          expect(await ask()).toBe(asked);
          const signed = (wallet.signed as { message: { nonce: unknown } }[]).map((entry) => String(entry.message.nonce));
          expect([state.posts, signed]).toEqual([3, ["5", "4", "5"]]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("asks for it as any other once the owner's nonce is past it", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      // Another meta-transaction of the owner's ran: the first can never run now.
      state.nonce = 1n;
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect(nonces).toEqual(["0", "1"]);
    });

    it("forgets the lost one once the owner's nonce is past it, so a node behind it later doesn't hold the permission", async () => {
      const { state, wallet, ask } = confirming();
      state.nonce = 5n;
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      globalThis.fetch = relay;
      // Another meta-transaction of the owner's ran, and the owner declines this attempt.
      state.nonce = 6n;
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await expect(ask()).rejects.toMatchObject({ code: 4001 });
      // A node behind reads 4 right after: nothing of the lost one is left to keep it unknown.
      state.nonce = 4n;
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const signed = (wallet.signed as { message: { nonce: unknown } }[]).map((entry) => String(entry.message.nonce));
      expect([state.posts, signed]).toEqual([2, ["5", "4"]]);
    });

    it("asks for it again after a second lost answer, or a declined second signature, at the same nonce", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      await expect(ask()).rejects.toBeInstanceOf(TypeError);
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await expect(ask()).rejects.toMatchObject({ code: 4001 });
      globalThis.fetch = relay;
      await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
      const nonces = (wallet.signed as { message: { nonce: unknown } }[]).map((signed) => String(signed.message.nonce));
      expect([state.posts, nonces]).toEqual([3, ["0", "0", "0"]]);
    });

    it("lets it through once the permission shows", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;
      await ask().catch(() => {});
      globalThis.fetch = relay;
      state.granted = true;
      expect(await ask()).toBeNull();
      expect(wallet.signed).toHaveLength(1);
    });

    it("keeps nothing when the relay says it sent nothing", async () => {
      const { state, wallet, ask } = confirming();
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => {
        state.posts += 1;
        return new Response(JSON.stringify({ ok: false, not_sent: true, message: "refused" }), { status: 400 });
      }) as unknown as typeof fetch;
      await expect(ask()).rejects.toMatchObject({ name: "MetaTransactionError", notSent: true });
      globalThis.fetch = relay;
      await ask().catch(() => {});
      expect([state.posts, wallet.signed.length]).toEqual([2, 2]);
    });

    it("keeps one a disconnected wallet may have sent on Ethereum while the owner has a transaction waiting at the node", async () => {
      const { state, wallet, ask } = confirming(CHAIN.ETHEREUM);
      const request = wallet.request.bind(wallet);
      let sends = 0;
      wallet.request = async (args) => {
        if (args.method === "eth_sendTransaction" && sends++ === 0) throw Object.assign(new Error("Disconnected"), { code: 4900 });
        return request(args);
      };
      await expect(ask()).rejects.toMatchObject({ code: 4900 });
      Object.assign(state.counts, { latest: 7, pending: 8 });
      await expect(ask()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: false });
      expect(sends).toBe(1);
      // Nothing of the owner's waits any more, and the permission doesn't show: it is asked for again.
      state.counts.latest = 8;
      await ask().catch(() => {});
      expect([sends, wallet.sent.length]).toEqual([2, 1]);
    });

    it("reports a reverted permission on Ethereum even when the permission shows after it, since no meta-transaction took its place", async () => {
      const { state, ask } = confirming(CHAIN.ETHEREUM);
      Object.assign(state, { pending: false, reverted: true });
      let grantReads = 0;
      Object.defineProperty(state, "granted", { get: () => grantReads++ > 0 });
      await expect(ask()).rejects.toMatchObject({ name: "TxRevertedError" });
    });

    it("keeps nothing when the wallet declined", async () => {
      const { state, wallet, ask } = confirming(CHAIN.ETHEREUM);
      // Another transaction of the owner's waits at the node: a record kept by mistake wouldn't end at once.
      Object.assign(state.counts, { latest: 7, pending: 8 });
      const request = wallet.request.bind(wallet);
      let sends = 0;
      wallet.request = async (args) => {
        if (args.method === "eth_sendTransaction" && sends++ === 0) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        return request(args);
      };
      await ask().catch(() => {});
      await ask().catch(() => {});
      expect([sends, wallet.sent.length]).toEqual([2, 1]);
    });
  });

  it.each<[string, () => Promise<void>]>([
    ["throws", () => Promise.reject(new Error("The listing changed."))],
    ["never answers", () => new Promise<void>(() => {})],
  ])("asks nothing when the read before asking %s, and lets the next decision on the permission ask", async (_, beforeAsk) => {
    const { state, wallet, ask } = confirming();
    const wait = { ...noWait, readTimeoutMs: 20 };
    await expect(ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait, account: wallet.address, beforeAsk })).rejects.toBeInstanceOf(Error);
    expect([state.posts, wallet.signed.length]).toEqual([0, 0]);
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it("binds the send to the owner it read first, with no account given, and keeps nothing under that owner", async () => {
    const { state, wallet, ask } = confirming();
    const other = fakeWallet({ key: `0x${"7".repeat(64)}` });
    const request = wallet.request.bind(wallet);
    let reads = 0;
    // The wallet is on the owner when asked first, and on another account from then on.
    wallet.request = async (args) => (args.method === "eth_accounts" && reads++ > 0 ? [other.address] : request(args));
    await expect(ensureApproval({ review: reviewAttempt(), provider: wallet, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([state.posts, wallet.signed.length]).toEqual([0, 0]);
    wallet.request = request;
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: RELAYED });
    expect([state.posts, wallet.signed.length]).toEqual([1, 1]);
  });

  it("asks for no second fee on Ethereum while the first may still confirm", async () => {
    const { wallet, ask } = confirming(CHAIN.ETHEREUM);
    const first = await ask().catch((e: unknown) => e);
    expect(first).toMatchObject({ name: "TxPendingError" });
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: (first as { txHash: string }).txHash });
    expect(wallet.sent).toHaveLength(1);
  });
});

describe("meta-transactions", () => {
  it("signs the MetaTransaction type the marketplace hashes, and normalizes a Ledger v", () => {
    const hash = keccak256(toBytes("MetaTransaction(uint256 nonce,address from,bytes functionData)"));
    expect(hash).toBe(typeHash("META_TRANSACTION_TYPEHASH"));
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    const typed = metaTransactionTypedData(market, "offchain", "0x00000000000000000000000000000000000000b0", 7n, "0x1234");
    expect(Object.keys(typed.message)).toEqual(["nonce", "from", "functionData"]);
    expect(hashTypedData(typed as never)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(normalizeV(0)).toBe(27);
    expect(normalizeV(28)).toBe(28);
    const sig = `0x${"11".repeat(32)}${"22".repeat(32)}01` as Hex;
    const data = executeMetaTransactionData("offchain", "0x00000000000000000000000000000000000000b0", sig, "0x1234");
    expect(data.slice(0, 10)).toBe("0xd8ed1acc");
    expect(data).toContain(`${"22".repeat(32)}1c`);
    const collectionData = executeMetaTransactionData("collection", "0x00000000000000000000000000000000000000b0", sig, "0x1234");
    expect(collectionData.slice(0, 10)).toBe("0x0c53c51c");
    expect(encodeAbiParameters([{ type: "uint8" }], [28])).toBe(`0x${"0".repeat(62)}1c`);
  });
});
