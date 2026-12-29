// A read of the chain that no node behind a block this page already saw may answer: what an authorization or a permission
// gave shows from the block it mined in, and a node behind it still answers what was so before.

import type { ChainId } from "@shop/model/chain";
import { readBudget } from "@web-core/bounded";
import { rpc } from "./rpc";
import { bounded } from "./tx";

/** How many times, `READ_GAP_MS` apart, it is read while no node answering has reached the floor. */
const READS = 5;
const READ_GAP_MS = 1_000;

/** The newest block the page saw something confirm at, by key. It lives in this page's memory. */
export class BlockFloors {
  private readonly floors = new Map<string, bigint>();

  get(key: string): bigint | undefined {
    return this.floors.get(key);
  }

  /** No later read for `key` is answered as of a block before `block`. */
  raise(key: string, block: bigint | null): void {
    if (block !== null && block > (this.floors.get(key) ?? -1n)) this.floors.set(key, block);
  }

  clear(): void {
    this.floors.clear();
  }
}

/** The newest block the node answers, or null when its answer isn't one. */
export async function newestBlock(chainId: ChainId): Promise<bigint | null> {
  const head = await rpc<string>(chainId, "eth_blockNumber", []);
  return typeof head === "string" && /^0x[0-9a-f]+$/i.test(head) ? BigInt(head) : null;
}

/**
 * `read` as of the newest block the node answers, and never before `floor`. A head behind the floor, or a read that fails or
 * doesn't answer within `ms`, is tried again with a new head, up to `READS` tries `READ_GAP_MS` apart. Their reads share one
 * budget of two reads of `ms` (`readBudget`): a head gets what is left of it, and the read as of a head at the floor its
 * whole `ms`, so a slow node isn't cut short with a head in hand. A node that stops answering takes about three reads and
 * the gaps; then it throws. With no floor it is read once, as of the newest block.
 */
export async function readSince<T>(chainId: ChainId, floor: bigint | undefined, read: (block?: bigint) => Promise<T>, ms: number, sleep: (ms: number) => Promise<void> = (gap) => new Promise((resolve) => setTimeout(resolve, gap))): Promise<T> {
  if (floor === undefined) return bounded(read(), ms);
  const budget = readBudget(2 * ms, ms);
  for (let tries = 0; tries < READS; tries++) {
    if (tries > 0) {
      if (budget.spent()) break;
      await sleep(READ_GAP_MS);
    }
    try {
      const head = await budget.capped(newestBlock(chainId));
      if (head === null || head < floor) continue;
      return await budget.whole(read(head));
    } catch {
      // No answer, or a node that hasn't got that block: tried again with a new head.
    }
  }
  throw new Error("No node answered from the block it was given at.");
}
