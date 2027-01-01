// @vitest-environment jsdom
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { readFileSync } from "node:fs";
import { resetAttemptsForTests } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { ReviewEndedError } from "@shop/model/review";
import { join } from "node:path";

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { concat, decodeFunctionData, encodeAbiParameters, keccak256, recoverTypedDataAddress, toBytes, type Hex } from "viem";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AuthIdentity } from "@web-core/auth/identity";
import { CHAIN } from "@shop/model/chain";
import { refusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { BOOK } from "@shop/payment/fixtures";
import { COUPON_MANAGER_ABI, COUPON_MANAGERS, MARKETPLACE_ABI, latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import type { NftResult } from "@catalyst-api/market/NftResult";
import { invalidateAfterPurchase } from "@shop/checkout/lib/after-purchase";
import { myLandKey } from "@shop/land/my-land";
import type { MyAsset, MyAssetsCategory } from "@shop/market/lib/api";
import { cancelTrade, createPrimaryUsdPeggedListing, GaslessCancelFailedError, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { EarlierMayRunError, OutcomeUnknownError, WalletAccountChangedError } from "../../market/lib/tx";
import type { Exit } from "@shop/checkout/chain/attempts";
import { tryingAgain } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { SIGNATURES_ABI } from "@shop/market/lib/signatureKeys";
import { issueTokens } from "./issue";
import { fakeChain, fakeShop, fakeWallet, noWait } from "../../market/testing";
import { fetchCreatorCollections, fetchPublishableItems, isPublishable, RARITY_MAX_SUPPLY } from "@shop/market/publishableInventory";
import { builderInventoryReads } from "./builder";
import { fetchCreatorSaleState } from "@shop/market/collections";
import { sanitizeCollectionName } from "@shop/discovery/api";
import {
  collectionsRoot,
  couponTypes,
  createCollectionSale,
  encodeCouponData,
  endSale,
  findCouponContracts,
  getCouponContracts,
  liveSaleStatus,
  postCoupon,
  SaleInputError,
  UNCAPPED_USES,
  validateSaleTerms,
  type CreatorSale,
} from "./coupons";
import { buildEntity, hashV1, signEntityId } from "@/data/lib/catalyst/deployment";
import { DEFAULT_CAPABILITIES, myStoreAccess, myStoreAccessWith, parseAddressList, setShopCapabilities, shopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";
import { countConfirmations, fetchImportable, ImportRestrictedError, importListing, OldListingChangedError, postListingWithRetry, prepareImportRow, RelistFailedError, type ImportItem } from "./import";
import { myAssetsKey, patchManageCaches, type ManagePatch } from "./manage-cache";
import { parcelResult, saleOrder } from "../../land/fixtures";
import { stubClient } from "../../land/testkit";
import type { ShopSigner } from "@shop/api/signer";
import { standardLeafHash, standardMerkleRoot } from "./merkle";
import { fetchSellerSales } from "@shop/market/sales";
import { buildStoreMetadata, draftFromStore, emptyStore, isValidLink, storeUrn } from "@shop/market/creatorStore";
import { fetchStore, saveStore } from "./store";

const FIXTURES = join(__dirname, "../../../../../../../services/catalyst/tests/fixtures/shop/offchain-marketplace-contract@87350c63e/derived");
const eip712 = JSON.parse(readFileSync(join(FIXTURES, "eip712.json"), "utf8")) as { typeHashes: { constant: string; computed: string }[] };
const selectors = JSON.parse(readFileSync(join(FIXTURES, "selectors.json"), "utf8")) as Record<string, { functions: Record<string, string> }>;

const NOW = 1_760_000_000_000;
const DAY = 86_400_000;
const originalFetch = globalThis.fetch;
let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  resetAttemptsForTests();
  restore = null;
  globalThis.fetch = originalFetch;
  setShopCapabilities(null);
});

describe("the collections Merkle root (OpenZeppelin StandardMerkleTree)", () => {
  const A = "0x4c09495cd2d4e3d3fa2808eb655d013de426157b";
  const B = "0xb0d0d31910da4a14d4e05a9d51b6e9a99a85d676";
  const C = "0x0000000000000000000000000000000000000c11";

  it("a single collection's root is its double-hashed leaf", () => {
    expect(collectionsRoot([A])).toBe(keccak256(keccak256(encodeAbiParameters([{ type: "address" }], [A]))));
  });

  it("is the same root whatever the order, casing or duplicates", () => {
    expect(collectionsRoot([B.toUpperCase().replace("0X", "0x"), A, A])).toBe(collectionsRoot([A, B]));
    expect(() => collectionsRoot([])).toThrow(SaleInputError);
  });

  it("every leaf proves into the root with sorted-pair hashing (what the contract verifies)", () => {
    const leaves = [A, B, C].map((c) => standardLeafHash(["address"], [c])).sort();
    const root = standardMerkleRoot([[A], [B], [C]], ["address"]);
    const pair = (x: Hex, y: Hex) => keccak256(concat([x, y].sort()));
    // OZ makeMerkleTree: sorted leaves fill the heap from its end, so the two smallest pair first.
    expect(root).toBe(pair(pair(leaves[0] as Hex, leaves[1] as Hex), leaves[2] as Hex));
    const proofOf = (leaf: Hex) => (leaf === leaves[2] ? [pair(leaves[0] as Hex, leaves[1] as Hex)] : [leaves[leaf === leaves[0] ? 1 : 0] as Hex, leaves[2] as Hex]);
    for (const leaf of leaves as Hex[]) expect(proofOf(leaf).reduce((acc, sib) => pair(acc, sib), leaf)).toBe(root);
  });
});

describe("creator sales (coupons)", () => {
  it("signs the Coupon type the CouponManager hashes, recoverably, with the V3 manager's domain", async () => {
    const hash = (types: ReturnType<typeof couponTypes>) => {
      const one = (name: keyof typeof types) => `${name}(${types[name].map((f) => `${f.type} ${f.name}`).join(",")})`;
      return keccak256(toBytes(one("Coupon") + one("Checks") + one("ExternalCheck")));
    };
    expect(hash(couponTypes())).toBe(eip712.typeHashes.find((t) => t.constant === "COUPON_TYPE_HASH")!.computed);
    const wallet = fakeWallet();
    const sale = await createCollectionSale(
      { review: freshReview(), provider: wallet, chainId: CHAIN.POLYGON, collections: [BOOK.collection], discountPct: 30, endsAtMs: NOW + 7 * DAY },
      { now: () => NOW, salt: () => `0x${"cd".repeat(32)}`, readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 1 }) },
    );
    expect(sale).toMatchObject({ discount: 300_000, discountType: 1, network: "MATIC", collections: [BOOK.collection] });
    expect(sale.checks.uses).toBe(UNCAPPED_USES);
    const signed = wallet.signed[0] as { domain: { verifyingContract: string } };
    expect(signed.domain.verifyingContract).toBe(COUPON_MANAGERS.v3[CHAIN.POLYGON]!.address);
    const contracts = getCouponContracts(CHAIN.POLYGON)!;
    const { couponTypedValues, couponDomain } = await import("./coupons");
    const signer = await recoverTypedDataAddress({
      domain: couponDomain(CHAIN.POLYGON, contracts),
      types: couponTypes(),
      primaryType: "Coupon",
      message: couponTypedValues(sale.checks, sale.couponAddress, encodeCouponData(sale.discount, collectionsRoot(sale.collections))),
      signature: sale.signature as Hex,
    } as never);
    expect(signer.toLowerCase()).toBe(wallet.address);
  });

  it("asks for no discount once the wallet moves while the signature indexes are read", async () => {
    for (const named of [true, false]) {
      const wallet = fakeWallet();
      const account = named ? wallet.address : undefined;
      const readIndexes = async () => ((wallet.address = BOOK.reseller), { contractSignatureIndex: 0, signerSignatureIndex: 1 });
      const sale = createCollectionSale({ review: freshReview(), provider: wallet, account, chainId: CHAIN.POLYGON, collections: [BOOK.collection], discountPct: 30, endsAtMs: NOW + DAY }, { now: () => NOW, readIndexes });
      await expect(sale).rejects.toMatchObject({ name: "WalletAccountChangedError" });
      expect(wallet.signed).toHaveLength(0);
    }
  });

  it("refuses terms the contract or the product would refuse before signing", () => {
    const base = { collections: [BOOK.collection], discountPct: 30, endsAtMs: NOW + DAY };
    const problem = (terms: object) => {
      try {
        validateSaleTerms({ ...base, ...terms }, NOW);
        return null;
      } catch (e) {
        return (e as SaleInputError).problem;
      }
    };
    expect(problem({})).toBeNull();
    expect(problem({ discountPct: 4 })).toBe("pct");
    expect(problem({ discountPct: 71 })).toBe("pct");
    expect(problem({ endsAtMs: NOW })).toBe("window");
    expect(problem({ endsAtMs: NOW + 31 * DAY })).toBe("duration");
    expect(problem({ uses: 0 })).toBe("uses");
    expect(problem({ collections: [] })).toBe("collections");
  });

  describe("ending a sale after a try whose answer was lost", () => {
    const manager = COUPON_MANAGERS.v2[CHAIN.POLYGON]!.address;
    const saleOf = (signer: string, over: Partial<CreatorSale> = {}): CreatorSale => ({
      id: "c1", signer, chainId: CHAIN.POLYGON, network: "MATIC",
      checks: { uses: 10, expiration: NOW + DAY, effective: NOW, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      couponManager: manager, couponAddress: "0xc914507fe297b2dddd1232ac3a8903f1c125e794", discountType: 1, discount: 200_000, root: `0x${"11".repeat(32)}`,
      collections: [BOOK.collection], signature: `0x${"22".repeat(65)}`, createdAt: NOW, state: null, status: "active", ...over,
    });
    /** The first send is lost; `over()`: the chain has the sale as ended. */
    async function lostOnce() {
      const wallet = fakeWallet();
      const request = wallet.request.bind(wallet);
      let asked = 0;
      let over = false;
      wallet.request = (async (args: { method: string }) => {
        if (args.method === "eth_sendTransaction" && asked++ === 0) throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 });
        return request(args as never);
      }) as typeof wallet.request;
      restore = fakeChain({ contracts: { [manager]: { abi: SIGNATURES_ABI, answer: () => over } } });
      const end = (sale: CreatorSale, exit?: Exit) => endSale({ review: tryingAgain(freshReview(), exit), provider: wallet, sale, wait: noWait });
      const sale = saleOf(wallet.address);
      await expect(end(sale)).rejects.toThrow();
      return { wallet, sale, end, asked: () => asked, over: () => (over = true) };
    }
    const stopped = async (sent: Promise<unknown>) => (await sent.catch((e: unknown) => e)) as EarlierMayRunError;

    it("sends nothing until its creator chooses to, then once, and says it may be paid for twice", async () => {
      const { sale, end, asked } = await lostOnce();
      const { exit } = await stopped(end(sale));
      expect([exit?.pays, asked()]).toEqual([true, 1]);
      expect(await end(sale, exit)).toMatch(/^0x/);
      expect(asked()).toBe(2);
    });

    it("finds it ended on the chain and sends nothing, before the warning and after it", async () => {
      const first = await lostOnce();
      const { exit } = await stopped(first.end(first.sale));
      first.over();
      expect(await first.end(first.sale)).toBeNull();
      expect(await first.end(first.sale, exit)).toBeNull();
      expect(first.asked()).toBe(1);
    });

    it("isn't chosen for another sale", async () => {
      const { sale, end, wallet } = await lostOnce();
      const { exit } = await stopped(end(sale));
      const other = saleOf(wallet.address, { id: "c2", root: `0x${"33".repeat(32)}`, signature: `0x${"44".repeat(65)}` });
      const request = wallet.request;
      wallet.request = (async (args: { method: string }) => (args.method === "eth_sendTransaction" ? Promise.reject(Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 })) : request(args as never))) as typeof wallet.request;
      await expect(end(other)).rejects.toThrow();
      wallet.request = request;
      expect(await stopped(end(other, exit))).toBeInstanceOf(EarlierMayRunError);
      expect(wallet.sent).toHaveLength(0);
    });
  });

  it("ends a sale on the manager it was signed against, and refuses an unknown manager", async () => {
    const wallet = fakeWallet();
    restore = fakeChain({});
    const sale: CreatorSale = {
      id: "c1",
      signer: wallet.address,
      chainId: CHAIN.POLYGON,
      network: "MATIC",
      checks: { uses: 10, expiration: NOW + DAY, effective: NOW, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      couponManager: COUPON_MANAGERS.v2[CHAIN.POLYGON]!.address,
      couponAddress: "0xc914507fe297b2dddd1232ac3a8903f1c125e794",
      discountType: 1,
      discount: 200_000,
      root: `0x${"11".repeat(32)}`,
      collections: [BOOK.collection],
      signature: `0x${"22".repeat(65)}`,
      createdAt: NOW,
      state: null,
      status: "active",
    };
    await expect(endSale({ review: freshReview(), provider: wallet, sale: { ...sale, signer: BOOK.reseller }, wait: noWait })).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    expect(wallet.sent).toHaveLength(0);
    await endSale({ review: freshReview(), provider: wallet, sale, wait: noWait });
    expect(wallet.sent[0]!.to).toBe(COUPON_MANAGERS.v2[CHAIN.POLYGON]!.address);
    expect(wallet.sent[0]!.data.slice(0, 10)).toBe(selectors.CouponManager!.functions[Object.keys(selectors.CouponManager!.functions).find((k) => k.startsWith("cancelSignature("))!]);
    expect(decodeFunctionData({ abi: COUPON_MANAGER_ABI, data: wallet.sent[0]!.data }).functionName).toBe("cancelSignature");
    expect(findCouponContracts(CHAIN.POLYGON, "0x0000000000000000000000000000000000000001")).toBeNull();
    await expect(endSale({ review: freshReview(), provider: wallet, sale: { ...sale, couponManager: "0x0000000000000000000000000000000000000001" } })).rejects.toThrow(/not one this build knows/);
    expect(liveSaleStatus({ ...sale, status: "active" }, NOW + 2 * DAY)).toBe("ended");
    expect(liveSaleStatus({ ...sale, checks: { ...sale.checks, effective: NOW + DAY } }, NOW)).toBe("scheduled");
    expect(liveSaleStatus({ ...sale, status: "cancelled" }, NOW)).toBe("cancelled");
  });
});

