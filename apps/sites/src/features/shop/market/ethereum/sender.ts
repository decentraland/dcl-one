// The in-app wallet's bound sender (`@shop/market/lib/intentProvider`'s `registerBoundSender`): how one step of an email
// account's Ethereum purchase, already checked against the confirmed intent, is sent. Holding the account's send lock
// (`lock.ts`), it:
//  1. reads the capability again (the switch, and this browser's in-app session for the account);
//  2. checks the step against the intent again, on this build's chain and clock;
//  3. reads the account's records: a step of the same purchase still on its way (or unconfirmed) is refused, never
//     signed again at a fresh nonce; each step needs the one before it mined first (the reset, the approve);
//  4. pins a block and simulates the step there (an estimate that reverts signs nothing), after checking, before the
//     approve, that the venue would still sell; its gas must fit the step's;
//  5. builds the whole type-2 transaction (the pool's next nonce, never below one of its own unresolved records), signs
//     it through the in-app wallet, and parses the signed bytes back: they must be exactly that transaction, from the
//     account, or nothing is broadcast;
//  6. writes the record (hash, nonce, most fee, time), then broadcasts. Only a pool's definitive refusal means nothing
//     was sent (the record is marked refused); "already known", or any answer it can't be sure of, counts as sent and
//     is watched by hash and nonce.
// Every refusal is a `SendRefusedError` with a typed reason, and a cause only on positive evidence.
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex } from "viem";

