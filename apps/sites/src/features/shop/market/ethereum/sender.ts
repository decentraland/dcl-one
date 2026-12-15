// The in-app wallet's bound sender (`@shop/market/lib/intentProvider`'s `registerBoundSender`): how one step of an email
// account's Ethereum purchase, already checked against the confirmed intent, is sent. Holding the account's send lock
// (`lock.ts`), with a deadline on everything it waits for, it:
//  1. checks that the confirmation is still live (the account didn't sign out or change) and reads the capability again
//     (the switch, and this browser's in-app session for the account): waiting for the lock can take a while;
//  2. checks the step against the intent again, on this build's chain and clock;
//  3. reads the account's records. Under this confirmation, each step needs the one before it mined first (the reset, the
//     approve) and is sent once; a purchase confirmed again starts its steps anew. A step of the same purchase still on
//     its way, from any confirmation, is refused; one the network never got may be replaced, only at its own nonce, so at
//     most one of the two can be mined;
//  4. pins a block no older than the purchase's last mined step and simulates the step there (an estimate that reverts
//     signs nothing), after checking, before the first step, that the venue would still sell; its gas must fit the step's;
//  5. builds the whole type-2 transaction at the account's next nonce, never past a step of its own that the node doesn't
//     know, signs it through the in-app wallet, and parses the signed bytes back: they must be exactly that transaction,
//     from the account, or nothing is broadcast. Signing can take a while too: 1 and 2 are checked again after it, and the
//     signature is dropped when one no longer holds;
//  6. writes the record (hash, nonce, most fee, time), then broadcasts. Only a pool's definitive refusal means nothing
//     was sent (the record is marked refused); "already known", or any answer it can't be sure of, counts as sent and
//     is watched by hash and nonce.
// Every refusal is a `SendRefusedError` with a typed reason, and a cause only on positive evidence; a confirmation that
// ended is a `ReviewEndedError`. Records that can't be read or kept refuse the step: they are what keeps it sent once.
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex } from "viem";

