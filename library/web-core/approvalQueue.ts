// One approval decision at a time for each account, token and spender, for every page that asks for an approval.

import { bounded } from "./bounded";

/** An earlier approval decision for the same account and spender hasn't ended. Nothing was asked of the wallet. */
export class ApprovalBusyError extends Error {
  override name = "ApprovalBusyError";
  constructor() {
    super("Another MANA approval for this account is still in progress. Try again after it finishes. This attempt sent nothing.");
  }
}

/** What the next decision on each key waits for. It lives in this page's memory. */
const queue = new Map<string, Promise<unknown>>();

/**
 * Runs `decide` once every decision already queued on `key` has ended or let the key go, queued at once so that two
 * never interleave: both would read the same allowance and send an approval each, and on Ethereum the second reverts. One
 * that waits longer than `waitMs` ends with ApprovalBusyError, unsent; the decisions after it still wait for the earlier
 * ones, so giving up never lets a later decision past a stuck one. With no `waitMs`, it waits for as long as they take.
 *
 * `decide` gets `release`. It calls it once the last approval it sends is recorded, so the next decision runs while that
 * one confirms, finds it recorded and unfinished, and says so with its hash. Until then the key stays held, an open wallet
 * prompt included: freeing it while a prompt is open would let a second approval through. A decision's reads are bounded,
 * so a wallet that stops answering a read doesn't hold the key; a prompt or a relay request left unanswered does, for as
 * long as it lasts, and only `waitMs` lets the decisions behind it give up.
 */
export function serialized<T>(key: string, decide: (release: () => void) => Promise<T>, waitMs?: number): Promise<T> {
  const prior = queue.get(key) ?? Promise.resolve();
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mine = (waitMs === undefined ? prior : bounded(prior, waitMs)).then(
    () => decide(release),
    () => {
      throw new ApprovalBusyError();
    },
  );
  const tail = Promise.all([prior, Promise.race([released, mine.catch(() => {})])]);
  queue.set(key, tail);
  void tail.then(() => {
    if (queue.get(key) === tail) queue.delete(key);
  });
  return mine;
}

export function resetApprovalQueueForTests(): void {
  queue.clear();
}