import type { ShopEthereumRefusal } from "@dcl/one-ui";
import type { ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { approveCallData, checkSendIntent, resetCallData, stepsOf, venueCallData, venueContract, type EthereumChainId, type EthereumPurchaseIntent, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { broadcast, estimateGasAt, headBlock, pendingNonce, type BroadcastOutcome } from "./chain";
import type { SendLock } from "./lock";
import { recordsOf, unresolved, type RecordStore, type SendRecord } from "./records";
import { resolveRecord } from "./resolve";
import type { SignerFactory } from "./thirdweb";
import { venueState } from "./venue";

/**
 * Why a step was not sent. `pending`: a step of this purchase is still on its way. `capability`: the switch or the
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
  lock: SendLock;
  records: RecordStore;
  signer: SignerFactory;
  /** The switch and this browser's in-app session for `account`, read again at each step. */
  capable: (account: string) => boolean;
};

/** The purchase a confirmed intent is, for its records: the same key the hook keeps its state under. */
export function intentPurchaseKey(intent: EthereumPurchaseIntent): string {
  const venue = intent.venue;
  switch (venue.kind) {
    case "legacy":
      return `${intent.chainId}:legacy:${venue.nft.toLowerCase()}:${venue.tokenId}`;
    case "trade":
      return `${intent.chainId}:trade:${venue.marketplace.toLowerCase()}:${keccak256(venue.trade.signature)}`;
    case "name":
      return `${intent.chainId}:name:${venue.name.toLowerCase()}`;
  }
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

/** Sends `step` of the confirmed `intent` for `account`; answers its hash once it may be on its way. */
export function createEthereumSender(deps: SenderDeps) {
  return async function send(account: string, tx: SendRequest, intent: ConfirmedIntent<EthereumPurchaseIntent>, step: SendStep): Promise<Hex> {
    const self = account.toLowerCase();
    return deps.lock(self, async () => {
      if (!deps.capable(self)) throw new SendRefusedError("capability");
      const chainId = deps.buildChainId();
      const now = deps.now();
      // The wrapper checked the step; checked again here, by the sender, against its own chain and clock, as the step after
      // the ones before it, whose mined receipts are required below.
      const order = stepsOf(intent);
      const before = order.slice(0, order.indexOf(step));
      try {
        if (!order.includes(step)) throw new Error("not a step of this intent");
        checkSendIntent(intent, tx, new Set<SendStep>(before), chainId, now);
      } catch {
        throw new SendRefusedError("intent");
      }
      if (tx.from !== self || intent.account !== self) throw new SendRefusedError("intent");

      const purchase = intentPurchaseKey(intent);
      let all: SendRecord[];
      try {
        all = await refreshed(self, chainId, deps.records.read(self), deps);
      } catch {
        throw new SendRefusedError("unreadable");
      }
      const mine = recordsOf(all, purchase);
      if (mine.some(unresolved)) throw new SendRefusedError("pending");
      if (mine.some((r) => r.step === step && r.outcome === "success")) throw new SendRefusedError("intent");
      if (before.some((earlier) => !mine.some((r) => r.step === earlier && r.outcome === "success"))) throw new SendRefusedError("intent");

      let block: bigint;
      try {
        block = await headBlock(chainId);
      } catch {
        throw new SendRefusedError("unreadable");
      }
      if (step === order[0] && step !== "buy") {
        const state = await venueState(intent.venue, chainId, block, now);
        if (state.kind === "ended") throw new SendRefusedError("simulation", causeFor(state.cause, intent));
        if (state.kind === "unknown") throw new SendRefusedError("unreadable");
      }
      const call = { from: self, to: tx.to, data: tx.data };
      let estimate: bigint;
      try {
        estimate = await estimateGasAt(chainId, call, block);
      } catch {
        const state = await venueState(intent.venue, chainId, block, now);
        throw new SendRefusedError("simulation", state.kind === "ended" ? causeFor(state.cause, intent) : null);
      }
      if (estimate > tx.gas) throw new SendRefusedError("fee");

      let nonce: number;
      try {
        const pool = await pendingNonce(chainId, self);
        const own = all.filter(unresolved).reduce((most, r) => Math.max(most, r.nonce + 1), 0);
        nonce = Math.max(pool, own);
      } catch {
        throw new SendRefusedError("unreadable");
      }
      const expected = step === "reset" ? resetCallData(intent) : step === "approve" ? approveCallData(intent) : venueCallData(intent);
      const to = (step === "buy" ? venueContract(intent) : intent.approve?.token) as Hex | undefined;
      if (!expected || !to || expected.toLowerCase() !== tx.data.toLowerCase() || to.toLowerCase() !== tx.to) throw new SendRefusedError("intent");
      const signable = { chainId, nonce, to: tx.to as Hex, data: tx.data, value: 0n, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas };

      let raw: Hex;
      try {
        const signer = await deps.signer(self, chainId);
        if (signer.address !== self) throw new Error("another account");
        raw = await signer.signTransaction(signable);
      } catch {
        throw new SendRefusedError("signer");
      }
      if (!(await signedExactly(raw, signable, self))) throw new SendRefusedError("signer");

      const hash = keccak256(raw);
      const record: SendRecord = { purchase, step, hash, nonce, maxFee: (tx.gas * tx.maxFeePerGas).toString(), sentAt: now };
      try {
        deps.records.write(self, [...all, record]);
      } catch {
        throw new SendRefusedError("storage");
      }
      const outcome: BroadcastOutcome = await broadcast(chainId, raw, hash);
      if (outcome.kind === "refused") {
        deps.records.write(self, [...all, { ...record, outcome: "refused" }]);
        throw new SendRefusedError("pool");
      }
      return hash;
    });
  };
}

/** A cause fits its step: a listing's for a purchase, the NAME's for a registration, none otherwise. */
function causeFor(cause: ShopEthereumRefusal | null, intent: EthereumPurchaseIntent): ShopEthereumRefusal | null {
  if (cause === null) return null;
  if (intent.venue.kind === "name") return cause === "name-taken" ? cause : null;
  return cause === "sold" || cause === "listing-ended" ? cause : null;
}

/** The account's records with every unresolved one read again; what changed is written back. */
async function refreshed(account: string, chainId: EthereumChainId, records: SendRecord[], deps: Pick<SenderDeps, "records">): Promise<SendRecord[]> {
  let changed = false;
  const next: SendRecord[] = [];
  for (const record of records) {
    if (!unresolved(record) || !record.purchase.startsWith(`${chainId}:`)) {
      next.push(record);
      continue;
    }
    const resolved = await resolveRecord(chainId, account, record);
    if (resolved !== record) changed = true;
    next.push(resolved);
  }
  if (changed) deps.records.write(account, next);
  return next;
}