import type { ShopEthereumRefusal } from "@dcl/one-ui";
import type { ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { approveCallData, checkSendIntent, resetCallData, stepsOf, venueCallData, venueContract, type EthereumChainId, type EthereumPurchaseIntent, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { ReviewEndedError } from "@shop/model/review";
import { newAttemptId } from "@web-core/web-lock";
import { ERC20_ABI } from "@shop/market/lib/contracts";
import { broadcast, callAt, estimateGasAt, headAtLeast, isRevert, onceBlockIsThere, pendingNonce, type BroadcastOutcome, type Sleep } from "./chain";
import { withDeadline } from "./deadline";
import { SendLockUnavailableError, type SendLock } from "./lock";
import { minedFloor, onChain, recordsOf, unresolved, type RecordStore, type SendRecord } from "./records";
import { resolveRecords, standingOf, type Standing } from "./resolve";
import type { SignerFactory } from "./thirdweb";
import { ethereumMana, intentPurchaseKey, isUsdPegged, pairedCause, venueState } from "./venue";

/** How long the in-app wallet may take to load, connect and sign. A signature that comes later is dropped, never sent. */
export const SIGNER_DEADLINE_MS = 60_000;

/** How often, and how many times, a step the node hasn't seen yet is looked for before this one is refused. */
const REACHING_WAIT_MS = 1_500;
const REACHING_TRIES = 3;

/**
 * Why a step was not sent. `pending`: a step of this purchase, or one before it at the account's nonces, is still on its
 * way. `capability`: the switch or the
 * in-app session. `simulation`: the step would revert, or the venue no longer sells (`cause` when the chain proves
 * why). `fee`: its gas no longer fits what was confirmed. `pool`: the pool refused it outright. `signer`: the wallet
 * couldn't sign it, or signed something else. `storage`, `lock`: this browser can't keep it sent once.
 */
export type SendRefusal = "pending" | "capability" | "intent" | "simulation" | "fee" | "pool" | "signer" | "storage" | "lock" | "unreadable";

export class SendRefusedError extends Error {
  override name = "SendRefusedError";
  /** Nothing was sent: EIP-1193's 4100, as the flows read a refusal before the network. */
  readonly code = 4100;
  constructor(
    readonly reason: SendRefusal,
    readonly cause: ShopEthereumRefusal | null = null,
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
  /** The switch and this browser's in-app session for `account`, read again at each step. */
  capable: (account: string) => boolean;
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
        if (!deps.capable(self)) throw new SendRefusedError("capability");
        // The wrapper checked the step; checked here, by the sender, against its own chain and clock, as the step after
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
      const now = deps.now();

      const purchase = intentPurchaseKey(intent);
      const attempt = attemptOf(intent);
      const all = await readable(() => refreshed(self, chainId, deps));
      const mine = recordsOf(all, purchase);
      const open = all.filter((r) => unresolved(r) && onChain(r, chainId));
      // A step of this purchase not settled yet: only one the network never got may be replaced, at its own nonce.
      if (mine.some(unresolved)) await readable(() => nextNonce(self, chainId, all, purchase, deps));
      const mined = (which: SendStep) => mine.some((r) => r.attempt === attempt && r.step === which && r.outcome === "success");
      if (mined(step) || !before.every(mined)) throw new SendRefusedError("intent");

      // Simulated where every step of this purchase that was mined shows, whichever node answers.
      const block = await readable(() => headAtLeast(chainId, minedFloor(mine, purchase), deps.sleep));
      if (block === null) throw new SendRefusedError("unreadable");
      if (step === order[0] && step !== "buy") {
        const state = await venueState(intent.venue, chainId, block, now);
        if (state.kind === "ended") throw new SendRefusedError("simulation", pairedCause(state.cause, intent.venue));
        if (state.kind === "unknown") throw new SendRefusedError("unreadable");
      }
      // A price in USD is held to its cap by the allowance alone: one raised since the review would let it take more.
      if (step === "buy" && intent.venue.kind === "trade" && isUsdPegged(intent.venue)) {
        const allowance = await readable(() => onceBlockIsThere(() => callAt(chainId, block, { address: ethereumMana(chainId), abi: ERC20_ABI, functionName: "allowance", args: [self as Hex, tx.to as Hex] }), deps.sleep));
        if ((allowance as bigint) > intent.venue.manaCap) throw new SendRefusedError("intent");
      }
      const call = { from: self, to: tx.to, data: tx.data };
      let estimate: bigint;
      try {
        estimate = await onceBlockIsThere(() => estimateGasAt(chainId, call, block), deps.sleep);
      } catch (e) {
        const state = await venueState(intent.venue, chainId, block, now);
        if (state.kind === "ended") throw new SendRefusedError("simulation", pairedCause(state.cause, intent.venue));
        // Only a revert says the step wouldn't go through: a node that didn't answer says nothing of it.
        throw new SendRefusedError(isRevert(e) ? "simulation" : "unreadable");
      }
      if (estimate > tx.gas) throw new SendRefusedError("fee");

      const nonce = await readable(() => nextNonce(self, chainId, all, purchase, deps));
      const expected = step === "reset" ? resetCallData(intent) : step === "approve" ? approveCallData(intent) : venueCallData(intent);
      const to = (step === "buy" ? venueContract(intent) : intent.approve?.token) as Hex | undefined;
      if (!expected || !to || expected.toLowerCase() !== tx.data.toLowerCase() || to.toLowerCase() !== tx.to) throw new SendRefusedError("intent");
      const signable = { chainId, nonce, to: tx.to as Hex, data: tx.data, value: 0n, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas };

      let raw: Hex;
      try {
        raw = await withDeadline(SIGNER_DEADLINE_MS, async () => {
          const signer = await deps.signer(self, chainId);
          if (signer.address !== self) throw new Error("another account");
          return signer.signTransaction(signable);
        });
      } catch {
        throw new SendRefusedError("signer");
      }
      if (!(await signedExactly(raw, signable, self))) throw new SendRefusedError("signer");
      // From here to the broadcast nothing is waited for.
      stillAllowed();

      const hash = keccak256(raw);
      // The same nonce, call and fees can sign to the same bytes: then it is the same transaction, kept as one record.
      const same = all.find((r) => r.hash === hash);
      const record: SendRecord = { purchase, step, attempt, hash, nonce, maxFee: (tx.gas * tx.maxFeePerGas).toString(), sentAt: deps.now() };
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

/** Whether the intent's signed trade has run out by `now`: the one part of an intent that stops holding on its own. */
const expired = ({ venue }: EthereumPurchaseIntent, now: number): boolean => venue.kind === "trade" && venue.trade.checks.expiration <= BigInt(Math.floor(now / 1000));

/** `read`'s answer; a failed read refuses the step, and a refusal of its own goes through. */
async function readable<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    throw e instanceof SendRefusedError ? e : new SendRefusedError("unreadable");
  }
}

/**
 * The nonce a step of `purchase` is sent at: the account's next one, past the steps of its own that the node knows. A
 * step it doesn't know leaves a gap nothing above can be mined over, so while one may still be reaching it nothing is
 * sent, and once it is lost its nonce is the one used. The same purchase may only take the place of its own lost step.
 */
async function nextNonce(account: string, chainId: EthereumChainId, all: readonly SendRecord[], purchase: string, deps: Pick<SenderDeps, "now" | "sleep">): Promise<number> {
  const here = all.filter((r) => onChain(r, chainId));
  const open = here.filter(unresolved);
  // A node that lags behind a mined step of ours still counts its nonce as free.
  const used = here.reduce((next, r) => (unresolved(r) || r.outcome === "refused" ? next : Math.max(next, r.nonce + 1)), 0);
  let next = 0;
  let standings: Standing[] = [];
  for (let tries = 1; ; tries++) {
    next = Math.max(await pendingNonce(chainId, account), used);
    standings = await Promise.all(open.map((r) => standingOf(chainId, r, next, deps.now())));
    if (!standings.includes("reaching")) break;
    if (tries >= REACHING_TRIES) throw new SendRefusedError("pending");
    await deps.sleep(REACHING_WAIT_MS);
  }
  const taken = new Set(open.filter((_, i) => standings[i] === "known").map((r) => r.nonce));
  let nonce = next;
  while (taken.has(nonce)) nonce++;
  if (open.some((r, i) => r.purchase === purchase && (standings[i] !== "lost" || r.nonce !== nonce))) throw new SendRefusedError("pending");
  return nonce;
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
