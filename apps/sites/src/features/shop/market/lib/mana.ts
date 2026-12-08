// from: shop@94584a5c:app/src/lib/authorizations.ts (getManaSpendingAuthorization, needsApprovalStep),
//       app/src/hooks/useManaBalance.ts; marketplace@f3956826:webapp/src/modules/bid/utils.ts (isInsufficientMANA)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// MANA the wallet holds and has allowed a contract to spend, read from the target chain, and the one
// allowance a MANA bid or a MANA purchase needs before it can settle. On Polygon the approval is relayed
// (MANA (PoS) supports native meta-transactions); on Ethereum the wallet sends it and pays gas.

import type { ReviewToken } from "@shop/model/review";
import { encodeFunctionData } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isPolygon, type ChainId } from "@shop/model/chain";
import type { ManaWei } from "@shop/model/money";
import { ERC20_ABI, manaToken } from "@shop/market/lib/contracts";
import { readNonce, sendMetaTransaction } from "./metaTx";
import { readContract, rpc } from "./rpc";
import { ApprovalBusyError, bounded, isTxPending, READ_TIMEOUT_MS, sendCall, TxPendingError, waitForReceipt, walletAccount, WalletAccountChangedError, type WaitOptions } from "./tx";

export { parseManaInput } from "@shop/model/money";

export async function readManaBalance(chainId: ChainId, owner: string): Promise<ManaWei> {
  const mana = manaToken(chainId);
  return (await readContract({ chainId, address: mana.address, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] })) as ManaWei;
}

export async function readManaAllowance(chainId: ChainId, owner: string, spender: string): Promise<bigint> {
  const mana = manaToken(chainId);
  return (await readContract({ chainId, address: mana.address, abi: ERC20_ABI, functionName: "allowance", args: [owner, spender] })) as bigint;
}

/** Whether `spender` may already move `amount` of the owner's MANA (no approval step needed). */
export async function hasManaAllowance(chainId: ChainId, owner: string, spender: string, amount: bigint): Promise<boolean> {
  return (await readManaAllowance(chainId, owner, spender)) >= amount;
}

/**
 * An approval this page sent whose end it has not seen (its wait ran out), with the meta-transaction nonce it was relayed with.
 * Kept until its receipt settles it or the owner's nonce passes that nonce. Never released by time: while it stands, no second approval goes out for that spender.
 * In memory only: a direct approval dropped without a receipt holds back a short allowance until reload.
 */
type Unconfirmed = { hash: string; nonce?: bigint };
const unconfirmedApprovals = new Map<string, Unconfirmed>();
/** One approval decision at a time per key: what the next decision on that key waits for. */
const approvalQueue = new Map<string, Promise<unknown>>();
const approvalKey = (chainId: ChainId, owner: string, spender: string) => `${chainId}:${owner}:${spender.toLowerCase()}`;

/** How long a purchase waits for an earlier approval decision on the same key (which may hold a wallet prompt). */
const QUEUE_WAIT_MS = 60_000;

export function resetUnconfirmedApprovalsForTests(): void {
  unconfirmedApprovals.clear();
  approvalQueue.clear();
}

/** Whether an earlier approval has ended, read within `ms` each: its receipt, else its meta-transaction nonce. */
async function approvalEnded(chainId: ChainId, owner: string, record: Unconfirmed, ms: number): Promise<boolean> {
  try {
    const receipt = await bounded(rpc<{ status?: string } | null>(chainId, "eth_getTransactionReceipt", [record.hash]), ms);
    if (receipt?.status === "0x1" || receipt?.status === "0x0") return true;
  } catch {
    // No answer in time: the nonce may still settle it.
  }
  if (record.nonce === undefined) return false;
  try {
    return (await bounded(readNonce(manaToken(chainId), owner), ms)) > record.nonce;
  } catch {
    return false;
  }
}

/**
 * Runs `decide` once every decision queued on `key` has ended, queued synchronously. One waiting longer than `waitMs` ends with ApprovalBusyError, unsent; later decisions still wait for the earlier ones.
 */
function serialized<T>(key: string, decide: () => Promise<T>, waitMs: number): Promise<T> {
  const prior = approvalQueue.get(key) ?? Promise.resolve();
  const mine = bounded(prior, waitMs).then(decide, () => {
    throw new ApprovalBusyError();
  });
  const tail = Promise.all([prior, mine.catch(() => {})]);
  approvalQueue.set(key, tail);
  void tail.then(() => {
    if (approvalQueue.get(key) === tail) approvalQueue.delete(key);
  });
  return mine;
}

