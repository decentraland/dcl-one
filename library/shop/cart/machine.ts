// The per-group checkout state machine. Different chain transactions cannot promise an atomic basket
// (SHOP.md), so each confirmation group advances alone:
//
//   idle -> authorizing -> submitted -> pending -> confirmed
//                 \             \          \
//                  failed/expired  failed (a rejection before broadcast, or a confirmed revert)
//
// `submitted` is entered the moment a transaction is handed to a wallet or the relay, before any hash
// is known: from then on the group may have been broadcast, so it is only ever watched, never re-run. A MANA
// group whose answer was lost, or whose transaction has no receipt, may send again the very payment it signed (`payment`),
// and nothing else.
// A resume re-runs idle, failed and expired groups (and authorizing ones, releasing their credits
// first), watches submitted and pending ones, and leaves confirmed ones alone.

import type { GroupFailure, GroupProgress, GroupStatus, PurchaseState, SignedPayment } from "../model/purchase";
import type { CartGroup } from "./partition";

export type GroupEvent =
  | { type: "authorize" }
  /** `expiresAt`: when the credit stops being spendable (unix seconds). */
  | { type: "authorized"; creditIds: string[]; expiresAt?: number }
  /** Its credit was first seen expired unspent, its expiry proven by the chain. */
  | { type: "creditOver" }
  /** `sentBy`: who is handed the payment, the relay or the buyer's wallet. */
  | { type: "submit"; sentBy?: "relay" | "wallet" }
  /** The relayed payment about to be sent, or none: the wallet sends its own transaction instead. */
  | { type: "signed"; payment: SignedPayment | null }
  | { type: "hash"; txHash: string }
  | { type: "observed" }
  | { type: "confirmed"; txHash?: string }
  | { type: "failed"; failure: GroupFailure }
  | { type: "expired" };

export class InvalidTransition extends Error {
  override name = "InvalidTransition";
  constructor(
    readonly from: GroupStatus,
    readonly event: GroupEvent["type"],
  ) {
    super(`a ${from} group cannot take ${event}`);
  }
}

/** The statuses a group starts from. */
export const RESTARTABLE: readonly GroupStatus[] = ["idle", "failed", "expired"];

function failureAllowed(group: GroupProgress, failure: GroupFailure): boolean {
  if (group.status === "authorizing") return true;
  if (group.status === "submitted" || group.status === "pending") {
    if (failure.kind === "reverted") return group.txHash !== null;
    return failure.kind === "rejected" && group.txHash === null && group.status === "submitted";
  }
  return false;
}

export function canTransition(group: GroupProgress, event: GroupEvent): boolean {
  switch (event.type) {
    case "authorize":
      return RESTARTABLE.includes(group.status);
    case "authorized":
    case "submit":
    case "expired":
      return group.status === "authorizing";
    case "signed":
      // With a transaction to follow, only that same payment going out again.
      if (group.txHash !== null) return groupInFlight(group) && !!event.payment && event.payment.data === group.payment?.data;
      return group.status === "submitted";
    case "creditOver":
      return groupInFlight(group);
    case "hash":
      return group.status === "submitted" || group.status === "pending";
    case "observed":
      return group.status === "submitted";
    case "confirmed":
      return group.status === "submitted" || group.status === "pending";
    case "failed":
      return failureAllowed(group, event.failure);
  }
}

/** Only told apart, not secret: `crypto` is a host global, which this library compiles without. */
const newAttemptId = (): string => Math.random().toString(36).slice(2);

/** When `group` changes now: always after its last change, even within one tick of the clock, so its newer copy can be told. */
const changedAt = (group: GroupProgress, now: number): number => Math.max(now, group.updatedAt + 1);

export function transition(group: GroupProgress, event: GroupEvent, now: number = Date.now()): GroupProgress {
  if (!canTransition(group, event)) throw new InvalidTransition(group.status, event.type);
  const base = { ...group, updatedAt: changedAt(group, now) };
  switch (event.type) {
    case "authorize":
      return { ...base, status: "authorizing", failure: null, txHash: null, creditIds: [], creditExpiresAt: undefined, creditOverAt: undefined, attempts: group.attempts + 1, attemptId: newAttemptId(), payment: undefined, sentBy: undefined };
    case "authorized":
      return { ...base, creditIds: [...event.creditIds], creditExpiresAt: event.expiresAt };
    case "creditOver":
      return { ...base, creditOverAt: now };
    case "submit":
      return { ...base, status: "submitted", sentBy: event.sentBy };
    case "signed":
      return { ...base, payment: event.payment ?? undefined };
    case "hash":
      return { ...base, txHash: event.txHash };
    case "observed":
      return { ...base, status: "pending" };
    case "confirmed":
      return { ...base, status: "confirmed", txHash: event.txHash ?? group.txHash, failure: null, payment: undefined };
    case "failed":
      return { ...base, status: "failed", failure: event.failure, payment: undefined };
    case "expired":
      return { ...base, status: "expired" };
  }
}

