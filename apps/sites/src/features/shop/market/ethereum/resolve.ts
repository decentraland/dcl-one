// What became of the sent steps, read from the chain: mined (the receipt's status, fee and block), replaced at their nonce,
// still on their way, or never seen by the network. Records that share a nonce settle together, since at most one of them
// can be mined: a receipt for one drops the others at once. With no receipt, `dropped` follows a pinned-block rule, so a
// node that lags can't turn a mined purchase into a dropped one: only when the account's mined count a few blocks below
// the head is past the nonce is every receipt at that nonce read again, and their absence trusted only from a node that
// has that head. Anything less stays unresolved.
import type { Hex } from "viem";

import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { orderTakenDown } from "./actions";
import { headBlock, knowsTransaction, minedNonceAt, pendingNonce, receiptOf, type Receipt } from "./chain";
import { onChain, unresolved, type SendRecord } from "./records";
import { rivals, transferredToken, waitsForNobody } from "./venue";

/** How far below the head the mined count is read: a node that lags by fewer blocks still has the receipt. */
export const DROPPED_DEPTH = 5n;
/** How long after it was sent a step the node doesn't know may still be reaching it. After that it counts as lost. */
export const LOST_AFTER_MS = 2 * 60 * 1000;

/** `account`'s `record` as its receipt says it ended, learned `now`. */
export function minedRecord(record: SendRecord, receipt: Receipt, account: string, now: number): SendRecord {
  const removed = receipt.status === "success" ? orderTakenDown(record.purchase, account, receipt.logs) : null;
  return { ...record, outcome: receipt.status, settledAt: now, block: receipt.blockNumber.toString(), ...(receipt.fee !== null ? { fee: receipt.fee.toString() } : {}), ...(removed ? { removed } : {}) };
}

/** `record` once another transaction is known to have taken its nonce, learned `now`. */
export const droppedRecord = (record: SendRecord, now: number): SendRecord => ({ ...record, outcome: "dropped", settledAt: now });

/**
 * The records with every unresolved one of this chain settled when the chain settles it (the same array when nothing
 * changed), as learned `now`. Read errors throw.
 */
export async function resolveRecords(chainId: EthereumChainId, account: string, records: readonly SendRecord[], now: number): Promise<readonly SendRecord[]> {
  const here = records.filter((r) => onChain(r, chainId));
  const open = here.filter(unresolved);
  if (open.length === 0) return records;
  const ends = new Map<string, SendRecord>();
  const drop = (nonce: number) => {
    for (const r of open) if (r.nonce === nonce && !ends.has(r.hash)) ends.set(r.hash, droppedRecord(r, now));
  };
  const readReceipts = async (of: readonly SendRecord[]) => {
    const receipts = await Promise.all(of.map((r) => receiptOf(chainId, r.hash)));
    const mined = of.flatMap((r, i) => (receipts[i] ? [minedRecord(r, receipts[i], account, now)] : []));
    for (const r of mined) ends.set(r.hash, r);
    for (const r of mined) drop(r.nonce);
  };

  await readReceipts(open);
  for (const r of here) if (r.outcome === "success" || r.outcome === "reverted") drop(r.nonce);

  const left = open.filter((r) => !ends.has(r.hash));
  if (left.length > 0) {
    const head = await headBlock(chainId);
    const mined = await minedNonceAt(chainId, account, head > DROPPED_DEPTH ? head - DROPPED_DEPTH : 0n);
    const used = left.filter((r) => mined > BigInt(r.nonce));
    if (used.length > 0) {
      await readReceipts(used);
      const seen = await headBlock(chainId);
      if (seen >= head) for (const r of used) drop(r.nonce);
    }
  }
  return ends.size === 0 ? records : records.map((r) => ends.get(r.hash) ?? r);
}

/**
 * Where an unresolved step stands for the node that answers. `known`: in its pool, or its nonce is already used (below
 * `next`, the account's next nonce). `reaching`: not seen yet, sent a moment ago. `lost`: not seen, and sent long enough
 * ago that it never got there (the broadcast failed, or the page closed before it). A lost step may be replaced, only at
 * its own nonce; it isn't settled until that nonce is used.
 */
export type Standing = "known" | "reaching" | "lost";

export async function standingOf(chainId: EthereumChainId, record: SendRecord, next: number, now: number): Promise<Standing> {
  if (record.nonce < next || (await knowsTransaction(chainId, record.hash))) return "known";
  return now - record.sentAt < LOST_AFTER_MS ? "reaching" : "lost";
}

