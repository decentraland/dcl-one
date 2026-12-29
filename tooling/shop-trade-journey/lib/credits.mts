// Whether a site can settle a purchase in Credits on Amoy right now and give a wallet test Credits, and what a wallet holds.
import type { Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { signedGet } from "./signed.mts";

export type CreditsStatus = { authorizeEnabled?: boolean; ready?: boolean; chainId?: number; contract?: string | null };

/** Why the site can't settle Credits, or null when it can. */
export function creditsProblem(status: CreditsStatus): string | null {
  if (!status.contract) return "the site has no Credits contract";
  // The wallet sends to this manager only, so another one could not be paid through.
  if (status.chainId !== polygonAmoy.id || status.contract.toLowerCase() !== AMOY_CREDITS_MANAGER) return `the site's Credits contract is ${status.contract} on chain ${status.chainId ?? "unknown"}, not dcl-one's on Amoy`;
  if (!status.authorizeEnabled) return "the site signs no Credits";
  if (!status.ready) return "the site's Credits usage index is still catching up";
  return null;
}

/** Reads the site's status; one that can't be read is a reason too. */
export async function readCreditsProblem(sites: string): Promise<string | null> {
  try {
    const res = await fetch(`${sites}/credits/usage-index/status`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      await res.body?.cancel();
      return `the site's Credits status answered ${res.status}`;
    }
    return creditsProblem((await res.json()) as CreditsStatus);
  } catch (e) {
    return `the site's Credits status could not be read: ${(e as Error).message}`;
  }
}

/** Why the site gives no test Credits, or null when its mock card does. The unsigned request asks and grants nothing. */
export async function mockCardProblem(sites: string): Promise<string | null> {
  const res = await fetch(`${sites}/credits/topup/mock-card`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"credits":"1"}', signal: AbortSignal.timeout(20_000) });
  await res.body?.cancel();
  return res.status === 501 ? "the site's mock card, which gives a wallet its test Credits, is off" : null;
}

/** Why no wallet of the tests can pay with Credits there, or null. */
export const creditsOff = async (sites: string): Promise<string | null> => (await readCreditsProblem(sites)) ?? (await mockCardProblem(sites));

/** What a Credit is worth, in cents. */
export const CREDIT = 10;
/** An amount of Credits in whole cents, as the site counts them. It throws at what is no amount: any comparison would take it. */
export function cents(credits: number): number {
  const all = Math.round(credits * CREDIT);
  if (!(credits >= 0 && Math.abs(all - credits * CREDIT) < 1e-6)) throw new Error(`“${credits}” is no amount of Credits`);
  return all;
}

/** The Credits a wallet can spend. */
export async function creditsOf(key: Hex, address: string, sites: string): Promise<number> {
  const { available } = await signedGet<{ available: unknown }>(key, `${sites}/credits/wallet/${address.toLowerCase()}/balance`);
  if (!/^\d+(\.\d+)?$/.test(String(available))) throw new Error(`the site says that it has “${available}” Credits`);
  return Number(available);
}

type Line = { usdPriceCents?: number; creditsCents?: number; contractAddress?: string; itemId?: string; tradeId?: string; name?: string };
/** A credit that the site signed for one purchase. `most`: what it may pay, in wei. `cents`: what it takes of the wallet's
 * Credits. `items`: what the page asked for it for. */
export type Issued = { salt: string; value: bigint; expires: bigint; signature: string; most: bigint; cents: number; items: string[] };
/** Reads one from what a page asked the site and what it answered. */
export function issued(asked: unknown, answer: unknown): Issued {
  const body = asked as Line & { items?: Line[] };
  const { credit, maxCreditedValue, usdCents } = answer as { credit: { id: string; amount: string; expiresAt: number; signature: string }; maxCreditedValue: string; usdCents: number };
  return {
    salt: credit.id.toLowerCase(), value: BigInt(credit.amount), expires: BigInt(credit.expiresAt), signature: credit.signature.toLowerCase(), most: BigInt(maxCreditedValue), cents: usdCents,
    items: (body.items ?? [body]).map((l) => (l.contractAddress && l.itemId && !l.tradeId && !l.name ? `${l.contractAddress.toLowerCase()}:${l.itemId}` : "something else")),
  };
}

/** Whether the site sells Credits by card today. One without the switch does. */
export const takesCards = async (key: Hex, address: string, sites: string): Promise<boolean> =>
  ((await signedGet<{ cardPurchases?: string }>(key, `${sites}/shop-api/v1/users/${address.toLowerCase()}/credits`)).cardPurchases ?? "open") === "open";

/** What the site says of each pack that a wallet ordered, the latest first. */
export const packsOf = async (key: Hex, address: string, sites: string): Promise<string[]> =>
  (await signedGet<{ orders: { status: string }[] }>(key, `${sites}/shop-api/v1/users/${address.toLowerCase()}/credit-orders`)).orders.map((o) => o.status);

/** `PENDING`: its Credits are on hold. They are spent once it is `SETTLED`, and back once it is `EXPIRED`. */
export type CreditsPurchase = { id: string; salt: string; contractAddress: string | null; itemId: string | null; status: "PENDING" | "SETTLED" | "EXPIRED"; txHash?: Hex | null };
/** The latest purchases that a wallet asked Credits for. */
export const purchasesOf = async (key: Hex, address: string, sites: string): Promise<CreditsPurchase[]> =>
  (await signedGet<{ purchases: CreditsPurchase[] }>(key, `${sites}/shop-api/v1/users/${address.toLowerCase()}/purchases?status=all&limit=20`)).purchases;

/** What the site lists for the purchase of that credit, once none of it is pending. */
export function endOf(purchases: CreditsPurchase[], salt: string): CreditsPurchase[] | undefined {
  const lines = purchases.filter((p) => String(p.salt).toLowerCase() === salt);
  return lines.length && lines.every((p) => p.status !== "PENDING") ? lines : undefined;
}
/** Judges how the purchase of one `item` ended, from the site's list, the chain and the wallet's Credits: it is all done, or
 * all undone. `minted`: every one of the item that the buyer got since before it. */
export function settledOrBack(lines: CreditsPurchase[], item: { contract: string; itemId: string }, minted: { hash: Hex }[], { had, left, price }: { had: number; left: number; price: number }): string {
  const [end] = lines;
  if (lines.length !== 1 || !end || end.contractAddress?.toLowerCase() !== item.contract.toLowerCase() || end.itemId !== item.itemId) throw new Error(`the site lists ${lines.map((l) => `item ${l.itemId}`).join(" and ") || "nothing"} for this purchase, which was of item ${item.itemId}`);
  if (end.status !== "SETTLED" && end.status !== "EXPIRED") throw new Error(`the site says “${end.status}” of this purchase, which is no way to end`);
  const spent = end.status === "SETTLED";
  const says = `the site says ${end.status}, A got ${minted.length} of the item, and its Credits went from ${had} to ${left}, at a price of ${price}`;
  if (minted.length !== (spent ? 1 : 0) || cents(had) - cents(left) !== (spent ? cents(price) : 0)) throw new Error(says);
  if (spent && minted[0]!.hash.toLowerCase() !== end.txHash?.toLowerCase()) throw new Error("the item came in another transaction than the one that the site says took the Credits");
  return spent ? `Spent: from ${had} to ${left}, and A has the item` : `Back: A has its ${left} Credits, and no item`;
}
