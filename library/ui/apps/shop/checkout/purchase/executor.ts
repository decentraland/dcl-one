// from: shop@94584a5c:app/src/pages/Cart.tsx (charge, chargeWithMana, withManaApprovals, the failure
//       accounting around partitionReservations), app/src/lib/buy.ts, app/src/lib/buy-gasless.ts
// Runs ONE confirmation group of a checkout through the foundation's per-group state machine
// (cart/machine: idle -> authorizing -> submitted -> pending -> confirmed | failed | expired), so every
// group completes, fails or stays pending on its own and a resume re-runs only the unfinished ones.
//
//  - A credits group authorizes ONE credit for the whole group (POST credit-authorizations/batch, with
//    the server's quoted cents per unit), then spends it in one useCredits: relayed by default, the
//    buyer's own transaction only for a self-custody wallet when the relay cannot run. A 402 is a
//    top-up, reported as such; nothing ever moves the group to MANA.
//  - A MANA group checks the MANA allowance its spender needs (a self-custody wallet is asked to
//    approve first, a managed wallet is never shown approval wording), then accepts or mints.
//  - `submit` is dispatched at the hand-off (the relayed signature, or right before the wallet is asked
//    to send). From then on the group is only watched; its credits are released only when nothing was
//    handed off, or its transaction mined and reverted. A relay that gave no usable answer, or a hash
//    with no receipt yet, leaves the group pending with its reservation kept.
//  - A MANA group whose relayed payment got no answer, or whose transaction has no receipt, sends that same
//    payment again when the buyer checks again, never another one, until the chain or the relay says how it
//    ended (./unanswered).

import type { Hex } from "viem";

import { insufficientCredits, isShopApiError, creditsDisabled, creditOperationReused, creditPriceChanged, raisedBeforeTransport, tooManyLiveCredits } from "@shop/api/client";
import type { CreditBatchAuthorization, CreditBatchRequest } from "@shop/api/types";
import { groupInFlight, prepareResume, RESTARTABLE, resumePlan, type GroupEvent } from "@shop/cart/machine";
import type { CartGroup } from "@shop/cart/partition";
import type { CartStore } from "@shop/cart/store";
import type { GroupFailure, GroupProgress, PurchaseState, SignedPayment } from "@shop/model/purchase";
import { isIapMode } from "../../iap";
import { authorizeUsdCreditGroup, creditOrigin, cancelUsdIntents, type NamedAuthorization, type SignedSession } from "@shop/credits/credits";
import { noteEndedCredits } from "@shop/credits/endedCredits";
import { gaslessEnabled } from "../chain/config";
import { deadline, type ManaEvidence } from "../chain/manaEvidence";
import { GaslessUnavailableError, isGaslessUnavailable, isSignatureDeclined, provedNotSent, readMetaTxNonce, relaySignedMetaTransaction, type SignedCall } from "../chain/metatx";
import { assertSender, isNoSender, offRelayChain, relayRuns } from "../chain/sender";
import { accountCodeKind, isPendingTxError, isRevertedTxError, isWalletRefusal, wasRefusedBeforeWallet } from "../chain/wallet";
import { AuthorizationKind, needsApprovalStep, ensureAuthorization, type AuthorizationContext, type ShopAuthorization } from "../lib/authorizations";
import { AllowanceShortError, AllowanceUnreadError, directAllowance, directGrantHold, DirectSaleHeldError, raiseDirectFloorLocked, SaleAllowanceUnreadError } from "../lib/directGrant";
import { readSellerPermission } from "../lib/sellerPermission";
import { manaAllowance } from "@shop/checkout/lib/allowance";
import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { ERROR_COPY, friendlyError, isRejection, relayLimitText, relayWaitText } from "@shop/checkout/lib/errors";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { canPayGasItself, isManagedWallet } from "@shop/checkout/lib/wallet-kind";
import { belowRelayMinimum } from "@shop/payment/rule";
import { chainContracts, requireContracts } from "../chain/contracts";
import { checkoutLineFor, purchaseTargetFor, toUnits, tradeManaPrice, type ResolvedLine } from "./cart";
import { buildGroupUseCreditsArgs, buyManyWithCredits, CallNotKeptError, groupPurchases, type AnyPurchase, type BuiltUseCredits, type ListingCoupon } from "./credits";
import type { SignedTrade } from "./encoding";
import { buyManyGasless, isSettlementPending, waitForSettlement } from "./gasless";
import { acceptPayingMana, ApprovalNotGivenError, manaSpenderFor, mintPayingMana, NOT_APPROVED, purchaseFor, relayedAllowanceCovers, SaleCancelledError, splitTerms, type MintToBuy } from "./mana";
import { assertReviewLive, NO_REVIEW, ReviewEndedError } from "@shop/model/review";
import { assertCreditsHeld, CreditExpiredError, FeeDeclinedError, feePayer, type FeeRequest, payable } from "./payFee";
import type { RailContext } from "./rail";
import { heldByBuyer, listedTokens, listingCheck, sellerCheck, SellerStoppedError, tokensOfCall, type AlreadySent, type CreditsHeld } from "./sellerCheck";
import { expiredCredit, expiryProvenSince, findCreditRecords } from "./splitHold";
import { createSpendGuard, type SpendGuard } from "@shop/checkout/purchase/spend-guard";
import { isMetaTxPending, isMetaTxReverted } from "./tx-confirm";
import { coversEverySend, inAnotherTransaction, mayHaveTwoTransactions, readEnding, relayForgot, RESEND_MS, sentAgain, signedPayment, takePaymentLock, UNANSWERED_ELSEWHERE, type UnansweredPayment } from "./unanswered";

/**
 * One approval a group needs before its sale. `direct`: off the relay's chain, where the buyer's wallet grants exactly
 * `requiredWei` (`grantDirect`), the most the sale can pull, and never in full; `usdPegged` when a USD-pegged price makes
 * that more than its quote; `replaces`, the short allowance other than zero read before the step, which the wallet first
 * clears (`grantDirect`'s `reset`), so it asks twice. `heldClearing`: this browser holds such a clearing whose outcome
 * isn't known (`directGrantHold`), which the step's grant reconciles before the wallet is asked anything, so neither a
 * count of prompts nor the allowance read before stands: `covered` when that allowance covers the sale (the clearing would
 * still mine before it), `short` when it doesn't.
 */
export type DirectApproval = { usdPegged: boolean; replaces?: bigint; heldClearing?: "covered" | "short" };

/**
 * `inEffect`: for a sale the relay carries, settles once the approval given shows on the chain, or after about 15 s without
 * it. The step stays on screen until then; the purchase itself reads how that ended. `check`: what its grant awaits before
 * each of its requests (`AuthorizationContext`).
 */
export type ApprovalRequest = { check?: AuthorizationContext["check"]; auth: ShopAuthorization; index: number; total: number; requiredWei: bigint; keyId: string; direct?: DirectApproval; inEffect?(): Promise<void> };

/**
 * Paying ONE unit with Credits and MANA together: a credit for the Credits part (`creditsCents` of the line's whole quote),
 * and the rest pulled from the buyer's MANA in the same useCredits. `confirmedWei`: the most MANA the buyer agreed to pay;
 * `session`: the signed session the node authorizes a part for. The credit must be exactly the node's share of the sale's
 * MANA (`splitTerms`), and both caps are encoded from it. It goes only through the fee-free relay, never from the wallet
 * instead. The MANA allowance for the gap is the caller's to have in place before the group runs.
 */
export type SplitPlan = {
  creditsCents: number;
  confirmedWei: bigint;
  session: SignedSession;
  /** The buyer approved its MANA in this purchase, which a stop after it says. */
  authorized?: boolean;
  /**
   * The credit the node issued, once checked to be the share it must be: before anything is signed for it. False: the
   * caller couldn't keep the purchase's record, so nothing is signed or sent and the credit is released.
   */
  onCredit?: (credit: { id: string; expiresAt: number }) => boolean | void;
  /**
   * The exact bytes the sale is about to send (the relayed execution as signed), before they go: false when the caller
   * couldn't keep their identity, and then nothing is sent and the credit is released.
   */
  onEnvelope?: (bytes: Hex) => boolean | void;
};

export type CheckoutDeps = {
  ctx: RailContext;
  /** In-world checkout shares this executor with Sites. */
  creditSurface?: "in_world";
  shopCheckout?: CreditBatchRequest["shopCheckout"];
  store: CartStore;
  /** A self-custody wallet approves MANA spending explicitly; resolves true once the approval is granted. */
  requestApproval?: (request: ApprovalRequest) => Promise<boolean>;
  /**
   * Every MANA approval takes `requestApproval`'s step, a managed wallet's too, whose signer asks its account nothing: the
   * in-world shell's, and an email account's in the web Shop. Off, a managed wallet signs it without a step of ours.
   */
  approvalStepAlways?: boolean;
  guard?: SpendGuard;
  /**
   * The chain's word on a relayed MANA payment. With it, a MANA group keeps the payment it signed before sending it, one
   * page of the browser pays in MANA at a time, and a group whose answer was lost, or whose transaction has no receipt, is
   * followed by `watchGroup` to its end, by its credit's record for a Credits group. Absent, nothing is kept or read: a
   * caller with a record of its own (the in-world shell).
   */
  manaEvidence?: ManaEvidence;
  /** Whether another checkout of this browser holds an unanswered payment for one of the lines: then the group is refused. */
  unansweredElsewhere?: (lineIds: readonly string[]) => boolean;
  /** A credits group of one unit paid with Credits and MANA together (see SplitPlan); absent, credits pay it all. */
  split?: SplitPlan;
  /**
   * A credits group paid by its credits (no `split`): its credit and its useCredits as built, before anything is signed for
   * it, so the caller can keep what an execution must carry to count as this group's. False: the caller couldn't keep it,
   * and then nothing is signed or sent and the credit is released. Called again with the same terms if the wallet sends it
   * after the relay couldn't.
   */
  onCreditsCall?: (call: { creditId: string; expiresAt: number; built: BuiltUseCredits }) => boolean | void;
  /**
   * With `onCreditsCall`: the exact bytes the group's transaction is about to carry (the relayed execution as signed, or the
   * useCredits the wallet is handed), before they go. False: the caller couldn't keep their identity, and nothing is sent.
   * A group kept this way is its caller's to attribute: a revert of the hash it was answered is never taken as its own here.
   */
  onCreditsEnvelope?: (bytes: Hex) => boolean | void;
  /**
   * With `onCreditsCall`: the group won't be kept after all, because its transaction is about to be sent by a contract
   * account (a smart wallet), whose transaction carries its own call to itself, not the useCredits the group was kept with.
   * The caller drops what it kept, and the group is followed as any Credits group is. False: the caller couldn't do that,
   * and nothing is sent.
   */
  onCreditsUnkept?: () => boolean | void;
  /**
   * A UUID naming this credits group's authorization: the node keys it by the signer and this id, so the same request posted
   * again replays the same credit, and the same id with other lines is refused (`operation_reused`). With it, the request is
   * handed to `onAuthorizeDispatch` before each post; when no answer of the node's could be read, the same request is posted
   * once more (the node replays it if the first was carried out); and if that leaves it unknown too, or is itself refused,
   * the group ends `authUnknown`: the first post may have reserved a credit, and nothing here says otherwise. Absent, the
   * request and its failures are handled as they always were. One group at a time: `runGroup` alone runs a group under it
   * (runGroups and resumeCheckout run nothing with it).
   */
  operationId?: string;
  /**
   * Names each credits group's authorization with an id the store keeps until its credit comes back (`CartStore.creditRequest`),
   * so a try after a lost answer gets the credit the node already holds. A group whose answer is still unread after the one
   * retry fails, to be tried again. Absent for a caller that keeps a record of its own (the in-world shell).
   */
  keepCreditRequests?: boolean;
  /** With `operationId`: how long one post may take, its answer read whole, before it is taken as unanswered (AUTHORIZE_MS). */
  authorizeTimeoutMs?: number;
  /**
   * With `operationId`: the exact request about to be posted (`attempt` 1, or 2 for the one retry), before it goes, so the
   * caller can keep that it may have been sent and what reproduces it. False: nothing is posted (on the retry, the group
   * ends `authUnknown`, as the first post may have reserved).
   */
  onAuthorizeDispatch?: (request: AuthorizationDispatch) => boolean | void;
  /**
   * The credit the node issued for this credits group, before anything else happens with it (no check, no signature). False:
   * the caller couldn't keep it, and then the credit is released and nothing is signed or sent.
   */
  onAuthorized?: (credit: { id: string; expiresAt: number }) => boolean | void;
  /** For a caller whose every try has a store of its own (the in-world shell): `CartStore.maybeSent` of the tries before this one. */
  maybeSentBefore?: boolean;
};

