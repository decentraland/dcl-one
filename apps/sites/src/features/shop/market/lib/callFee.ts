// The network fee of a call the relay turned down, for the wallet that may send it instead: read before its owner chooses.
import type { ShopEthereumFunds } from "@dcl/one-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

import type { RefusedCall } from "@shop/checkout/lib/relay-refusal";
import type { ChainId } from "@shop/model/chain";
import { balanceAt, codeAt, estimateGasAt, headBlock, isRevert, onceBlockIsThere, quoteFeeTerms, readHeld, type Sleep } from "../ethereum/chain";
import { isShort, keptReading, sleep as realSleep, untold, WALLET_FEE_DEADLINE_MS, WALLET_FEE_RECHECK_MS } from "./feeReading";

type Funds = ShopEthereumFunds["eth"];

/** How often a call that would fail is tried again before that is believed: the node may be behind the step just confirmed. */
const REVERT_TRIES = 3;
const REVERT_GAP_MS = 1_500;

/**
 * What `call` is likely to cost and what its account holds for it. "fails": the network would reject it as it is now, told
 * as soon as that is known, whatever the price and the balance say or how long they take. Null when it can't be told: a read
 * failed, or the account has code, and whoever sends its transactions may pay for them. A failed balance read alone leaves
 * `balance` null. `onRevert`: the network rejected it once, which is read again before it is told, and stands when those reads fail.
 */
export async function readCallFee(call: RefusedCall, sleep: Sleep = realSleep, onRevert?: () => void): Promise<Funds | "fails"> {
  const chainId = call.chainId as ChainId;
  const terms = quoteFeeTerms(chainId, null).catch(() => null);
  let rejected = false;
  try {
    for (let left = REVERT_TRIES; ; await sleep(REVERT_GAP_MS)) {
      const block = await headBlock(chainId);
      const balance = onceBlockIsThere(() => balanceAt(chainId, call.from, block), sleep).catch(() => null);
      // A failed estimate waits for the code: a call of an account with code says nothing by failing here.
      const [code, gas] = await Promise.all([
        onceBlockIsThere(() => codeAt(chainId, call.from, block), sleep),
        onceBlockIsThere(() => estimateGasAt(chainId, call, block), sleep).catch((e: unknown) => {
          if (isRevert(e)) return "fails" as const;
          throw e;
        }),
      ]);
      if (code !== "0x") return null;
      if (gas === "fails") {
        rejected = true;
        onRevert?.();
        if (--left === 0) return gas;
        continue;
      }
      const price = await terms;
      if (!price) return null;
      const fee = gas * (price.baseFeePerGas + price.maxPriorityFeePerGas);
      return { likelyFee: fee, maxFee: fee, balance: await balance };
    }
  } catch {
    // Nothing read since says that it would go through now.
    return rejected ? "fails" : null;
  }
}

export type CallFee = {
  /** The fee and the balance, once read; null when they can't be told, which is never read as short. */
  funds: Funds;
  /** The balance read is less than the fee the call is likely to cost. */
  short: boolean;
  /** The network would reject the call: paying for it would lose the fee. */
  fails: boolean;
  /** Read for the first time. */
  reading: boolean;
};

/** `call`'s fee, read again while it falls short or can't be told, and each time the page comes back into view. */
export function useCallFee(call: RefusedCall | undefined): CallFee {
  const qc = useQueryClient();
  const queryKey = ["wallet-call-fee", call?.chainId, call?.from, call?.to, call?.data] as const;
  const query = useQuery({
    queryKey,
    enabled: call !== undefined,
    // Each time the choice opens it is read anew: what a wallet holds and what a network asks both move.
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      let rejected = false;
      const reading = readCallFee(call!, realSleep, () => void (rejected = true));
      // Once the network rejected it, slow reads don't make it one to pay for.
      const read = await bounded(reading, WALLET_FEE_DEADLINE_MS).catch(() => (rejected ? bounded(reading, READ_TIMEOUT_MS).catch(() => "fails" as const) : null));
      if (read === "fails") return read;
      const last = qc.getQueryData<Funds | "fails">(queryKey);
      const known = last === "fails" ? undefined : last;
      const held = untold(read) && isShort(known) ? await bounded(readHeld(call!.from, call!.chainId as ChainId, realSleep), WALLET_FEE_DEADLINE_MS).catch(() => null) : null;
      return keptReading(read, known, held);
    },
    refetchInterval: ({ state: { data } }) => (data !== "fails" && data !== undefined && (untold(data) || isShort(data)) ? WALLET_FEE_RECHECK_MS : false),
    refetchOnWindowFocus: "always",
  });
  const funds = query.data === "fails" ? null : (query.data ?? null);
  return { funds, short: isShort(funds), fails: query.data === "fails", reading: call !== undefined && query.isPending && query.isFetching };
}
