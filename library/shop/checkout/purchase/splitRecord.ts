import { assetKey, type AssetId } from "../../model/asset";
import { isSplitSale, type SplitSale } from "./splitSale";

export const SPLIT_HOLD_MS = 15 * 60 * 1000;
/**
 * How long a credit the node reports EXPIRED must stay so, from when first seen, before its split counts as never gone through.
 */
export const SPLIT_EXPIRY_CONFIRM_MS = 15 * 60 * 1000;

export type SplitHold = {
  at: number;
  attempt: string | null;
  txHash: string | null;
  chainId: number | null;
  creditId: string | null;
  creditExpiresAt: number | null;
  sale?: SplitSale | null;
  expiredSeenAt?: number | null;
  expiryProvenAt?: number | null;
  itemName?: string | null;
};

/**
 * The key a hold is kept under for one account: the item (`assetKey`), never its listing, so one unsettled split of an item holds all its listings.
 */
export function splitHoldLine(asset: AssetId): string {
  return assetKey(asset);
}

export function parseSplitHold(raw: string, strict = false): SplitHold | null {
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed === "number") return { at: parsed, attempt: null, txHash: null, chainId: null, creditId: null, creditExpiresAt: null };
  const hold = parsed as Partial<SplitHold> | null;
  if (!hold || typeof hold !== "object" || typeof hold.at !== "number") return null;
  if (strict) {
    const fits = (v: unknown, type: "string" | "number") => v === undefined || v === null || typeof v === type;
    const typed =
      fits(hold.attempt, "string") &&
      fits(hold.txHash, "string") &&
      fits(hold.chainId, "number") &&
      fits(hold.creditId, "string") &&
      fits(hold.creditExpiresAt, "number") &&
      fits(hold.expiredSeenAt, "number") &&
      fits(hold.expiryProvenAt, "number") &&
      fits(hold.itemName, "string") &&
      (hold.sale === undefined || hold.sale === null || isSplitSale(hold.sale));
    if (!typed) return null;
  }
  return {
    at: hold.at,
    attempt: typeof hold.attempt === "string" ? hold.attempt : null,
    txHash: typeof hold.txHash === "string" ? hold.txHash : null,
    chainId: typeof hold.chainId === "number" ? hold.chainId : null,
    creditId: typeof hold.creditId === "string" ? hold.creditId : null,
    creditExpiresAt: typeof hold.creditExpiresAt === "number" ? hold.creditExpiresAt : null,
    sale: isSplitSale(hold.sale) ? hold.sale : null,
    expiredSeenAt: typeof hold.expiredSeenAt === "number" ? hold.expiredSeenAt : null,
    expiryProvenAt: typeof hold.expiryProvenAt === "number" ? hold.expiryProvenAt : null,
    itemName: typeof hold.itemName === "string" && hold.itemName.trim() !== "" ? hold.itemName.trim() : null,
  };
}

export const splitHoldFresh = (hold: SplitHold, now: number) => now >= hold.at && now - hold.at < SPLIT_HOLD_MS;
export const splitHoldKeeps = (hold: SplitHold, now: number) => hold.creditId !== null || splitHoldFresh(hold, now);
/** The split's credit, spent or not, can no longer be spent: only then can the node's record of it settle the split. */
export const splitHoldCreditOver = (hold: SplitHold, now: number) => hold.creditExpiresAt === null || now >= hold.creditExpiresAt * 1000;
export const splitHoldReleasableAt = (hold: SplitHold) => Math.max(hold.at + SPLIT_HOLD_MS, (hold.creditExpiresAt ?? 0) * 1000);

export function splitHoldCheckable(hold: SplitHold, now: number = Date.now()): boolean {
  return (!!hold.txHash && hold.chainId !== null) || (!splitHoldFresh(hold, now) && (!!hold.txHash || !hold.creditId || splitHoldCreditOver(hold, now)));
}