/**
 * Approves `spender` for `amount` MANA when the allowance is short: null when nothing was needed, else the confirmed hash. The exact amount, never unlimited.
 * Decisions per chain, owner and spender run in turn, each bound to the account it started on. While an earlier approval is unseen to end, a purchase it does not cover throws `TxPendingError`. Reads are bounded by `wait.readTimeoutMs`.
 */
export async function ensureManaAllowance(opts: {
  provider: Eip1193Provider;
  /** The confirmation the purchase is for (`@shop/model/review`): read right before the approval is signed or sent. */
  review: ReviewToken;
  chainId: ChainId;
  spender: string;
  amount: bigint;
  wait?: WaitOptions;
  /** The buyer the caller's purchase is bound to (checked against the wallet when its decision starts); the wallet's account when absent. */
  owner?: string;
  /** How long to wait behind an earlier decision on the same key; tests shorten it. */
  queueTimeoutMs?: number;
}): Promise<string | null> {
  const ms = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  const owner = opts.owner?.toLowerCase() ?? (await bounded(walletAccount(opts.provider), ms));
  const key = approvalKey(opts.chainId, owner, opts.spender);
  return serialized(key, () => decideApproval(opts, owner, key), opts.queueTimeoutMs ?? QUEUE_WAIT_MS);
}

/** Throws unless the wallet is still on `owner`, read within `ms` (a disconnected wallet throws walletAccount's own error). */
async function stillOn(provider: Eip1193Provider, owner: string, ms: number): Promise<void> {
  if ((await bounded(walletAccount(provider), ms)) !== owner) throw new WalletAccountChangedError();
}

async function decideApproval(
  opts: { provider: Eip1193Provider; review: ReviewToken; chainId: ChainId; spender: string; amount: bigint; wait?: WaitOptions },
  owner: string,
  key: string,
): Promise<string | null> {
  const ms = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  await stillOn(opts.provider, owner, ms);
  const covered = () => bounded(hasManaAllowance(opts.chainId, owner, opts.spender, opts.amount), ms);
  const earlier = unconfirmedApprovals.get(key);
  if (earlier) {
    if (!(await approvalEnded(opts.chainId, owner, earlier, ms))) {
      // A covering allowance lets this purchase pass, but says nothing about the earlier approval: it stays recorded.
      if (await covered().catch(() => false)) {
        await stillOn(opts.provider, owner, ms);
        return null;
      }
      throw new TxPendingError(earlier.hash, "The MANA approval");
    }
    // Ended: it no longer holds a second approval back.
    if (unconfirmedApprovals.get(key) === earlier) unconfirmedApprovals.delete(key);
  }
  let enough: boolean;
  try {
    enough = await covered();
  } catch {
    throw new Error("We couldn't read your MANA allowance. Nothing was sent; try again in a moment.");
  }
  if (enough) {
    await stillOn(opts.provider, owner, ms);
    return null;
  }
  const mana = manaToken(opts.chainId);
  let record: Unconfirmed;
  if (isPolygon(opts.chainId)) {
    // The nonce it signs is recorded with it: once the owner's nonce is past it, the approval can never run.
    const nonce = await bounded(readNonce(mana, owner), ms);
    const hash = await sendMetaTransaction({
      provider: opts.provider,
      contract: mana,
      kind: "collection",
      functionData: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [opts.spender as `0x${string}`, opts.amount] }),
      nonce,
      account: owner,
      readTimeoutMs: ms,
      review: opts.review,
    });
    record = { hash, nonce };
  } else {
    const hash = await sendCall(opts.provider, { chainId: opts.chainId, to: mana.address, abi: ERC20_ABI, functionName: "approve", args: [opts.spender, opts.amount], account: owner, readTimeoutMs: ms, review: opts.review });
    record = { hash };
  }
  unconfirmedApprovals.set(key, record);
  try {
    const confirmed = await waitForReceipt(opts.chainId, record.hash, "The MANA approval", opts.wait);
    if (unconfirmedApprovals.get(key) === record) unconfirmedApprovals.delete(key);
    return confirmed;
  } catch (e) {
    // Reverted: ended. Still pending (an unanswered read included): kept for the next decision to reconcile.
    if (!isTxPending(e) && unconfirmedApprovals.get(key) === record) unconfirmedApprovals.delete(key);
    throw e;
  }
}
