// The in-app wallet's bound sender (`@shop/market/lib/intentProvider`'s `registerBoundSender`): how one step of an email
// account's Ethereum purchase, already checked against the confirmed intent, is sent. Holding the account's send lock
// (`lock.ts`), with a deadline on everything it waits for, it:
//  1. checks that the confirmation is still live (the account didn't sign out or change) and that the account's wallet here
//     is still the one the purchase was confirmed with, on the same sign-in (`walletHeld`, with the switches): waiting
//     for the lock can take a while;
//  2. checks the step against the intent again, on this build's chain, with a trade's dates held against the chain's clock,
//     and that an offer to cancel carries the account's own signature for that marketplace;
//  3. reads the account's records. Under this confirmation, each step needs the one before it mined first (the reset, the
//     approve) and is sent once; a purchase confirmed again starts its steps anew. A step of the same purchase still on
//     its way, from any confirmation, is refused; one the network never got may be replaced, only at its own nonce, so at
//     most one of the two can be mined;
//  4. pins a block no older than the purchase's last mined step and simulates the step there (an estimate that reverts
//     signs nothing), after checking that no step's gas is past its fixed limit on this chain (`gasLimitsAt`) and, before the
//     first step, that the venue would still sell (before every step of a transfer, and before a NAME's record goes, that the
//     NAME itself would go to its recipient); its gas must fit the step's;
//  5. builds the whole type-2 transaction at the account's next nonce, never past a step of its own that the node doesn't
//     know, signs it through the in-app wallet, and parses the signed bytes back: they must be exactly that transaction,
//     from the account, or nothing is broadcast. Signing can take a while too: 1 and 2 are checked again right before the
//     wallet signs and once its signature was checked, and so is what a transfer's token holds, at a newer block; the
//     signature is dropped when one no longer holds. A wallet that fails is the wallet's failure only while they still
//     hold: otherwise what ended says so;
//  6. writes the record (hash, nonce, most fee, time), then broadcasts. Only a pool's definitive refusal means nothing
//     was sent (the record is marked refused); "already known", or any answer it can't be sure of, counts as sent and
//     is watched by hash and nonce.
// Every refusal is a `SendRefusedError` with a typed reason, and a cause only on positive evidence; a confirmation that
// ended is a `ReviewEndedError`. Records that can't be read or kept refuse the step: they are what keeps it sent once.
import { keccak256, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, type Hex } from "viem";