/** How long one named authorization post may take, its answer read whole, before it counts as unanswered. */
export const AUTHORIZE_MS = 20_000;

/** A credits group's authorization request as it is about to be posted, with the signed session that goes beside it. */
export type AuthorizationDispatch = { operationId: string; attempt: 1 | 2; body: CreditBatchRequest; session?: SignedSession };

/** The MANA a unit's sale moves: a mint's price, or a MANA listing's after its coupon; null for a USD-pegged one. */
export function splitPriceOf(unit: ResolvedLine): bigint | null {
  if (unit.acquisition === "trade") return tradeManaPrice(unit.trade, unit.coupon);
  return BigInt(unit.priceWei);
}

export type TopUpNeeded = { requiredCents: number; balanceCents: number };

export type GroupResult =
  /** `sentBy`: who sent a Credits payment run here, the relay or the buyer's wallet. */
  | { status: "confirmed"; txHash: string | null; sentBy?: "relay" | "wallet" }
  | { status: "pending"; txHash: string | null; wait?: string }
  | {
      status: "failed";
      failure: GroupFailure;
      topUp?: TopUpNeeded;
      released: string[];
      /** Which of the node's refusals of the credit it was, when its caller acts on them apart. */
      refusal?: "priceChanged" | "operationReused" | "tooManyLive";
      /** The buyer left its network fee for later: the groups after it don't run. */
      later?: true;
    }
  | { status: "skipped"; reason: string }
  /**
   * A group with an `operationId` whose credit the node may have reserved without the answer being read (deps.operationId):
   * nothing was signed or sent for it, and whether a credit exists is unknown until a request with the same id says so.
   */
  | { status: "authUnknown"; operationId: string };

const RELAY_REFUSED = "The relay refused this purchase.";

const FALLBACK = "We couldn't complete this part of your purchase. Nothing was charged for it.";
const NO_CREDIT_ANSWER = "We didn't get an answer about your Credits, so nothing was bought. Try again now: Credits already held for this purchase are used for it, or come back on their own.";

function dispatchSafe(store: CartStore, keyId: string, event: GroupEvent): void {
  try {
    store.dispatch(keyId, event);
  } catch (e) {
    console.warn("[shop/checkout] ignored an out-of-order group event", keyId, event.type, e);
  }
}

function progressOf(store: CartStore, keyId: string): GroupProgress | null {
  return store.getSnapshot().checkout?.groups.find((g) => g.keyId === keyId) ?? null;
}

/** How long a read of the buyer's account may take before a kept group stops, nothing sent. */
export const ACCOUNT_READ_MS = 10_000;

/** Thrown before the wallet is handed anything when what the buyer's account is couldn't be read: nothing was sent. */
class AccountUnreadError extends Error {
  constructor() {
    super("We couldn't check your account, so nothing was sent and nothing was charged. Try again.");
    this.name = "AccountUnreadError";
  }
}

/**
 * What `ctx.buyer`'s account is on `chainId`, as `accountCodeKind` classifies the bytecode read; `unknown` too for a read
 * that fails or takes longer than ACCOUNT_READ_MS.
 */
