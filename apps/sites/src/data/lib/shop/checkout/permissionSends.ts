// A transaction that turns a permission off, from its hash until the chain says how it ended. Kept in this browser: sending
// it again on Ethereum costs another fee, and the page may be reloaded, or open in another tab, while it is on its way.
import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import type { ChainId } from "@shop/model/chain";

/** `by`: who sent it and at which nonce, once the chain said so. Nodes usually forget a transaction another one replaced. */
type Sent = { hash: string; at: number; by?: { from: string; nonce: string } };
/** `block`: where the chain said how it ended; null when it only stopped knowing it. */
type Ended = { block: bigint | null };

const PREFIX = "dcl-shop-permission-off:v1:";
/** How long one the chain doesn't know may still show up. Sent again after that, it takes the lost one's nonce. */
const LOST_MS = 30 * 60_000;
/** What this browser wouldn't store, for as long as the page is open. */
const unstored = new Map<string, Sent>();

const keyOf = (account: string, id: string) => `${account.toLowerCase()}:${id}`;

export function sentPermission(account: string, id: string): Sent | null {
  const key = keyOf(account, id);
  try {
    const { hash, at, by } = JSON.parse(localStorage.getItem(PREFIX + key) ?? "null") ?? {};
    const known = typeof by?.from === "string" && /^\d+$/.test(by.nonce) ? { by: { from: by.from, nonce: String(by.nonce) } } : {};
    if (typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) && typeof at === "number") return { hash, at, ...known };
  } catch {
    // Nothing readable there.
  }
  return unstored.get(key) ?? null;
}

export function keepSentPermission(account: string, id: string, hash: string): void {
  store(account, id, { hash, at: Date.now() });
}

function store(account: string, id: string, sent: Sent): void {
  const key = keyOf(account, id);
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(sent));
  } catch {
    unstored.set(key, sent);
  }
}

/** Forgets `hash`, never a later one. */
export function forgetSentPermission(account: string, id: string, hash: string): void {
  if (sentPermission(account, id)?.hash !== hash) return;
  const key = keyOf(account, id);
  unstored.delete(key);
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    // Not stored either.
  }
}

/** How `sent` ended: mined, replaced by another at its nonce, or long unknown to the chain. Null while it may still take effect. */
export async function permissionSendEnded(account: string, id: string, sent: Sent, chainId: ChainId, reader: ShopServices["reader"], signal: AbortSignal): Promise<Ended | null> {
  if (!reader) return null;
  const receipt = await reader.receipt(chainId, sent.hash, signal);
  if (receipt) return { block: receipt.blockNumber };
  const sender = (await reader.transactionSender?.(chainId, sent.hash, signal)) ?? null;
  const by = sender ? { from: sender.from, nonce: String(sender.nonce) } : sent.by;
  if (sender && !sent.by && sentPermission(account, id)?.hash === sent.hash) store(account, id, { ...sent, by });
  if (by && reader.blockNumber && reader.minedTransactionCount) {
    const block = await reader.blockNumber(chainId, signal);
    if ((await reader.minedTransactionCount(chainId, by.from, block, signal)) > BigInt(by.nonce)) return { block };
  }
  return !sender && Date.now() - sent.at > LOST_MS ? { block: null } : null;
}

/**
 * Runs `run` alone among those of `name` in this site's tabs, after the one that holds it. `waited`: something may have
 * changed since it was asked for. Without Web Locks it runs at once.
 */
export async function inTurn(locks: LockManager | null | undefined, name: string, run: (waited: boolean) => Promise<void>): Promise<void> {
  let started = false;
  const start = async (waited: boolean) => {
    started = true;
    await run(waited);
  };
  try {
    await locks?.request(name, { ifAvailable: true }, async (lock) => lock && start(false));
    if (locks && !started) await locks.request(name, () => start(true));
  } catch (e) {
    // What failed is `run`, not the lock.
    if (started) throw e;
  }
  if (!started) await run(false);
}