import type { ShopEthereumRefusal } from "@dcl/one-ui";
import type { ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { chainTime, checkSendIntent, handsRecord, stepCall, stepsOf, type EthereumChainId, type EthereumPurchaseIntent, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { ReviewEndedError } from "@shop/model/review";
import { newAttemptId } from "@web-core/web-lock";
import { deployedOffChainMarketplaces, ERC20_ABI } from "@shop/market/lib/contracts";
import { signedTradeTypedData } from "@shop/market/lib/resaleIntent";
import { broadcast, callAt, estimateGasAt, headAtLeast, isRevert, onceBlockIsThere, type BroadcastOutcome, type Sleep } from "./chain";
import { DeadlineError, withDeadline } from "./deadline";
import { sellsReported, tokenReported } from "../lib/reported";
import { SendLockUnavailableError, type SendLock } from "./lock";
import { feeFloor, minedFloor, onChain, recordsOf, unresolved, type RecordStore, type SendRecord } from "./records";
import { nonceFor, resolveRecords } from "./resolve";
import { SignInEndedError, type SignerFactory } from "./thirdweb";
import { ethereumMana, gasLimitsAt, intentPurchaseKey, isUsdPegged, pairedCause, recordRent, recordToken, rentFactsOf, readsStand, rivals, saleFloor, sellsToken, venueState, whyItFailed, type VenueState } from "./venue";

/** How long the in-app wallet may take to load, connect and sign. A signature that comes later is dropped, never sent. */
export const SIGNER_DEADLINE_MS = 60_000;

/** How often, and how many times, a step the node hasn't seen yet is looked for before this one is refused. */
const REACHING_WAIT_MS = 1_500;
const REACHING_TRIES = 3;

/**
 * Why a step was not sent. `pending`: a step of this purchase is still on its way, or one of the account's may be reaching
 * the network. `behind`: another purchase's step goes first (`nonceFor`). `capability`: the switches, or the thirdweb or Magic sign-in. `simulation`: the step would revert, or the venue no longer sells (`cause` when the chain proves
 * why). `fee`: its gas no longer fits what was confirmed. `pool`: the pool refused it outright. `signer`: the wallet
 * couldn't sign it, or signed something else. `storage`, `lock`: this browser can't keep it sent once.
 */
export type SendRefusal = "pending" | "behind" | "capability" | "intent" | "simulation" | "fee" | "pool" | "signer" | "storage" | "lock" | "unreadable";

export class SendRefusedError extends Error {
  override name = "SendRefusedError";
  /** Nothing was sent: EIP-1193's 4100, as the flows read a refusal before the network. */
  readonly code = 4100;
  constructor(
    readonly reason: SendRefusal,
    readonly cause: ShopEthereumRefusal | null = null,
    /** `behind` only: the other purchase's step. */
    readonly another: Hex | null = null,
    /** `behind` only: that step is of an earlier transfer of the same token to someone else (`nonceFor`). */
    readonly earlierTransfer = false,
  ) {
    super(reason === "pending" ? "Your earlier transaction for this purchase is still on its way." : "Nothing was sent.");
  }
}

export type SenderDeps = {
  buildChainId: () => EthereumChainId;
  now: () => number;
  sleep: Sleep;
  lock: SendLock;
  records: RecordStore;
  signer: SignerFactory;
  /**
   * Whether `account`'s wallet here, with the switches on, is still the one the confirmed purchase was held to when it was
   * confirmed, on the same sign-in (`walletHeld`), read again at each step.
   */
  held: (confirmed: object, account: string) => boolean;
};

// The confirmation a record belongs to: one id per confirmed intent, for as long as the page holds it.
const attempts = new WeakMap<object, string>();

function attemptOf(intent: ConfirmedIntent<EthereumPurchaseIntent>): string {
  const found = attempts.get(intent);
  if (found) return found;
  const made = newAttemptId();
  attempts.set(intent, made);
  return made;
}

/** The signed bytes are exactly `tx` from `account`: same type, chain, nonce, call, gas and fees, nothing more. */
export async function signedExactly(raw: Hex, tx: { chainId: number; nonce: number; to: string; data: Hex; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, account: string): Promise<boolean> {
  let parsed: ReturnType<typeof parseTransaction>;
  try {
    parsed = parseTransaction(raw);
  } catch {
    return false;
  }
  if (parsed.type !== "eip1559") return false;
  const extra = parsed as { accessList?: readonly unknown[]; authorizationList?: readonly unknown[] };
  if ((extra.accessList?.length ?? 0) > 0 || (extra.authorizationList?.length ?? 0) > 0) return false;
  const same =
    parsed.chainId === tx.chainId &&
    parsed.nonce === tx.nonce &&
    (parsed.to ?? "").toLowerCase() === tx.to.toLowerCase() &&
    (parsed.data ?? "0x").toLowerCase() === tx.data.toLowerCase() &&
    (parsed.value ?? 0n) === 0n &&
    parsed.gas === tx.gas &&
    parsed.maxFeePerGas === tx.maxFeePerGas &&
    parsed.maxPriorityFeePerGas === tx.maxPriorityFeePerGas;
  if (!same) return false;
  try {
    const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
    return from.toLowerCase() === account.toLowerCase();
  } catch {
    return false;
  }
}

/** Whether the trade a cancel names carries `account`'s own signature for the marketplace the cancel goes to. */
async function signedByAccount(venue: Extract<EthereumPurchaseIntent["venue"], { kind: "cancel" }>, account: string, chainId: EthereumChainId): Promise<boolean> {
  const market = deployedOffChainMarketplaces(chainId).find((m) => m.address.toLowerCase() === venue.marketplace.toLowerCase());
  if (!market) return false;
  try {
    const typed = signedTradeTypedData(venue.trade, market);
    const signer = await recoverTypedDataAddress({ ...typed, signature: venue.trade.signature } as Parameters<typeof recoverTypedDataAddress>[0]);
    return signer.toLowerCase() === account;
  } catch {
    return false;
  }
}

/**
 * Sends `step` of the confirmed `intent` for `account`; answers its hash once it may be on its way. `live` is the
 * confirmation: false once the account signed out or changed.
 */
export function createEthereumSender(deps: SenderDeps) {
  return async function send(account: string, tx: SendRequest, intent: ConfirmedIntent<EthereumPurchaseIntent>, step: SendStep, live: () => boolean): Promise<Hex> {
    const self = account.toLowerCase();
    return deps.lock(self, async () => {
      const chainId = deps.buildChainId();
      const order = stepsOf(intent);
      const before = order.slice(0, order.indexOf(step));
      // Asked before anything is read, and again once the wallet has signed: the lock and the signature both take a while.
      const stillAllowed = () => {
        if (!live()) throw new ReviewEndedError();
        if (!deps.held(intent, self)) throw new SendRefusedError("capability");
        // The wrapper checked the step; checked here, by the sender, against its own chain and the time now, as the step after
        // the ones before it, whose mined receipts are required below.
        const now = deps.now();
        try {
          if (!order.includes(step) || tx.from !== self || intent.account !== self) throw new Error("not a step of this intent");
          checkSendIntent(intent, tx, new Set<SendStep>(before), chainId, now);
        } catch {
          throw new SendRefusedError("intent", expired(intent, now) ? "listing-ended" : null);
        }
      };
      stillAllowed();
      if (intent.venue.kind === "cancel" && !(await signedByAccount(intent.venue, self, chainId))) throw new SendRefusedError("intent");

      const purchase = intentPurchaseKey(intent);
      const attempt = attemptOf(intent);
      const all = await readable(() => refreshed(self, chainId, deps));
      const mine = recordsOf(all, purchase);
      const open = all.filter((r) => unresolved(r) && onChain(r, chainId));
      // A step of this purchase not settled yet: only one the network never got may be replaced, at its own nonce.
      if (mine.some(unresolved)) await readable(() => nextNonce(self, chainId, all, purchase, deps));
      const mined = (which: SendStep) => mine.some((r) => r.attempt === attempt && r.step === which && r.outcome === "success");
      if (mined(step) || !before.every(mined)) throw new SendRefusedError("intent");

      // Simulated where every step of the account that was mined shows, whichever node answers.
      const block = await readable(() => headAtLeast(chainId, () => saleFloor(intent.venue.kind, chainId, minedFloor(all, chainId)), deps.sleep));
      if (block === null) throw new SendRefusedError("unreadable");
      // Every step's gas, by this read of the chain and not by the page's, before any of them: the first is never paid for when
      // a later one asks for more than it may carry.
      const limits = await readable(() => gasLimitsAt(intent.venue, chainId, block, deps.sleep));
      if (intent.fee.gas.buy > limits.buy || (intent.fee.gas.approve ?? 0n) > limits.approve) throw new SendRefusedError("fee");
      // Before the first step: a purchase's own call is simulated below, but a cancel's or an action's can go through even when it is late.
      // A transfer, and a purchase of a token somebody owns, are read before each of their steps (`transferHolds`, `stillHolds`).
      if (intent.venue.kind === "transfer") await transferHolds(intent, step, self, chainId, block, deps.sleep);
      else if (sellsToken(intent.venue.kind)) await stillHolds(intent, self, chainId, block, deps.sleep);
      else if (step === order[0] && (step !== "buy" || intent.venue.kind === "cancel" || intent.venue.kind === "action")) {
        const state = await venueState(intent.venue, self, chainId, block, deps.sleep, rentFactsOf(all, purchase));
        if (state.kind === "ended") throw new SendRefusedError("simulation", pairedCause(state.cause, intent.venue));
        if (state.kind === "over") throw new SendRefusedError("simulation");
        if (state.kind === "unknown") throw new SendRefusedError("unreadable");
      }
      // A price in USD is held to its cap by the allowance alone: one raised since the review would let it take more.
      if (step === "buy" && intent.venue.kind === "trade" && isUsdPegged(intent.venue)) {
        const allowance = await readable(() => onceBlockIsThere(() => callAt(chainId, block, { address: ethereumMana(chainId), abi: ERC20_ABI, functionName: "allowance", args: [self as Hex, tx.to as Hex] }), deps.sleep));
        if ((allowance as bigint) > intent.venue.manaCap) throw new SendRefusedError("intent");
      }
      // The sale this step is for, not only the sale itself: a MANA approval would be paid for one that is then refused.
      const sale = stepCall(intent, "buy");
      // No call names the token an offer's approval, or a permission to sell or rent, is for: its venue does.
      const named = intent.venue.kind === "offer" || intent.venue.kind === "action" ? intent.venue.token : undefined;
      const reported = named ? await tokenReported({ chainId, contractAddress: named.contract, tokenId: named.tokenId.toString() }) : sale ? await sellsReported({ chainId, ...sale }) : false;
      if (reported) throw new SendRefusedError("simulation", "reported");
      const call = { from: self, to: tx.to, data: tx.data };
      let estimate: bigint;
      try {
        estimate = await onceBlockIsThere(() => estimateGasAt(chainId, call, block), deps.sleep);
      } catch (e) {
        const state = await (step === "buy" ? whyItFailed(e, intent.venue, self, chainId, block, deps.sleep, rentFactsOf(all, purchase)) : venueState(intent.venue, self, chainId, block, deps.sleep, rentFactsOf(all, purchase)));
        if (state.kind === "ended") throw new SendRefusedError("simulation", pairedCause(state.cause, intent.venue));
        // Only a revert says the step wouldn't go through: a node that didn't answer says nothing of it.
        throw new SendRefusedError(isRevert(e) ? "simulation" : "unreadable");
      }
      if (estimate > tx.gas) throw new SendRefusedError("fee");

      const nonce = await readable(() => nextNonce(self, chainId, all, purchase, deps));
      // In the place of another lost send of this token, it has to be the one a node would rather take.
      const floor = feeFloor(all.filter((r) => r.nonce === nonce && unresolved(r) && rivals(r.purchase, purchase)));
      if (floor && (tx.maxFeePerGas < floor.maxFeePerGas || tx.maxPriorityFeePerGas < floor.maxPriorityFeePerGas)) throw new SendRefusedError("fee");
      const expected = stepCall(intent, step);
      if (!expected || expected.data.toLowerCase() !== tx.data.toLowerCase() || expected.to !== tx.to) throw new SendRefusedError("intent");
      const signable = { chainId, nonce, to: tx.to as Hex, data: tx.data, value: 0n, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas };

      let readAt = block;
      // A sale read before the newest block seen by now may be over: nothing is signed or sent on it.
      const stillStands = () => {
        if (!readsStand(intent.venue.kind, chainId, readAt)) throw new SendRefusedError("unreadable");
      };
      let raw: Hex;
      try {
        raw = await withDeadline(SIGNER_DEADLINE_MS, async (signal) => {
          const signer = await deps.signer(self, chainId);
          if (signer.address !== self) throw new Error("another account");
          // Asked by the wallet right before it signs: once this attempt ran out of time or its review ended, nothing is.
          return signer.signTransaction(signable, () => {
            if (signal.aborted) throw new DeadlineError();
            stillAllowed();
            stillStands();
          });
        });
      } catch (e) {
        // The review ending, or the wallet or the step no longer holding, says so, and so does a sign-in that ended while
        // the wallet was made or signed. Otherwise, once what the attempt holds to is read again (it may have ended while
        // the wallet failed), the failure is the wallet's: it failed, ran out of time or answered badly.
        if (e instanceof ReviewEndedError || e instanceof SendRefusedError) throw e;
        stillAllowed();
        throw new SendRefusedError(e instanceof SignInEndedError ? "capability" : "signer");
      }
      const exact = await signedExactly(raw, signable, self);
      // The token can have changed while the wallet signed (an Estate's parcels, a NAME's record, whose it is), or its seller
      // can have stopped selling it: read as it is now, at a block no older than the one simulated, and the signature is
      // dropped when it no longer holds.
      if (exact && (intent.venue.kind === "transfer" || sellsToken(intent.venue.kind))) {
        const now = await readable(() => headAtLeast(chainId, () => saleFloor(intent.venue.kind, chainId, block), deps.sleep));
        if (now === null) throw new SendRefusedError("unreadable");
        readAt = now;
        if (intent.venue.kind === "transfer") await transferHolds(intent, step, self, chainId, now, deps.sleep);
        else await stillHolds(intent, self, chainId, now, deps.sleep);
      }
      // From here to the broadcast nothing is waited for. A wrong signature is the wallet's only while the attempt still
      // holds, as in the catch.
      stillAllowed();
      stillStands();
      if (!exact) throw new SendRefusedError("signer");

      const hash = keccak256(raw);
      // The same nonce, call and fees can sign to the same bytes: then it is the same transaction, kept as one record.
      const same = all.find((r) => r.hash === hash);
      const record: SendRecord = { purchase, ...recordToken(intent.venue), ...recordRent(intent), step, attempt, hash, nonce, maxFee: (tx.gas * tx.maxFeePerGas).toString(), feePerGas: tx.maxFeePerGas.toString(), tipPerGas: tx.maxPriorityFeePerGas.toString(), sentAt: deps.now() };
      const others = all.filter((r) => r !== same);
      try {
        deps.records.write(self, [...others, record]);
      } catch {
        throw new SendRefusedError("storage");
      }
      const outcome: BroadcastOutcome = await broadcast(chainId, raw, hash);
      if (outcome.kind === "refused") {
        // A transaction broadcast before may have got there then: this refusal says nothing of that one.
        if (!same || !unresolved(same)) {
          try {
            deps.records.write(self, [...others, { ...record, outcome: "refused" }]);
          } catch {
            // It stays unresolved: it is looked for, and may be replaced at its nonce.
          }
        }
        // Over a step of this purchase that was never settled, "nonce too low" can mean that one was mined: read it again.
        throw new SendRefusedError(open.some((r) => r.purchase === purchase && r.nonce === nonce) ? "pending" : "pool");
      }
      return hash;
    }).catch((e: unknown) => {
      throw e instanceof SendLockUnavailableError ? new SendRefusedError("lock") : e;
    });
  };
}

/** Whether what `intent` is for still holds at `block`, or the refusal that says why not. */
async function stillHolds({ venue }: EthereumPurchaseIntent, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<Extract<VenueState, { kind: "live" }>> {
  const state = await venueState(venue, account, chainId, block, sleep);
  if (state.kind === "ended") throw new SendRefusedError("simulation", pairedCause(state.cause, venue));
  if (state.kind === "over") throw new SendRefusedError("simulation");
  if (state.kind === "unknown" || !readsStand(venue.kind, chainId, block)) throw new SendRefusedError("unreadable");
  return state;
}

/**
 * Whether a transfer's `step` still holds at `block`, or the refusal that says why not: the token is still the account's, an
 * Estate holds the parcels reviewed, and a NAME's record is its recipient's when the NAME goes after it (`record-moved`
 * otherwise: the NAME would leave its record with somebody else). Before the record goes, the NAME's own transfer has to go
 * through at its confirmed gas: a record handed to a recipient that can't take the NAME would leave the two apart.
 */
async function transferHolds(intent: EthereumPurchaseIntent, step: SendStep, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<void> {
  const { venue } = intent;
  const state = await stillHolds(intent, account, chainId, block, sleep);
  if (!handsRecord(venue)) return;
  if (step === "buy") {
    if (!state.given) throw new SendRefusedError("simulation", "record-moved");
    return;
  }
  const name = stepCall(intent, "buy")!;
  let gas: bigint;
  try {
    gas = await onceBlockIsThere(() => estimateGasAt(chainId, { from: account, to: name.to, data: name.data }, block), sleep);
  } catch (e) {
    const why = await whyItFailed(e, venue, account, chainId, block, sleep);
    if (why.kind === "ended") throw new SendRefusedError("simulation", pairedCause(why.cause, venue));
    throw new SendRefusedError(isRevert(e) ? "simulation" : "unreadable");
  }
  if (gas > intent.fee.gas.buy) throw new SendRefusedError("fee");
}

/**
 * Whether the intent's signed trade or rental listing has run out by now, by the chain's clock: the one part of an intent
 * that stops holding on its own. Both expirations are in seconds.
 */
const expired = ({ venue, clock }: EthereumPurchaseIntent, now: number): boolean => {
  if (clock === null) return false;
  const expiration = venue.kind === "trade" ? venue.trade.checks.expiration : venue.kind === "rent" ? venue.listing.expiration : null;
  return expiration !== null && expiration <= chainTime(clock, now);
};

/** `read`'s answer; a failed read refuses the step, and a refusal of its own goes through. */
async function readable<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    throw e instanceof SendRefusedError ? e : new SendRefusedError("unreadable");
  }
}

/** The nonce a step of `purchase` is sent at (`nonceFor`), looked for again while an earlier step may be reaching the node. */
async function nextNonce(account: string, chainId: EthereumChainId, all: readonly SendRecord[], purchase: string, deps: Pick<SenderDeps, "now" | "sleep">): Promise<number> {
  for (let tries = 1; ; tries++) {
    const found = await nonceFor(chainId, account, all, purchase, deps.now());
    if (found.kind === "free") return found.nonce;
    if (found.kind === "behind") throw new SendRefusedError("behind", null, found.hash, found.earlierTransfer);
    if (found.kind === "taken" || tries >= REACHING_TRIES) throw new SendRefusedError("pending");
    await deps.sleep(REACHING_WAIT_MS);
  }
}

/** The account's records with every unresolved one read again; what changed is written back. Kept nowhere, none is sent. */
async function refreshed(account: string, chainId: EthereumChainId, deps: Pick<SenderDeps, "now" | "records">): Promise<readonly SendRecord[]> {
  let records: SendRecord[];
  try {
    records = deps.records.read(account);
  } catch {
    throw new SendRefusedError("storage");
  }
  const next = await resolveRecords(chainId, account, records, deps.now());
  if (next === records) return next;
  try {
    deps.records.write(account, next);
  } catch {
    throw new SendRefusedError("storage");
  }
  return next;
}
