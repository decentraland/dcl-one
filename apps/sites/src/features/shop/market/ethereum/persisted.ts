// What this browser keeps of a purchase an email account sent on Ethereum, for a page to show before its dialog opens.
// Apart from the hook, so that a page that only asks this loads no sender.
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { landChainId } from "@/data/lib/shop/land-chain";
import { pageRecords, recordsOf, unresolved, type RecordStore, type SendRecord } from "./records";
import { isOfToken, purchaseKey, transfersOf, type EthereumPurchase } from "./venue";

/**
 * This purchase's records as this browser keeps them, from storage alone (no RPC, no SDK): what the item page shows
 * after a reload, before the hook has read any receipt. Null when there are none. One with no `outcome` is still on its
 * way; the settled ones stay for a week.
 */
export function persistedEthereumSend(account: string, purchase: EthereumPurchase, chainId: EthereumChainId = landChainId() as EthereumChainId, records: RecordStore = pageRecords): SendRecord[] | null {
  const mine = recordsOf(records.show(account), purchaseKey(purchase, chainId)).filter((r) => r.outcome !== "refused");
  return mine.length > 0 ? mine : null;
}

/**
 * The newest purchase of a token with a step this browser hasn't seen end, from storage alone and whatever is listed now:
 * after a reload the listing may be gone, or be another one. Null when there is none, once that step has ended, so a page
 * that follows it keeps the answer, and once the buyer dismissed it.
 */
export function keptPurchase(
  account: string,
  token: { chainId: number; contractAddress: string; tokenId: string },
  item: EthereumPurchase["item"],
  records: RecordStore = pageRecords,
): Extract<EthereumPurchase, { kind: "kept" }> | null {
  const open = records.show(account).filter((r) => unresolved(r) && !r.dismissed && isOfToken(r, token.chainId as EthereumChainId, token.contractAddress, token.tokenId));
  const newest = open.reduce<SendRecord | null>((last, r) => (last === null || r.sentAt >= last.sentAt ? r : last), null);
  return newest && { kind: "kept", key: newest.purchase, item };
}

/**
 * The account's transfer of a token that this browser hasn't seen end, from storage alone: who it is for, so its dialog opens
 * on it and not on an empty form. The newest when there are more, with who the `others` are for, the newest first: the
 * network lost those, and any of them can still be the one that arrives. Null when there is none, or once the newest was
 * dismissed.
 */
export function keptTransfer(
  account: string,
  token: { chainId: number; contractAddress: string; tokenId: string },
  records: RecordStore = pageRecords,
): { to: string; others: readonly string[] } | null {
  const open = transfersOf(records.show(account), token.chainId, token.contractAddress, token.tokenId)
    .filter(({ record }) => unresolved(record))
    .sort((a, b) => b.record.sentAt - a.record.sentAt);
  const newest = open[0];
  if (!newest || newest.record.dismissed) return null;
  return { to: newest.to, others: [...new Set(open.map(({ to }) => to))].filter((to) => to !== newest.to) };
}