function importItem(listingType: "primary" | "secondary", over: Partial<ImportItem> = {}): ImportItem {
  return {
    oldTradeId: "old-1",
    listingType,
    contractAddress: BOOK.collection,
    itemId: listingType === "primary" ? "7" : null,
    tokenId: listingType === "secondary" ? "42" : null,
    name: "Neon Jacket",
    thumbnail: "",
    rarity: "rare",
    category: "wearable",
    wearableCategory: "upper_body",
    manaWei: "3000000000000000000",
    available: 25,
    network: "MATIC",
    chainId: CHAIN.POLYGON,
    suggestedCredits: 15,
    ...over,
  };
}

/** A creator's classic MANA order of `itemId`, as the importable list shows item 7 at 3 MANA: the old listing an import takes down. */
/** `classicOrder`, signed by `wallet` as it reads: a creator's MANA listing of an item, as the import finds it. */
async function signedClassicOrder(wallet: ReturnType<typeof fakeWallet>, itemId = "7"): Promise<Trade> {
  const { tradeTypedData } = await import("../../market/lib/trades");
  const order = await classicOrder(wallet, itemId);
  const typed = tradeTypedData(order, latestOffChainMarketplace(CHAIN.POLYGON));
  const json = JSON.stringify({ ...typed, types: { EIP712Domain: [], ...typed.types } }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  return { ...order, signature: (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, json] } as never)) as string };
}

async function classicOrder(wallet: ReturnType<typeof fakeWallet>, itemId = "7"): Promise<Trade> {
  const signed = await createPrimaryUsdPeggedListing({ review: freshReview(), provider: wallet, item: { contractAddress: BOOK.collection, itemId, chainId: CHAIN.POLYGON }, usdCents: 50, expiresAtMs: Date.now() + DAY }, { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) });
  const mana = { ...signed.received[0]!, assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(CHAIN.POLYGON).address, amount: "3000000000000000000" } as Trade["received"][number];
  return { ...signed, id: "old-1", contract: latestOffChainMarketplace(CHAIN.POLYGON).address, received: [mana] };
}