/** `rivalIn` the account's records, once the chain is asked what became of them. */
export async function rivalOf(chainId: EthereumChainId, account: string, records: readonly SendRecord[], purchase: string, now: number): Promise<{ hash: Hex; earlierTransfer: boolean } | null> {
  if (!records.some((r) => isRival(r, chainId, purchase))) return null;
  return rivalIn(chainId, account, await resolveRecords(chainId, account, records, now), purchase, now);
}

const isRival = (r: SendRecord, chainId: EthereumChainId, purchase: string) => onChain(r, chainId) && unresolved(r) && rivals(r.purchase, purchase);

/**
 * Another send of `purchase`'s token out of the account that may still be mined, whatever this one pays (`nonceFor` has the
 * rule, and holds it again as this one is sent). Null when there is none, or when this one would take the very nonce of the
 * only one, which the network lost. `all`: the account's records, as the chain has just settled them.
 */
export async function rivalIn(chainId: EthereumChainId, account: string, all: readonly SendRecord[], purchase: string, now: number): Promise<{ hash: Hex; earlierTransfer: boolean } | null> {
  const open = all.filter((r) => isRival(r, chainId, purchase));
  if (open.length === 0) return null;
  const found = await nonceFor(chainId, account, all, purchase, now);
  if (found.kind === "free") return null;
  const first = open.find((r) => "hash" in found && r.hash === found.hash) ?? open[0]!;
  return { hash: first.hash, earlierTransfer: transferredToken(first.purchase) !== null };
}

/**
 * The nonce a step of `purchase` would be sent at now: the account's next one. A step the node doesn't know leaves a gap
 * nothing above can be mined over, so while one may still be `reaching` it nothing is sent, and once it is lost its nonce is
 * the one used. `taken`: this purchase has a step at another nonce, or one the node knows, so a new one could be mined
 * beside it. It may only take the place of its own lost step. `behind`: another purchase's step goes first. What this one
 * was reviewed on doesn't hold until that one ends: it may spend the allowance or the MANA this one counts on, and this one
 * would revert, its fee paid. Waiting costs nothing, as it couldn't be mined before that one anyway. `hash`: the step it
 * waits for. A cancel, or an action like it, takes no MANA, so it goes behind anything, and nothing waits for one.
 *
 * What takes a token out of the account, a transfer or an offer's acceptance, is also `behind` any other unresolved send of
 * the same token, at any nonce and whatever the node knows of it: a step this node lost may still be held by others, and be
 * mined once the nonces below it are used, so both could go through, or the later one revert with its fee paid. Only one
 * lost at the very nonce this one takes can't be: one of the two is mined there. `earlierTransfer`: the other is a transfer.
 * That wait may not end by itself: a step below the other one may have to be sent again first.
 */
export async function nonceFor(
  chainId: EthereumChainId,
  account: string,
  all: readonly SendRecord[],
  purchase: string,
  now: number,
): Promise<{ kind: "free"; nonce: number } | { kind: "taken" } | { kind: "reaching"; hash: Hex } | { kind: "behind"; hash: Hex; earlierTransfer: boolean }> {
  const here = all.filter((r) => onChain(r, chainId));
  const open = here.filter(unresolved);
  // A node that lags behind a mined step of ours still counts its nonce as free.
  const used = here.reduce((next, r) => (unresolved(r) || r.outcome === "refused" ? next : Math.max(next, r.nonce + 1)), 0);
  const next = Math.max(await pendingNonce(chainId, account), used);
  const standings = await Promise.all(open.map((r) => standingOf(chainId, r, next, now)));
  const reaching = open.find((_, i) => standings[i] === "reaching");
  if (reaching) return { kind: "reaching", hash: reaching.hash };
  const known = open.filter((_, i) => standings[i] === "known");
  let nonce = next;
  while (known.some((r) => r.nonce === nonce)) nonce++;
  const beside = open.some((r, i) => r.purchase === purchase && (standings[i] !== "lost" || r.nonce !== nonce));
  if (beside) return { kind: "taken" };
  const rival = open.find((r, i) => rivals(r.purchase, purchase) && !(standings[i] === "lost" && r.nonce === nonce));
  if (rival) return { kind: "behind", hash: rival.hash, earlierTransfer: transferredToken(rival.purchase) !== null };
  const first = waitsForNobody(purchase) ? undefined : known.find((r) => r.nonce < nonce && !waitsForNobody(r.purchase));
  return first ? { kind: "behind", hash: first.hash, earlierTransfer: false } : { kind: "free", nonce };
}
