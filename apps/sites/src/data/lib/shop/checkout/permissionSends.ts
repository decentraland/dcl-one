// A transaction that turns a permission off, from its hash until the chain says how it ended, and the block where it did.
// Kept in this browser: sending it again on Ethereum costs another fee, and the page may be reloaded, or open in another tab,
// while it is on its way.
import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import type { ChainId } from "@shop/model/chain";

/**
 * `by`: who sent it and at which nonce, once the chain said so. Nodes usually forget a transaction another one replaced.
 * `fromWallet`: the wallet sent it itself, not the relay.
 */
type Sent = { hash: string; at: number; by?: { from: string; nonce: string }; fromWallet?: true };
/** `block`: where the chain said how it ended; null when it only stopped knowing it. */
type Ended = { block: bigint | null };

const SENT = "dcl-shop-permission-off:v1:";
const BLOCK = "dcl-shop-permission-off-block:v1:";
const UNKNOWN = "dcl-shop-permission-off-unknown:v1:";
/** How long one the chain doesn't know may still show up. Sent again after that, it takes the lost one's nonce. */
const LOST_MS = 30 * 60_000;
/** What this browser wouldn't store, for as long as the page is open. */
const unstored = new Map<string, string>();

const keyOf = (account: string, id: string) => `${account.toLowerCase()}:${id}`;

function read(key: string): string | null {
  try {
    return unstored.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    unstored.delete(key);
  } catch {
    unstored.set(key, value);
  }
}

export function sentPermission(account: string, id: string): Sent | null {
  try {
    const { hash, at, by, fromWallet } = JSON.parse(read(SENT + keyOf(account, id)) ?? "null") ?? {};
    const known = typeof by?.from === "string" && /^\d+$/.test(by.nonce) ? { by: { from: by.from, nonce: String(by.nonce) } } : {};
    if (typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) && typeof at === "number") return { hash, at, ...known, ...(fromWallet === true ? { fromWallet } : {}) };
  } catch {
    // Nothing readable there.
  }
  return null;
}

export function keepSentPermission(account: string, id: string, hash: string, fromWallet = false): void {
  store(account, id, { hash, at: Date.now(), ...(fromWallet ? { fromWallet } : {}) });
}

const store = (account: string, id: string, sent: Sent) => write(SENT + keyOf(account, id), JSON.stringify(sent));

/** Forgets `hash`, never a later one. */
export function forgetSentPermission(account: string, id: string, hash: string): void {
  if (sentPermission(account, id)?.hash !== hash) return;
  const key = SENT + keyOf(account, id);
  unstored.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Not stored either.
  }
}

/**
 * The newest block where one sent for the permission is known to have ended; 0n when none is. Kept once its hash is
 * forgotten: a node behind that block still answers what was true before it, in whichever tab asks.
 */
export function permissionBlock(account: string, id: string): bigint {
  const block = read(BLOCK + keyOf(account, id));
  return block && /^\d+$/.test(block) ? BigInt(block) : 0n;
}

/** Before the hash of the one that ended there is forgotten, so no tab finds neither. */
export function raisePermissionBlock(account: string, id: string, block: bigint): void {
  if (block > permissionBlock(account, id)) write(BLOCK + keyOf(account, id), String(block));
}

/** One was handed over without an answer that says whether it was sent. There is no hash to look for. */
export function noteUnknownSend(account: string, id: string): void {
  write(UNKNOWN + keyOf(account, id), String(Date.now()));
}

/** Whether that happened, in any tab, at `at` or later. */
export const unknownSendSince = (account: string, id: string, at: number): boolean => Number(read(UNKNOWN + keyOf(account, id)) ?? 0) >= at;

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