describe("listing import is restricted to eligible primary inventory", () => {
  it("splits creations from owned tokens and prices only creations, from the server's credit quote", async () => {
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v3\/catalog\/importable$/,
        reply: () => ({ body: { data: [importItem("primary"), importItem("secondary")].map(({ suggestedCredits: _s, ...l }) => l) } }),
      },
      { method: "POST", path: /^\/v1\/credit-quotes$/, reply: ({ body }) => ({ body: { items: [], amounts: (body as { amounts: string[] }).amounts.map(() => "15") } }) },
    ]);
    const { creations, owned } = await fetchImportable(BOOK.creator, shop.client);
    expect(creations.map((c) => c.suggestedCredits)).toEqual([15]);
    expect(owned).toHaveLength(1);
    expect(owned[0]!.suggestedCredits).toBeNull();
    expect(shop.requests[1]!.body).toEqual({ amounts: ["3000000000000000000"] });
  });

  describe("what it tells of the old listing's cancellation", () => {
    const HASH = `0x${"a".repeat(64)}`;
    /** What `fakeWallet` answers its first send with. */
    const SENT = `0x${"1".padStart(64, "0")}`;
    const answered = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
    const noAnswer = async () => {
      throw new TypeError("Failed to fetch");
    };
    const no = Object.assign(new Error("User rejected"), { code: 4001 });

    it.each<[string, { relay?: () => Promise<Response>; declines?: string; reverts?: boolean; relayOnly?: boolean; paid?: "cancellation"; endsOnceSigned?: boolean }, string[]]>([
      ["signs, the relay answers nothing sure and they decline to read the network", { relay: answered(null, 502), declines: "eth_chainId" }, ["may-be-sent"]],
      ["signs, and the relay fails saying what a wallet would", { relay: answered({ message: "User rejected" }, 502) }, ["may-be-sent"]],
      ["signs, and the relay's answer is lost with a revert's name", { relay: () => Promise.reject(Object.assign(new Error("lost"), { name: "TxRevertedError" })) }, ["may-be-sent"]],
      ["declines to sign", { declines: "eth_signTypedData_v4" }, []],
      ["signs, and the relay never answers", { relay: noAnswer }, ["may-be-sent"]],
      ["signs, and the relay sends nothing", { relay: answered({ ok: false, error: "relay_disabled", not_sent: true }, 503) }, ["may-be-sent", "not-sent"]],
      ["chooses to pay the fee, and declines it in the wallet", { paid: "cancellation", declines: "eth_sendTransaction" }, ["may-be-sent", "not-sent"]],
      ["signs in-app, and the relay says it sent nothing", { relay: answered({ ok: false, error: "quota_reached", not_sent: true }, 429), relayOnly: true }, ["may-be-sent", "not-sent"]],
      ["signs in-app, and the relay refuses without saying so", { relay: answered({ ok: false, error: "quota_reached" }, 429), relayOnly: true }, ["may-be-sent"]],
      ["signs in-app, and the review ends before the relay is handed it", { relay: noAnswer, relayOnly: true, endsOnceSigned: true }, ["may-be-sent", "not-sent"]],
      ["chooses to pay the fee, and what the wallet sends reverts", { paid: "cancellation", reverts: true }, ["may-be-sent", "not-sent"]],
      ["chooses to pay the fee, and it is confirmed", { paid: "cancellation" }, ["may-be-sent", "confirmed"]],
      ["signs, and it reverts", { relay: answered({ ok: true, txHash: HASH }), reverts: true }, ["may-be-sent", "not-sent"]],
      ["signs in-app, relay only, and it reverts", { relay: answered({ ok: true, txHash: HASH }), reverts: true, relayOnly: true }, ["may-be-sent", "not-sent"]],
      ["signs, and it is confirmed", { relay: answered({ ok: true, txHash: HASH }) }, ["may-be-sent", "confirmed"]],
    ])("when the creator %s", async (_, { relay = noAnswer, declines, reverts, relayOnly, paid, endsOnceSigned }, expected) => {
      const wallet = fakeWallet();
      const market = latestOffChainMarketplace(CHAIN.POLYGON);
      restore = fakeChain({
        contracts: {
          [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
          [BOOK.collection]: { abi: (await import("@shop/market/lib/contracts")).COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? true : 0n) },
        },
        reverted: new Set(reverts ? [HASH, SENT] : []),
      });
      const old = await classicOrder(wallet);
      const shop = fakeShop([
        { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market.address } } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 500, body: { ok: false, message: "down" } }) },
      ]);
      const { setShopClient } = await import("@shop/api/document-client");
      setShopClient(shop.client);
      globalThis.fetch = relay as typeof fetch;
      if (declines) wallet.failNext(declines, no);
      const steps: string[] = [];
      try {
        await expect(importListing(importItem("primary"), 15, { review: freshReview(() => !(endsOnceSigned && steps.length > 0)), provider: wallet, relayOnly, paid, wait: noWait, sleep: async () => {}, onCancellation: (s) => steps.push(s) })).rejects.toBeInstanceOf(Error);
      } finally {
        setShopClient(null);
      }
      expect(steps).toEqual(expected);
    });

    it("without changing what the wallet is asked or answers", async () => {
      const wallet = fakeWallet();
      const market = latestOffChainMarketplace(CHAIN.POLYGON);
      restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
      const old = await classicOrder(wallet);
      const { setShopClient } = await import("@shop/api/document-client");
      const trade = { ...old, id: "old-1", contract: market.address };
      setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: trade } }) }]).client);
      const posted: string[] = [];
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        posted.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, string] } }).transactionData.params[1]);
        throw new TypeError("Failed to fetch");
      }) as typeof fetch;
      const asked: { args: unknown; answer: unknown; self: unknown }[] = [];
      const provider = {
        async request(this: unknown, args: { method: string; params?: unknown[] }) {
          const answer = await wallet.request(args);
          asked.push({ args, answer, self: this });
          return answer;
        },
      };
      const cancel = async (run: () => Promise<unknown>) => {
        asked.length = 0;
        await expect(run()).rejects.toMatchObject({ name: "GaslessCancelFailedError", original: { message: expect.stringContaining("Failed to fetch") as string } });
        return asked.map(({ args, answer, self }) => ({ args, answer, own: self === provider }));
      };
      try {
        const through = await cancel(() => importListing(importItem("primary"), 15, { review: freshReview(), provider, wait: noWait, onCancellation: () => {} }));
        const straight = await cancel(() => cancelTrade({ review: freshReview(), provider, trade, wait: noWait }));
        expect(through).toEqual(straight);
        expect(through.every((r) => r.own)).toBe(true);
        expect(posted[0]).toBe(posted[1]);
      } finally {
        setShopClient(null);
      }
    });

    it.each([
      ["through the wallet itself, reporting nothing", true, 0],
      ["through the new listing's binding, which would report it", false, 1],
    ])("%s, for a browser wallet", async (_, direct, reported) => {
      const wallet = fakeWallet();
      const market = latestOffChainMarketplace(CHAIN.POLYGON);
      restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
      const trade = await classicOrder(wallet);
      const shop = fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: trade } }) }]);
      const { setShopClient } = await import("@shop/api/document-client");
      const { confirmIntent, intentProvider } = await import("@shop/market/lib/intentProvider");
      const { setIntentMismatchReporter } = await import("@shop/market/lib/intentReports");
      setShopClient(shop.client);
      globalThis.fetch = noAnswer as typeof fetch;
      const reports: unknown[] = [];
      setIntentMismatchReporter((r) => reports.push(r));
      const listing = confirmIntent({
        kind: "listing",
        account: wallet.address,
        chainId: CHAIN.POLYGON,
        asset: { kind: "item", contract: BOOK.collection, itemId: 7n },
        price: { kind: "usdPegged", wei: 1n },
        beneficiary: wallet.address,
        uses: 1,
        expiresAtMs: Date.now() + DAY,
      });
      try {
        const provider = intentProvider(wallet, listing, () => true);
        await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider, wallet: direct ? wallet : undefined, wait: noWait })).rejects.toBeInstanceOf(GaslessCancelFailedError);
        expect(reports).toHaveLength(reported);
      } finally {
        setIntentMismatchReporter(null);
        setShopClient(null);
      }
    });

    it.each([
      ["when a wallet that pays its own gas declines", no],
      ["when the page refused before that wallet got it", new WalletAccountChangedError()],
      ["when the page found that wallet on another network first", refusedBeforeWallet(new WrongNetworkError(137, 1))],
    ])("%s", async (_what, refusal) => {
      const wallet = fakeWallet({ chainId: 1 });
      const market = latestOffChainMarketplace(CHAIN.ETHEREUM);
      restore = fakeChain({ contracts: { [latestOffChainMarketplace(CHAIN.POLYGON).address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
      const old = await classicOrder(wallet);
      const shop = fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", chainId: CHAIN.ETHEREUM, contract: market.address, received: [{ ...old.received[0]!, contractAddress: manaToken(CHAIN.ETHEREUM).address }] } } }) }]);
      const { setShopClient } = await import("@shop/api/document-client");
      setShopClient(shop.client);
      wallet.failNext("eth_sendTransaction", refusal);
      const steps: string[] = [];
      try {
        await expect(importListing(importItem("primary", { chainId: CHAIN.ETHEREUM, network: "ETHEREUM" }), 15, { review: freshReview(), provider: wallet, wait: noWait, onCancellation: (s) => steps.push(s) })).rejects.toBe(refusal);
      } finally {
        setShopClient(null);
      }
      expect(steps).toEqual(["may-be-sent", "not-sent"]);
    });
  });

  it("refuses a secondary token BEFORE touching its live listing: no read, no cancel, no signature", async () => {
    const wallet = fakeWallet();
    const shop = fakeShop([]);
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(shop.client);
    try {
      await expect(importListing(importItem("secondary"), 15, { review: freshReview(), provider: wallet, wait: noWait })).rejects.toBeInstanceOf(ImportRestrictedError);
    } finally {
      setShopClient(null);
    }
    expect(shop.requests).toHaveLength(0);
    expect(wallet.signed).toHaveLength(0);
    expect(wallet.sent).toHaveLength(0);
  });

  it("imports a creation: cancels the old trade, grants minting, signs a USD-pegged item order for the remaining supply, retries the 409", async () => {
    const wallet = fakeWallet();
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    restore = fakeChain({
      contracts: {
        [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [BOOK.collection]: { abi: (await import("@shop/market/lib/contracts")).COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? true : 0n) },
      },
    });
    const old = await classicOrder(wallet);
    let posts = 0;
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market.address } } }) },
      {
        method: "POST",
        path: /^\/v1\/trades$/,
        reply: ({ body }) => (++posts === 1 ? { status: 409, body: { ok: false, message: "There is already an open order" } } : { status: 201, body: { ok: true, data: { ...(body as object), id: "new-1", contract: market.address } } }),
      },
    ]);
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` }))) as typeof fetch;
    const phases: string[] = [];
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(shop.client);
    let created: Trade;
    try {
      created = await importListing(importItem("primary"), 15, { review: freshReview(), provider: wallet, onPhase: (p) => phases.push(p.step), wait: noWait, sleep: async () => {} });
    } finally {
      setShopClient(null);
    }
    expect(created!.id).toBe("new-1");
    expect(phases).toEqual(["cancelling", "confirming-cancel", "authorising", "signing", "publishing", "indexing"]);
    const posted = shop.requests.filter((r) => r.method === "POST")[1]!.body as Trade;
    expect(posted.type).toBe("public_item_order");
    expect(posted.checks.uses).toBe(25);
    expect(posted.received[0]).toMatchObject({ assetType: TRADE_ASSET.USD_PEGGED_MANA, amount: "1500000000000000000", beneficiary: wallet.address });
  });

  it("an import whose new listing fails after the old one was removed says so", async () => {
    const wallet = fakeWallet();
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const old = await classicOrder(wallet);
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market.address } } }) }]);
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` }))) as typeof fetch;
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(shop.client);
    try {
      await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider: wallet, wait: noWait })).rejects.toBeInstanceOf(RelistFailedError);
    } finally {
      setShopClient(null);
    }
  });

  it.each<[string, boolean]>([
    ["lets the Shop sell the collection", false],
    ["signs the new listing", true],
  ])("an import %s from no other account than the one that confirmed it", async (_what, minter) => {
    const wallet = fakeWallet();
    const seller = wallet.address;
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? minter : 0n) } } });
    const old = await classicOrder(wallet);
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market.address } } }) }]);
    let relayed = 0;
    globalThis.fetch = (async () => (relayed++, new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` })))) as typeof fetch;
    wallet.signed.length = 0;
    const answer = wallet.request.bind(wallet);
    wallet.request = (request) => (relayed > 0 && request.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : answer(request));
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(shop.client);
    try {
      await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider: wallet, account: seller, wait: noWait })).rejects.toMatchObject({ name: "RelistFailedError", original: { name: "WalletAccountChangedError" } });
    } finally {
      setShopClient(null);
    }
    // The old listing's cancellation, and nothing after it.
    expect([relayed, wallet.signed.length, wallet.sent.length]).toEqual([1, 1, 0]);
  });

  it("postListingWithRetry retries only the conflict and stops when aborted", async () => {
    const conflict = Object.assign(new Error("already an open order"), {});
    const post = vi.fn().mockRejectedValueOnce(conflict).mockResolvedValue({ id: "t" });
    expect(await postListingWithRetry({} as never, { review: freshReview(), post, sleep: async () => {} })).toEqual({ id: "t" });
    const legacy = Object.assign(new Error("status code 409"), {
      name: "ShopApiError", status: 409, code: "legacy_order_open",
    });
    const blocked = vi.fn().mockRejectedValue(legacy);
    await expect(postListingWithRetry({} as never, { review: freshReview(), post: blocked, sleep: async () => {} })).rejects.toBe(legacy);
    expect(blocked).toHaveBeenCalledTimes(1);
    const other = vi.fn().mockRejectedValue(new Error("bad signature"));
    await expect(postListingWithRetry({} as never, { review: freshReview(), post: other, sleep: async () => {} })).rejects.toThrow(/bad signature/);
    expect(other).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    controller.abort();
    await expect(postListingWithRetry({} as never, { review: freshReview(), post, signal: controller.signal })).rejects.toBeDefined();
  });

  it("allows only one retry for the exact order just cancelled", async () => {
    const cancelledOrder = { id: `0x${"ab".repeat(32)}`, marketplaceAddress: `0x${"78".repeat(20)}` };
    const refusal = Object.assign(new Error("conflict"), {
      name: "ShopApiError", status: 409, code: "legacy_order_open",
      body: { ok: false, legacyOrder: { orderId: cancelledOrder.id, marketplaceAddress: cancelledOrder.marketplaceAddress } },
    });
    const post = vi.fn().mockRejectedValue(refusal);
    const sleep = vi.fn(async () => {});
    const signed = {} as never;
    await expect(postListingWithRetry(signed, { review: freshReview(), cancelledOrder, post, sleep })).rejects.toBe(refusal);
    expect(sleep.mock.calls).toEqual([[3000]]);
    expect(post).toHaveBeenCalledTimes(2);
    for (const [body] of post.mock.calls) expect(body).toBe(signed);

    const ordinary = Object.assign(new Error("already an open order"), { name: "ShopApiError", status: 409 });
    const settling = vi.fn().mockRejectedValueOnce(refusal).mockRejectedValueOnce(ordinary).mockRejectedValueOnce(ordinary).mockResolvedValue({ id: "accepted" });
    sleep.mockClear();
    expect(await postListingWithRetry(signed, { review: freshReview(), cancelledOrder, post: settling, sleep })).toEqual({ id: "accepted" });
    expect(sleep.mock.calls).toEqual([[3000], [3000], [4000]]);

    const review = freshReview();
    const stopped = vi.fn().mockRejectedValue(refusal);
    const endReview = vi.fn(async () => review.revoke());
    await expect(postListingWithRetry(signed, { review, cancelledOrder, post: stopped, sleep: endReview })).rejects.toBe(refusal);
    expect(endReview.mock.calls).toEqual([[3000]]);
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("postListingWithRetry returns a listing the Shop accepted, even when its signal aborts meanwhile", async () => {
    const controller = new AbortController();
    const post = vi.fn(async () => {
      controller.abort();
      return { id: "accepted" };
    });
    expect(await postListingWithRetry({} as never, { review: freshReview(), post: post as never, signal: controller.signal })).toEqual({ id: "accepted" });
  });

  it("postCoupon publishes the sale only while its review is live: one that ends while the request is signed sends nothing", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let signing = () => {};
    const started = new Promise<void>((r) => (signing = r));
    const sign: ShopSigner["sign"] = async () => {
      signing();
      await held;
      return { "x-identity-auth-chain-0": "stub" };
    };
    const routes = { "POST /shop-api/v1/coupons": { body: { ok: true, data: { id: "c1" } } } };
    const client = stubClient(routes, { sign });
    const review = freshReview();
    const posted = postCoupon({} as never, review, client);
    await started;
    review.revoke();
    release();
    await expect(posted).rejects.toBeInstanceOf(ReviewEndedError);
    expect(client.requests).toHaveLength(0);
    // Live: published.
    const live = stubClient(routes);
    expect(await postCoupon({} as never, freshReview(), live)).toEqual({ id: "c1" });
    expect(live.requests).toHaveLength(1);
  });

  it("postListingWithRetry reads the review before every POST: one that ends during the wait publishes nothing more", async () => {
    // Refused with a 409, then the review ends during the backoff: the retry never posts.
    const during = freshReview();
    const post = vi.fn().mockRejectedValueOnce(new Error("already an open order")).mockResolvedValue({ id: "late" });
    const waits = vi.fn(async () => during.revoke());
    await expect(postListingWithRetry({} as never, { review: during, post, sleep: waits })).rejects.toBeInstanceOf(ReviewEndedError);
    expect(waits).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    // Ended before the first POST: nothing is posted.
    const before = freshReview();
    before.revoke();
    const never = vi.fn();
    await expect(postListingWithRetry({} as never, { review: before, post: never })).rejects.toBeInstanceOf(ReviewEndedError);
    expect(never).not.toHaveBeenCalled();
    // Accepted, then the review ends: the listing exists, and is returned to be tracked.
    const after = freshReview();
    const accepted = vi.fn(async () => {
      after.revoke();
      return { id: "kept" };
    });
    expect(await postListingWithRetry({} as never, { review: after, post: accepted as never })).toEqual({ id: "kept" });
  });

  it("counts two prompts per item plus one per collection without the needed right; null when a read fails", async () => {
    const items = [importItem("primary"), importItem("primary", { itemId: "8" }), importItem("primary", { contractAddress: "0x0000000000000000000000000000000000000c12" })];
    expect(await countConfirmations(items, BOOK.creator, { isMinter: async ({ contractAddress }) => contractAddress === BOOK.collection })).toEqual({ perItem: 2, approvals: 1, total: 7 });
    expect(await countConfirmations(items, BOOK.creator, { isMinter: async () => { throw new Error("rpc"); } })).toBeNull();
  });
});

describe("the store entity", () => {
  it("hashes like @dcl/hashing (the vectors sites pins)", async () => {
    expect(await hashV1(new TextEncoder().encode(""))).toBe("bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
    expect(await hashV1(new TextEncoder().encode("hello"))).toBe("bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq");
    const gen = (size: number) => Uint8Array.from({ length: size }, (_, i) => ((i * 2654435761) >>> 0) & 255);
    expect(await hashV1(gen(262145))).toBe("bafybeiajcvhuc3qypyefmhw43blh7eswfkg2oif3wb6pcwz2mnvv3zcpbq");
    expect(await hashV1(gen(1_000_000))).toBe("bafybeibzkbowoigzk4wlvh2sybr3yn2ywbeuuxivvac6tt2matk4l5jvpi");
  });

  it("reads the active store entity and keeps only https links", async () => {
    const peer = "https://node.test";
    const fetchImpl = vi.fn(async () =>
      Response.json([
        {
          content: [{ file: "cover/pic.png", hash: "bafkcover" }],
          metadata: { description: " Hi ", images: [{ name: "cover", file: "cover/pic.png" }], links: [{ name: "twitter", url: "https://www.twitter.com/me" }, { name: "website", url: "http://insecure" }] },
        },
      ]),
    );
    const store = await fetchStore(BOOK.creator, { base: peer, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(store).toEqual({ cover: `${peer}/content/contents/bafkcover`, coverHash: "bafkcover", description: "Hi", links: { website: "", twitter: "https://www.twitter.com/me", discord: "", facebook: "" } });
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ pointers: [storeUrn(BOOK.creator)] });
    expect(draftFromStore(store).coverName).toBe("cover/bafkcover");
    expect(isValidLink("discord", "https://discord.gg/abc")).toBe(true);
    expect(isValidLink("discord", "https://evil.example")).toBe(false);
    expect(buildStoreMetadata(BOOK.creator.toUpperCase(), draftFromStore(store))).toMatchObject({ owner: BOOK.creator, links: [{ name: "twitter" }], version: 1 });
  });

  it("answers an empty store only when the server lists none for the account", async () => {
    const read = (answer: () => Promise<Response>) => fetchStore(BOOK.creator, { base: "https://node.test", fetchImpl: answer as typeof fetch });
    expect(await read(async () => Response.json([]))).toEqual(emptyStore());
    await expect(read(async () => Response.json([], { status: 503 }))).rejects.toThrow();
    await expect(read(async () => Response.json({ error: "busy" }))).rejects.toThrow();
    await expect(read(async () => new Response("<html>"))).rejects.toThrow();
    await expect(read(async () => Response.json([{ content: [] }]))).rejects.toThrow();
    await expect(
      read(async () => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
  });

  it("deploys a STORE entity signed on top of the owner's auth chain; refuses another account's identity", async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const eph = privateKeyToAccount(`0x${"3".repeat(64)}`);
    const identity: AuthIdentity = {
      signer: BOOK.creator,
      ephemeral: { address: eph.address.toLowerCase(), privateKey: `0x${"3".repeat(64)}` },
      expiration: new Date(NOW + DAY).toISOString(),
      authChain: [{ type: "SIGNER", payload: BOOK.creator, signature: "" }],
    };
    const bodies: FormData[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/content/entities")) {
        bodies.push(init!.body as FormData);
        return new Response("{}", { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3]));
    }) as typeof fetch;
    const draft = { cover: "https://img.test/c.png", coverName: "cover/c.png", coverHash: "", description: "My store", links: { website: "", twitter: "", discord: "", facebook: "" } };
    await saveStore(BOOK.creator, draft, identity, { base: "https://node.test", fetchImpl, now: () => NOW });
    const form = bodies[0]!;
    const entityId = String(form.get("entityId"));
    expect(form.get("authChain[1][type]")).toBe("ECDSA_SIGNED_ENTITY");
    expect(form.get("authChain[1][payload]")).toBe(entityId);
    const built = await buildEntity({ type: "store", pointers: [storeUrn(BOOK.creator)], files: new Map([["cover/c.png", new Uint8Array([1, 2, 3])]]), metadata: buildStoreMetadata(BOOK.creator, draft), timestamp: NOW });
    expect(entityId).toBe(built.entityId);
    expect((await signEntityId(identity, entityId))[1]!.signature).toBe(form.get("authChain[1][signature]"));
    await expect(saveStore(BOOK.reseller, draft, identity, { fetchImpl })).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });
});

describe("creations and sale state", () => {
  it("reads published items with their remaining supply by rarity, signed over the /builder-api path", async () => {
    const signed: string[] = [];
    const signer = { address: BOOK.creator, sign: async (_m: string, path: string) => (signed.push(path), {}) };
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/collections"))
        return Response.json({ data: [{ id: "col-1", name: "Neon", eth_address: BOOK.creator, contract_address: BOOK.collection, is_published: true, is_approved: true }] });
      return Response.json({
        data: [
          { id: "i1", collection_id: "col-1", blockchain_item_id: "7", name: "Jacket", rarity: "legendary", total_supply: 40, is_published: true, is_approved: true, thumbnail: "thumbnail.png", contents: { "thumbnail.png": "bafthumb" } },
          { id: "i2", collection_id: "col-1", blockchain_item_id: "8", name: "Gone", rarity: "unique", total_supply: 1, is_published: true, is_approved: true },
        ],
      });
    }) as typeof fetch;
    const items = await fetchPublishableItems(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl }));
    expect(items.map((i) => [i.name, i.remainingSupply])).toEqual([["Jacket", RARITY_MAX_SUPPLY.legendary! - 40]]);
    expect(items[0]!.thumbnail).toBe("https://node.test/builder-api/v1/storage/contents/bafthumb");
    expect(signed[0]).toBe(`/builder-api/v1/${BOOK.creator}/collections`);
    const all = await fetchPublishableItems(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl, includeSoldOut: true }));
    expect(all).toHaveLength(2);
    expect(isPublishable(all[1]!)).toBe(false);
  });

  it("shows the approved thumbnail, which anyone can read, while the item has changes not sent to review", async () => {
    const changed = { collection_id: "col-1", rarity: "legendary", total_supply: 0, is_published: true, is_approved: true, thumbnail: "thumbnail.png", contents: { "thumbnail.png": "bafunsent" }, unsent_changes: "visible" };
    const fetchImpl = (async (url: string) =>
      Response.json({
        data: new URL(url).pathname.endsWith("/collections")
          ? [{ id: "col-1", name: "Neon", eth_address: BOOK.creator, contract_address: BOOK.collection, is_published: true, is_approved: true }]
          : [
              { ...changed, id: "i1", blockchain_item_id: "0", name: "Jacket", approved_thumbnail: "bafapproved" },
              { ...changed, id: "i2", blockchain_item_id: "1", name: "Never deployed" },
            ],
      })) as typeof fetch;
    const signer = { address: BOOK.creator, sign: async () => ({}) };
    const items = await fetchPublishableItems(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl }));
    expect(items.map((i) => i.thumbnail)).toEqual(["https://node.test/builder-api/v1/storage/contents/bafapproved", ""]);
  });

  it("reads the node's on-chain item rows, which carry the contract and index but name the date and image differently", async () => {
    const signer = { address: BOOK.creator, sign: async () => ({}) };
    const contract = BOOK.collection.toLowerCase();
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/collections"))
        return Response.json({ ok: true, data: [{ id: contract, name: "Neon", contract_address: contract, is_published: true, is_approved: true }] });
      return Response.json({
        ok: true,
        data: [
          {
            id: `${contract}-0`,
            collection_id: contract,
            contract_address: contract,
            blockchain_item_id: "0",
            name: "Jacket",
            rarity: "common",
            total_supply: 2,
            is_published: true,
            createdAt: "2023-11-14T22:13:20.000Z",
            image: "https://peer.test/thumbnail",
          },
        ],
      });
    }) as typeof fetch;
    const [item, ...rest] = await fetchPublishableItems(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl, includeSoldOut: true }));
    expect(rest).toHaveLength(0);
    expect(item).toMatchObject({ contractAddress: contract, blockchainItemId: "0", isApproved: true, createdAt: 1_700_000_000_000, thumbnail: "https://peer.test/thumbnail" });
    expect(isPublishable(item!)).toBe(true);
  });

  it("matches the node's on-chain item rows, keyed by contract, to its collection rows, keyed by the builder id", async () => {
    const signer = { address: BOOK.creator, sign: async () => ({}) };
    const contract = BOOK.collection.toLowerCase();
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/collections"))
        return Response.json({ ok: true, data: [{ id: "c011ec71-0000-4000-8000-000000000103", name: "Neon", eth_address: BOOK.creator, contract_address: contract, is_published: true, is_approved: true, item_count: "1", minters: [] }] });
      return Response.json({
        ok: true,
        data: [{ id: `${contract}-0`, collection_id: contract, contract_address: contract, blockchain_item_id: "0", name: "Jacket", rarity: "common", total_supply: 2, is_published: true }],
      });
    }) as typeof fetch;
    const items = await fetchPublishableItems(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl, includeSoldOut: true }));
    expect(items.map((i) => [i.name, i.collectionId, i.contractAddress])).toEqual([["Jacket", "c011ec71-0000-4000-8000-000000000103", contract]]);
  });

  it("asks the node for the published collections only and keeps the ones with a contract", async () => {
    const signer = { address: BOOK.creator, sign: async () => ({}) };
    const contract = BOOK.collection.toLowerCase();
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(new URL(url).search);
      return Response.json({
        ok: true,
        data: [
          { id: "c011ec71-0000-4000-8000-000000000103", name: "Neon", eth_address: BOOK.creator, contract_address: contract, is_published: true, is_approved: true, item_count: "1", minters: [] },
          { id: "c011ec71-0000-4000-8000-000000000105", name: "Linked", eth_address: "", contract_address: null, is_published: true, is_approved: false, item_count: "1", minters: [] },
        ],
      });
    }) as typeof fetch;
    const collections = await fetchCreatorCollections(BOOK.creator, builderInventoryReads({ signer, base: "https://node.test", fetchImpl }));
    expect(asked).toEqual(["?is_published=true"]);
    expect(collections.map((c) => c.name)).toEqual(["Neon"]);
  });

  it("marks USD-pegged primary listings by their exact credits and classic ones by their MANA", async () => {
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v3\/catalog\/shop$/,
        reply: () => ({ body: { data: [{ listingType: "primary", itemId: "7", contractAddress: BOOK.collection, priceCredits: 12, tradeId: "t7", compareAtCredits: 15, saleEndsAt: 1_900_000_000 }], total: 1 } }),
      },
      {
        method: "GET",
        path: /^\/v3\/catalog\/items$/,
        reply: () => ({
          body: {
            data: [
              { itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" },
              { itemId: "8", contractAddress: BOOK.collection, isOnSale: true, price: "3000000000000000000", priceCredits: 16 },
              { itemId: "9", contractAddress: BOOK.collection, isOnSale: false, price: "0" },
            ],
            total: 3,
          },
        }),
      },
    ]);
    const state = await fetchCreatorSaleState(BOOK.creator, shop.client);
    expect(state[`${BOOK.collection}-7`]).toEqual({ isOnSale: true, priceCredits: 12, tradeId: "t7", compareAtCredits: 15, saleEndsAt: 1_900_000_000_000 });
    expect(state[`${BOOK.collection}-8`]).toEqual({ isOnSale: true, priceCredits: 16, manaWei: "3000000000000000000" });
    expect(state[`${BOOK.collection}-9`]).toBeUndefined();
    expect(sanitizeCollectionName("dcl://neon_nights")).toBe("Neon Nights");
  });

  it.each([
    [{}, 730, false],
    [{ cap: 250 }, 250, true],
  ])("reads a seller's sales past the 100 rows the server gives at once (%o)", async (opts, read, truncated) => {
    const rows = Array.from({ length: 730 }, (_, i) => ({ id: `s${i}`, itemId: "7", contractAddress: BOOK.collection, buyer: BOOK.buyer, chainId: 137, network: "MATIC", price: "1", seller: BOOK.creator, timestamp: NOW, tokenId: "1", txHash: "0x", type: "mint" }));
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/sales$/, reply: ({ url }) => {
      const skip = Number(url.searchParams.get("skip") ?? 0);
      return { body: { data: rows.slice(skip, skip + Math.min(100, Number(url.searchParams.get("first")))), total: rows.length } };
    } }]);
    const out = await fetchSellerSales({ seller: BOOK.creator }, opts, shop.client);
    expect(out).toMatchObject({ total: 730, truncated });
    expect(out.rows.map((row) => row.id)).toEqual(rows.slice(0, read).map((row) => row.id));
  });

  it("asks for a seller's sales one page at a time, and says so when it stops before the server's own count does", async () => {
    let [running, most, asked] = [0, 0, 0];
    const client = {
      market: {
        sales: async ({ first }: { first: number }) => {
          most = Math.max(most, ++running);
          asked += 1;
          await Promise.resolve();
          running -= 1;
          // A seller of more: the server counts to 5,000 and no further.
          return { data: Array.from({ length: Math.min(100, first) }, (_, i) => ({ id: `s${i}`, contractAddress: BOOK.collection, price: "1", timestamp: NOW })), total: 5000 };
        },
      },
    } as unknown as Parameters<typeof fetchSellerSales>[2];
    const out = await fetchSellerSales({ seller: BOOK.creator }, {}, client);
    expect([out.rows.length, out.truncated, asked, most]).toEqual([2000, true, 20, 1]);
  });

  it("caps a seller's sales read and says it was cut short", async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ id: `s${i}`, itemId: "7", contractAddress: BOOK.collection, buyer: BOOK.buyer, chainId: 137, network: "MATIC", price: "1", seller: BOOK.creator, timestamp: NOW, tokenId: "1", txHash: "0x", type: "mint" }));
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/sales$/, reply: ({ url }) => ({ body: { data: rows.slice(0, Number(url.searchParams.get("first"))), total: 10 } }) }]);
    const out = await fetchSellerSales({ seller: BOOK.creator }, { cap: 2 }, shop.client);
    expect(out).toMatchObject({ total: 10, truncated: true });
    expect(out.rows).toHaveLength(2);
  });
});

describe("My Store's rollout", () => {
  const A = `0x${"a".repeat(40)}`;
  const B = `0x${"b".repeat(40)}`;

  it("reads an address list as upstream: commas or whitespace, any case, well-formed addresses only, each once", () => {
    expect(parseAddressList(` ${A.toUpperCase().replace("0X", "0x")},${B}\n${A}  0x123, not-an-address,,`)).toEqual([A, B]);
    expect(parseAddressList("")).toEqual([]);
  });

  it("waits for the flag, opens with it, and a list narrows it once the wallet has resolved", () => {
    const caps = DEFAULT_CAPABILITIES;
    expect(myStoreAccessWith(null, null, caps, A, false)).toBe("pending");
    expect(myStoreAccessWith(false, A, caps, A, false)).toBe("off");
    expect(myStoreAccessWith(true, null, caps, null, false)).toBe("on");
    expect(myStoreAccessWith(true, "garbage", caps, null, false)).toBe("on");
    expect(myStoreAccessWith(true, A, caps, null, true)).toBe("pending");
    expect(myStoreAccessWith(true, A, caps, B, false)).toBe("off");
    expect(myStoreAccessWith(true, A, caps, null, false)).toBe("off");
    expect(myStoreAccessWith(true, `${B}, ${A}`, caps, A.toUpperCase().replace("0X", "0x"), false)).toBe("on");
  });

  it("never opens what this node does not offer", () => {
    expect(myStoreAccessWith(true, null, { ...DEFAULT_CAPABILITIES, myStore: false }, A, false)).toBe("off");
    expect(myStoreAccessWith(true, A, { ...DEFAULT_CAPABILITIES, myStoreOnly: [B] }, A, false)).toBe("off");
  });
});

describe("capabilities and caches", () => {
  it("hosts declare capabilities; the store dashboard can be narrowed to addresses", () => {
    expect(shopCapabilities()).toEqual(DEFAULT_CAPABILITIES);
    setShopCapabilities({ creatorSales: false, myStoreOnly: [BOOK.creator] });
    expect(shopCapabilities().creatorSales).toBe(false);
    expect(myStoreAccess(shopCapabilities(), BOOK.creator.toUpperCase().replace("0X", "0x"))).toBe("on");
    expect(myStoreAccess(shopCapabilities(), BOOK.buyer)).toBe("off");
  });

  it("patches an owned token's listing with its MANA price, and drops a transferred one", () => {
    const qc = new QueryClient();
    const asset: MyAsset = { id: "a", contractAddress: BOOK.collection, tokenId: "42", itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null };
    qc.setQueryData(["my-assets", BOOK.buyer, "wearables"], { items: [asset], total: 1 });
    qc.setQueryData(["owned-token", BOOK.collection, "42", BOOK.buyer], asset);
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" });
    expect(qc.getQueryData<MyAsset>(["owned-token", BOOK.collection, "42", BOOK.buyer])?.listing).toEqual({ tradeId: "t1", orderId: "", price: { kind: "mana", wei: 5n } });
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "gone" });
    expect(qc.getQueryData(["my-assets", BOOK.buyer, "wearables"])).toEqual({ items: [], total: 0 });
    expect(qc.getQueryData(["owned-token", BOOK.collection, "42", BOOK.buyer])).toBeNull();
  });

  it("takes a sold LAND off the account's own list, whatever the case of its address, and leaves the LAND it rents alone", () => {
    const qc = new QueryClient();
    const [sold, kept] = [parcelResult({ x: 1, y: 2, order: saleOrder("5") }), parcelResult({ x: 3, y: 4, order: saleOrder("7") })];
    const own = myLandKey(BOOK.buyer, "owned");
    const rented = { active: [], ended: [] };
    const listed = () => qc.getQueryData<{ results: NftResult[]; total: number }>(own)!;
    qc.setQueryData(own, { results: [sold, kept], total: 2 });
    qc.setQueryData(myLandKey(BOOK.buyer, "rented"), rented);
    const target = { address: BOOK.buyer.toUpperCase().replace("0X", "0x"), contractAddress: sold.nft.contractAddress.toUpperCase().replace("0X", "0x"), tokenId: sold.nft.tokenId };
    patchManageCaches(qc, target, { kind: "removed" });
    expect(listed().results.map((r) => r.order?.price)).toEqual([undefined, "7"]);
    patchManageCaches(qc, target, { kind: "gone" });
    expect(listed()).toEqual({ results: [kept], total: 1 });
    expect(qc.getQueryData(myLandKey(BOOK.buyer, "rented"))).toBe(rented);
  });

  it.each([["held by the list", true], ["of another kind", false]])("leaves the LAND it had yet to read again still to be read, after a token is gone: %s", (_, held) => {
    const qc = new QueryClient();
    const [land, bought] = [parcelResult({ x: 1, y: 2 }), parcelResult({ x: 3, y: 4 })];
    const own = myLandKey(BOOK.buyer, "owned");
    const before = { results: [land, bought], total: 2 };
    qc.setQueryData(own, before, { updatedAt: 1 });
    void qc.invalidateQueries({ queryKey: own });
    const token = held ? { contractAddress: land.nft.contractAddress, tokenId: land.nft.tokenId } : { contractAddress: BOOK.collection, tokenId: "42" };
    patchManageCaches(qc, { address: BOOK.buyer, ...token }, { kind: "gone" });
    expect(qc.getQueryState(own)!.isInvalidated).toBe(true);
    if (held) expect(qc.getQueryData<{ results: NftResult[] }>(own)!.results).toEqual([bought]);
    else expect([qc.getQueryData(own), qc.getQueryState(own)!.dataUpdatedAt]).toEqual([before, 1]);
  });

  it("has the LAND it was reading as a token went read again, as that read is dropped", async () => {
    const qc = new QueryClient();
    const land = parcelResult();
    const own = myLandKey(BOOK.buyer, "owned");
    qc.setQueryData(own, { results: [land], total: 1 });
    let dropped = false;
    const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise(() => signal.addEventListener("abort", () => (dropped = true))));
    onTestFinished(new QueryObserver(qc, { queryKey: own, queryFn }).subscribe(() => {}));
    await vi.waitFor(() => expect(qc.getQueryState(own)!.fetchStatus).toBe("fetching"));
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: land.nft.contractAddress, tokenId: land.nft.tokenId }, { kind: "gone" });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    expect([dropped, qc.getQueryState(own)!.isInvalidated]).toEqual([true, true]);
    expect(qc.getQueryData<{ results: NftResult[] }>(own)!.results).toEqual([]);
  });

  it("takes a token that is gone off the page that has it, and leaves the list's others as they were read", () => {
    const qc = new QueryClient();
    const land = [1, 2, 3].map((x) => parcelResult({ x, y: 1 }));
    const asset = (tokenId: string): MyAsset => ({ id: tokenId, contractAddress: BOOK.collection, tokenId, itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null });
    const own = myLandKey(BOOK.buyer, "owned");
    const mine = ["my-assets", BOOK.buyer, "wearables"];
    const second = { results: land.slice(2), total: 3 };
    const last = { items: [asset("3")], total: 3 };
    qc.setQueryData([...own, 0], { results: land.slice(0, 2), total: 3 }, { updatedAt: 1 });
    qc.setQueryData([...own, 1], second, { updatedAt: 1 });
    qc.setQueryData([...mine, 0], { items: [asset("1"), asset("2")], total: 3 }, { updatedAt: 1 });
    qc.setQueryData([...mine, 1], last, { updatedAt: 1 });
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: land[0]!.nft.contractAddress, tokenId: land[0]!.nft.tokenId }, { kind: "gone" });
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "1" }, { kind: "gone" });
    expect(qc.getQueryData([...own, 0])).toEqual({ results: [land[1]], total: 2 });
    expect(qc.getQueryData([...mine, 0])).toEqual({ items: [asset("2")], total: 2 });
    // They are read again when they open, as the page that had it: an item of each moved one place up.
    expect([[...own, 0], [...own, 1], [...mine, 0], [...mine, 1]].map((key) => qc.getQueryState(key)!.isInvalidated)).toEqual([true, true, true, true]);
    expect([[...own, 1], [...mine, 1]].map((key) => [qc.getQueryData(key), qc.getQueryState(key)!.dataUpdatedAt])).toEqual([[second, 1], [last, 1]]);
  });

  describe("the account's lists by status", () => {
    const asset = (tokenId: string, over: Partial<MyAsset> = {}): MyAsset => ({ id: tokenId, contractAddress: BOOK.collection, tokenId, itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null, ...over });
    const price = (wei: bigint) => ({ kind: "mana", wei: wei as never }) as const;
    const sold = (tokenId: string, wei = 5n) => asset(tokenId, { isOnSale: true, listing: { tradeId: "t1", orderId: "", price: price(wei) } });
    const page = (status: "all" | "on_sale" | "not_for_sale", index = 0, { address = BOOK.buyer as string, category = "wearable" as MyAssetsCategory } = {}) => [...myAssetsKey(address, category, status, "newest"), index];
    const target = { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" };
    const listed: ManagePatch = { kind: "listed", price: price(5n), tradeId: "t1" };

    it.each([
      { change: "is put on sale", patch: listed, leaves: "not_for_sale", joins: "on_sale", before: asset("42"), after: sold("42") },
      { change: "is taken off sale", patch: { kind: "removed" } as ManagePatch, leaves: "on_sale", joins: "not_for_sale", before: sold("42"), after: asset("42", { listing: undefined }) },
    ] as const)("take a token that $change off the one it leaves, and forget the one it joins", ({ patch, leaves, joins, before, after }) => {
      const qc = new QueryClient();
      const other = page(joins, 0, { category: "emote" });
      const theirs = page(joins, 0, { address: BOOK.creator });
      qc.setQueryData(page("all"), { items: [before, asset("1")], total: 2 });
      qc.setQueryData(page(leaves), { items: [before, asset("1")], total: 50 });
      qc.setQueryData(page(leaves, 1), { items: [asset("2")], total: 50 });
      for (const key of [page(joins), page(joins, 1), other, theirs]) qc.setQueryData(key, { items: [asset("3")], total: 49 });
      patchManageCaches(qc, target, patch);
      expect(qc.getQueryData(page("all"))).toEqual({ items: [after, asset("1")], total: 2 });
      expect(qc.getQueryData(page(leaves))).toEqual({ items: [asset("1")], total: 49 });
      expect(qc.getQueryData(page(leaves, 1))).toEqual({ items: [asset("2")], total: 50 });
      expect([page(joins), page(joins, 1)].map((key) => qc.getQueryState(key)!)).toMatchObject([{ status: "pending", data: undefined }, { status: "pending", data: undefined }]);
      // Neither another category's list nor another account's can hold it.
      expect([other, theirs].map((key) => qc.getQueryData(key))).toEqual([{ items: [asset("3")], total: 49 }, { items: [asset("3")], total: 49 }]);
      expect([page("all"), page(leaves), page(leaves, 1), other, theirs].map((key) => qc.getQueryState(key)!.isInvalidated)).toEqual([true, true, true, true, false]);
    });

    it("keep every page of On Sale after a new price for a token one of them holds", () => {
      const qc = new QueryClient();
      const second = { items: [sold("9")], total: 49 };
      qc.setQueryData(page("on_sale"), { items: [sold("42", 3n)], total: 49 });
      qc.setQueryData(page("on_sale", 1), second);
      patchManageCaches(qc, target, listed);
      expect([page("on_sale"), page("on_sale", 1)].map((key) => qc.getQueryData(key))).toEqual([{ items: [sold("42", 5n)], total: 49 }, second]);
    });

    it.each([
      ["an emote", "emote", [true, false]],
      ["one whose category isn't known", undefined, [false, false]],
    ])("forget only the list that a token no list holds can join: %s", (_, category, kept) => {
      const qc = new QueryClient();
      const lists = [page("on_sale"), page("on_sale", 0, { category: "emote" })];
      for (const key of lists) qc.setQueryData(key, { items: [], total: 0 });
      patchManageCaches(qc, { ...target, category }, listed);
      expect(lists.map((key) => qc.getQueryData(key) !== undefined)).toEqual(kept);
    });

    it.each<[string, ManagePatch, number]>([
      ["is put on sale", listed, 0],
      ["is taken off sale", { kind: "removed" }, 1],
      ["is gone", { kind: "gone" }, 0],
    ])("read again at once only the list on screen that a token joins, after it %s", async (_, patch, reads) => {
      const qc = new QueryClient();
      const lists = [page("all"), page("on_sale"), page("not_for_sale")];
      const asked: unknown[] = [];
      for (const queryKey of lists) {
        const answer = { items: queryKey[3] === "not_for_sale" ? [] : [sold("42")], total: queryKey[3] === "not_for_sale" ? 0 : 1 };
        onTestFinished(new QueryObserver(qc, { queryKey, queryFn: async () => (asked.push(queryKey[3]), answer), staleTime: 60_000 }).subscribe(() => {}));
      }
      await vi.waitFor(() => expect(lists.every((key) => qc.getQueryState(key)!.status === "success")).toBe(true));
      asked.length = 0;
      patchManageCaches(qc, target, patch);
      expect(asked).toEqual(reads ? ["not_for_sale"] : []);
      expect(lists.map((key) => qc.getQueryState(key)!.isInvalidated)).toEqual([true, true, !reads]);
    });
  });

  it.each([
    ["a page of its items", ["my-assets", BOOK.buyer, "wearable", "all", 1]],
    ["the token", ["owned-token", BOOK.collection, "42", BOOK.buyer]],
    ["what is on sale of its items", ["secondary-sale-state", "42"]],
  ])("starts %s again when the change stops its first read", async (_, queryKey) => {
    const qc = new QueryClient();
    const answers: Array<(value: unknown) => void> = [];
    const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<unknown>((resolve) => (signal.addEventListener("abort", () => {}), answers.push(resolve))));
    const closed = [...queryKey, "closed"];
    onTestFinished(new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {}));
    void qc.prefetchQuery({ queryKey: closed, queryFn });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "gone" });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3));
    answers[0]!("before the change");
    answers[2]!({ items: [], total: 0 });
    await vi.waitFor(() => expect(qc.getQueryData(queryKey)).toEqual({ items: [], total: 0 }));
    // One that isn't on screen waits until it is.
    expect([qc.getQueryState(closed)!.fetchStatus, queryFn.mock.calls.length]).toEqual(["idle", 3]);
  });

  it.each<[string, ManagePatch]>([
    ["is put on sale", { kind: "listed", price: { kind: "mana", wei: 5n as never } }],
    ["is taken off sale", { kind: "removed" }],
    ["is gone", { kind: "gone" }],
  ])("reads again the pages of LAND it was reading as a token %s, had any or not, and drops what they were answering", async (_, patch) => {
    const qc = new QueryClient();
    const land = parcelResult();
    const other = parcelResult({ x: 5, y: 5 });
    const target = { address: BOOK.buyer, contractAddress: land.nft.contractAddress, tokenId: land.nft.tokenId };
    // The first and the third were never read; the second was, a while ago.
    const pages = [0, 1, 2].map((page) => [...myLandKey(BOOK.buyer, "owned"), page]);
    const cached = { results: [other], total: 49 };
    qc.setQueryData(pages[1]!, cached, { updatedAt: 1 });
    const answers: Array<[unknown, (value: unknown) => void]> = [];
    const queryFn = vi.fn(({ queryKey, signal }: { queryKey: readonly unknown[]; signal: AbortSignal }) => new Promise<unknown>((resolve) => (signal.addEventListener("abort", () => {}), answers.push([queryKey.at(-1), resolve]))));
    for (const queryKey of pages.slice(0, 2)) onTestFinished(new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {}));
    void qc.prefetchQuery({ queryKey: pages[2]!, queryFn });
    await vi.waitFor(() => expect(answers.map(([page]) => page)).toEqual([0, 1, 2]));
    patchManageCaches(qc, target, patch);
    await vi.waitFor(() => expect(answers.slice(3).map(([page]) => page).sort()).toEqual([0, 1]));
    for (const [, answer] of answers.slice(0, 3)) answer({ results: [land], total: 1 });
    await new Promise((resolve) => setTimeout(resolve));
    expect(pages.map((key) => qc.getQueryData(key))).toEqual([undefined, cached, undefined]);
    for (const [, answer] of answers.slice(3)) answer({ results: [other], total: 1 });
    await vi.waitFor(() => expect(pages.slice(0, 2).map((key) => qc.getQueryData(key))).toEqual([{ results: [other], total: 1 }, { results: [other], total: 1 }]));
    // One that isn't on screen waits until it is.
    expect([qc.getQueryState(pages[2]!)!.fetchStatus, queryFn.mock.calls.length]).toEqual(["idle", 5]);
  });

  it("reads again a page that doesn't hold the token when the change stops a later read of it, and drops what it was answering", async () => {
    const qc = new QueryClient();
    const queryKey = ["my-assets", BOOK.buyer, "wearable", "all", 1];
    qc.setQueryData(queryKey, { items: [], total: 48 }, { updatedAt: 1 });
    const answers: Array<(value: unknown) => void> = [];
    const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<unknown>((resolve) => (signal.addEventListener("abort", () => {}), answers.push(resolve))));
    onTestFinished(new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {}));
    // Another one, which isn't on screen: it waits until it is.
    const closed = ["my-assets", BOOK.buyer, "wearable", "all", 2];
    qc.setQueryData(closed, { items: [], total: 48 }, { updatedAt: 1 });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const later = vi.fn(() => new Promise<unknown>(() => {}));
    void qc.prefetchQuery({ queryKey: closed, queryFn: later });
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "listed", price: { kind: "mana", wei: 5n as never } });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(later).toHaveBeenCalledOnce();
    answers[0]!({ items: [], total: 40 });
    answers[1]!({ items: [], total: 49 });
    await vi.waitFor(() => expect(qc.getQueryData(queryKey)).toEqual({ items: [], total: 49 }));
    expect(answers).toHaveLength(2);
  });

  it("leaves a list that couldn't be read as it is, for who opens it to try again", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = ["my-assets", BOOK.buyer, "wearable", "all", 0];
    const queryFn = vi.fn(() => Promise.reject(new Error("down")));
    onTestFinished(new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {}));
    await vi.waitFor(() => expect(qc.getQueryState(queryKey)!.status).toBe("error"));
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "gone" });
    expect([qc.getQueryState(queryKey)!.status, queryFn.mock.calls.length]).toEqual(["error", 1]);
  });

  it("writes to a page it was reading again and reads it again once, and leaves the token as written", async () => {
    const qc = new QueryClient();
    const asset: MyAsset = { id: "42", contractAddress: BOOK.collection, tokenId: "42", itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null };
    const [page, token] = [["my-assets", BOOK.buyer, "wearable", "all", 0], ["owned-token", BOOK.collection, "42", BOOK.buyer]];
    qc.setQueryData(page, { items: [asset], total: 2 }, { updatedAt: 1 });
    qc.setQueryData(token, asset, { updatedAt: 1 });
    const queryFn = vi.fn(({ signal }: { queryKey: readonly unknown[]; signal: AbortSignal }) => new Promise<unknown>(() => signal.addEventListener("abort", () => {})));
    for (const queryKey of [page, token]) onTestFinished(new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {}));
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    queryFn.mockClear();
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, { kind: "gone" });
    await new Promise((resolve) => setTimeout(resolve));
    expect([qc.getQueryData(page), qc.getQueryData(token)]).toEqual([{ items: [], total: 1 }, null]);
    expect(queryFn.mock.calls.map(([{ queryKey }]) => queryKey)).toEqual([page]);
  });

  it.each<[string, { page: number; total: number; has?: boolean; again: boolean }]>([
    ["the page it was on, with others after it", { page: 0, total: 97, again: true }],
    ["a page after or before it, with others after that one", { page: 1, total: 97, has: false, again: true }],
    ["the last page", { page: 1, total: 50, again: false }],
    ["the last page when it is full", { page: 1, total: 96, again: false }],
    ["the last page, which didn't have it", { page: 1, total: 50, has: false, again: false }],
  ])("reads the page on screen again once a token is gone only when that moves another onto it: %s", (_, { page, total, has = true, again }) => {
    const asset = (id: number): MyAsset => ({ id: `${id}`, contractAddress: BOOK.collection, tokenId: `${id}`, itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null });
    const rows = Array.from({ length: Math.min(48, total - page * 48) }, (_, i) => i);
    const lands = rows.map((x) => parcelResult({ x, y: 1 }));
    const elsewhere = parcelResult({ x: 99, y: 99 });
    for (const [queryKey, data, target] of [
      [["my-assets", BOOK.buyer, "wearable", "all", page], { items: rows.map(asset), total }, { contractAddress: BOOK.collection, tokenId: has ? "0" : "99" }],
      [[...myLandKey(BOOK.buyer, "owned"), page], { results: lands, total }, { contractAddress: elsewhere.nft.contractAddress, tokenId: (has ? lands[0]! : elsewhere).nft.tokenId }],
    ] as const) {
      const qc = new QueryClient();
      const queryFn = vi.fn(() => new Promise<unknown>(() => {}));
      qc.setQueryData(queryKey, data);
      onTestFinished(new QueryObserver(qc, { queryKey, queryFn, staleTime: 60_000 }).subscribe(() => {}));
      patchManageCaches(qc, { address: BOOK.buyer, ...target }, { kind: "gone" });
      expect([queryKey[0], queryFn.mock.calls.length]).toEqual([queryKey[0], again ? 1 : 0]);
      expect(qc.getQueryData(queryKey)).toMatchObject({ total: has ? total - 1 : total });
    }
  });

  it.each<[string, ManagePatch, number]>([
    ["not_for_sale", { kind: "listed", price: { kind: "mana", wei: 5n as never } }, 1],
    ["all", { kind: "listed", price: { kind: "mana", wei: 5n as never } }, 0],
    ["on_sale", { kind: "removed" }, 1],
    ["all", { kind: "removed" }, 0],
  ])("reads the page on screen of %s again after a change of a token's sale only when it leaves the list: %o", (status, patch, reads) => {
    const qc = new QueryClient();
    const queryKey = ["my-assets", BOOK.buyer, "wearable", status, 0];
    const asset: MyAsset = { id: "42", contractAddress: BOOK.collection, tokenId: "42", itemId: "7", name: "J", category: "wearable", image: "", network: "MATIC", chainId: 137, isOnSale: false, openRentalId: null };
    const others = Array.from({ length: 47 }, (_, i) => ({ ...asset, id: `9${i}`, tokenId: `9${i}` }));
    const queryFn = vi.fn(() => new Promise<unknown>(() => {}));
    qc.setQueryData(queryKey, { items: [asset, ...others], total: 49 });
    onTestFinished(new QueryObserver(qc, { queryKey, queryFn, staleTime: 60_000 }).subscribe(() => {}));
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: BOOK.collection, tokenId: "42" }, patch);
    expect(queryFn).toHaveBeenCalledTimes(reads);
  });

  it.each<[string, ManagePatch]>([
    ["is taken off sale", { kind: "removed" }],
    ["is gone", { kind: "gone" }],
  ])("has a page of the account's LAND that doesn't hold the token read again the next time it opens, and not before, after it %s", async (_, patch) => {
    const qc = new QueryClient();
    const land = parcelResult();
    const queryKey = [...myLandKey(BOOK.buyer, "owned"), 1];
    const read = vi.fn(async () => ({ results: [land], total: 49 }));
    const close = new QueryObserver(qc, { queryKey, queryFn: read, staleTime: 60_000 }).subscribe(() => {});
    onTestFinished(close);
    await vi.waitFor(() => expect(qc.getQueryState(queryKey)!.status).toBe("success"));
    read.mockClear();
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: land.nft.contractAddress, tokenId: `${land.nft.tokenId}9` }, patch);
    expect(qc.getQueryState(queryKey)!.isInvalidated).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("reads the account's LAND again once a new listing is up, and nobody else's", () => {
    const qc = new QueryClient();
    const land = parcelResult();
    const [mine, theirs] = [myLandKey(BOOK.buyer, "owned"), myLandKey(BOOK.creator, "owned")];
    for (const key of [mine, theirs]) qc.setQueryData(key, { results: [land], total: 1 });
    patchManageCaches(qc, { address: BOOK.buyer, contractAddress: land.nft.contractAddress, tokenId: land.nft.tokenId }, { kind: "listed", price: { kind: "mana", wei: 5n as never } });
    expect([mine, theirs].map((key) => qc.getQueryState(key)!.isInvalidated)).toEqual([true, false]);
  });

  it("reads both LAND lists again after a purchase", () => {
    const qc = new QueryClient();
    const keys = [myLandKey(BOOK.buyer, "owned"), myLandKey(BOOK.buyer, "rented"), ["private", BOOK.buyer, "shop", "other"]];
    for (const key of keys) qc.setQueryData(key, { results: [], total: 0 });
    invalidateAfterPurchase(qc, { contractAddress: BOOK.collection, tokenId: "42" });
    expect(keys.map((key) => qc.getQueryState(key)!.isInvalidated)).toEqual([true, true, false]);
  });
});

describe("an email account's in-app signer in the creator's store, which pays no fee", () => {
  const relayDown = async () => new Response(JSON.stringify(null), { status: 502 });

  it("signs nothing with another account than the one that confirmed the copies", async () => {
    const wallet = fakeWallet();
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => 0n } } });
    const account = wallet.address;
    const answer = wallet.request.bind(wallet);
    wallet.request = (request) => (request.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : answer(request));
    await expect(issueTokens({ provider: wallet, review: freshReview(), account, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, entries: [{ address: BOOK.buyer, amount: 1 }], itemId: "7", wait: noWait })).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
  });

  it("issues copies through the relay alone, and never beside others that may still be issued", async () => {
    const wallet = fakeWallet();
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    let nonce = 0n;
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => nonce } } });
    globalThis.fetch = relayDown as typeof fetch;
    const issue = () =>
      issueTokens({ provider: wallet, review: freshReview(), contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, entries: [{ address: BOOK.buyer, amount: 1 }], itemId: "7", wait: noWait });
    // A lost answer may have minted them.
    await expect(issue()).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(wallet.sent).toHaveLength(0);
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, not_sent: true, code: "relay_disabled" }), { status: 503 });
    await expect(issue()).rejects.toMatchObject({ name: "OutcomeUnknownError", relayed: true });
    nonce = 1n;
    // The press that finds it over sends nothing, whatever it did.
    await expect(issue()).rejects.toMatchObject({ name: "AttemptEndedError" });
    await expect(issue()).rejects.toMatchObject({ name: "MetaTransactionError", notSent: true });
    expect(wallet.sent).toHaveLength(0);
  });

  it.each<[string, unknown, string]>([
    ["fewer are left than asked for, over every row", ["common", 100n, 98n, 0n, BOOK.creator, "", ""], "Only 2 copies are left to issue, so nothing was sent."],
    ["one is left", ["common", 100n, 99n, 0n, BOOK.creator, "", ""], "Only 1 copy is left to issue, so nothing was sent."],
    ["none is left", ["common", 100n, 100n, 0n, BOOK.creator, "", ""], "No copies are left to issue, so nothing was sent."],
    ["nobody says how many are left", null, "We couldn't check how many copies are left, so nothing was sent. Try again in a moment."],
  ])("signs for no copies when %s", async (_, item, says) => {
    const wallet = fakeWallet();
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "items" ? item : 0n) } } });
    const posts = relayCounting(async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` })));
    const entries = [{ address: BOOK.buyer, amount: 2 }, { address: BOOK.buyer, amount: 1 }];
    await expect(issueTokens({ provider: wallet, review: freshReview(), contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, entries, itemId: "7", wait: noWait })).rejects.toMatchObject({ name: "SupplyError", message: says });
    expect([wallet.signed.length, wallet.sent.length, posts.length]).toEqual([0, 0, 0]);
  });

  it.each([false, true])("never pays for a throttled mint or prompts during cooldown (not_sent %s)", async (notSent) => {
    const wallet = fakeWallet();
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => 0n } } });
    const issue = () => issueTokens({ provider: wallet, review: freshReview(), contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, entries: [{ address: BOOK.buyer, amount: 1 }], itemId: "7", wait: noWait });
    const posts = relayCounting(async () => new Response(JSON.stringify({ ok: false, code: "rate_limited", ...(notSent ? { not_sent: true } : {}) }), { status: 429, headers: { "Retry-After": "10" } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(notSent ? 1_700_000_020_000 : 1_700_000_000_000);
      await expect(issue()).rejects.toMatchObject(notSent ? { code: "rate_limited", notSent } : { name: "OutcomeUnknownError", relayed: true });
      const signed = wallet.signed.length;
      await expect(issue()).rejects.toMatchObject({ code: "rate_limited", notSent: true });
      expect(wallet.signed).toHaveLength(signed);
      expect(posts).toHaveLength(1);
      expect(wallet.sent).toHaveLength(0);
    } finally {
      vi.advanceTimersByTime(10000);
      vi.useRealTimers();
    }
  });

  /** The relay's requests, answered with `answer`. */
  const relayCounting = (answer: () => Promise<Response>) => {
    const posts: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => (posts.push(String(init?.body)), answer())) as typeof fetch;
    return posts;
  };

  it.each<[string, (old: Trade) => Trade]>([
    ["an individually owned token", (old) => ({ ...old, sent: [{ ...old.sent[0]!, assetType: TRADE_ASSET.ERC721, tokenId: "7" } as Trade["sent"][number]] })],
    ["another item of the collection", (old) => ({ ...old, sent: [{ ...old.sent[0]!, itemId: "8" } as Trade["sent"][number]] })],
    ["another collection", (old) => ({ ...old, sent: [{ ...old.sent[0]!, contractAddress: "0x00000000000000000000000000000000000000c2" } as Trade["sent"][number]] })],
    ["another MANA price", (old) => ({ ...old, received: [{ ...old.received[0]!, amount: "4000000000000000000" } as Trade["received"][number]] })],
    ["a USD-pegged price", (old) => ({ ...old, received: [{ ...old.received[0]!, assetType: TRADE_ASSET.USD_PEGGED_MANA } as Trade["received"][number]] })],
    ["another trade's id", (old) => ({ ...old, id: "old-2" })],
    ["a marketplace this build doesn't know", (old) => ({ ...old, contract: "0x00000000000000000000000000000000000000d3" })],
  ])("refuses an old listing that is %s than the row picked: no signature, no relay post, no send", async (_, change) => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: { [latestOffChainMarketplace(CHAIN.POLYGON).address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const old = change(await classicOrder(wallet));
    const signedBefore = wallet.signed.length;
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: old } }) }]).client);
    const posts = relayCounting(relayDown);
    try {
      await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider: wallet, relayOnly: true, wait: noWait })).rejects.toBeInstanceOf(OldListingChangedError);
    } finally {
      setShopClient(null);
    }
    expect(wallet.signed).toHaveLength(signedBefore);
    expect(posts).toHaveLength(0);
    expect(wallet.sent).toHaveLength(0);
  });

  it("refuses a relay-only import off Polygon before reading or signing anything", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    const shop = fakeShop([]);
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(shop.client);
    const posts = relayCounting(relayDown);
    try {
      await expect(importListing(importItem("primary", { chainId: CHAIN.ETHEREUM, network: "ETHEREUM" }), 15, { review: freshReview(), provider: wallet, relayOnly: true, wait: noWait })).rejects.toThrow("only on Polygon");
    } finally {
      setShopClient(null);
    }
    expect(shop.requests).toHaveLength(0);
    expect(wallet.signed).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(wallet.sent).toHaveLength(0);
  });

  /** An email account's in-app signer over `wallet`'s key, after the page's real check: the primary types it signed, the methods it was asked. */
  async function inAppSigner(wallet: ReturnType<typeof fakeWallet>) {
    const { managedShopProvider } = await import("@/data/lib/auth/shop-wallet");
    const { managedTypedDataCheck } = await import("@/data/lib/auth/managed-typed-data");
    const signed: string[] = [];
    const inApp = managedShopProvider(
      wallet.address,
      async (typed) => {
        signed.push(String((typed as { primaryType?: unknown }).primaryType));
        return (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed)] } as never)) as string;
      },
      managedTypedDataCheck(() => async () => `0x${"0".repeat(63)}1`),
    );
    const asked: string[] = [];
    const request = inApp.request.bind(inApp);
    inApp.request = ((args: { method: string; params?: unknown }) => (asked.push(args.method), request(args as never))) as typeof inApp.request;
    return { inApp, signed, asked };
  }

  /** The listing an import confirms for item 7, at 15 credits paid to `account`. */
  async function confirmedListing(account: string, expiresAtMs: number) {
    const { confirmIntent } = await import("@shop/market/lib/intentProvider");
    const { primaryListingUses, usdCentsToUsdWei } = await import("../../market/lib/trades");
    return confirmIntent({
      kind: "listing",
      account,
      chainId: CHAIN.POLYGON,
      asset: { kind: "item", contract: BOOK.collection, itemId: 7n },
      price: { kind: "usdPegged", wei: BigInt(usdCentsToUsdWei(150)) },
      beneficiary: account,
      uses: primaryListingUses(25),
      expiresAtMs,
    });
  }

  it("imports a creation with an email account's in-app signer: the old listing cancelled as read, then the listing as confirmed", async () => {
    const { confirmIntent, intentProvider } = await import("@shop/market/lib/intentProvider");
    const { onChainTrade } = await import("../../market/lib/trades");
    const wallet = fakeWallet();
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    const { COLLECTION_V2_ABI } = await import("@shop/market/lib/contracts");
    restore = fakeChain({
      contracts: {
        [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? true : 0n) },
      },
    });
    const { setShopClient } = await import("@shop/api/document-client");
    const old = await signedClassicOrder(wallet);
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: old } }) },
      { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "new-1", contract: market.address } } }) },
    ]);
    setShopClient(shop.client);
    const { inApp, signed, asked } = await inAppSigner(wallet);
    const expiresAtMs = Date.now() + 30 * DAY;
    const posts = relayCounting(async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` })));
    let created: Trade;
    try {
      const prepared = await prepareImportRow(importItem("primary"), wallet.address);
      const reads = shop.requests.length;
      const account = wallet.address.toLowerCase();
      const cancel = confirmIntent({ kind: "tradeCancel", account, chainId: CHAIN.POLYGON, venue: market.address, trade: onChainTrade(prepared, account) as never });
      created = await importListing(importItem("primary"), 15, {
        review: freshReview(),
        provider: intentProvider(inApp, await confirmedListing(wallet.address, expiresAtMs), () => true),
        prepared: { trade: prepared, provider: intentProvider(inApp, cancel, () => true) },
        relayOnly: true,
        expiresAtMs,
        wait: noWait,
        sleep: async () => {},
      });
      // Nothing was read again in its place: the one request after the preparation is the new listing's.
      expect(shop.requests.slice(reads).map((r) => r.method)).toEqual(["POST"]);
    } finally {
      setShopClient(null);
    }
    expect(created!.id).toBe("new-1");
    expect(signed).toEqual(["MetaTransaction", "Trade"]);
    expect(posts).toHaveLength(1);
    expect(asked).not.toContain("eth_sendTransaction");
  });

  it("cancels nothing for an email account through the listing's own confirmation, nor with no prepared listing", async () => {
    const { intentProvider } = await import("@shop/market/lib/intentProvider");
    const wallet = fakeWallet();
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const old = await signedClassicOrder(wallet);
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: old } }) }]).client);
    const { inApp, signed, asked } = await inAppSigner(wallet);
    const posts = relayCounting(async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` })));
    try {
      for (const provider of [intentProvider(inApp, await confirmedListing(wallet.address, Date.now() + DAY), () => true), inApp]) {
        await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider, relayOnly: true, wait: noWait })).rejects.toBeInstanceOf(Error);
      }
    } finally {
      setShopClient(null);
    }
    expect([signed.length, posts.length]).toEqual([0, 0]);
    expect(asked).not.toContain("eth_sendTransaction");
  });

  describe("an email account's old listing, read before anything is confirmed", () => {
    const serve = async (reply: () => { status?: number; body: unknown }) => {
      const { setShopClient } = await import("@shop/api/document-client");
      setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply }]).client);
      onTestFinished(() => setShopClient(null));
    };

    it("is the row's listing, signed by the account, frozen", async () => {
      const wallet = fakeWallet();
      const old = await signedClassicOrder(wallet);
      await serve(() => ({ body: { ok: true, data: old } }));
      const prepared = await prepareImportRow(importItem("primary"), wallet.address);
      expect(prepared).toEqual(old);
      expect(Object.isFrozen(prepared.received[0])).toBe(true);
    });

    it.each<[string, (old: Trade, wallet: ReturnType<typeof fakeWallet>) => Trade, string?]>([
      ["signed for other terms", (old) => ({ ...old, checks: { ...old.checks, salt: `0x${"22".repeat(32)}` } })],
      ["signed by nobody", (old) => ({ ...old, signature: `0x${"ab".repeat(65)}` })],
      ["another account's", (old) => old, BOOK.reseller],
      ["another MANA price", (old) => ({ ...old, received: [{ ...old.received[0]!, amount: "4000000000000000000" } as Trade["received"][number]] })],
    ])("is refused when it is %s", async (_what, change, account) => {
      const wallet = fakeWallet();
      const old = change(await signedClassicOrder(wallet), wallet);
      await serve(() => ({ body: { ok: true, data: old } }));
      await expect(prepareImportRow(importItem("primary"), account ?? wallet.address)).rejects.toBeInstanceOf(OldListingChangedError);
    });

    it("is never taken as down when it is gone, and reads again when it couldn't be read", async () => {
      await serve(() => ({ status: 404, body: { ok: false, message: "not found" } }));
      await expect(prepareImportRow(importItem("primary"), BOOK.reseller)).rejects.toBeInstanceOf(OldListingChangedError);
      await serve(() => ({ status: 500, body: { ok: false, message: "down" } }));
      const failure = await prepareImportRow(importItem("primary"), BOOK.reseller).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(OldListingChangedError);
    });
  });

  it("takes an imported item's old listing down through the relay only: when the relay sends nothing, nothing else is sent", async () => {
    const wallet = fakeWallet();
    const market = latestOffChainMarketplace(CHAIN.POLYGON);
    restore = fakeChain({ contracts: { [market.address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const old = await classicOrder(wallet);
    const { setShopClient } = await import("@shop/api/document-client");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market.address } } }) }]).client);
    globalThis.fetch = relayDown as typeof fetch;
    try {
      await expect(importListing(importItem("primary"), 15, { review: freshReview(), provider: wallet, relayOnly: true, wait: noWait })).rejects.toBeInstanceOf(GaslessCancelFailedError);
      expect(wallet.sent).toHaveLength(0);
    } finally {
      setShopClient(null);
    }
  });
});
