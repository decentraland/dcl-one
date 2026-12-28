// What a transaction on Amoy offers for its gas. Amoy refuses a tip under 25 gwei and an RPC's estimate can come out far
// below it, so the tip has a floor; the maximum leaves room for the base fee to double before the block it lands in.
import { parseGwei } from "viem";
import { polygonAmoy } from "viem/chains";

export type Fees = { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint };
const MIN_TIP = parseGwei("30");

export function amoyFees(baseFeePerGas: bigint, suggestedTip: bigint): Fees {
  const tip = suggestedTip > MIN_TIP ? suggestedTip : MIN_TIP;
  return { maxPriorityFeePerGas: tip, maxFeePerGas: baseFeePerGas * 2n + tip };
}

type FeeReader = {
  getBlock(): Promise<{ baseFeePerGas: bigint | null }>;
  estimateMaxPriorityFeePerGas(): Promise<bigint>;
};

/** The fees for a transaction on `chainId`: Amoy's rule there, and the library's own estimate (none here) elsewhere. */
export async function feesFor(chainId: number, client: FeeReader): Promise<Fees | Record<string, never>> {
  if (chainId !== polygonAmoy.id) return {};
  // An RPC that suggests no tip leaves the floor.
  const [block, tip] = await Promise.all([client.getBlock(), client.estimateMaxPriorityFeePerGas().catch(() => 0n)]);
  if (block.baseFeePerGas === null) throw new Error("Amoy's latest block names no base fee");
  return amoyFees(block.baseFeePerGas, tip);
}
