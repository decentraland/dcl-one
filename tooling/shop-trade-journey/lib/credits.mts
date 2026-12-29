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

/** The Credits a wallet can spend. */
export async function creditsOf(key: Hex, address: string, sites: string): Promise<number> {
  return Number((await signedGet<{ available: string }>(key, `${sites}/credits/wallet/${address.toLowerCase()}/balance`)).available);
}

/** `PENDING`: its Credits are on hold. They are spent once it is `SETTLED`, and back once it is `EXPIRED`. */
export type CreditsPurchase = { id: string; status: "PENDING" | "SETTLED" | "EXPIRED"; txHash?: Hex | null };
/** The latest purchases that a wallet asked Credits for. */
export const purchasesOf = async (key: Hex, address: string, sites: string): Promise<CreditsPurchase[]> =>
  (await signedGet<{ purchases: CreditsPurchase[] }>(key, `${sites}/shop-api/v1/users/${address.toLowerCase()}/purchases?status=all&limit=20`)).purchases;
