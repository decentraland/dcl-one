// What this browser keeps of a purchase an email account sent on Ethereum, for a page to show before its dialog opens.
// Apart from the hook, so that a page that only asks this loads no sender.
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { landChainId } from "@/data/lib/shop/land-chain";
import { pageRecords, recordsOf, unresolved, type RecordStore, type SendRecord } from "./records";
import { isOfToken, purchaseKey, rentKey, transfersOf, type EthereumPurchase } from "./venue";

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

/** A rent followed from its records, with the days its rent step was sent for: the rent page says when it ends with them. */
export type KeptRent = Extract<EthereumPurchase, { kind: "kept" }> & { days: number | null };

/**
 * The account's rent of a LAND or an Estate that this browser hasn't seen end, from storage alone: the rent page opens its
 * dialog on it, after a reload too. `days`: those of the newest rent step still on its way (or lost), the one it follows:
 * never one the network refused, reverted or put aside. Null if none is. Null when there is none, and once the account
 * dismissed it.
 */
export function keptRent(
  account: string,
  token: { chainId: number; contractAddress: string; tokenId: string },
  item: EthereumPurchase["item"],
  records: RecordStore = pageRecords,
): KeptRent | null {
  const key = rentKey(token.chainId, token.contractAddress, token.tokenId);
  const mine = recordsOf(records.show(account), key);
  if (!mine.some((r) => unresolved(r) && !r.dismissed)) return null;
  return { kind: "kept", key, item, days: daysOf(newestOf(withDays(mine).filter((r) => r.outcome === undefined))) };
}

/**
 * The days of the rent of this LAND that went through, from the account's records: the newest rent step mined, else, when
 * how it ended wasn't kept, the newest still on its way. Never one the network refused, reverted or put aside for another
 * at its nonce: that one rented nothing. Null when no record says.
 */
export function rentedDays(account: string, key: string, records: RecordStore = pageRecords): number | null {
  return rentSent(account, key, records)?.days ?? null;
}

/** The same rent's days, with when it was sent (`sentAt`, epoch ms): until the index has the rental, its end counts from then. */
export function rentSent(account: string, key: string, records: RecordStore = pageRecords): { days: number; sentAt: number } | null {
  const mine = withDays(recordsOf(records.show(account), key));
  const sent = newestOf(mine.filter((r) => r.outcome === "success")) ?? newestOf(mine.filter((r) => r.outcome === undefined));
  return sent ? { days: daysOf(sent)!, sentAt: sent.sentAt } : null;
}

/** The account's newest rent of that LAND seen mined: its days, and when it was sent and known to be mined. Null when there is none. */
export function rentMined(account: string, key: string, records: RecordStore = pageRecords): { days: number; sentAt: number; minedAt: number } | null {
  const mined = newestOf(withDays(recordsOf(records.show(account), key)).filter((r) => r.outcome === "success" && r.settledAt !== undefined));
  return mined ? { days: daysOf(mined)!, sentAt: mined.sentAt, minedAt: mined.settledAt! } : null;
}

/** Whether a rent of that LAND the account sent is still on its way, by its records. */
export const rentUnderWay = (account: string, key: string, records: RecordStore = pageRecords): boolean => withDays(recordsOf(records.show(account), key)).some(unresolved);

/** A rent's steps that carry the days they were sent for (only its rent step does). */
const withDays = (records: readonly SendRecord[]) => records.filter((r) => r.days !== undefined && /^\d+$/.test(r.days));
const newestOf = (records: readonly SendRecord[]) => records.reduce<SendRecord | null>((last, r) => (last === null || r.sentAt >= last.sentAt ? r : last), null);
const daysOf = (record: SendRecord | null) => (record ? Number(record.days) : null);

/**
 * The account's transfer of a token to go on with, from storage alone: who it is for, so its dialog opens on it and not on an
 * empty form. The newest this browser hasn't seen end, with who the `others` are for, the newest first: the network lost
 * those, and any of them can still be the one that arrives; none once the newest was dismissed. Or else one that is
 * `halfway`: a NAME's whose record went to them, and the NAME hasn't, unless a transfer sent since was dismissed. Null when
 * there is neither.
 */
export function keptTransfer(
  account: string,
  token: { chainId: number; contractAddress: string; tokenId: string },
  records: RecordStore = pageRecords,
): { to: string; others: readonly string[]; halfway: boolean } | null {
  // The newest first; of two at one moment, the one written last.
  const sent = transfersOf(records.show(account), token.chainId, token.contractAddress, token.tokenId).reverse().sort((a, b) => b.record.sentAt - a.record.sentAt);
  const open = sent.filter(({ record }) => unresolved(record));
  const newest = open[0];
  if (newest && !newest.record.dismissed) return { to: newest.to, others: [...new Set(open.map(({ to }) => to))].filter((to) => to !== newest.to), halfway: false };
  // Only the last record that went counts: it is who controls it now.
  const given = sent.find(({ record }) => record.step === "approve" && record.outcome === "success");
  if (!given || sent.some(({ record }) => record.step === "buy" && record.outcome === "success" && record.sentAt >= given.record.sentAt)) return null;
  // A transfer sent since the record, which the account dismissed: it let that go, halfway or not. A send at the record's
  // own nonce is no such send, whoever it was for (the record step tried again, or a try for somebody else in its place):
  // only one of them could be mined, and the record was, so its recipient controls the NAME.
  if (sent.some(({ record }) => record.nonce !== given.record.nonce && record.dismissed && record.sentAt >= given.record.sentAt)) return null;
  return { to: given.to, others: [], halfway: true };
}
