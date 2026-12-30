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
type Signed = { book: string; signer: string; checks: OnChainCoupon["checks"]; keys: readonly { key: Hex; takes: bigint }[] };

function signedOf(chainId: ChainId, { marketplace, trades, coupons = [] }: SignedSale): Signed[] {
  const deployed = { contract: marketplace, chainId };
  const manager = getCouponManagerForTrade(deployed);
  const all = [
    ...trades.map((trade) => ({ book: marketplace, signer: trade.signer, checks: trade.checks, keys: tradeSignatureKeys(trade, marketplace, chainId) })),
    ...(manager
      ? coupons.map((coupon, i) => {
          const { signer } = trades[i]!;
          return { book: manager, signer, checks: coupon.checks, keys: couponSignatureKeys(coupon, signer, { address: manager, name: "CouponManager", version: "1.0.0", chainId }) };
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

/**
 * Whether the chain proves that a listing of `sale`, or a coupon of its, is over: cancelled, by itself or with all that its
 * signer or its contract had signed, run out, or with fewer uses left than the sale takes. False while it doesn't say, and
 * then the contract has the last word. One request reads it all, each read on its own: one that proves it does so whatever
 * the others answer. None of it is ever undone on chain, so a node that lags never ends a sale that stands.
 */
export async function signedSaleEnded(chainId: ChainId, sale: SignedSale, reader: Pick<ChainReader, "call">, ms = ANSWER_MS): Promise<boolean> {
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
    return all.some(({ checks, keys }, i) => {
      const read = reads[i]!;
      const past = (index: bigint | null, signed: bigint) => index !== null && index > signed;
      return (
        read.cancelled.some((key) => key<boolean>(results) === true) ||
        read.uses.some((key, k) => (key<bigint>(results) ?? 0n) + keys[k]!.takes > checks.uses) ||
        past(read.contractIndex(results), checks.contractSignatureIndex) ||
        past(read.signerIndex(results), checks.signerSignatureIndex) ||
        (now !== null && checks.expiration <= now)
      );
    });
  } catch {
    return false;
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