async function accountKind(ctx: RailContext, chainId: number): Promise<"eoa" | "contract" | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ACCOUNT_READ_MS)));
  try {
    const code = await Promise.race([ctx.reader.code(chainId as Parameters<RailContext["reader"]["code"]>[0], ctx.buyer), late]);
    return accountCodeKind(code);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

function failureFor(e: unknown, inApp: boolean, kind?: GroupFailure["kind"]): GroupFailure {
  if (kind) return { kind, message: friendlyError(e, FALLBACK, { sale: true, inApp }) };
  // The purchase stopped being its caller's (`RailContext.review` ended) before anything of it was sent.
  if (e instanceof ReviewEndedError) return { kind: "refused", message: e.message };
  // The seller's token can't be sold, or that couldn't be read: nothing was signed for or sent.
  if (e instanceof SellerStoppedError) return { kind: "refused", message: e.message, ...(e.stop === "unread" ? {} : { final: true }), ...(e.stop === "moved" ? { gone: true } : {}), ...(e.discountEnded ? { discountEnded: true } : {}), ...(e.creditsHeld === true ? { creditsHeld: true } : {}), ...(e.earlier ? { maybeSent: true } : {}) };
  // No one here may send it on its chain (chain/sender): refused before anything was signed or sent.
  if (isNoSender(e)) return { kind: "refused", message: e.message };
  // The buyer left the fee for later, or took too long to choose: nothing was sent.
  if (e instanceof FeeDeclinedError) return { kind: "rejected", message: e.message };
  if (e instanceof CreditExpiredError) return { kind: "refused", message: e.message };
  // Short of allowance with no step to ask for it: told as a step the buyer declined, and the next try asks.
  if (e instanceof ApprovalNotGivenError) return { kind: "rejected", message: e.message };
  // An allowance unread before the step, or short or unread right before the sale, or, off the relay's chain, a sale its
  // approval's record or lock held back: nothing was sent for it.
  if (e instanceof AllowanceUnreadError || e instanceof AllowanceShortError || e instanceof SaleAllowanceUnreadError || e instanceof DirectSaleHeldError) {
    return { kind: "refused", message: e.message };
  }
  if (isRejection(e) || isSignatureDeclined(e)) return { kind: "rejected", message: friendlyError(e, FALLBACK, { inApp }) };
  if (isShopApiError(e)) return { kind: "refused", message: friendlyError(e, FALLBACK, { sale: true, inApp }) };
  return { kind: "error", message: friendlyError(e, FALLBACK, { sale: true, inApp }) };
}

/** What the buyer reads of a try that may have been sent. An email account has no wallet to speak of. */
const mayHaveGone = (inApp: boolean): string =>
  `${inApp ? "We couldn't confirm whether your purchase was sent" : "Your wallet didn't say whether it sent this purchase"}, so it may have gone through. Check My Items before you try again.`;

/**
 * Whether the wallet, handed a transaction and answering `e` with no hash, may have sent it: anything but the buyer's own
 * refusal there, or the page's before the wallet got it (a disconnect, an abort after it broadcast, a timeout).
 */
const walletMayHaveSent = (e: unknown): boolean => !isWalletRefusal(e) && !wasRefusedBeforeWallet(e) && !(e instanceof ReviewEndedError);
/** The wallet's words for a transaction it didn't send, with no code to prove it: enough for what the buyer reads. */
const walletSaysUnsent = (e: unknown): boolean => /insufficient funds|user (rejected|denied)/i.test((e as { message?: string } | null)?.message ?? "");

/** `mayStillBuy`: nobody knows that nothing was sent, or will be: the credit isn't said to come back (credits/endedCredits). */
async function release(deps: CheckoutDeps, salts: string[], mayStillBuy = false): Promise<string[]> {
  const guard = deps.guard;
  const free = guard ? salts.filter((s) => !guard.mayBeConsumed(s) && !guard.isInFlight(s)) : salts;
  if (free.length === 0) return [];
  // Whatever the node answers: until they expire it may still hold them.
  if (!mayStillBuy) noteEndedCredits(free);
  try {
    await cancelUsdIntents(free, deps.ctx.client);
    return free;
  } catch (e) {
    console.warn("[shop/checkout] could not release reserved credits; they return when they expire", e);
    return [];
  }
}

function linesOf(group: CartGroup, resolved: Map<string, ResolvedLine>): ResolvedLine[] | null {
  const lines = group.lineIds.map((id) => resolved.get(id));
  return lines.every((l): l is ResolvedLine => !!l) ? lines : null;
}

type Asked =
  | { kind: "authorized"; auth: CreditBatchAuthorization }
  | { kind: "refused"; error: unknown }
  | { kind: "unkept" }
  /** `error`: the node did answer the last post, saying that it can't serve it now, or the listing ended before the request went once more. */
  | { kind: "unknown"; error?: unknown };

/** An answer that doesn't name a credit as the node issues one; it is read as no answer. */
class UnreadableAuthorization extends Error {
  constructor() {
    super("The node's answer to the credit authorization couldn't be read.");
    this.name = "UnreadableAuthorization";
  }
}

/** A named attempt given up (timed out) before it was sent: thrown from its last check, so it never goes. */
class AttemptOver extends Error {
  constructor() {
    super("This attempt at the credit authorization was given up before it was sent.");
    this.name = "AttemptOver";
  }
}

/** A post that took longer than its bound, its answer not read whole: whatever comes of it later is never used. */
class AuthorizationTimedOut extends Error {
  constructor() {
    super("The credit authorization took too long to answer.");
    this.name = "AuthorizationTimedOut";
  }
}

const SALT = /^0x[0-9a-f]{64}$/i;

/** The credit as the node issues it: a bytes32 salt and a positive whole number of Unix seconds, read as they are. */
function readable(auth: CreditBatchAuthorization): CreditBatchAuthorization {
  const credit = (auth as { credit?: { id?: unknown; expiresAt?: unknown } } | null)?.credit;
  if (!credit || typeof credit.id !== "string" || !SALT.test(credit.id)) throw new UnreadableAuthorization();
  if (typeof credit.expiresAt !== "number" || !Number.isSafeInteger(credit.expiresAt) || credit.expiresAt <= 0) throw new UnreadableAuthorization();
  return auth;
}

/** The status of an answer the node gave in its own words, carrying its envelope (`ok: false`, `error`). */
function nodeAnswer(e: unknown): number | null {
  if (!isShopApiError(e)) return null;
  const body = e.body as { ok?: unknown; error?: unknown } | null;
  return body != null && typeof body === "object" && body.ok === false && typeof body.error === "string" ? e.status : null;
}

/** A refusal of the node: a 4xx in its own words. Nothing was reserved by it. */
function nodeRefusal(e: unknown): boolean {
  // A 408 is a request timed out on its way, whatever its body says: it may have been carried out.
  const status = nodeAnswer(e);
  return status !== null && status >= 400 && status < 500 && status !== 408;
}

/**
 * Stopped before anything was posted: the confirmation had ended (checked again once the request was signed), the attempt
 * was given up while it was signed, or the client itself refused to send it (no sign-in). A remote answer never counts.
 */
function beforePost(e: unknown): boolean {
  return e instanceof ReviewEndedError || e instanceof AttemptOver || raisedBeforeTransport(e);
}

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `deps`' hook at a checkpoint: false, or a throw, is the caller not keeping it. */
function checkpoint(check: () => boolean | void): boolean {
  try {
    return check() !== false;
  } catch (e) {
    console.warn("[shop/checkout] a checkpoint couldn't keep the purchase", e);
    return false;
  }
}

/** A group's credit asked for as it always was (no operationId): its answer, or its refusal, whatever it is. */
async function authorizeOnce(post: (named?: NamedAuthorization) => Promise<CreditBatchAuthorization>): Promise<Asked> {
  try {
    return { kind: "authorized", auth: await post() };
  } catch (error) {
    return { kind: "refused", error };
  }
}

/**
 * One named post, bounded through its answer read whole: a credit as the node issues it, or a throw. Past `ms` it throws
 * AuthorizationTimedOut and the attempt is over: if it is still being signed, its last check (`beforeSend`) keeps it from
 * being sent; if it went, whatever it answers later is dropped. The confirmation is checked again at that last check too.
 */
async function postWithin(
  post: (named: NamedAuthorization) => Promise<CreditBatchAuthorization>,
  operationId: string,
  review: { live(): boolean },
  ms: number,
): Promise<CreditBatchAuthorization> {
  let over = false;
  const beforeSend = (): void => {
    if (over) throw new AttemptOver();
    assertReviewLive(review);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>(
    (_, reject) =>
      (timer = setTimeout(() => {
        over = true;
        reject(new AuthorizationTimedOut());
      }, ms)),
  );
  try {
    return readable(await Promise.race([post({ operationId, beforeSend }), late]));
  } finally {
    over = true;
    clearTimeout(timer);
  }
}

/**
 * A group's credit asked for under `operationId` (CheckoutDeps.operationId). The request is handed to the caller before each
 * post. A refusal in the node's own words, or a stop before anything was posted, is a refusal. Anything else (no answer, a
 * timeout, an abort, an answer that isn't the node's) may have reserved: the same request goes once more while the caller
 * lets it, and a credit then is the one the node keys by this id; anything else leaves it unknown, a refusal included,
 * because it speaks of the retry and the first post may still have reserved. `check` runs before that second post: when it
 * throws, the listing has ended, and the request doesn't go again.
 */
async function authorizeNamed(
  deps: CheckoutDeps,
  operationId: string,
  request: Omit<CreditBatchRequest, "operationId">,
  session: SignedSession | undefined,
  post: (named: NamedAuthorization) => Promise<CreditBatchAuthorization>,
  check: (() => Promise<void>) | undefined,
): Promise<Asked> {
  const body: CreditBatchRequest = { ...request, operationId };
  const ms = deps.authorizeTimeoutMs ?? AUTHORIZE_MS;
  const dispatch = (attempt: 1 | 2): boolean => checkpoint(() => deps.onAuthorizeDispatch?.({ operationId, attempt, body, ...(session ? { session } : {}) }));
  if (!dispatch(1)) return { kind: "unkept" };
  try {
    return { kind: "authorized", auth: await postWithin(post, operationId, deps.ctx.review, ms) };
  } catch (error) {
    if (beforePost(error) || nodeRefusal(error)) return { kind: "refused", error };
  }
  if (!deps.ctx.review.live()) return { kind: "unknown" };
  try {
    await check?.();
  } catch (error) {
    return { kind: "unknown", error };
  }
  if (!deps.ctx.review.live() || !dispatch(2)) return { kind: "unknown" };
  try {
    return { kind: "authorized", auth: await postWithin(post, operationId, deps.ctx.review, ms) };
  } catch (error) {
    return nodeAnswer(error) === 503 ? { kind: "unknown", error } : { kind: "unknown" };
  }
}

/** The signed listings a group buys and their coupons, unit by unit as the sale takes them: one bought twice needs two of its uses left. */
function signedUnits(lines: ResolvedLine[]): { trades: SignedTrade[]; coupons: ListingCoupon[] } {
  const units = toUnits(lines).flatMap((u) => (u.acquisition === "trade" ? [u] : []));
  return { trades: units.map((u) => u.trade), coupons: units.flatMap((u) => u.coupon ?? []) };
}

/** The Credits the group's credit takes from the balance. */
const chargedCents = (group: CartGroup, split: SplitPlan | undefined) => split?.creditsCents ?? (group.total.method === "credits" ? group.total.charged : 0);

/** Credits group: one credit, one useCredits. */
async function runCreditsGroup(deps: CheckoutDeps, group: CartGroup, lines: ResolvedLine[]): Promise<GroupResult> {
  const { ctx, store } = deps;
  const guard = (deps.guard ??= createSpendGuard());
  const keyId = group.keyId;
  const units = toUnits(lines);
  const split = deps.split;
  // A split is one unit, at a fixed MANA price, through the relay: anything else stops before a credit is asked for.
  const splitPrice = split && units.length === 1 ? splitPriceOf(units[0]!) : null;
  if (split && (units.length !== 1 || splitPrice === null || !relayRuns(group.key.chainId, ctx.gasless ?? gaslessEnabled()))) {
    const failure: GroupFailure = {
      kind: "refused",
      message: units.length !== 1 ? "Credits and MANA together pay for one item at a time." : splitPrice === null ? "This item can't be paid with Credits and MANA together." : "Credits and MANA together need the fee-free relay, which isn't available right now.",
    };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  // Off the relay's chain, no credit is asked for a group that no wallet here may send (chain/sender).
  try {
    assertSender({ chainId: group.key.chainId, walletKind: ctx.walletKind, relayOnly: ctx.relayOnly });
  } catch (e) {
    const failure = failureFor(e, isManagedWallet(ctx));
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  // A listing that ended holds no credit: read before one is asked for, and again before each request of the sale.
  let creditHeld: CreditsHeld = false;
  const { trades, coupons } = signedUnits(lines);
  const standing = listingCheck(ctx, group.key.chainId, trades, coupons, () => triedBefore(deps, group));
  const check = standing && ((sent?: AlreadySent) => standing(sent ?? (split?.authorized ? "authorized" : undefined), creditHeld));
  const saleCtx: RailContext = check ? { ...ctx, check } : ctx;
  try {
    await check?.();
  } catch (e) {
    const failure = failureFor(e, isManagedWallet(ctx));
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  // Still its caller's purchase (`RailContext.review`: the listing the buyer reviewed): else no credit is asked for.
  if (!ctx.review.live()) {
    const failure = failureFor(new SaleCancelledError(), isManagedWallet(ctx));
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  const items = split ? [{ ...checkoutLineFor(units[0]!), creditsCents: split.creditsCents }] : units.map(checkoutLineFor);
  const surface = deps.creditSurface ?? (isIapMode() ? "mobile" : "website");
  const post = (named?: NamedAuthorization) => authorizeUsdCreditGroup(items, surface, ctx.client, ctx.review, split?.session, named, deps.shopCheckout);
  // Named only with a UUID: an empty or malformed id, or a dispatch hook without one, starts nothing rather than run unnamed.
  if (named(deps) && !OPERATION_ID.test(deps.operationId ?? "")) {
    const failure: GroupFailure = { kind: "refused", message: "This purchase couldn't start. Nothing was charged." };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  const request = !named(deps) && deps.keepCreditRequests ? store.creditRequest(group, JSON.stringify(items), chargedCents(group, split), () => crypto.randomUUID()) : undefined;
  const operationId = deps.operationId ?? request?.id;
  // The first request may have reserved, with no answer read.
  const checkAgain =
    check &&
    (() => {
      creditHeld = "maybe";
      return check();
    });
  const asked = operationId !== undefined ? await authorizeNamed(deps, operationId, { items, ...creditOrigin(surface, deps.shopCheckout) }, split?.session, post, checkAgain) : await authorizeOnce(post);
  if (asked.kind === "unknown") {
    if (named(deps)) return { status: "authUnknown", operationId: deps.operationId! };
    const failure: GroupFailure = asked.error ? failureFor(asked.error, isManagedWallet(ctx)) : { kind: "error", message: NO_CREDIT_ANSWER };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  if (asked.kind === "unkept") {
    const failure: GroupFailure = { kind: "refused", message: "This browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged." };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }
  if (asked.kind === "refused") {
    const e = asked.error;
    const short = insufficientCredits(e);
    // The node looks its id up before the balance: too few Credits is also none held for it.
    if (short) request?.forget();
    const refusal = creditPriceChanged(e) ? "priceChanged" : creditOperationReused(e) ? "operationReused" : tooManyLiveCredits(e) ? "tooManyLive" : undefined;
    const message = short
      ? "Your Credits balance does not cover this group. Top up to continue."
      : creditsDisabled(e)
        ? "Paying with Credits is unavailable right now. Try again in a moment."
        : refusal === "priceChanged"
          ? "The price changed since you confirmed it. Nothing was charged; check it again."
          : refusal === "operationReused"
            ? "This purchase was already started for other items. Nothing more was charged."
            : refusal === "tooManyLive"
              ? "You have too many purchases in progress. Complete or cancel one first."
              : undefined;
    const failure = message ? { kind: "refused" as const, message } : failureFor(e, isManagedWallet(ctx));
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [], ...(short ? { topUp: { requiredCents: short.requiredCents, balanceCents: short.balanceCents } } : {}), ...(refusal ? { refusal } : {}) };
  }
  const auth = asked.auth;
  const creditId = auth.credit.id;
  creditHeld = true;
  const authorized: GroupEvent = { type: "authorized", creditIds: [creditId], expiresAt: Math.floor(Number(auth.credit.expiresAt)) };
  // The caller keeps the credit before anything else is done with it: unkept, it is released and nothing is signed.
  if (!checkpoint(() => deps.onAuthorized?.({ id: creditId, expiresAt: Math.floor(Number(auth.credit.expiresAt)) }))) {
    const failure: GroupFailure = { kind: "refused", message: "This browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged." };
    dispatchSafe(store, keyId, { type: "failed", failure });
    // Its request is still remembered: another try is given this same credit.
    return { status: "failed", failure, released: await release(deps, [creditId], true) };
  }
  dispatchSafe(store, keyId, authorized);
  // From here the credit may be spent or given back, and the node would still answer its id with it.
  request?.forget();
  const credit = { ...auth.credit };
  let purchases: AnyPurchase[];
  if (split) {
    // The credit is checked against the share it must be before anything is signed; the gap is what the buyer confirmed at most.
    let terms: { creditWei: bigint; gapWei: bigint };
    try {
      const unit = units[0]!;
      terms = splitTerms({ priceWei: splitPrice!, quotedCents: unit.quote.method === "credits" ? unit.quote.quoted : 0, partCents: split.creditsCents, credit, confirmedWei: split.confirmedWei });
    } catch (e) {
      const failure: GroupFailure = { kind: "refused", message: `${e instanceof Error ? e.message : "The terms changed."} Nothing was charged; check the price again.` };
      dispatchSafe(store, keyId, { type: "failed", failure });
      return { status: "failed", failure, released: await release(deps, [creditId]) };
    }
    if (split.onCredit?.({ id: credit.id, expiresAt: Math.floor(Number(credit.expiresAt)) }) === false) {
      const failure: GroupFailure = { kind: "refused", message: "This browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged." };
      dispatchSafe(store, keyId, { type: "failed", failure });
      return { status: "failed", failure, released: await release(deps, [creditId]) };
    }
    purchases = [{ ...purchaseFor(purchaseTargetFor(units[0]!), [credit], terms.creditWei.toString()), maxUncreditedValue: terms.gapWei.toString() }];
  } else {
    purchases = units.map((u) => purchaseFor(purchaseTargetFor(u), [credit], auth.maxCreditedValue));
  }
  if (groupPurchases(purchases).length !== 1) {
    const failure: GroupFailure = { kind: "error", message: "These items no longer settle together. Review your cart again." };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: await release(deps, [creditId]) };
  }

  let handedOff = false;
  let txHash: Hex | null = null;
  // The hand-off: after the relayed signature and before the relay is called, or right before the wallet is asked to send.
  // A purchase no longer its caller's by then (the wallet's wait included) sends nothing, and its credit goes back.
  let sentBy: "relay" | "wallet" | undefined;
  const handoff = (to: "relay" | "wallet") => {
    assertUnchanged(deps, group);
    if (handedOff) return;
    if (!ctx.review.live()) throw new SaleCancelledError();
    handedOff = true;
    sentBy = to;
    guard.submitStarted(creditId);
    dispatchSafe(store, keyId, { type: "submit", sentBy: to });
  };
  const broadcast = (hash: Hex) => {
    txHash = hash;
    guard.broadcast(creditId, hash);
    dispatchSafe(store, keyId, { type: "hash", txHash: hash });
    dispatchSafe(store, keyId, { type: "observed" });
  };
  const chainId = group.key.chainId;
  let kept = !split && deps.onCreditsCall != null;
  const onBuilt = (built: BuiltUseCredits) => (kept ? deps.onCreditsCall!({ creditId, expiresAt: Math.floor(Number(credit.expiresAt)), built }) : undefined);
  // The bytes a kept group sends, kept before they go: only a revert of these very bytes can be its own.
  const keepEnvelope = (bytes: Hex): void => {
    if (deps.onCreditsEnvelope?.(bytes) === false) throw new CallNotKeptError();
  };
  // The relay found the buyer's account to be a contract (a smart wallet).
  let smartWallet = false;
  // The wallet was handed the group's transaction (not the relay's signature): from here it may have sent it.
  let walletHandedOff = false;
  try {
    let settled = false;
    let unsent: unknown = new GaslessUnavailableError("gasless checkout disabled", "disabled");
    if (relayRuns(chainId, ctx.gasless ?? gaslessEnabled())) {
      try {
        await buyManyGasless(saleCtx, {
          purchases,
          onBuilt,
          onSigned: () => handoff("relay"),
          ...(split?.onEnvelope
            ? {
                onSignedCall: (call: { data: Hex }) => {
                  if (split.onEnvelope!(call.data) === false) throw new Error("This browser couldn't keep a record of this purchase, so it wasn't sent. Nothing was charged.");
                },
              }
            : kept && deps.onCreditsEnvelope
              ? { onSignedCall: (call: { data: Hex }) => keepEnvelope(call.data) }
              : {}),
          onBroadcast: ({ txHash: h }) => broadcast(h),
        });
        await waitForSettlement(ctx.reader, chainId, txHash!, ctx.wait);
        settled = true;
      } catch (e) {
        // A split never falls back to the wallet: it goes through the relay or not at all.
        const canFallBack = !split && isGaslessUnavailable(e) && e.reason !== "relayer-unreachable" && e.refusal?.error !== "rate_limited" && canPayGasItself(ctx.walletKind) && txHash === null;
        if (!canFallBack) throw e;
        unsent = e;
        // The relay read the account and found it a contract: that answer stands, it is never read again.
        if (e.reason === "contract-account") smartWallet = true;
        if (handedOff) {
          // The relay parsed our request and refused it: provably not broadcast. The direct rail is a new hand-off.
          handedOff = false;
          guard.submitFinished(creditId);
          dispatchSafe(store, keyId, { type: "failed", failure: { kind: "rejected", message: RELAY_REFUSED } });
          dispatchSafe(store, keyId, { type: "authorize" });
          dispatchSafe(store, keyId, authorized);
        }
      }
    }
    if (!settled) {
      assertUnchanged(deps, group);
      // Built once: what the buyer chooses to pay for is what the wallet is handed.
      const direct = buildGroupUseCreditsArgs(groupPurchases(purchases)[0]!, ctx.buyer);
      const { payFee } = ctx;
      const provider = await feePayer({ ...saleCtx, payFee: payFee && ((request) => payFee({ ...request, lines })) }, { chainId, from: ctx.buyer, to: direct.manager.address, data: direct.data }, unsent);
      assertCreditsHeld([credit]);
      // A contract account's transaction is a call to itself, which carries no useCredits to read: such a group is
      // followed as any Credits group is, never kept by a call it can't be found by. What the account is must be known
      // before the wallet is handed anything: the relay's answer, else a read that says so; one that can't, stops it.
      if (kept) {
        const account = smartWallet ? "contract" : await accountKind(ctx, chainId);
        if (account === "unknown") throw new AccountUnreadError();
        if (account === "contract") {
          if (deps.onCreditsUnkept?.() === false) throw new CallNotKeptError();
          kept = false;
        }
      }
      await buyManyWithCredits({ ...saleCtx, provider }, {
        purchases,
        built: direct,
        onBuilt,
        ...(kept && deps.onCreditsEnvelope ? { onDispatch: keepEnvelope } : {}),
        onHandoff: () => {
          // Checked before the wallet counts as handed the call: one refused here was never passed on.
          if (!ctx.review.live()) throw new SaleCancelledError();
          walletHandedOff = true;
          handoff("wallet");
        },
        onBroadcast: ({ txHash: h }) => broadcast(h),
      });
    }
    guard.submitFinished(creditId);
    dispatchSafe(store, keyId, { type: "confirmed", ...(txHash ? { txHash } : {}) });
    return { status: "confirmed", txHash, ...(sentBy ? { sentBy } : {}) };
  } catch (e) {
    guard.submitFinished(creditId);
    // Stopped before anything went: the caller couldn't keep the call or its bytes (refused), what the account is couldn't
    // be read (an error, which trying again reads anew), or the purchase stopped being its caller's. Nothing was sent, and
    // the credit goes back.
    if ((e instanceof CallNotKeptError || e instanceof AccountUnreadError || e instanceof ReviewEndedError) && txHash === null) {
      const failure: GroupFailure = { kind: e instanceof AccountUnreadError ? "error" : "refused", message: e.message };
      // A group handed over with no hash ends only as rejected.
      dispatchSafe(store, keyId, { type: "failed", failure: handedOff ? { ...failure, kind: "rejected" } : failure });
      return { status: "failed", failure, released: await release(deps, [creditId]) };
    }
    // A split's revert, or a kept group's, is its caller's to attribute first: a reverted receipt for the hash the relay
    // answered may be some other transaction's, while this purchase's own can still land. Nothing is released here.
    if ((split || kept) && isRevertedTxError(e) && txHash) return { status: "pending", txHash };
    if (isRevertedTxError(e) && txHash) {
      // A relayed call that reverted spent no nonce, and can still run until its credit expires; the wallet's own can't.
      guard.reverted(txHash);
      const failure: GroupFailure = { kind: "reverted", message: "The transaction failed on-chain and nothing was bought. The Credits held for it are released once the authorization expires and that is confirmed on chain." };
      dispatchSafe(store, keyId, { type: "failed", failure });
      return { status: "failed", failure, released: await release(deps, [creditId], !walletHandedOff) };
    }
    if (isSettlementPending(e) || isPendingTxError(e) || isMetaTxPending(e)) return { status: "pending", txHash };
    if (isGaslessUnavailable(e) && e.reason === "relayer-unreachable" && handedOff) {
      guard.unobservable(creditId);
      return { status: "pending", txHash: null, wait: relayWaitText(e) };
    }
    if (txHash) return { status: "pending", txHash };
    // A kept group the wallet was handed, answered without a hash and without a refusal that proves nothing was sent: the
    // buyer's own in the wallet (4001, ACTION_REJECTED), or the page's guard refusing the request before passing it on.
    // Anything else (a disconnect, an abort or a "cancelled" after it broadcast, a timeout) may be on its way: held, its
    // credit kept, for its caller to find out by the node's record. What the buyer is told is another matter.
    const maybeSent = walletHandedOff && walletMayHaveSent(e);
    if (kept && maybeSent) {
      guard.unobservable(creditId);
      return { status: "pending", txHash: null };
    }
    const failure = handedOff ? { ...failureFor(e, isManagedWallet(ctx)), kind: "rejected" as const } : failureFor(e, isManagedWallet(ctx));
    if (isWrongNetworkError(e)) {
      failure.message = friendlyError(e, FALLBACK);
      failure.switchTo = e.required;
    } else if (maybeSent && !walletSaysUnsent(e)) Object.assign(failure, { message: `${mayHaveGone(isManagedWallet(ctx))} Any Credits it held come back on their own.`, maybeSent: true });
    // Its host offers nobody to pay for it: it says that the way with no fee is the one that couldn't run, and why.
    const limit = isGaslessUnavailable(e) && provedNotSent(e) ? relayLimitText(e) : null;
    if (limit || payable(e)) Object.assign(failure, { feeFreeUnavailable: true, ...(limit ? { feeFreeNote: limit } : {}) });
    dispatchSafe(store, keyId, { type: "failed", failure });
    // Once handed over, only an answer that proves it wasn't sent says that it can't buy any more.
    const ended = !handedOff || isWalletRefusal(e) || wasRefusedBeforeWallet(e) || provedNotSent(e);
    return { status: "failed", failure, ...leftForLater(e), released: await release(deps, [creditId], !ended) };
  }
}

type Spender = { spender: string; chainId: number; requiredWei: bigint; usdPegged: boolean };

/**
 * The MANA each spender of a group must be allowed to pull (the group total, per spender). Off the relay's chain that is
 * what the sale can pull, as the node sizes it (`manaAllowance`): a USD-pegged price's 2% more included, since the
 * buyer's wallet grants exactly that.
 */
function spendersOf(lines: ResolvedLine[]): Spender[] {
  const bySpender = new Map<string, Spender>();
  for (const unit of toUnits(lines)) {
    const target = purchaseTargetFor(unit);
    const { spender, chainId } = manaSpenderFor("mana", target);
    const quoted = unit.quote.method === "mana" ? unit.quote.amount : 0n;
    const usdPegged = target.kind === "trade" && Number(target.trade.received[0]?.assetType) === ASSET_TYPE.USD_PEGGED_MANA;
    const amount = offRelayChain(chainId) ? manaAllowance(quoted, usdPegged) : quoted;
    const key = `${chainId}:${spender}`;
    const entry = bySpender.get(key) ?? { spender, chainId, requiredWei: 0n, usdPegged: false };
    entry.requiredWei += amount;
    entry.usdPegged ||= usdPegged;
    bySpender.set(key, entry);
  }
  return [...bySpender.values()];
}

/**
 * Keeps the payment a MANA group is about to send (null: the wallet's own transaction goes instead), throwing when storage
 * doesn't hold it after: nothing goes out that a reload would have no record of.
 */
function keepPayment(store: CartStore, keyId: string, payment: SignedPayment | null): void {
  dispatchSafe(store, keyId, { type: "signed", payment });
  const now = progressOf(store, keyId);
  // A group that ended meanwhile keeps no payment either: nothing goes out for it.
  if (!now || !groupInFlight(now)) throw new CallNotKeptError();
  if (now.payment?.data !== payment?.data || now.payment?.unansweredAt !== payment?.unansweredAt || !store.checkoutKept()) throw new CallNotKeptError();
}

const PAYING_ELSEWHERE = "Another tab is paying in MANA from this account. Nothing was charged here. When that tab finishes, check your cart before you pay again.";
const CHAIN_UNREAD = "We couldn't check the network before this payment, so it wasn't sent. Nothing was charged. Try again in a moment.";
/** Why a group didn't run, or isn't followed any more: storage shows another tab moved it on, or took its items. */
export const CHANGED_ELSEWHERE = "another tab changed this cart";

/** Whether an earlier try of the group may have been sent, its result unknown: this cart's, or one its caller knows of. */
const triedBefore = ({ store, maybeSentBefore }: CheckoutDeps, group: CartGroup): boolean => maybeSentBefore === true || store.maybeSent(group.lineIds);

/** Ends a group before anything of it is signed. */
function refuse(store: CartStore, keyId: string, message: string): GroupResult {
  const failure: GroupFailure = { kind: "refused", message };
  dispatchSafe(store, keyId, { type: "failed", failure });
  return { status: "failed", failure, released: [] };
}

/** Throws when another page bought from this cart, or changed the group's part of it, while this one was signing. */
function assertUnchanged({ store, manaEvidence }: CheckoutDeps, group: CartGroup): void {
  if (manaEvidence && store.changedElsewhere(group.lineIds)) throw new CallNotKeptError("Another tab changed this cart, so this purchase wasn't sent. Nothing was charged for it.");
}

/** Why the group can't start on this page: it isn't waiting to, or another page bought from this cart, or changed it. */
function notStartable(store: CartStore, group: CartGroup): GroupResult | null {
  if (store.syncCheckout(group.lineIds)) return { status: "skipped", reason: inFlight(store) ? AFTER_PENDING : CHANGED_ELSEWHERE };
  const status = progressOf(store, group.keyId)?.status;
  return status && RESTARTABLE.includes(status) ? null : { status: "skipped", reason: status ?? "not in this checkout" };
}

/** Whether a line of a MANA sale is priced below the relay's minimum: the relay takes none of it, so only the buyer's own wallet sends it. */
const belowMinimum = (lines: ResolvedLine[]): boolean => lines.some((l) => belowRelayMinimum(l.offer));

/** A MANA group whose payment is kept: one page of the browser pays at a time, and none over a purchase in flight. */
async function runManaGroup(deps: CheckoutDeps, group: CartGroup, lines: ResolvedLine[]): Promise<GroupResult> {
  const { manaEvidence: evidence, ctx, store } = deps;
  const authorize = () => store.dispatch(group.keyId, { type: "authorize" });
  if (!evidence) {
    authorize();
    return payManaGroup(deps, group, lines);
  }
  const lock = await takePaymentLock(ctx);
  try {
    const stopped = notStartable(store, group);
    if (stopped) return stopped;
    authorize();
    if (lock.kind === "busy") return refuse(store, group.keyId, PAYING_ELSEWHERE);
    if (deps.unansweredElsewhere?.(group.lineIds)) return refuse(store, group.keyId, UNANSWERED_ELSEWHERE);
    // A payment kept without a block to read the chain from could never be settled by it.
    const relays = relayRuns(group.key.chainId, ctx.gasless ?? gaslessEnabled()) && !belowMinimum(lines);
    const checkpoint = relays ? await evidence.finalized(group.key.chainId).catch(() => null) : null;
    if (relays && checkpoint === null) return refuse(store, group.keyId, CHAIN_UNREAD);
    return await payManaGroup(deps, group, lines, ({ to, data, nonce }) => {
      const at = Date.now();
      keepPayment(store, group.keyId, { to, data, nonce: nonce.toString(), fromBlock: checkpoint?.toString() ?? null, firstSentAt: at, unansweredAt: at });
    });
  } finally {
    if (lock.kind === "held") lock.release();
  }
}

/** The group's allowance (explicit for a self-custody wallet), then accept or mint. `keep`: before the relayed call goes. */
async function payManaGroup(deps: CheckoutDeps, group: CartGroup, lines: ResolvedLine[], keep?: (call: SignedCall) => void): Promise<GroupResult> {
  const { store } = deps;
  let authorized = false;
  const { trades: listed, coupons: discounts } = signedUnits(lines);
  const sellable = sellerCheck(deps.ctx, group.key.chainId, listed, discounts, () => triedBefore(deps, group));
  const check = sellable && ((sent?: AlreadySent) => sellable(sent ?? (authorized ? "authorized" : undefined)));
  const ctx: RailContext = check ? { ...deps.ctx, check } : deps.ctx;
  const keyId = group.keyId;
  /** The end of a try stopped because the token isn't its seller's any more, when an earlier one bought it. */
  const boughtBefore = async (e: unknown): Promise<GroupResult | null> => {
    if (!(e instanceof SellerStoppedError) || e.stop !== "moved" || !e.earlier) return null;
    // An item not minted yet has no owner to say who got it.
    const tokens = listed.flatMap(listedTokens);
    if (tokens.length !== listed.flatMap((trade) => trade.sent).length || !(await heldByBuyer(deps.ctx, group.key.chainId, tokens))) return null;
    if (progressOf(store, keyId)?.status === "authorizing") dispatchSafe(store, keyId, { type: "submit" });
    dispatchSafe(store, keyId, { type: "confirmed" });
    return { status: "confirmed", txHash: null };
  };
  // The relay would refuse this sale after the buyer signed it: the wallet sends it instead, or no approval is asked for.
  const ownFee = belowMinimum(lines);
  if (ownFee && (ctx.relayOnly || !ctx.payFee || !canPayGasItself(ctx.walletKind))) return refuse(store, keyId, ERROR_COPY.tooLowToRelay);
  let handedOff = false;
  // While the buyer chooses, the group is one not sent: a page gone meanwhile leaves no payment that may have gone.
  const payFee = ctx.payFee && ((request: FeeRequest) => {
    assertUnchanged(deps, group);
    if (handedOff) {
      handedOff = false;
      dispatchSafe(store, keyId, { type: "failed", failure: { kind: "rejected", message: RELAY_REFUSED } });
      dispatchSafe(store, keyId, { type: "authorize" });
    }
    return ctx.payFee!({ ...request, lines });
  });
  let saleCtx: RailContext = { ...ctx, payFee, tooLow: ownFee };
  const spenders = spendersOf(lines);
  try {
    // A group the relay can't run, that no wallet here may send, asks for no approval either.
    for (const { chainId } of spenders) assertSender({ chainId, walletKind: ctx.walletKind, relayOnly: ctx.relayOnly });
    const pending: { auth: ShopAuthorization; requiredWei: bigint; direct?: DirectApproval }[] = [];
    let unread = false;
    for (const { spender, chainId, requiredWei, usdPegged } of spenders) {
      const auth: ShopAuthorization = { kind: AuthorizationKind.Allowance, contractAddress: requireContracts(chainId).mana.address, spenderAddress: spender, chainId };
      if (offRelayChain(chainId)) {
        // A clearing this browser holds would mine before the sale: its step reconciles it first, even when the allowance
        // covers the sale. A record that can't be read may hold one: nothing is read or asked for.
        const hold = directGrantHold(auth, ctx.buyer);
        if (hold.state === "unreadable") throw new DirectSaleHeldError(hold.reason);
        // Off the relay's chain an allowance that can't be read, as of a block no older than the floor this browser keeps
        // for it (`directAllowance`), is not taken for enough: nothing is asked for or sent.
        const allowance = await directAllowance(auth, ctx.buyer, ctx.reader, hold.floor, ctx.wait?.sleep);
        if (allowance === null) throw new AllowanceUnreadError();
        // A sale of no MANA has no approval to reconcile a held clearing with: it is refused as the held clearing refuses it.
        if (hold.state === "held" && hold.leg === "reset" && requiredWei <= 0n) throw new DirectSaleHeldError("reset");
        if (hold.state === "held" && hold.leg === "reset") pending.push({ auth, requiredWei, direct: { usdPegged, heldClearing: allowance < requiredWei ? "short" : "covered" } });
        else if (allowance < requiredWei) pending.push({ auth, requiredWei, direct: { usdPegged, ...(allowance > 0n ? { replaces: allowance } : {}) } });
        continue;
      }
      const covered = await relayedAllowanceCovers(ctx, auth, requiredWei, "answered");
      if (covered === null) {
        // Its step is the only place that asks for it, so an allowance that can't be read isn't taken for enough. A wallet
        // that asks by itself does right before the sale, if it is short then.
        if (deps.approvalStepAlways === true) throw new SaleAllowanceUnreadError();
        unread = true;
      } else if (!covered) pending.push({ auth, requiredWei });
    }
    for (const [i, { auth, requiredWei, direct }] of pending.entries()) {
      // Each approval starts only while the purchase is still its caller's: the one before may have waited on the wallet.
      if (!ctx.review.live()) throw new SaleCancelledError();
      // No step asks for an approval that can buy nothing.
      await check?.();
      if (deps.approvalStepAlways === true || needsApprovalStep(ctx.walletKind, false)) {
        // Asked once, by the step or else here: a node a few blocks behind doesn't show the approval yet.
        let shows: Promise<boolean | null> | undefined;
        const inEffect = () => (shows ??= relayedAllowanceCovers(ctx, auth, requiredWei, "covered"));
        const waits = !direct;
        const granted = deps.requestApproval
          ? await deps.requestApproval({ auth, index: i + 1, total: pending.length, requiredWei, keyId, ...(check ? { check } : {}), ...(direct ? { direct } : {}), ...(waits ? { inEffect: async () => void (await inEffect().catch(() => null)) } : {}) })
          : false;
        if (!granted) {
          // Its page went before the step answered: the approval itself may have been given.
          if (!ctx.review.live()) throw new SaleCancelledError();
          const failure: GroupFailure = { kind: "rejected", message: NOT_APPROVED };
          dispatchSafe(store, keyId, { type: "failed", failure });
          return { status: "failed", failure, released: [] };
        }
        authorized = true;
        if (waits) {
          const covered = await inEffect();
          if (!covered) throw covered === null ? new SaleAllowanceUnreadError() : new AllowanceShortError();
        }
      } else {
        // A managed wallet signs it without a step of ours: the review is read before the signature and once it is back.
        const granted = await ensureAuthorization({ auth, provider: ctx.provider, account: ctx.buyer, walletKind: ctx.walletKind, reader: ctx.reader, relayerUrl: ctx.relayerUrl, fetchImpl: ctx.fetchImpl, gasless: ctx.gasless, relayOnly: ctx.relayOnly, requiredWei, review: ctx.review, check });
        authorized ||= granted;
      }
    }
    // The approvals waited on the wallet: a purchase no longer its caller's by now sends nothing.
    if (!ctx.review.live()) throw new SaleCancelledError();
    // The sale reads its allowance again and sets none: the buyer may have turned it off since, or a node be behind it.
    if (!unread) saleCtx = { ...saleCtx, approvedOnly: pending.length > 0 ? "asked" : "unasked" };
  } catch (e) {
    const before = await boughtBefore(e);
    if (before) return before;
    const failure = failureFor(e, isManagedWallet(ctx));
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  }

  let txHash: Hex | null = null;
  const onSigned = () => {
    assertUnchanged(deps, group);
    if (handedOff) return;
    handedOff = true;
    dispatchSafe(store, keyId, { type: "submit" });
  };
  const onBroadcast = (hash: Hex) => {
    txHash = hash;
    dispatchSafe(store, keyId, { type: "hash", txHash: hash });
    dispatchSafe(store, keyId, { type: "observed" });
  };
  // The wallet sends its own transaction only after the relay sent nothing: the relayed payment must not go again beside it.
  let walletAsked = false;
  const onWalletSend = () => {
    if (keep) keepPayment(store, keyId, null);
    walletAsked = true;
  };
  const sent = { onSignedCall: keep, onWalletSend };
  const units = toUnits(lines);
  const required = spenders.reduce((sum, s) => sum + s.requiredWei, 0n);
  try {
    let hash: Hex;
    if (group.key.call.kind === "storeBuy") {
      const mints: MintToBuy[] = units.map((u) => {
        const t = purchaseTargetFor(u);
        if (t.kind !== "store") throw new Error("A store group holds only mints");
        return t.mint;
      });
      hash = await mintPayingMana(saleCtx, { mints, chainId: group.key.chainId, requiredManaWei: required, onSigned, onBroadcast, ...sent });
    } else {
      const targets = units.map(purchaseTargetFor);
      const trades = targets.flatMap((t) => (t.kind === "trade" ? [t.trade] : []));
      const coupons = targets.flatMap((t) => (t.kind === "trade" && t.coupon ? [t.coupon] : []));
      hash = await acceptPayingMana(saleCtx, { trades, coupons: coupons.length ? coupons : undefined, requiredManaWei: required, onSigned, onBroadcast, ...sent });
    }
    if (!txHash) onBroadcast(hash);
    dispatchSafe(store, keyId, { type: "confirmed", txHash: hash });
    return { status: "confirmed", txHash: hash };
  } catch (e) {
    if ((isRevertedTxError(e) || isMetaTxReverted(e)) && txHash) {
      const failure: GroupFailure = { kind: "reverted", message: "The transaction failed on-chain. Nothing was bought and no MANA was spent." };
      dispatchSafe(store, keyId, { type: "failed", failure });
      return { status: "failed", failure, released: [] };
    }
    if (isMetaTxPending(e) || isPendingTxError(e) || txHash) return { status: "pending", txHash };
    if (isGaslessUnavailable(e) && e.reason === "relayer-unreachable" && handedOff) return { status: "pending", txHash: null, wait: relayWaitText(e) };
    const before = await boughtBefore(e);
    if (before) return before;
    const maybeSent = walletAsked && walletMayHaveSent(e) && !walletSaysUnsent(e);
    const known: GroupFailure = maybeSent ? { kind: "rejected", message: mayHaveGone(isManagedWallet(ctx)), maybeSent: true } : e instanceof CallNotKeptError ? { kind: "refused" as const, message: e.message } : failureFor(e, isManagedWallet(ctx));
    const failure = handedOff ? { ...known, kind: "rejected" as const } : known;
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, ...leftForLater(e), released: [] };
  }
}

/**
 * What became of the attempt `read` was taken from: how it ended, when another check saw it end first, or skipped when the
 * store has moved on to another. Null while the store still holds it: only then may what the chain says be written.
 */
function movedOn(store: CartStore, read: GroupProgress): GroupResult | null {
  const now = progressOf(store, read.keyId);
  if (now && now.attemptId === read.attemptId) {
    // An ended attempt keeps no payment, so its end is looked at first.
    if (now.status === "confirmed") return { status: "confirmed", txHash: now.txHash };
    if (now.status === "failed" && now.failure) return { status: "failed", failure: now.failure, released: [] };
    if (now.payment?.data === read.payment?.data) return null;
  }
  return { status: "skipped", reason: CHANGED_ELSEWHERE };
}

/** `movedOn` by what storage holds now: another page may have ended the attempt. Pending when storage can't bear this page's copy out. */
function movedInStorage(store: CartStore, read: GroupProgress): GroupResult | null {
  if (!stillKept(store)) store.takeStored();
  return movedOn(store, read) ?? (store.checkoutKept() ? null : { status: "pending", txHash: read.txHash });
}

const REPLACED = "This payment can't go through any more: another transaction from your account took its place. Nothing was bought with it and no MANA was spent.";
const LISTING_ENDED = "The listing ended before this payment went through. Nothing was bought and no MANA was spent.";
const REVERTED = "The transaction failed on-chain. Nothing was bought.";
/** What the page adds for a payment whose last transaction reverted while an earlier one may still run. */
const MAY_STILL_RUN = "It failed once, but it may also have gone out in another transaction, which can still go through. If it doesn't, checking again a day later ends it, and you can start over.";

/**
 * A MANA group with no answer to its payment, or no receipt for its transaction: how the chain says it ended, or the same
 * payment sent again, only on the buyer's own confirmation (`ctx.review`), once for each, and by one page at a time. A
 * group with no payment kept stays pending. `reverted`: the transaction it names did, and another one may still run.
 */
async function followUnanswered(deps: CheckoutDeps, progress: GroupProgress, evidence: ManaEvidence, reverted = false): Promise<GroupResult> {
  const { ctx, store } = deps;
  const { keyId, txHash } = progress;
  const note = reverted ? MAY_STILL_RUN : undefined;
  const unknown: GroupResult = { status: "pending", txHash, ...(note ? { wait: note } : {}) };
  const p = signedPayment(progress, ctx.buyer);
  if (!p) return unknown;
  const failed = ({ message }: GroupFailure): GroupResult => {
    // A group with a transaction ends only as reverted, one without only as rejected.
    const failure: GroupFailure = { kind: progressOf(store, keyId)?.txHash ? "reverted" : "rejected", message };
    dispatchSafe(store, keyId, { type: "failed", failure });
    return { status: "failed", failure, released: [] };
  };
  const ending = await readEnding(p, ctx.buyer, evidence);
  const moved = movedInStorage(store, progress);
  if (moved) return moved;
  if (ending.kind === "bought") {
    dispatchSafe(store, keyId, { type: "confirmed", txHash: ending.txHash });
    return { status: "confirmed", txHash: ending.txHash };
  }
  if (ending.kind === "replaced") return failed({ kind: "rejected", message: REPLACED });
  if (ending.kind === "expired") return failed({ kind: "rejected", message: LISTING_ENDED });
  if (!ctx.review.live()) return unknown;

  // Without a lock nothing says that another page isn't paying for these lines another way (the wallet's own transaction).
  const lock = await takePaymentLock(ctx);
  if (lock.kind !== "held") return unknown;
  try {
    // What storage holds decides, not this page's copy: another page may have ended this payment, and paid another way since.
    store.takeStored();
    const taken = movedOn(store, progress);
    if (taken) return taken;
    const now = progressOf(store, keyId);
    if (now?.txHash === txHash) {
      const sent = await resend(deps, keyId, p, now?.payment ?? p.payment, { txHash, reverted });
      const kept = stillKept(store);
      const ended = movedOn(store, progress);
      if (ended) return ended;
      if (!kept) return unknown;
      if ("failure" in sent) return failed(sent.failure);
      // The relay was asked: the result names a wait, even none, so the page drops the one it showed.
      if (!("txHash" in sent)) return { status: "pending", txHash, wait: sent.wait ?? note };
      dispatchSafe(store, keyId, { type: "hash", txHash: sent.txHash });
      if (progressOf(store, keyId)?.status === "submitted") dispatchSafe(store, keyId, { type: "observed" });
    }
  } finally {
    lock.release();
  }
  const followed = progressOf(store, keyId);
  // Sent once for this confirmation: from here it is only watched.
  return followed?.txHash ? watchGroup({ ...deps, ctx: { ...ctx, review: NO_REVIEW } }, followed) : unknown;
}

/**
 * How a MANA group ended whose transaction `reverted`, when its payment may also have gone out in another one: that one may
 * be the purchase, so only the nonce's own evidence ends it. Null when it went out in one.
 */
async function endingOfEither({ ctx, store, manaEvidence }: CheckoutDeps, progress: GroupProgress, reverted: string | null): Promise<GroupResult | null> {
  const p = manaEvidence ? signedPayment(progress, ctx.buyer) : null;
  if (!p || !manaEvidence) return null;
  if (progress.txHash === reverted && !mayHaveTwoTransactions(p.payment)) {
    if (!sentAgain(p.payment)) return null;
    // The buyer's clock may have been set back between the sends: only a nonce still unused bears it out.
    const nonce = await readMetaTxNonce(ctx.reader, { ...p.venue, chainId: p.chainId }, ctx.buyer).catch(() => null);
    if (nonce?.toString() === p.payment.nonce) return null;
  }
  const { keyId, txHash } = progress;
  const ending = await readEnding(p, ctx.buyer, manaEvidence);
  const moved = movedInStorage(store, progress);
  if (moved) return moved;
  if (ending.kind === "unknown") return { status: "pending", txHash };
  if (ending.kind === "bought") {
    dispatchSafe(store, keyId, { type: "confirmed", txHash: ending.txHash });
    return { status: "confirmed", txHash: ending.txHash };
  }
  const failure: GroupFailure = { kind: "reverted", message: ending.kind === "replaced" ? REPLACED : LISTING_ENDED };
  dispatchSafe(store, keyId, { type: "failed", failure });
  return { status: "failed", failure, released: [] };
}

/**
 * Ends a group whose transaction reverted. One kept MANA payment may be going out again from another page, or have gone,
 * in another transaction: the revert ends it only under the lock, by what storage holds, not this page's copy.
 */
async function endReverted(deps: CheckoutDeps, progress: GroupProgress): Promise<GroupResult> {
  const { ctx, store } = deps;
  const { keyId, txHash } = progress;
  const known = await endingOfEither(deps, progress, txHash);
  if (known) return known;
  const lock = deps.manaEvidence && progress.payment ? await takePaymentLock(ctx) : null;
  if (lock?.kind === "busy") return { status: "pending", txHash };
  try {
    if (lock) store.takeStored();
    const taken = movedOn(store, progress);
    if (taken) return taken;
    const either = await endingOfEither(deps, progressOf(store, keyId) ?? progress, txHash);
    if (either) return either;
    const moved = movedOn(store, progress);
    if (moved) return moved;
    const failure: GroupFailure = { kind: "reverted", message: REVERTED };
    dispatchSafe(store, keyId, { type: "failed", failure });
    // What is kept doesn't say who sent it, and a relayed call that reverted can still run.
    const released = progress.key.method === "credits" ? await release(deps, progress.creditIds, true) : [];
    return { status: "failed", failure, released };
  } finally {
    if (lock?.kind === "held") lock.release();
  }
}

/**
 * A MANA group whose transaction reverted: ended (`endReverted`), or, when its payment may have gone out in another one too,
 * sent again on the buyer's own confirmation. It runs at most once, whichever of them does.
 */
async function followReverted(deps: CheckoutDeps, progress: GroupProgress): Promise<GroupResult> {
  const ended = await endReverted(deps, progress);
  const left = progressOf(deps.store, progress.keyId);
  if (ended.status !== "pending" || !deps.manaEvidence || !left?.payment || left.txHash !== progress.txHash || !mayHaveTwoTransactions(left.payment)) return ended;
  return deps.ctx.review.live() ? followUnanswered(deps, left, deps.manaEvidence, true) : { ...ended, wait: MAY_STILL_RUN };
}

/** Whether storage still holds this page's checkout, read again: once another tab ended it, nothing is written back. */
function stillKept(store: CartStore): boolean {
  store.syncCheckout();
  return store.checkoutKept();
}

const STOPPED_AGAIN = {
  off: "The seller isn't selling this item right now",
  moved: "This item is no longer available",
  unread: "We couldn't check this listing",
} as const;

/** Why the kept payment isn't sent again, when what it buys can't be sold now or that can't be read. */
async function stoppedAgain(ctx: RailContext, { venue, call, chainId }: UnansweredPayment): Promise<string | null> {
  if (venue.metaTx !== "functionData") return null;
  const tokens = tokensOfCall(venue.address, call);
  if (tokens?.length === 0) return null;
  const answer = tokens ? await readSellerPermission(chainId, tokens, ctx.reader, ctx.wait?.sleep ? { sleep: ctx.wait.sleep } : {}) : "unread";
  if (answer === "on") return null;
  return `${STOPPED_AGAIN[answer]}, so your payment wasn't sent again. The one sent before may still go through.`;
}

/**
 * Sends the kept payment again: its transaction, a refusal that ends it, or neither while its outcome stays unknown.
 * `held.txHash`: the transaction the relay sent it in before, when it answered one. Then its answer is news only when it
 * names another one. A refusal says nothing of the one sent, unless that one reverted and the relay, which names a payment's
 * transaction for a day, no longer does: one still not mined by then is taken as dropped.
 */
async function resend(deps: CheckoutDeps, keyId: string, p: UnansweredPayment, kept: SignedPayment, held: { txHash: string | null; reverted: boolean }): Promise<{ txHash: Hex } | { failure: GroupFailure } | { wait?: string }> {
  const { ctx, store } = deps;
  // A token its seller doesn't sell now isn't paid for again. The payment sent before may still go through, so it stays pending.
  const stopped = await stoppedAgain(ctx, p);
  if (stopped) return { wait: stopped };
  const again = { ...kept, unansweredAt: Date.now() };
  try {
    keepPayment(store, keyId, again);
    const relayed = relaySignedMetaTransaction({ from: ctx.buyer, to: kept.to, data: kept.data as Hex, relayerUrl: ctx.relayerUrl, fetchImpl: ctx.fetchImpl, review: ctx.review });
    const txHash = await deadline(relayed, RESEND_MS, "The relay");
    if (held.txHash === null || !stillKept(store)) return { txHash };
    const same = txHash.toLowerCase() === held.txHash.toLowerCase();
    dispatchSafe(store, keyId, { type: "signed", payment: same ? kept : inAnotherTransaction(again) });
    return same ? {} : { txHash };
  } catch (e) {
    const wait = relayWaitText(e);
    if (!isGaslessUnavailable(e) || e.reason !== "relayer-rejected" || !stillKept(store)) return { wait };
    // Refused: this request got its answer, so the last one without one is the one before.
    dispatchSafe(store, keyId, { type: "signed", payment: kept });
    // A rate limit, the page's own wait included, says nothing of what was sent before.
    const now = Date.now();
    const over = held.txHash === null ? coversEverySend(kept, now) : held.reverted && relayForgot(kept, now);
    if (wait !== undefined || !over) return { wait };
    const nonce = await readMetaTxNonce(ctx.reader, { ...p.venue, chainId: p.chainId }, ctx.buyer).catch(() => null);
    if (nonce?.toString() !== kept.nonce) return { wait };
    return { failure: held.reverted ? { kind: "reverted", message: REVERTED } : { ...failureFor(e, isManagedWallet(ctx)), kind: "rejected" } };
  }
}

/** Run one idle/failed/expired group. `resolved` maps cart line ids to their settlement material. */
export async function runGroup(deps: CheckoutDeps, group: CartGroup, resolved: Map<string, ResolvedLine>): Promise<GroupResult> {
  const progress = progressOf(deps.store, group.keyId);
  if (!progress) return { status: "skipped", reason: "not in this checkout" };
  if (!RESTARTABLE.includes(progress.status)) return { status: "skipped", reason: progress.status };
  const lines = linesOf(group, resolved);
  if (!lines) return { status: "skipped", reason: "a line could not be resolved for settlement" };
  if (group.key.method !== "credits") return runManaGroup(deps, group, lines);
  const stopped = deps.manaEvidence ? notStartable(deps.store, group) : null;
  if (stopped) return stopped;
  deps.store.dispatch(group.keyId, { type: "authorize" });
  return deps.unansweredElsewhere?.(group.lineIds) ? refuse(deps.store, group.keyId, UNANSWERED_ELSEWHERE) : runCreditsGroup(deps, group, lines);
}

/** Why no group ran: a named authorization runs one group at a time, through runGroup. */
export const NAMED_ONE_AT_A_TIME = "a named authorization runs one group at a time";
const named = (deps: CheckoutDeps): boolean => deps.operationId !== undefined || deps.onAuthorizeDispatch !== undefined;

/** Why a group didn't run: another group of the checkout was handed off and isn't confirmed yet. */
export const AFTER_PENDING = "another part of this checkout is still being confirmed";

/** Whether a group of the checkout was handed off and isn't confirmed yet. */
function inFlight(store: CartStore): boolean {
  return (store.getSnapshot().checkout?.groups ?? []).some(groupInFlight);
}

const leftForLater = (e: unknown): { later?: true } => (e instanceof FeeDeclinedError ? { later: true } : {});

/**
 * The checkout's groups, one after another, none while another of its groups is in flight. A relayed group signs
 * against the meta-transaction nonce the chain holds now, which a group handed off but not mined hasn't moved yet,
 * so a group signed meanwhile could take the same nonce, and one of the two would revert. The groups that wait
 * stay ready for another confirmation, once the one in flight is settled. `onResult` follows each group's result. With
 * `whole`, a group that fails or is cancelled ends the run: the ones after it stay ready for another confirmation too.
 */
export async function runGroups(
  deps: CheckoutDeps,
  groups: CartGroup[],
  resolved: Map<string, ResolvedLine>,
  onResult?: (group: CartGroup, result: GroupResult) => void,
  { whole = false }: { whole?: boolean } = {},
): Promise<Record<string, GroupResult>> {
  const results: Record<string, GroupResult> = {};
  // A named authorization is one group's (CheckoutDeps.operationId): a batch would hand its id to other lines, and run on
  // after an unknown one. Nothing runs, nothing is dispatched.
  if (named(deps)) {
    for (const group of groups) results[group.keyId] = { status: "skipped", reason: NAMED_ONE_AT_A_TIME };
    return results;
  }
  for (const group of groups) {
    const status = progressOf(deps.store, group.keyId)?.status;
    const result: GroupResult = status && RESTARTABLE.includes(status) && inFlight(deps.store) ? { status: "skipped", reason: AFTER_PENDING } : await runGroup(deps, group, resolved);
    results[group.keyId] = result;
    onResult?.(group, result);
    if (result.status === "failed" && (whole || result.later)) break;
  }
  return results;
}

/**
 * The approval whose floor an off-relay MANA sale raises once confirmed: the buyer's MANA on its chain for its own spender,
 * with the buyer and locks it was sent with. Null for any other group, and for a restored one whose chain has no MANA in the
 * book or whose spender isn't a string: then only that floor is skipped.
 */
function directFloorScope(key: Partial<GroupProgress["key"]>, chainId: number, ctx: CheckoutDeps["ctx"]) {
  if (key.method !== "mana" || !offRelayChain(chainId) || typeof key.contract !== "string") return null;
  const mana = chainContracts(chainId)?.mana.address;
  if (!mana) return null;
  const auth: ShopAuthorization = { kind: AuthorizationKind.Allowance, contractAddress: mana, spenderAddress: key.contract, chainId };
  return { auth, buyer: ctx.buyer, locks: ctx.locks };
}

/**
 * Follow a group that may have been broadcast. With a hash: its receipt (a late receipt confirms it).
 * Without one (the relay gave no usable answer), or with a hash that has no receipt: the credit's own record, since the
 * server reconciles the chain's CreditUsed events (`followCredit`); a MANA group's kept payment, read from the chain and
 * sent again when `ctx.review` is live (`followUnanswered`). One that kept none stays pending, honestly unknown.
 * A MANA sale off the relay's chain seen confirmed here raises its approval's floor to its receipt's block, as its own
 * wait would have (`raiseDirectFloorLocked`), for the buyer and scope it was sent with: a node behind it would answer the
 * allowance it spent. That bookkeeping never touches the outcome: the sale is confirmed whatever it meets. A group restored
 * from storage is checked only as far as its account and shape (`readCheckout`): one with no chain to follow its hash on
 * stays pending, no chain guessed, and one whose chain or spender names no approval here is followed all the same, its
 * floor alone skipped (`directFloorScope`).
 */
export async function watchGroup(deps: CheckoutDeps, progress: GroupProgress): Promise<GroupResult> {
  const { ctx, store } = deps;
  if (progress.status !== "submitted" && progress.status !== "pending") return { status: "skipped", reason: progress.status };
  if (progress.txHash) {
    const key: Partial<GroupProgress["key"]> | undefined = progress.key;
    if (!key || typeof key.chainId !== "number" || !Number.isSafeInteger(key.chainId)) return { status: "pending", txHash: progress.txHash };
    const chainId = key.chainId;
    const direct = directFloorScope(key, chainId, ctx);
    let block: bigint;
    try {
      block = (await waitForSettlement(ctx.reader, chainId, progress.txHash, ctx.wait)).blockNumber;
    } catch (e) {
      if (isRevertedTxError(e)) return followReverted(deps, progress);
      if (key.method === "mana" && deps.manaEvidence) return followUnanswered(deps, progress, deps.manaEvidence);
      // Without the chain's evidence the caller keeps a record of its own, and reads the credit's itself.
      if (key.method === "credits" && deps.manaEvidence) return followCredit(deps, progress);
      return { status: "pending", txHash: progress.txHash };
    }
    if (direct) await raiseDirectFloorLocked(direct.auth, direct.buyer, block, direct.locks);
    store.takeMoved();
    const moved = movedOn(store, progress);
    if (moved) return moved;
    dispatchSafe(store, progress.keyId, { type: "confirmed", txHash: progress.txHash });
    return { status: "confirmed", txHash: progress.txHash };
  }
  const restored: Partial<GroupProgress["key"]> | undefined = progress.key;
  if (restored?.method === "mana" && deps.manaEvidence) return followUnanswered(deps, progress, deps.manaEvidence);
  return followCredit(deps, progress);
}

/**
 * A Credits group with no hash, or no receipt for it, by the node's record of its credit: spent, it was bought. Expired
 * unspent, it was not: at once with no hash, and with one only past `creditStillHeld`, since that transaction may still land.
 */
async function followCredit(deps: CheckoutDeps, progress: GroupProgress): Promise<GroupResult> {
  const { ctx, store } = deps;
  const { txHash } = progress;
  const waiting: GroupResult = { status: "pending", txHash };
  // A restored record is stored data: with no key, or Credits IDs that aren't a list of IDs, nothing names what to look
  // for, so it stays pending with nothing read or changed.
  const restored: Partial<GroupProgress["key"]> | undefined = progress.key;
  const ids: unknown = progress.creditIds;
  const creditIds = Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id.length > 0) ? (ids as string[]) : null;
  if (!restored || restored.method !== "credits" || !creditIds) return waiting;
  try {
    const found = await findCreditRecords(ctx.buyer, creditIds, ctx.client);
    store.takeMoved();
    const moved = movedOn(store, progress);
    if (moved) return moved;
    const records = creditIds.map((id) => found.get(id.toLowerCase()) ?? []);
    const settled = records.flat().find((p) => p.status === "SETTLED");
    if (settled) {
      if (settled.txHash) dispatchSafe(store, progress.keyId, { type: "hash", txHash: settled.txHash });
      dispatchSafe(store, progress.keyId, { type: "confirmed", ...(settled.txHash ? { txHash: settled.txHash } : {}) });
      return { status: "confirmed", txHash: settled.txHash };
    }
    const expired = records.every((lines) => lines.length > 0 && lines.every((p) => p.status === "EXPIRED" && (txHash !== null || !p.submittedTxHash)));
    if (expired && (txHash !== null || progress.status === "submitted")) {
      const held = txHash !== null ? await creditStillHeld(deps, progress) : null;
      if (held) return held;
      // Expired with no consumption indexed past its expiry: the signed purchase can no longer land.
      // That is not proof it was never sent, only that it was never spent. A group with a hash ends only as reverted.
      const failure: GroupFailure = { kind: txHash !== null ? "reverted" : "rejected", message: "This part of your purchase expired before it was spent on chain. Nothing was bought, and its Credits were returned." };
      dispatchSafe(store, progress.keyId, { type: "failed", failure });
      return { status: "failed", failure, released: [] };
    }
  } catch {
    // A history that can't be read, or not to its end, is not an answer.
  }
  return waiting;
}

/**
 * Why a group whose credit the node reports EXPIRED can't end yet, its transaction sent and without a receipt: null once the
 * chain proves the credit's own expiry, and has for the whole grace (`expiredCredit`). The first check that sees the proof
 * notes it on the group. One stored with no expiry stays pending. What another page made of the group meanwhile stands.
 */
async function creditStillHeld({ store, manaEvidence }: CheckoutDeps, progress: GroupProgress): Promise<GroupResult | null> {
  const waiting: GroupResult = { status: "pending", txHash: progress.txHash };
  if (!manaEvidence) return waiting;
  const credit = ({ creditExpiresAt, creditOverAt, key }: GroupProgress) => ({ creditExpiresAt: creditExpiresAt ?? null, chainId: key.chainId, expiryProvenAt: creditOverAt ?? null });
  const over = await expiredCredit(credit(progressOf(store, progress.keyId) ?? progress), (chainId) => manaEvidence.finalizedTime(chainId));
  store.syncCheckout();
  const moved = movedOn(store, progress);
  if (moved) return moved;
  // A checkout storage no longer holds was ended by another page, which may have paid again since: nothing is written back.
  if (over === null || !store.checkoutKept()) return waiting;
  if (over === "released") return null;
  const now = progressOf(store, progress.keyId);
  if (now && expiryProvenSince(credit(now)) === null) dispatchSafe(store, progress.keyId, { type: "creditOver" });
  return waiting;
}

/**
 * Groups left `authorizing` (a reload or a closed tab between the credit and its hand-off) hold a reserved
 * credit nothing was sent with: cancel those credits and put the groups back to idle, so no path that
 * starts them again authorizes a second credit next to the stranded one.
 */
export async function releaseAuthorizing(deps: CheckoutDeps, state: PurchaseState): Promise<PurchaseState> {
  const plan = resumePlan(state);
  // Another tab may be asking the wallet to sign one of them.
  if (plan.release.length) await release(deps, plan.release, true);
  const next = prepareResume(state);
  deps.store.replaceCheckout(next);
  return next;
}

/**
 * Resume a checkout after an interruption (a declined prompt, a reload, a closed tab): credits
 * authorized for groups nothing was handed off for are released first, broadcast groups are watched,
 * and only unfinished groups run again. `groups` are the current partition's groups for those lines.
 */
export async function resumeCheckout(
  deps: CheckoutDeps,
  state: PurchaseState,
  groups: CartGroup[],
  resolved: Map<string, ResolvedLine>,
): Promise<Record<string, GroupResult>> {
  const results: Record<string, GroupResult> = {};
  if (named(deps)) {
    for (const group of groups) results[group.keyId] = { status: "skipped", reason: NAMED_ONE_AT_A_TIME };
    return results;
  }
  const plan = resumePlan(state);
  await releaseAuthorizing(deps, state);
  for (const watching of plan.watch) results[watching.keyId] = await watchGroup(deps, watching);
  // What still runs waits while a watched group is in flight (runGroups).
  const runnable: CartGroup[] = [];
  for (const run of plan.run) {
    const group = groups.find((g) => g.keyId === run.keyId);
    if (group) runnable.push(group);
    else results[run.keyId] = { status: "skipped", reason: "the cart changed; review it again" };
  }
  Object.assign(results, await runGroups(deps, runnable, resolved));
  for (const done of plan.done) results[done.keyId] = { status: "confirmed", txHash: done.txHash };
  return results;
}
