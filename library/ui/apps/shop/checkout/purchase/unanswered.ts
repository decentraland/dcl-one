// A relayed MANA payment whose answer was lost (it may have been sent, or never left), or whose transaction has no receipt
// (it may still be mined, or was dropped). Its group keeps the exact call the buyer signed (`GroupProgress.payment`), so
// "Check again" sends those bytes and no others. The signature names one nonce, which the contract spends when the call
// runs, so however often it is sent it runs at most once. How it ended is read from the chain (../chain/manaEvidence) or
// from the relay's answer:
//
//  - bought: the call ran at its nonce, or the relay answers the transaction it was sent in (then its receipt decides);
//  - not bought: another call spent the nonce, or the listing ended with the nonce unused, or the relay refuses this call
//    while the nonce is still unused, and it never answered with a transaction, or its last one reverted over a day ago;
//  - unknown: anything else. The group stays as it is, and nothing new is signed for its lines.

import { decodeFunctionData, keccak256, type Hex } from "viem";

import { groupInFlight, sameAttempt } from "@shop/cart/machine";
import type { CartStorage } from "@shop/cart/storage";
import { readCheckout } from "@shop/cart/store";
import { MARKETPLACE_ABI } from "@shop/checkout/chain/abi";
import { buyNowNamespace, manaPaymentLock } from "@shop/checkout/persistenceKeys";
import type { ChainId } from "@shop/model/chain";
import type { GroupProgress, PurchaseState, SignedPayment } from "@shop/model/purchase";
import { pageLocalStorage, pageSessionStorage } from "../../../../../web-core/pageStorage";
import { pageLocks, webLock } from "../../../../../web-core/web-lock";
import { resolveMana, type ManaEvidence } from "../chain/manaEvidence";
import type { MetaTxStyle } from "../chain/contracts";
import { decodeExecuteMetaTransaction } from "../chain/metatx";
import { defaultSleep } from "../chain/rpc";
import type { RailContext } from "./rail";

/** A stored payment read back: the call it runs, and the venue it runs at. */
export type UnansweredPayment = { payment: SignedPayment; call: Hex; chainId: ChainId; venue: { address: string; metaTx: MetaTxStyle } };

export type PaymentEnding =
  | { kind: "bought"; txHash: Hex }
  | { kind: "replaced" }
  | { kind: "expired" }
  | { kind: "unknown" };

/**
 * How long the relay surely still knows a payment it was sent: it keeps a day. Past it, "never sent" is true of the last
 * request only, and says nothing about the first.
 */
const RELAY_REMEMBERS_MS = 23 * 60 * 60_000;
/**
 * How long the relay surely answers the same bytes with the transaction it sent them in. A little under its 15 minutes:
 * past those, while the nonce is unused, it may send them in another one.
 */
const RELAY_REPEATS_MS = 13 * 60_000;
/** By when the relay has surely forgotten a payment: until then it answers one it refuses with the transaction it sent. */
const RELAY_FORGETS_MS = 25 * 60 * 60_000;
/** How long a request that got no answer may still be on its way to the relay. */
const ON_ITS_WAY_MS = 60_000;
/** How long the relay may take to answer a payment sent again. */
export const RESEND_MS = 30_000;
/** Past a listing's end by the chain's clock, this much more: two reads may come from nodes a little apart. */
const EXPIRY_MARGIN_S = 3_600n;

const DECIMAL = /^\d{1,78}$/;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The payment the group sent, as stored, when it is a call `buyer` signed; null when it holds none, or none that can be read. */
export function signedPayment(progress: GroupProgress, buyer: string): UnansweredPayment | null {
  const key: Partial<GroupProgress["key"]> | undefined = progress.key;
  const payment: Partial<SignedPayment> | undefined = progress.payment;
  if (!payment || key?.method !== "mana" || typeof key.chainId !== "number") return null;
  if (typeof payment.to !== "string" || typeof payment.data !== "string" || typeof payment.nonce !== "string" || !DECIMAL.test(payment.nonce)) return null;
  if (payment.fromBlock !== null && (typeof payment.fromBlock !== "string" || !DECIMAL.test(payment.fromBlock))) return null;
  if (!isTime(payment.firstSentAt) || !isTime(payment.unansweredAt)) return null;
  const metaTx: MetaTxStyle = key.call?.kind === "storeBuy" ? "functionSignature" : "functionData";
  const execution = decodeExecuteMetaTransaction(metaTx, payment.data as Hex);
  if (execution?.from !== buyer.toLowerCase()) return null;
  return { payment: payment as SignedPayment, call: execution.functionData, chainId: key.chainId as ChainId, venue: { address: payment.to, metaTx } };
}

/** Whether the payment went to the relay more than once. */
export const sentAgain = (payment: SignedPayment): boolean => payment.unansweredAt !== payment.firstSentAt;

/** Whether the payment may have gone out in two transactions: it was sent again after the relay could stop answering with the first. */
export function mayHaveTwoTransactions(payment: SignedPayment): boolean {
  const apart = payment.unansweredAt - payment.firstSentAt;
  return !(apart >= 0 && apart < RELAY_REPEATS_MS);
}

