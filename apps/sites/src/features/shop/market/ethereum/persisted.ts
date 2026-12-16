// What this browser keeps of a purchase an email account sent on Ethereum, for a page to show before its dialog opens.
// Apart from the hook, so that a page that only asks this loads no sender.
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { landChainId } from "@/data/lib/shop/land-chain";
import { pageRecords, recordsOf, type RecordStore, type SendRecord } from "./records";
import { purchaseKey, type EthereumPurchase } from "./venue";

/**
 * This purchase's records as this browser keeps them, from storage alone (no RPC, no SDK): what the item page shows
 * after a reload, before the hook has read any receipt. Null when there are none. One with no `outcome` is still on its
 * way; the settled ones stay for a week.
 */
export function persistedEthereumSend(account: string, purchase: EthereumPurchase, chainId: EthereumChainId = landChainId() as EthereumChainId, records: RecordStore = pageRecords): SendRecord[] | null {
  const mine = recordsOf(records.show(account), purchaseKey(purchase, chainId)).filter((r) => r.outcome !== "refused");
  return mine.length > 0 ? mine : null;
}
