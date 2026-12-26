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
import { AllowanceClearedError, AuthorizationUnreadError, clearsFirst, tookEffect } from "@shop/market/lib/allowance";
import { overBy } from "@shop/market/lib/sent";
import { ERC20_ABI, latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import { readNonce, sendMetaTransaction } from "./metaTx";
import { readContract, rpc } from "./rpc";
import { resetApprovalQueueForTests, serialized } from "@web-core/approvalQueue";
import { readBudget } from "@web-core/bounded";
import { bounded, isTxPending, minedBlock, READ_TIMEOUT_MS, sendCall, TxPendingError, waitForMined, walletAccount, WalletAccountChangedError, type WaitOptions } from "./tx";

export { parseManaInput, parseTypedMana, typedManaProblem } from "@shop/model/money";

export async function readManaBalance(chainId: ChainId, owner: string): Promise<ManaWei> {
  const mana = manaToken(chainId);
  return (await readContract({ chainId, address: mana.address, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] })) as ManaWei;
}

export async function readManaAllowance(chainId: ChainId, owner: string, spender: string, block?: bigint): Promise<bigint> {
  const mana = manaToken(chainId);
  return (await readContract({ chainId, address: mana.address, abi: ERC20_ABI, functionName: "allowance", args: [owner, spender], block })) as bigint;
}

/**
 * An approval this page sent whose end it has not seen (its wait ran out), per chain, owner and spender, with the
 * meta-transaction nonce it signed when it was relayed. Kept until its own receipt says it mined or reverted, or until
 * the owner's meta-transaction nonce is past the one it signed (it can then never run: it ran, under this hash or a
 * relay's replacement, or another write took that nonce). Never released by time: while it stands, no second approval
 * goes out for that spender (it would only cost a second fee), and a purchase the allowance does not cover stops on its
 * hash. A direct (Ethereum) approval sped up or cancelled in the wallet has no receipt: it is over once the allowance shows it
 * (`tookEffect`) or its account's nonce is past it (`@shop/market/lib/sent`). It lives in this page's memory: one whose nonce
 * was never learnt holds a short allowance back until the page is reloaded. `clears`: it
 * takes the allowance to zero, so no purchase counts on the allowance beside it, as the clearing would mine first.
 */
type Unconfirmed = { hash: string; allows: bigint; nonce?: bigint; clears?: true };
const unconfirmedApprovals = new Map<string, Unconfirmed>();
const approvalKey = (chainId: ChainId, owner: string, spender: string) => `${chainId}:${owner}:${spender.toLowerCase()}`;

/** Whether an approval this page sent for them may still be confirming, as far as this page has seen. */
export const approvalPending = (chainId: ChainId, owner: string, spender: string): boolean => unconfirmedApprovals.has(approvalKey(chainId, owner.toLowerCase(), spender));

/** How long a purchase waits for an earlier approval decision on the same key (which may hold a wallet prompt). */
const QUEUE_WAIT_MS = 60_000;

/**
 * The newest block at which this page saw an approval or a clearing for each key confirm. A node behind it still answers
 * the allowance from before, and an approval asked for on that answer is a second one: on Ethereum it reverts, as it would
 * change one allowance into another, and on Polygon it costs another signature. It lives in this page's memory.
 */
const approvalFloors = new Map<string, bigint>();

/** No later decision on `key` reads the allowance as of a block before `block`, one its approval or clearing mined in. */
function raiseFloor(key: string, block: bigint | null): void {
  if (block !== null && block > (approvalFloors.get(key) ?? -1n)) approvalFloors.set(key, block);
}

/** How many times, `FLOOR_READ_GAP_MS` apart, the allowance is read while no node answering it has reached the key's floor. */
const FLOOR_READS = 5;
const FLOOR_READ_GAP_MS = 1_000;

export function resetUnconfirmedApprovalsForTests(): void {
  unconfirmedApprovals.clear();
  resetApprovalQueueForTests();
  approvalFloors.clear();
}

/**
 * `owner`'s allowance for `spender`, read as of the newest block the node answers and never before `floor`, the newest
 * block at which this page saw an approval for them confirm: a node behind it would answer the allowance that approval
 * replaced. A head behind the floor, or a read that fails or doesn't answer within `ms`, is tried again with a new head, up
 * to `FLOOR_READS` tries `FLOOR_READ_GAP_MS` apart. Their reads share one budget of two reads of `ms` (`readBudget`): a head
 * gets what is left of it, and the allowance as of a head at the floor its whole `ms`, so a slow node isn't cut short with a
 * head in hand. A node that stops answering holds the key for about three reads and the gaps; then it throws. With no floor
 * it is read once, as of the newest block.
 */