/**
 * `payment`, just sent again, once the relay answered it with another transaction than the one it had: by the relay's clock
 * it stopped answering with the first, whatever the buyer's clock says.
 */
export const inAnotherTransaction = (payment: SignedPayment): SignedPayment => ({ ...payment, firstSentAt: Math.min(payment.firstSentAt, payment.unansweredAt - RELAY_REPEATS_MS) });

/** Whether a refusal of the payment says that the relay sent it nowhere in the day before: it was last sent longer ago. */
export const relayForgot = (payment: SignedPayment, now: number): boolean => now - payment.unansweredAt >= RELAY_FORGETS_MS;

/** When the first of the call's listings ends (unix seconds): past it the contract refuses the whole call. Null for a mint. */
function endsAt(call: Hex): bigint | null {
  try {
    const { functionName, args } = decodeFunctionData({ abi: MARKETPLACE_ABI, data: call });
    if (functionName !== "accept" && functionName !== "acceptWithCoupon") return null;
    const ends = [...args[0], ...(args[1] ?? [])].map((signed) => signed.checks.expiration);
    return ends.length ? ends.reduce((a, b) => (a < b ? a : b)) : null;
  } catch {
    return null;
  }
}

/** How the payment ended, from the chain alone: this sends nothing. A read that fails leaves it unknown. */
export async function readEnding(p: UnansweredPayment, buyer: string, evidence: ManaEvidence): Promise<PaymentEnding> {
  try {
    const ends = endsAt(p.call);
    // Read before the nonce: a nonce still unused past that moment can't be spent by this call any more.
    const time = ends === null ? null : BigInt(await evidence.finalizedTime(p.chainId));
    const attempt = { nonce: p.payment.nonce, data: p.call, fromBlock: p.payment.fromBlock ?? undefined, sends: [{ stage: "dispatched", payload: keccak256(p.payment.data as Hex) }] };
    const read = await resolveMana(attempt, { chainId: p.chainId, buyer, venue: p.venue, evidence });
    if (read.kind === "succeeded") return { kind: "bought", txHash: read.txHash };
    if (read.kind === "failed") return { kind: "replaced" };
    if (read.retry && ends !== null && time !== null && time > ends + EXPIRY_MARGIN_S) return { kind: "expired" };
  } catch {
    // An unread chain says nothing about the payment.
  }
  return { kind: "unknown" };
}

/** Whether the relay's "never sent" for a payment sent again, its nonce still unused, covers every earlier request of it. */
export function coversEverySend(payment: SignedPayment, now: number): boolean {
  const sinceFirst = now - payment.firstSentAt;
  return sinceFirst >= 0 && sinceFirst <= RELAY_REMEMBERS_MS && now - payment.unansweredAt >= ON_ITS_WAY_MS;
}

export const UNANSWERED_ELSEWHERE = "You already have a payment for this item waiting for an answer, in your cart or in Buy now. Check that one again first. This new payment wasn't sent.";

/**
 * Whether the buyer's cart, or this tab's Buy now, holds a payment for one of `lineIds` that hasn't ended and that `mine`
 * doesn't follow: it may have gone through, and buying the line here as well would pay for it twice.
 */
export function unansweredElsewhere(buyer: string, lineIds: readonly string[], mine: PurchaseState | null): boolean {
  const account = buyer.toLowerCase();
  const tab = pageSessionStorage();
  const buyNow = (lineId: string): CartStorage | null =>
    tab && { getItem: (key) => tab.getItem(buyNowNamespace(lineId) + key), setItem: () => {}, removeItem: () => {} };
  return [pageLocalStorage(), ...lineIds.map(buyNow)].some((storage) => {
    const checkout = readCheckout(storage, account);
    if (!checkout) return false;
    // By attempt: two checkouts started at one reading of the clock have the same id.
    const followed = (g: GroupProgress) => !!mine?.groups.some((m) => sameAttempt(g, checkout, m, mine));
    return checkout.groups.some((g) => groupInFlight(g) && !!g.payment && g.lineIds.some((id) => lineIds.includes(id)) && !followed(g));
  });
}

const LOCK_TRIES = 5;
const LOCK_GAP_MS = 50;

/**
 * The browser's lock on `ctx.buyer`'s MANA payments: `busy` when another page holds it, `none` where the browser has no
 * locks. A page asking again right after its own release can still find it taken, so it asks a few times.
 */
export async function takePaymentLock(ctx: Pick<RailContext, "buyer" | "locks">): Promise<{ kind: "held"; release: () => void } | { kind: "busy" } | { kind: "none" }> {
  const locks = ctx.locks === undefined ? pageLocks() : ctx.locks;
  if (!locks) return { kind: "none" };
  for (let tried = 1; ; tried++) {
    const release = await webLock(locks, manaPaymentLock(ctx.buyer));
    if (release) return { kind: "held", release };
    if (tried >= LOCK_TRIES) return { kind: "busy" };
    await defaultSleep(LOCK_GAP_MS);
  }
}
