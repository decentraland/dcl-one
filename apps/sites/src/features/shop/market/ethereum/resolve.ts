// What became of a sent step, read from the chain: mined (its receipt's status and fee), replaced at its nonce, or still
// on its way. `dropped` follows a pinned-block rule, so a node that lags can't turn a mined purchase into a dropped one:
// read the head B, the account's mined count at B, and only when that count is past the record's nonce read the receipt
// again from a node that has B; none there means another transaction took the nonce. Anything less stays unresolved.
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { headBlock, minedNonceAt, receiptOf } from "./chain";
import type { SendRecord } from "./records";

/** `record` with its outcome when the chain settles it, else `record` itself (still on its way). Read errors throw. */
export async function resolveRecord(chainId: EthereumChainId, account: string, record: SendRecord): Promise<SendRecord> {
  const receipt = await receiptOf(chainId, record.hash);
  if (receipt) return { ...record, outcome: receipt.status, ...(receipt.fee !== null ? { fee: receipt.fee.toString() } : {}) };
  const head = await headBlock(chainId);
  const mined = await minedNonceAt(chainId, account, head);
  if (mined <= BigInt(record.nonce)) return record;
  // The nonce is used at B. Read the receipt again, and trust its absence only from a node at B or past it.
  const again = await receiptOf(chainId, record.hash);
  if (again) return { ...record, outcome: again.status, ...(again.fee !== null ? { fee: again.fee.toString() } : {}) };
  const seen = await headBlock(chainId);
  return seen >= head ? { ...record, outcome: "dropped" } : record;
}