async function allowanceSince(chainId: ChainId, owner: string, spender: string, floor: bigint | undefined, ms: number, sleep: (ms: number) => Promise<void>): Promise<bigint> {
  if (floor === undefined) return bounded(readManaAllowance(chainId, owner, spender), ms);
  const budget = readBudget(2 * ms, ms);
  for (let read = 0; read < FLOOR_READS; read++) {
    if (read > 0) {
      if (budget.spent()) break;
      await sleep(FLOOR_READ_GAP_MS);
    }
    try {
      const head = await budget.capped(rpc<string>(chainId, "eth_blockNumber", []));
      if (typeof head !== "string" || !/^0x[0-9a-f]+$/i.test(head) || BigInt(head) < floor) continue;
      return await budget.whole(readManaAllowance(chainId, owner, spender, BigInt(head)));
    } catch {
      // No answer, or a node that hasn't got that block: tried again with a new head.
    }
  }
  throw new AuthorizationUnreadError(true);
}

/**
 * Whether an earlier approval has ended, read within `ms` each: its receipt, else the nonce it was relayed or sent with. A
 * block that its receipt or its sender's nonce names becomes the floor of the next allowance read: for a relayed one, the
 * node's newest block, as of which its meta-transaction nonce reads used.
 */
async function approvalEnded(chainId: ChainId, owner: string, key: string, record: Unconfirmed, ms: number): Promise<boolean> {
  try {
    const receipt = await bounded(rpc<{ status?: string; blockNumber?: string } | null>(chainId, "eth_getTransactionReceipt", [record.hash]), ms);
    // One whose wait ran out may have confirmed since: its block is a floor as much as one seen confirming here.
    if (receipt?.status === "0x1") raiseFloor(key, minedBlock(receipt));
    if (receipt?.status === "0x1" || receipt?.status === "0x0") return true;
  } catch {
    // No answer in time: the nonce may still settle it.
  }
  try {
    if (record.nonce === undefined) {
      // Only its nonce says it ended: by the block that tells, what it or the one that took its place did shows.
      const by = await bounded(overBy((method, params) => rpc(chainId, method, params), record.hash), ms);
      raiseFloor(key, by);
      return by !== null;
    }
    // Relayed: its meta-transaction nonce, read as of the newest block, says whether it or the one that took its place ran
    // by then.
    const head = await bounded(rpc<string>(chainId, "eth_blockNumber", []), ms);
    if (typeof head !== "string" || !/^0x[0-9a-f]+$/i.test(head)) return false;
    const used = (await bounded(readNonce(manaToken(chainId), owner, BigInt(head)), ms)) > record.nonce;
    if (used) raiseFloor(key, BigInt(head));
    return used;
  } catch {
    return false;
  }
}

/**
 * Approves `spender` for `amount` MANA when the current allowance is short. Resolves null when nothing was
 * needed, else the confirmed hash. The exact amount, never an unlimited allowance. On Ethereum one that is set but short
 * is cleared first (`@shop/market/lib/allowance`), and what stops it after that throws `AllowanceClearedError`.
 * Decisions for one chain, owner and spender run one after another (`@web-core/approvalQueue`) until the last approval one
 * sends is recorded, each reading its own allowance, and each bound to the
 * account it started on: a wallet on another account, or none, ends it before any prompt. While an earlier approval for
 * that spender has not been seen to end, a purchase its allowance does not cover throws `TxPendingError` with the earlier hash. Once
 * an approval or a clearing for that spender is seen to confirm, no decision reads the allowance as of an earlier block
 * (`allowanceSince`). Every read is bounded (`wait.readTimeoutMs`): one that fails before sending sends nothing.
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
  /**
   * The caller's own checks, once this decision's turn has come and before it reads the allowance: they may take a while,
   * and the allowance decides last. Throwing ends the decision with nothing asked.
   */
  before?: () => Promise<void>;
  /** The allowance falls short and the wallet is about to be asked. Throwing ends the decision with nothing asked. */
  onShort?: () => void;
  /** Right before each request, the clearing's and the approval's: a wait may have gone by since the last one. Throwing asks nothing more. */
  beforeAsk?: () => Promise<void>;
  /** Right before each request, once `beforeAsk` let it through: `clear` when an earlier allowance has to go to zero first, then `approve`. */
  onStep?: (step: "clear" | "approve") => void;
  /** How long to wait behind an earlier decision on the same key; tests shorten it. */
  queueTimeoutMs?: number;
}): Promise<string | null> {
  const ms = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  const owner = opts.owner?.toLowerCase() ?? (await bounded(walletAccount(opts.provider), ms));
  const key = approvalKey(opts.chainId, owner, opts.spender);
  return serialized(key, (release) => decideApproval(opts, owner, key, release), opts.queueTimeoutMs ?? QUEUE_WAIT_MS);
}

