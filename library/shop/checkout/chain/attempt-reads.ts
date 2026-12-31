// How a page's chain reader tells that an earlier request is over (`./attempts`), the same for every route and after a reload.
import { sameAddress } from "../../model/address";
import type { AttemptReads } from "./attempts";

/** The reads it takes, on one chain. Without the optional ones, only a receipt tells that a wallet's transaction is over. */
export type AttemptReader<Chain extends number> = {
  /** This transaction's own mined receipt, or null while there is none. Any other answer throws. */
  receipt?(chainId: Chain, hash: string): Promise<{ transactionHash: string } | null>;
  transactionSender?(chainId: Chain, hash: string): Promise<{ from: string; nonce: bigint } | null>;
  minedTransactionCount?(chainId: Chain, address: string, block: bigint): Promise<bigint>;
  blockNumber?(chainId: Chain): Promise<bigint>;
};

/** `nonce`: the contract's meta-transaction nonce for `from`. `learn`: the wallet transaction's own nonce, while a node knows it and `from` sent it. */
export function readerAttempts<Chain extends number>(reader: AttemptReader<Chain>, chainId: Chain, from: string, nonce: () => Promise<bigint>): AttemptReads & { learn(hash: string): Promise<bigint | null> } {
  const learn = async (hash: string) => {
    const tx = await reader.transactionSender?.(chainId, hash);
    return tx && sameAddress(tx.from, from) ? tx.nonce : null;
  };
  return {
    nonce,
    learn,
    block: async () => (await reader.blockNumber?.(chainId)) ?? null,
    async over(hash, known) {
      const receipt = await reader.receipt?.(chainId, hash).catch(() => null);
      if (receipt && receipt.transactionHash?.toLowerCase() === hash.toLowerCase()) return true;
      const own = known ?? (await learn(hash));
      if (own === null || !reader.blockNumber || !reader.minedTransactionCount) return false;
      // One block behind the newest, so that a node a block late has it too.
      const block = (await reader.blockNumber(chainId)) - 1n;
      return (await reader.minedTransactionCount(chainId, from, block)) > own;
    },
  };
}
