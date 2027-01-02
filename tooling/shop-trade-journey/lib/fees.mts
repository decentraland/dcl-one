// What a transaction offers for its gas on the testnets. Amoy refuses a tip under 25 gwei and an RPC's estimate can come out
// far below it, so the tip has a floor there; the maximum leaves room for the base fee to double before the block it lands
// in, and never goes over the run's limit.
import { formatGwei, parseGwei } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";

export type Fees = { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint };
/** The limit on the price of Amoy's gas unless a command line has another. */
export const MAX_GWEI = 90;
/** Sepolia's gas costs next to nothing, so its limit only catches a day when it does. */
export const SEPOLIA_MAX_GWEI = 10;
const LEAST_TIP: Record<number, bigint> = { [polygonAmoy.id]: parseGwei("30"), [sepolia.id]: 0n };
/** The most that a transaction offers on each testnet, in wei. */
const most: Record<number, bigint> = { [polygonAmoy.id]: parseGwei(String(MAX_GWEI)), [sepolia.id]: parseGwei(String(SEPOLIA_MAX_GWEI)) };
/** Sets the limit for every transaction that this program sends from then on. Sepolia's only goes down with it. */
export const capGas = (gwei: number): void => {
  most[polygonAmoy.id] = parseGwei(String(gwei));
  most[sepolia.id] = parseGwei(String(Math.min(gwei, SEPOLIA_MAX_GWEI)));
};
/** A dedicated mask batch reserves 400,000 gas at this price for cleanup. */
export const capMaskFees = (): void => void (most[sepolia.id] = parseGwei(String(Math.min(1, gweiLimit(sepolia.id)))));
/** The limit on a testnet now, in gwei. */
export const gweiLimit = (chainId: number): number => Number(formatGwei(most[chainId]!));

type FeeReader = {
  getBlock(): Promise<{ baseFeePerGas: bigint | null }>;
  estimateMaxPriorityFeePerGas(): Promise<bigint>;
};
type Price = { base: bigint; tip: bigint };

export const offer = ({ base, tip }: Price, limit: bigint): Fees => {
  const max = base * 2n + tip;
  return { maxPriorityFeePerGas: tip, maxFeePerGas: limit < max ? limit : max };
};

async function priceNow(chainId: number, client: FeeReader): Promise<Price> {
  const least = LEAST_TIP[chainId];
  if (least === undefined) throw new Error(`refused: chain ${chainId} is not a testnet`);
  // An RPC that suggests no tip leaves the floor.
  const [block, tip] = await Promise.all([client.getBlock(), client.estimateMaxPriorityFeePerGas().catch(() => 0n)]);
  if (block.baseFeePerGas === null) throw new Error("the testnet's latest block names no base fee");
  return { base: block.baseFeePerGas, tip: tip > least ? tip : least };
}
/** What a transaction would pay for each unit of gas now, in gwei. */
export async function gweiNow(chainId: number, client: FeeReader): Promise<number> {
  const { base, tip } = await priceNow(chainId, client);
  return Number(formatGwei(base + tip));
}

const EVERY_MS = 10_000;
const LOOKS = 12;
/** The fees for a transaction on `chainId`. While they are over the limit it waits, for two minutes: then nothing is sent. */
export async function feesFor(chainId: number, client: FeeReader, sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))): Promise<Fees> {
  for (let look = 0; ; look++) {
    const now = await priceNow(chainId, client);
    const limit = most[chainId]!;
    if (now.base + now.tip <= limit) return offer(now, limit);
    if (!look) console.log(`    gas is over the limit of ${formatGwei(limit)} gwei: waiting up to ${(EVERY_MS * LOOKS) / 60_000} minutes for it to go down`);
    if (look === LOOKS) throw new Error(`refused: gas is at ${Number(formatGwei(now.base + now.tip)).toFixed(1)} gwei, over the limit of ${formatGwei(limit)}, and nothing was sent`);
    await sleep(EVERY_MS);
  }
}
