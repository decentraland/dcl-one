// The deployed site a scenario may drive. The origin is a setting (E2E_REMOTE_ORIGIN, in the private file E2E_ENV_FILE
// names), and the site itself must then say it runs on the testnets: `personal_sign` is not chain-bound, so the wallets
// never sign in to a site on a mainnet.
import { isAddress, type Hex } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";

/** The allowed origin: https, an origin and nothing more, and never decentraland.org's. */
export function remoteOrigin(value: string | undefined): string {
  const text = value?.trim();
  if (!text) throw new Error("E2E_REMOTE_ORIGIN is not set: name the testnet site, such as https://testnet.example.com, in the file E2E_ENV_FILE names");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("E2E_REMOTE_ORIGIN is not a URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || text.replace(/\/$/, "") !== url.origin) throw new Error("E2E_REMOTE_ORIGIN must be an https origin with no path, such as https://testnet.example.com");
  if (/(^|\.)decentraland\.org\.?$/.test(url.hostname)) throw new Error("E2E_REMOTE_ORIGIN is decentraland.org, which runs on the mainnets");
  return url.origin;
}

export type SiteFacts = { networkId?: unknown; paymentsChainId?: unknown };

/** Throws unless the site says it runs on Sepolia and settles on Amoy. */
export function requireTestnets(origin: string, facts: SiteFacts): void {
  if (facts.networkId !== sepolia.id) throw new Error(`${origin} runs on network ${String(facts.networkId ?? "unknown")}, not Sepolia (${sepolia.id})`);
  if (facts.paymentsChainId !== polygonAmoy.id) throw new Error(`${origin} settles on chain ${String(facts.paymentsChainId ?? "unknown")}, not Amoy (${polygonAmoy.id})`);
}

async function json(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${url} answered ${res.status}`);
  }
  return res.json();
}

/** `payTo`: the account the site's payments go to, which on a testnet site also sends the relay's transactions. */
export type Site = { origin: string; commit: string; payTo: Hex | null };

/** Checks the site, and returns the commit it runs and its payments account. */
export async function checkSite(origin: string): Promise<Site> {
  const [about, payments] = (await Promise.all([json(`${origin}/about`), json(`${origin}/v1/payments/config`)])) as [
    { configurations?: { networkId?: unknown }; content?: { commitHash?: unknown } },
    { chainId?: unknown; payTo?: unknown },
  ];
  requireTestnets(origin, { networkId: about.configurations?.networkId, paymentsChainId: payments.chainId });
  return {
    origin,
    commit: typeof about.content?.commitHash === "string" ? about.content.commitHash : "unknown",
    payTo: typeof payments.payTo === "string" && isAddress(payments.payTo) ? payments.payTo : null,
  };
}