/** Throws unless the wallet is still on `owner`, read within `ms` (a disconnected wallet throws walletAccount's own error). */
async function stillOn(provider: Eip1193Provider, owner: string, ms: number): Promise<void> {
  if ((await bounded(walletAccount(provider), ms)) !== owner) throw new WalletAccountChangedError();
}

async function decideApproval(
  opts: { provider: Eip1193Provider; review: ReviewToken; chainId: ChainId; spender: string; amount: bigint; before?: () => Promise<void>; onShort?: () => void; beforeAsk?: () => Promise<void>; onStep?: (step: "clear" | "approve") => void; wait?: WaitOptions },
  owner: string,
  key: string,
  release: () => void,
): Promise<string | null> {
  const ms = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  await stillOn(opts.provider, owner, ms);
  await opts.before?.();
  const allowed = () => allowanceSince(opts.chainId, owner, opts.spender, approvalFloors.get(key), ms, opts.wait?.sleep ?? ((gap) => new Promise<void>((resolve) => setTimeout(resolve, gap))));
  const earlier = unconfirmedApprovals.get(key);
  if (earlier) {
    if (!(await approvalEnded(opts.chainId, owner, key, earlier, ms))) {
      const left = await allowed().catch(() => null);
      // Over once the allowance shows it, whatever hash did it. Should a clearing still be out, what is approved next goes after it.
      if (left === null || !tookEffect(opts.chainId, !!earlier.clears, left)) {
        // On Polygon a covering allowance lets this purchase pass, but says nothing about the earlier approval: it stays recorded.
        if (!earlier.clears && left !== null && left >= opts.amount) {
          await stillOn(opts.provider, owner, ms);
          return null;
        }
        // On Polygon an approval takes the place of another amount, so what is allowed doesn't tell whether this one is in.
        throw new TxPendingError(earlier.hash, "The MANA approval", earlier.clears, isPolygon(opts.chainId) ? null : earlier.allows);
      }
    }
    // Ended: it no longer holds a second approval back.
    if (unconfirmedApprovals.get(key) === earlier) unconfirmedApprovals.delete(key);
  }
  let allowance: bigint;
  try {
    allowance = await allowed();
  } catch {
    throw new AuthorizationUnreadError(!!earlier || approvalFloors.has(key));
  }
  if (allowance >= opts.amount) {
    await stillOn(opts.provider, owner, ms);
    return null;
  }
  opts.onShort?.();
  const mana = manaToken(opts.chainId);
  if (isPolygon(opts.chainId)) {
    await opts.beforeAsk?.();
    opts.onStep?.("approve");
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
    return settled(opts, key, { hash, allows: opts.amount, nonce }, release);
  }
  const approve = async (step: "clear" | "approve", amount: bigint) => {
    await opts.beforeAsk?.();
    opts.onStep?.(step);
    return sendCall(opts.provider, { chainId: opts.chainId, to: mana.address, abi: ERC20_ABI, functionName: "approve", args: [opts.spender, amount], account: owner, readTimeoutMs: ms, review: opts.review });
  };
  const clears = clearsFirst(opts.chainId, allowance);
  if (clears) {
    await settled(opts, key, { hash: await approve("clear", 0n), allows: 0n, clears }, release);
  }
  try {
    return await settled(opts, key, { hash: await approve("approve", opts.amount), allows: opts.amount }, release);
  } catch (e) {
    // One still confirming says so with its own hash.
    if (!clears || isTxPending(e)) throw e;
    throw new AllowanceClearedError(e, sameAddress(opts.spender, latestOffChainMarketplace(opts.chainId).address));
  }
}

/**
 * Waits for an approval that was sent, recorded while its end isn't known. Once the record is set, an approval lets the
 * next decision on the key run (`release`); a clearing doesn't, as its approval is still to come.
 */
async function settled(opts: { chainId: ChainId; wait?: WaitOptions }, key: string, record: Unconfirmed, release: () => void): Promise<string> {
  unconfirmedApprovals.set(key, record);
  if (!record.clears) release();
  try {
    const confirmed = await waitForMined(opts.chainId, record.hash, "The MANA approval", opts.wait);
    if (unconfirmedApprovals.get(key) === record) unconfirmedApprovals.delete(key);
    raiseFloor(key, confirmed.block);
    return confirmed.hash;
  } catch (e) {
    // Reverted: ended. Still pending (an unanswered read included): kept for the next decision to reconcile.
    if (isTxPending(e)) throw new TxPendingError(record.hash, "The MANA approval", record.clears, record.allows);
    if (unconfirmedApprovals.get(key) === record) unconfirmedApprovals.delete(key);
    throw e;
  }
}
