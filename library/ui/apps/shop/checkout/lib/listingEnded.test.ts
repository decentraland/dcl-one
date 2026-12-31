import { SIGNATURES_ABI, couponSignatureKeys, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { CHAIN } from "@shop/model/chain";
import { MULTICALL3, MULTICALL_ABI } from "@shop/model/multicall";
import { BOOK, CREATOR_COUPON_ADDRESS } from "@shop/payment/fixtures";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeChain, creatorTrade, resaleTrade, type FakeChain } from "../fakes";
import { getOnChainCoupon, getOnChainTrade, type ListingCoupon, type SignedTrade } from "../purchase/encoding";
import { saleEnd, signedSaleEnded, type SignedSale } from "./listingEnded";
import { getCouponManagerForTrade } from "./marketplace";

const MARKET = BOOK.marketplace.contract;
const MANAGER = getCouponManagerForTrade({ contract: MARKET, chainId: CHAIN.POLYGON })!;
const DAY = 86_400_000;
const checks = (over: Partial<SignedTrade["checks"]> = {}) => ({ ...creatorTrade().checks, ...over });
const coupon = (over: Partial<ListingCoupon["checks"]> = {}) =>
  getOnChainCoupon({
    id: "sale-1",
    signer: BOOK.creator,
    couponManager: MANAGER,
    couponAddress: CREATOR_COUPON_ADDRESS,
    checks: checks(over),
    discountType: 1,
    discount: 100_000,
    root: `0x${"00".repeat(32)}`,
    signature: `0x${"bb".repeat(65)}`,
    proof: [],
  } as unknown as ListingCoupon);
const saleOf = (trades: SignedTrade[], coupons?: SignedSale["coupons"]): SignedSale => ({ marketplace: MARKET, trades: trades.map((t) => getOnChainTrade(t, BOOK.buyer)), ...(coupons ? { coupons } : {}) });
const ended = (chain: Pick<FakeChain, "call">, sale: SignedSale, ms?: number) => signedSaleEnded(CHAIN.POLYGON, sale, chain, ms);

/** `chain`, with what its request asks, and its read `failed` answered as one that reverted. */
function decodeReads(chain: Pick<FakeChain, "call">, failed?: number) {
  let asked: readonly { target: Hex; callData: Hex }[] = [];
  const call: FakeChain["call"] = async (chainId, to, data, signal) => {
    asked = (decodeFunctionData({ abi: MULTICALL_ABI, data }).args as unknown as [boolean, typeof asked])[1];
    const results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", data: await chain.call(chainId, to, data, signal) }) as readonly { success: boolean; returnData: Hex }[];
    return encodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", result: results.map((r, i) => (i === failed ? { success: false, returnData: "0x" as Hex } : r)) } as never);
  };
  return { chain: { call }, asked: () => asked };
}

afterEach(() => void vi.useRealTimers());

