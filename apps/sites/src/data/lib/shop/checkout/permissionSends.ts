// A transaction that turns a permission off, from its hash until the chain says how it ended. Kept in this browser: sending
// it again on Ethereum costs another fee, and the page may be reloaded, or open in another tab, while it is on its way.
import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import type { ChainId } from "@shop/model/chain";

type Sent = { hash: string; at: number };

const PREFIX = "dcl-shop-permission-off:v1:";
/** How long one the chain doesn't know may still show up. Sent again after that, it takes the lost one's nonce. */
const LOST_MS = 30 * 60_000;
/** What this browser wouldn't store, for as long as the page is open. */
const unstored = new Map<string, Sent>();

const keyOf = (account: string, id: string) => `${account.toLowerCase()}:${id}`;

export function sentPermission(account: string, id: string): Sent | null {
  const key = keyOf(account, id);
  try {
    const { hash, at } = JSON.parse(localStorage.getItem(PREFIX + key) ?? "null") ?? {};
    if (typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) && typeof at === "number") return { hash, at };
  } catch {
    // Nothing readable there.
  }
  return unstored.get(key) ?? null;
}

export function keepSentPermission(account: string, id: string, hash: string): void {
  const key = keyOf(account, id);
  const sent = { hash, at: Date.now() };
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(sent));
  } catch {
    unstored.set(key, sent);
  }
}

/** Forgets the one kept; with `hash`, never a later one. */
export function forgetSentPermission(account: string, id: string, hash?: string): void {
  if (hash && sentPermission(account, id)?.hash !== hash) return;
  const key = keyOf(account, id);
  unstored.delete(key);
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    // Not stored either.
  }
}

/** Whether `sent` can't take effect any more, or already did: mined, replaced by another at its nonce, or long unknown to the chain. */
export async function permissionSendEnded({ hash, at }: Sent, chainId: ChainId, reader: ShopServices["reader"], signal: AbortSignal): Promise<boolean> {
  if (!reader) return false;
  if (await reader.receipt(chainId, hash, signal)) return true;
  const sender = (await reader.transactionSender?.(chainId, hash, signal)) ?? null;
  if (!sender) return Date.now() - at > LOST_MS;
  if (!reader.blockNumber || !reader.minedTransactionCount) return false;
  return (await reader.minedTransactionCount(chainId, sender.from, await reader.blockNumber(chainId, signal), signal)) > sender.nonce;
}
