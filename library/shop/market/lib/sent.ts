// Whether a transaction the wallet sent can still run. Once it is sped up or cancelled, another one takes its place at the
// same nonce, and the first never gets a receipt: only the sender's nonce tells that it is over. A node forgets one that was
// replaced, so its nonce is read early and kept for the page's life.

import { sameAddress } from "../../model/address";

/** Asks a chain one JSON-RPC method: the Shop's own node, or the wallet's. */
export type Ask = (method: string, params: unknown[]) => Promise<unknown>;

const sent = new Map<string, { from: string; nonce: bigint }>();
/** The account each transaction was asked of. Another one may send it for it: a relayer, or a smart wallet's bundler. */
const askedOf = new Map<string, string>();

export function resetSentForTests(): void {
  sent.clear();
  askedOf.clear();
}

/** Notes that `account`'s wallet was asked for `hash` and sent it, as `nonceUsed` needs to know. */
export function noteSent(hash: string, account: string): void {
  askedOf.set(hash.toLowerCase(), account);
}

const quantity = (value: unknown): bigint | null => (typeof value === "string" && /^0x[0-9a-f]{1,64}$/i.test(value) ? BigInt(value) : null);

/**
 * Whether the node told this page about `hash`, and nothing keeps `nonceUsed` from judging it: not one that a smart wallet's
 * bundler sent in the wallet's place. A relayed one counts as known, as there is nothing for its wallet to cancel.
 */
export function nonceKnown(hash: string): boolean {
  const tx = sent.get(hash.toLowerCase());
  const account = askedOf.get(hash.toLowerCase());
  return !!tx && (!account || sameAddress(tx.from, account));
}

/**
 * The nonce of `hash`, if it was learnt and is `from`'s own: kept with the hash, it still tells that one is over after a
 * reload (`keepNonce`). A smart wallet's transaction is sent by its bundler, whose nonce says nothing beside the buyer's.
 */
export function nonceOf(hash: string, from: string): bigint | null {
  const tx = sent.get(hash.toLowerCase());
  return tx && sameAddress(tx.from, from) ? tx.nonce : null;
}

/** Gives back what `nonceOf` told of a transaction of `from`'s. */
export function keepNonce(hash: string, from: string, nonce: bigint): void {
  noteSent(hash, from);
  sent.set(hash.toLowerCase(), { from, nonce });
}

/** Keeps who sent `hash`, and at which nonce, while the node still knows it. One that doesn't leaves it for the next try. */
export async function learnNonce(ask: Ask, hash: string): Promise<void> {
  const key = hash.toLowerCase();
  if (sent.has(key)) return;
  try {
    const tx = (await ask("eth_getTransactionByHash", [hash])) as { hash?: unknown; from?: unknown; nonce?: unknown } | null;
    const nonce = quantity(tx?.nonce);
    if (typeof tx?.hash === "string" && tx.hash.toLowerCase() === key && typeof tx.from === "string" && nonce !== null) sent.set(key, { from: tx.from, nonce });
  } catch {
    // Not read: the next try asks again.
  }
}

/**
 * A block by which `hash` can't run any more, or null: by then its sender had mined a transaction with its nonce, be it this
 * one or the one that took its place, so what either did shows in that block's state. Counted one block behind the newest, so a node that
 * is a block late has it too. Null when the nonce was never learnt, when the count can't be read, or when another account
 * sent it: that one may send the same again at another nonce.
 */
export async function overBy(ask: Ask, hash: string): Promise<bigint | null> {
  await learnNonce(ask, hash);
  const tx = sent.get(hash.toLowerCase());
  if (!tx || !sameAddress(tx.from, askedOf.get(hash.toLowerCase()))) return null;
  try {
    const newest = quantity(await ask("eth_blockNumber", []));
    if (!newest) return null;
    const block = newest - 1n;
    const mined = quantity(await ask("eth_getTransactionCount", [tx.from, `0x${block.toString(16)}`]));
    return mined !== null && mined > tx.nonce ? block : null;
  } catch {
    return null;
  }
}

/** Whether `hash` can't run any more (`overBy`). */
export const nonceUsed = async (ask: Ask, hash: string): Promise<boolean> => (await overBy(ask, hash)) !== null;