describe("signedSaleEnded", () => {
  it.each([
    ["a resale", saleOf([resaleTrade()])],
    ["a creator's item", saleOf([creatorTrade()])],
    ["a bundle", saleOf([creatorTrade({ sent: [...creatorTrade().sent, ...creatorTrade().sent] })])],
    ["several listings", saleOf([creatorTrade(), resaleTrade()])],
    ["a discounted item", saleOf([creatorTrade()], [coupon()])],
  ])("reads %s in one request, and lets it go on while it stands", async (_what, sale) => {
    const chain = createFakeChain();
    expect(await ended(chain, sale)).toBe(false);
    expect(chain.calls.map((c) => c.to)).toEqual([MULTICALL3]);
  });

  it.each([0, 1, 2])("ends a listing cancelled or used up under its key %i", async (key) => {
    const sale = saleOf([creatorTrade(), resaleTrade()]);
    const arg = tradeSignatureKeys(sale.trades[1]!, MARKET, CHAIN.POLYGON)[key]!;
    for (const [functionName, result] of [["cancelledSignatures", true], ["signatureUses", 10n]] as const) {
      const chain = createFakeChain();
      chain.signatures.push({ functionName, contract: MARKET, arg, result });
      expect(await ended(chain, sale)).toBe(true);
    }
  });

  it.each([0, 1, 2])("ends a discount cancelled or used up under its key %i, by its own contract", async (key) => {
    const sale = saleOf([creatorTrade()], [coupon()]);
    const arg = couponSignatureKeys(sale.coupons![0]!, BOOK.creator, { address: MANAGER, name: "CouponManager", version: "1.0.0", chainId: CHAIN.POLYGON })[key]!;
    for (const [functionName, result] of [["cancelledSignatures", true], ["signatureUses", 10n]] as const) {
      for (const [contract, over] of [[MANAGER, true], [MARKET, false]] as const) {
        const chain = createFakeChain();
        chain.signatures.push({ functionName, contract, arg, result });
        expect(await ended(chain, sale)).toBe(over);
      }
    }
  });

  it("says that only the discount ended while every read of its listing says it stands, and else that the sale did", async () => {
    const sale = saleOf([creatorTrade()], [coupon()]);
    const end = (chain: Pick<FakeChain, "call">) => saleEnd(CHAIN.POLYGON, sale, chain);
    const cancelled = (...contracts: string[]) => {
      const chain = createFakeChain();
      for (const contract of contracts) chain.signatures.push({ functionName: "cancelledSignatures", contract, result: true });
      return chain;
    };
    expect(await end(cancelled())).toBeNull();
    expect(await end(cancelled(MANAGER))).toBe("discount");
    expect(await end(cancelled(MARKET))).toBe("sale");
    expect(await end(cancelled(MANAGER, MARKET))).toBe("sale");
    // One read of the listing's, or the chain's clock, that failed proves nothing of it.
    const reads = decodeReads(cancelled(MANAGER));
    await end(reads.chain);
    const ofListing = reads.asked().flatMap(({ target }, i) => (target.toLowerCase() === MANAGER.toLowerCase() ? [] : [i]));
    expect(ofListing.length).toBeGreaterThan(8);
    for (const i of ofListing) expect(await end(decodeReads(cancelled(MANAGER), i).chain)).toBe("sale");
  });

  describe("a discount that was taken down, with a listing that isn't proved to stand", () => {
    const end = (chain: Pick<FakeChain, "call">, sale: SignedSale) => saleEnd(CHAIN.POLYGON, sale, chain);
    const takenDown = () => {
      const chain = createFakeChain();
      chain.signatures.push({ functionName: "cancelledSignatures", contract: MANAGER, result: true });
      return chain;
    };
    const signedAt = (functionName: "contractSignatureIndex" | "signerSignatureIndex") => creatorTrade({ checks: checks({ [functionName]: 2 }), signature: `0x${"dd".repeat(65)}` });

    it.each(["contractSignatureIndex", "signerSignatureIndex"] as const)("is the sale's end while the node is behind its %s, which alone stops nothing", async (functionName) => {
      const behind = signedAt(functionName);
      for (const trades of [[behind], [creatorTrade(), behind]]) {
        const coupons = trades.map(() => coupon());
        expect(await end(takenDown(), saleOf(trades, coupons))).toBe("sale");
        expect(await end(createFakeChain(), saleOf(trades, coupons))).toBeNull();
      }
      const chain = takenDown();
      chain.signatures.push({ functionName, contract: MARKET, result: 2n });
      expect(await end(chain, saleOf([behind], [coupon()]))).toBe("discount");
    });

    it("is the sale's end while the listing isn't in effect yet, which alone stops nothing", async () => {
      const later = creatorTrade({ checks: checks({ effective: Date.now() + DAY }) });
      expect(await end(takenDown(), saleOf([later], [coupon()]))).toBe("sale");
      expect(await end(createFakeChain(), saleOf([later], [coupon()]))).toBeNull();
    });
  });

  it("says that a discount ran out only once the contract refuses it, a second after the purchase stops for it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const expiration = Math.floor(Date.now() / 1000) * 1000 + DAY;
    const sale = saleOf([creatorTrade({ checks: checks({ expiration: expiration + 9 * DAY }) })], [coupon({ expiration })]);
    const at = (ms: number) => (vi.setSystemTime(ms), saleEnd(CHAIN.POLYGON, sale, createFakeChain()));
    expect(await at(expiration - 1000)).toBeNull();
    expect(await at(expiration)).toBe("sale");
    expect(await at(expiration + 1000)).toBe("discount");
  });

  it("ends one whose seller, or its contract, cancelled all that was signed before", async () => {
    for (const contract of [MARKET, MANAGER]) {
      for (const functionName of ["contractSignatureIndex", "signerSignatureIndex"]) {
        const chain = createFakeChain();
        chain.signatures.push({ functionName, contract, result: 1n });
        expect(await ended(chain, saleOf([creatorTrade()], [coupon()]))).toBe(true);
        // Signed after it, or read from a node that doesn't know of it yet.
        for (const index of [1, 2]) expect(await ended(chain, saleOf([creatorTrade({ checks: checks({ contractSignatureIndex: index, signerSignatureIndex: index }) })], [coupon({ contractSignatureIndex: index, signerSignatureIndex: index })]))).toBe(false);
      }
    }
  });

  it("ends one that ran out by the chain's clock, whatever this device's says", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const chain = createFakeChain();
    const at = Date.now();
    const expiration = at + DAY;
    const sales = [saleOf([creatorTrade({ checks: checks({ expiration }) })]), saleOf([creatorTrade({ checks: checks({ expiration: at + 9 * DAY }) })], [coupon({ expiration })])];
    for (const sale of sales) expect(await ended(chain, sale)).toBe(false);
    vi.setSystemTime(expiration);
    for (const sale of sales) expect(await ended(chain, sale)).toBe(true);
  });

  it("needs a use left for each unit the sale takes", async () => {
    const two = checks({ uses: 2 });
    const [one, both] = [saleOf([creatorTrade({ checks: two })]), saleOf([creatorTrade({ checks: two }), creatorTrade({ checks: two })])];
    const chain = createFakeChain();
    expect(await ended(chain, both)).toBe(false);
    chain.signatures.push({ functionName: "signatureUses", contract: MARKET, result: 1n });
    expect(await ended(chain, one)).toBe(false);
    expect(await ended(chain, both)).toBe(true);
  });

  describe("two discounts signed for the same terms", () => {
    const V2 = "0xa40b1d129b8906888720686f3a01921ddf37716f";
    const keysOf = (market: string, signed: ReturnType<typeof coupon>) => {
      const address = getCouponManagerForTrade({ contract: market, chainId: CHAIN.POLYGON })!;
      return { address, keys: couponSignatureKeys(signed, BOOK.creator, { address, name: "CouponManager", version: "1.0.0", chainId: CHAIN.POLYGON }) };
    };
    const pair = (market: string, uses: number) => {
      const a = coupon({ uses });
      const b = { ...a, signature: `0x${"cc".repeat(65)}` as Hex };
      const trades = [creatorTrade({ checks: checks({ uses: 9 }) }), creatorTrade({ checks: checks({ uses: 9 }), signature: `0x${"dd".repeat(65)}` })];
      return { a, b, sales: [[a, b], [b, a]].map((coupons) => ({ ...saleOf(trades, coupons), marketplace: market })) };
    };

    it("ends with either of them, in any order, cancelled or used up", async () => {
      const { a, b, sales } = pair(V2, 2);
      for (const signed of [a, b]) {
        const { address, keys } = keysOf(V2, signed);
        for (const [functionName, result] of [["cancelledSignatures", true], ["signatureUses", 2n]] as const) {
          for (const sale of sales) {
            const chain = createFakeChain();
            chain.signatures.push({ functionName, contract: address, arg: keys[1]!, result });
            expect(await ended(chain, sale)).toBe(true);
          }
        }
      }
    });

    it("counts the uses of each signature on its own where the contract does, and together where it counts by terms", async () => {
      for (const sale of pair(V2, 1).sales) expect(await ended(createFakeChain(), sale)).toBe(false);
      for (const sale of pair(MARKET, 1).sales) expect(await ended(createFakeChain(), sale)).toBe(true);
      const { a, sales } = pair(MARKET, 2);
      const { address, keys } = keysOf(MARKET, a);
      for (const sale of sales) {
        const chain = createFakeChain();
        expect(await ended(chain, sale)).toBe(false);
        chain.signatures.push({ functionName: "signatureUses", contract: address, arg: keys[2]!, result: 1n });
        expect(await ended(chain, sale)).toBe(true);
      }
    });
  });

  it("goes on when the chain fails, answers something else or doesn't answer in time", async () => {
    const sale = saleOf([resaleTrade()]);
    expect(await ended({ call: () => Promise.reject(new Error("the RPC is down")) }, sale)).toBe(false);
    expect(await ended({ call: async () => "0x" }, sale)).toBe(false);
    let signal: AbortSignal | undefined;
    expect(await ended({ call: (_chain, _to, _data, s) => ((signal = s), new Promise(() => {})) }, sale, 5)).toBe(false);
    expect(signal?.aborted).toBe(true);
  });

  it("takes what one read proves when the others fail", async () => {
    const answer = (proves: string | null): Pick<FakeChain, "call"> => ({
      call: async (_chain, _to, data) => {
        const calls = decodeFunctionData({ abi: MULTICALL_ABI, data }).args![1]!;
        const result = calls.map(({ target, callData }) => {
          const name = target === MULTICALL3 ? null : decodeFunctionData({ abi: SIGNATURES_ABI, data: callData }).functionName;
          return name !== null && name === proves ? { success: true, returnData: encodeFunctionResult({ abi: SIGNATURES_ABI, functionName: name, result: name === "cancelledSignatures" ? true : 99n } as never) } : { success: false, returnData: "0x" as Hex };
        });
        return encodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", result });
      },
    });
    for (const name of ["contractSignatureIndex", "signerSignatureIndex", "cancelledSignatures", "signatureUses"]) expect(await ended(answer(name), saleOf([resaleTrade()]))).toBe(true);
    expect(await ended(answer(null), saleOf([resaleTrade()]))).toBe(false);
  });
});