export function newCheckout(account: string, groups: CartGroup[], now: number = Date.now(), id?: string, checkoutId?: string): PurchaseState {
  return {
    id: id ?? `${account.toLowerCase()}:${now}`,
    account: account.toLowerCase(),
    createdAt: now,
    groups: groups.map((g) => ({
      keyId: g.keyId,
      key: g.key,
      lineIds: [...g.lineIds],
      status: "idle",
      creditIds: [],
      txHash: null,
      failure: null,
      updatedAt: now,
      attempts: 0,
      ...(checkoutId ? { checkoutId } : {}),
    })),
  };
}

/** Whether the group was handed off and hasn't ended: it may be on its way. */
export function groupInFlight(group: Pick<GroupProgress, "status">): boolean {
  return group.status === "submitted" || group.status === "pending";
}

const sentOrBought = (g: GroupProgress): boolean => groupInFlight(g) || g.status === "confirmed";

/** Whether the group's purchase left the buyer for sure: handed off is not enough, the wallet may still decline until there is a hash. */
export function groupSent(group: Pick<GroupProgress, "status" | "txHash">): boolean {
  return group.status === "pending" || group.status === "confirmed" || (group.status === "submitted" && group.txHash !== null);
}

/** Whether the group is being paid or was: its buyer is authorizing it, it was sent, or it was bought. */
export function groupUnderWay(group: GroupProgress): boolean {
  return group.status === "authorizing" || sentOrBought(group);
}

/** Whether `a` (of checkout `of`) and `b` (of `other`) are one attempt at a group: a new checkout takes over the groups it keeps. */
export function sameAttempt(a: GroupProgress, of: PurchaseState, b: GroupProgress, other: PurchaseState): boolean {
  if (a.keyId !== b.keyId) return false;
  if (a.attemptId || b.attemptId) return a.attemptId === b.attemptId;
  // Stored before attempts were named: the same checkout, or a group carried over as it was.
  return a.attempts === b.attempts && (of.id === other.id || a.updatedAt === b.updatedAt);
}

/**
 * Whether `stored` holds a group of `which` that `mine` doesn't follow. A page that has the attempt but not yet sent doesn't
 * follow it either: it was opened while another page was starting it.
 */
function unfollowed(stored: PurchaseState | null, mine: PurchaseState | null, which: (g: GroupProgress) => boolean): boolean {
  return !!stored && stored.groups.some((g) => which(g) && !mine?.groups.some((m) => sentOrBought(m) && sameAttempt(g, stored, m, mine)));
}

/** Whether `stored` holds a group in flight that `mine` doesn't follow: another page started it. */
export function inFlightElsewhere(stored: PurchaseState | null, mine: PurchaseState | null): boolean {
  return unfollowed(stored, mine, groupInFlight);
}

/** Whether `stored` holds a purchase `mine` doesn't follow, in flight or already bought. */
export function startedElsewhere(stored: PurchaseState | null, mine: PurchaseState | null): boolean {
  return unfollowed(stored, mine, sentOrBought);
}

/** Whether another page moved on a group in flight that `mine` follows too. */
export function movedElsewhere(stored: PurchaseState | null, mine: PurchaseState | null): boolean {
  if (!stored || !mine) return false;
  return mine.groups.some((m) => groupInFlight(m) && stored.groups.some((g) => sameAttempt(g, stored, m, mine) && g.updatedAt > m.updatedAt));
}

export function applyEvent(state: PurchaseState, keyId: string, event: GroupEvent, now: number = Date.now()): PurchaseState {
  const index = state.groups.findIndex((g) => g.keyId === keyId);
  if (index < 0) throw new Error(`no group ${keyId} in checkout ${state.id}`);
  const groups = state.groups.slice();
  groups[index] = transition(state.groups[index]!, event, now);
  return { ...state, groups };
}

export type ResumePlan = {
  /** Groups to start (again). */
  run: GroupProgress[];
  /** Credit salts to cancel before re-running: authorizations nothing was handed off for. */
  release: string[];
  /** Groups that may have been broadcast: follow their transaction, never re-run. */
  watch: GroupProgress[];
  done: GroupProgress[];
};

export function resumePlan(state: PurchaseState): ResumePlan {
  const plan: ResumePlan = { run: [], release: [], watch: [], done: [] };
  for (const group of state.groups) {
    if (group.status === "confirmed") plan.done.push(group);
    else if (group.status === "submitted" || group.status === "pending") plan.watch.push(group);
    else {
      plan.run.push(group);
      if (group.status === "authorizing") plan.release.push(...group.creditIds);
    }
  }
  return plan;
}

/** Puts every group the plan re-runs back to idle, so `authorize` can start it. */
export function prepareResume(state: PurchaseState, now: number = Date.now()): PurchaseState {
  return {
    ...state,
    groups: state.groups.map((g) =>
      g.status === "authorizing" ? { ...g, status: "idle" as const, creditIds: [], updatedAt: changedAt(g, now) } : g,
    ),
  };
}

export type CheckoutSummary = Record<GroupStatus, number> & { complete: boolean; settled: number; total: number };

export function checkoutSummary(state: PurchaseState): CheckoutSummary {
  const counts: Record<GroupStatus, number> = {
    idle: 0,
    authorizing: 0,
    submitted: 0,
    pending: 0,
    confirmed: 0,
    failed: 0,
    expired: 0,
  };
  for (const g of state.groups) counts[g.status] += 1;
  return {
    ...counts,
    complete: counts.confirmed === state.groups.length,
    settled: counts.confirmed,
    total: state.groups.length,
  };
}
