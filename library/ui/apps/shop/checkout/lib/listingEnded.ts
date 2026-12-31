// Whether a signed sale can't be bought any more, read from the chain right before each request of its purchase: the node's
// index may not know yet that its seller took it down or changed its price.

import { marketplaceVersion } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { couponSignatureKeys, SIGNATURES_ABI, tradeSignatureKeys, type OnChainCoupon } from "@shop/market/lib/signatureKeys";
import type { ChainId } from "@shop/model/chain";
import { MULTICALL3, MULTICALL_ABI } from "@shop/model/multicall";
import { decodeFunctionResult, encodeFunctionData, type Hex } from "viem";
import type { ChainReader } from "../chain/rpc";
import { getCouponManagerForTrade } from "./marketplace";

/** What one call buys: listings signed for `marketplace`, and with discounts, the coupon of each, index for index. */
export type SignedSale = { marketplace: string; trades: readonly OnChainTrade[]; coupons?: readonly OnChainCoupon[] };

/** How long the chain has to answer: past it, nothing is proved. */
const ANSWER_MS = 4_000;

/** A signature of the sale's: the contract that keeps its state, and the keys it may keep it under, with the uses the sale takes of each. */
type Signed = { of: "listing" | "discount"; book: string; signer: string; checks: OnChainCoupon["checks"]; keys: readonly { key: Hex; takes: bigint }[] };

function signedOf(chainId: ChainId, { marketplace, trades, coupons = [] }: SignedSale): Signed[] {
  const deployed = { contract: marketplace, chainId };
  const manager = getCouponManagerForTrade(deployed);
  const all = [
    ...trades.map((trade) => ({ of: "listing" as const, book: marketplace, signer: trade.signer, checks: trade.checks, keys: tradeSignatureKeys(trade, marketplace, chainId) })),
    ...(manager
      ? coupons.map((coupon, i) => {
          const { signer } = trades[i]!;
          return { of: "discount" as const, book: manager, signer, checks: coupon.checks, keys: couponSignatureKeys(coupon, signer, { address: manager, name: "CouponManager", version: "1.0.0", chainId }) };
        })
      : []),
  ];
  // Two signatures of the same terms share the uses only where the contract counts them by those terms (V3 and its
  // CouponManager): the earlier ones count each signature's own.
  const byTerms = marketplaceVersion(deployed) === "V3";
  const id = ({ book, keys }: (typeof all)[number], key: number) => `${book}:${keys[key]}`.toLowerCase();
  const once = new Map(all.map((signed) => [id(signed, 1), signed]));
  return [...once.values()].map((signed) => ({
    ...signed,
    keys: signed.keys.map((key, i) => {
      const counted = i === 2 && byTerms ? 2 : 1;
      return { key, takes: BigInt(all.filter((other) => id(other, counted) === id(signed, counted)).length) };
    }),
  }));
}

/** What the chain proves over: only a discount, every listing of the sale proved to stand, or else the sale. */
export type SaleEnd = "discount" | "sale";

/** Whether the chain proves that a listing of `sale`, or a coupon of its, is over (`saleEnd`). */
export const signedSaleEnded = async (chainId: ChainId, sale: SignedSale, reader: Pick<ChainReader, "call">, ms = ANSWER_MS): Promise<boolean> => (await saleEnd(chainId, sale, reader, ms)) !== null;

/**
 * What the chain proves over of `sale`, a listing or a coupon of its: cancelled, by itself or with all that its
 * signer or its contract had signed, run out, or with fewer uses left than the sale takes. Null while it doesn't say, and
 * then the contract has the last word. One request reads it all, each read on its own: one that proves it does so whatever
 * the others answer. None of it is ever undone on chain, so a node that lags never ends a sale that stands.
 */
export async function saleEnd(chainId: ChainId, sale: SignedSale, reader: Pick<ChainReader, "call">, ms = ANSWER_MS): Promise<SaleEnd | null> {
  const over = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const all = signedOf(chainId, sale);
    const calls: { target: Hex; callData: Hex }[] = [];
    const ask = (book: string, functionName: "contractSignatureIndex" | "signerSignatureIndex" | "cancelledSignatures" | "signatureUses", args: readonly unknown[] = []) => {
      const at = calls.push({ target: book as Hex, callData: encodeFunctionData({ abi: SIGNATURES_ABI, functionName, args } as never) }) - 1;
      return <T>(results: Results): T | null => said(results[at], () => decodeFunctionResult({ abi: SIGNATURES_ABI, functionName, data: results[at]!.returnData } as never) as T);
    };
    const time = calls.push({ target: MULTICALL3, callData: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "getCurrentBlockTimestamp" }) }) - 1;
    const reads = all.map(({ book, signer, keys }) => ({
      contractIndex: ask(book, "contractSignatureIndex"),
      signerIndex: ask(book, "signerSignatureIndex", [signer]),
      cancelled: keys.map(({ key }) => ask(book, "cancelledSignatures", [key])),
      uses: keys.map(({ key }) => ask(book, "signatureUses", [key])),
    }));
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => (over.abort(), reject(new Error("The chain didn't answer in time"))), ms);
    });
    const answer = reader.call(chainId, MULTICALL3, encodeFunctionData({ abi: MULTICALL_ABI, functionName: "tryAggregate", args: [false, calls] }), over.signal);
    const results: Results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", data: await Promise.race([answer, late]) });
    const now = said(results[time], () => decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "getCurrentBlockTimestamp", data: results[time]!.returnData }));
    const states = all.map(({ of, checks, keys }, i) => {
      const read = reads[i]!;
      const cancelled = read.cancelled.map((key) => key<boolean>(results));
      const uses = read.uses.map((key) => key<bigint>(results));
      const contractIndex = read.contractIndex<bigint>(results);
      const signerIndex = read.signerIndex<bigint>(results);
      const past = (index: bigint | null, signed: bigint) => index !== null && index > signed;
      const ended =
        cancelled.some((answer) => answer === true) ||
        uses.some((used, k) => (used ?? 0n) + keys[k]!.takes > checks.uses) ||
        past(contractIndex, checks.contractSignatureIndex) ||
        past(signerIndex, checks.signerSignatureIndex) ||
        (now !== null && checks.expiration < now);
      // The purchase also stops in its last second, which the contract still takes: that alone doesn't prove it ended.
      const over = ended || checks.expiration === now;
      // Not over proves that it stands only when every read answered, from a node that knows of its signature and once it is in effect.
      const stands =
        !over &&
        contractIndex === checks.contractSignatureIndex &&
        signerIndex === checks.signerSignatureIndex &&
        now !== null &&
        checks.effective <= now &&
        [...cancelled, ...uses].every((answer) => answer !== null);
      return { of, over, ended, stands };
    });
    if (!states.some(({ over }) => over)) return null;
    return states.some(({ of, ended }) => of === "discount" && ended) && states.every(({ of, stands }) => of === "discount" || stands) ? "discount" : "sale";
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type Results = readonly { success: boolean; returnData: Hex }[];

/** What a read of the request answered, or null when it failed or isn't an answer. */
function said<T>(result: Results[number] | undefined, decode: () => T): T | null {
  if (!result?.success) return null;
  try {
    return decode();
  } catch {
    return null;
  }
}
