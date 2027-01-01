// The Ethereum reads and the one write an email account's purchase needs, over the Shop's own RPC (`../lib/rpc`), never
// the wallet's: the head, block-pinned calls and gas estimates, the fee terms, the account's nonce, receipts, and the
// broadcast of a transaction already signed. A broadcast's answer is sorted here (`broadcastOutcome`): only a pool's
// definitive refusal means nothing was sent; anything else may have reached the network.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, toHex, type Abi, type ContractFunctionName, type Hex } from "viem";

import { ERC20_ABI } from "@shop/market/lib/contracts";
import type { GasRules } from "@shop/market/lib/gasLimits";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { ChainId } from "@shop/model/chain";
import { MAX_PRIORITY_FEE_PER_GAS } from "@shop/market/lib/sendIntent";
import { noteHead } from "@web-core/shop-rpc";
import { rpc as ask, RpcError } from "../lib/rpc";
import type { ReceiptLog } from "../lib/tx";
import { withDeadline } from "./deadline";

/** How long one call may take: most are made holding the account's send lock. */
export const RPC_DEADLINE_MS = 15_000;

const rpc = <T = unknown>(chainId: ChainId, method: string, params: unknown[]): Promise<T> => withDeadline(RPC_DEADLINE_MS, (signal) => ask<T>(chainId, method, params, signal));

const QUANTITY = /^0x[0-9a-fA-F]+$/;

function quantity(value: unknown, what: string): bigint {
  if (typeof value !== "string" || !QUANTITY.test(value)) throw new RpcError(`RPC ${what} answered no quantity`, null);
  return BigInt(value);
}

const blockTag = (block: bigint) => `0x${block.toString(16)}`;

export async function headBlock(chainId: ChainId): Promise<bigint> {
  return quantity(await rpc(chainId, "eth_blockNumber", []), "eth_blockNumber");
}

/** When `block` was made, in seconds: the clock a contract goes by. A node that doesn't have it yet says so (`onceBlockIsThere`). */
export async function blockTime(chainId: EthereumChainId, block: bigint): Promise<bigint> {
  const found = await rpc<{ timestamp?: unknown } | null>(chainId, "eth_getBlockByNumber", [blockTag(block), false]);
  if (!found) throw new RpcError("block not found", -32000);
  return quantity(found.timestamp, "eth_getBlockByNumber");
}

const WORD = /^0x[0-9a-fA-F]{64}$/;

/**
 * The rules `block` was made by: a block made by Amsterdam's says the hash of its access list (EIP-7928), and no earlier one
 * does. Osaka's when that can't be read: they have the lower gas limits, and a doubt never raises one.
 */
export async function gasRulesAt(chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<GasRules> {
  try {
    const found = await onceBlockIsThere(async () => {
      const answer = await rpc<{ blockAccessListHash?: unknown } | null>(chainId, "eth_getBlockByNumber", [blockTag(block), false]);
      if (!answer) throw new RpcError("block not found", -32000);
      return answer;
    }, sleep);
    return typeof found.blockAccessListHash === "string" && WORD.test(found.blockAccessListHash) ? "amsterdam" : "osaka";
  } catch {
    return "osaka";
  }
}

/** Waits between two asks of the same thing: the browser's timer, or a test's. */
export type Sleep = (ms: number) => Promise<void>;

/** How often, and how many times, a block a node doesn't have yet is asked for again: about a block's time. */
const BLOCK_WAIT_MS = 1_500;
const BLOCK_TRIES = 8;

/**
 * The head, once it is `floor` or past it: the RPC answers from many nodes, and one that lags would show the chain before
 * a transaction of ours that is already mined. Null when no answer got there. A `floor` that moves is read at each answer.
 */
export async function headAtLeast(chainId: EthereumChainId, floor: bigint | (() => bigint), sleep: Sleep): Promise<bigint | null> {
  for (let tries = 1; ; tries++) {
    const head = await headBlock(chainId);
    if (head >= (typeof floor === "bigint" ? floor : floor())) {
      noteHead(chainId, head);
      return head;
    }
    if (tries >= BLOCK_TRIES) return null;
    await sleep(BLOCK_WAIT_MS);
  }
}

const NO_SUCH_BLOCK = /header not found|unknown block|block not found|block .*not (?:yet )?available|missing trie node/i;

/** Whether an estimate failed because the call would revert, rather than because nobody answered it. */
export const isRevert = (e: unknown): boolean => e instanceof RpcError && (e.code === 3 || /revert|always failing|gas required exceeds|out of gas|invalid opcode/i.test(e.message));

/** `read`, asked again while the node that answers doesn't have the block it names yet. Any other failure is thrown. */
export async function onceBlockIsThere<T>(read: () => Promise<T>, sleep: Sleep): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await read();
    } catch (e) {
      if (!(e instanceof RpcError) || !NO_SUCH_BLOCK.test(e.message) || tries >= BLOCK_TRIES) throw e;
    }
    await sleep(BLOCK_WAIT_MS);
  }
}

/** A typed `eth_call` at `block`, so every read of one decision sees the same chain. */
export async function callAt<const abi extends Abi, name extends ContractFunctionName<abi, "view" | "pure">>(
  chainId: EthereumChainId,
  block: bigint,
  call: { address: string; abi: abi; functionName: name; args?: readonly unknown[] },
): Promise<unknown> {
  const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args } as never);
  const raw = await rpc<Hex>(chainId, "eth_call", [{ to: call.address, data }, blockTag(block)]);
  return decodeFunctionResult({ abi: call.abi, functionName: call.functionName, data: raw } as never);
}

/** The gas `tx` takes at `block`; a revert there throws, which is the simulation of the step. */
export async function estimateGasAt(chainId: ChainId, tx: { from: string; to: string; data: Hex }, block: bigint, pretend?: Pretend): Promise<bigint> {
  return quantity(await rpc(chainId, "eth_estimateGas", [{ from: tx.from, to: tx.to, data: tx.data, value: "0x0" }, blockTag(block), ...(pretend ? [pretend] : [])]), "eth_estimateGas");
}

/** Storage a simulation reads instead of the chain's, by contract (the node's state overrides). Nothing is written. */
export type Pretend = Record<string, { stateDiff: Record<Hex, Hex> }>;

/** Where Ethereum's MANA, and Sepolia's, keep their allowances: `mapping(owner => mapping(spender => amount))` in this slot. */
const MANA_ALLOWANCES_SLOT = 2n;
const pairHash = (address: string, slot: bigint) => BigInt(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [address as Hex, slot])));

/**
 * The gas `tx` would take at `block` with `spender` allowed `amount` of the sender's MANA: a purchase's, before its approve
 * is paid for. Null when that can't be told, a node that doesn't take the allowance as given included; a revert throws, as
 * `estimateGasAt`'s does.
 */
export async function estimateGasOnceAllowed(chainId: EthereumChainId, tx: { from: string; to: string; data: Hex }, { mana, spender, amount }: { mana: string; spender: string; amount: bigint }, block: bigint, sleep: Sleep): Promise<bigint | null> {
  const pretend: Pretend = { [mana.toLowerCase()]: { stateDiff: { [toHex(pairHash(spender, pairHash(tx.from, MANA_ALLOWANCES_SLOT)), { size: 32 })]: toHex(amount, { size: 32 }) } } };
  const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "allowance", args: [tx.from as Hex, spender as Hex] });
  const [gas, allowed] = await Promise.allSettled([
    onceBlockIsThere(() => estimateGasAt(chainId, tx, block, pretend), sleep),
    onceBlockIsThere(() => rpc(chainId, "eth_call", [{ to: mana, data }, blockTag(block), pretend]), sleep),
  ]);
  // Without the allowance the call always reverts: only a node that reads it as given tells anything.
  if (allowed.status === "rejected" || typeof allowed.value !== "string" || !WORD.test(allowed.value) || BigInt(allowed.value) !== amount) return null;
  if (gas.status === "fulfilled") return gas.value;
  if (isRevert(gas.reason)) throw gas.reason;
  return null;
}

/** The code at `address`: "0x" for an account of its own key. */
export async function codeAt(chainId: ChainId, address: string, block: bigint): Promise<string> {
  const code = await rpc(chainId, "eth_getCode", [address, blockTag(block)]);
  if (typeof code !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(code)) throw new RpcError("RPC eth_getCode answered no code", null);
  return code.toLowerCase();
}

export async function balanceAt(chainId: ChainId, account: string, block: bigint): Promise<bigint> {
  return quantity(await rpc(chainId, "eth_getBalance", [account, blockTag(block)]), "eth_getBalance");
}

/**
 * What `account` pays its own fees with on `chainId`, read alone: for a wallet's reading whose fee couldn't be told
 * again, to set against the fee the last one told. Null while it can't be read; "not-its-own" once the account has code,
 * whose own balance says nothing of a fee that another account may pay.
 */
export async function readHeld(account: string, chainId: ChainId, sleep: Sleep): Promise<bigint | null | "not-its-own"> {
  const block = await headBlock(chainId).catch(() => null);
  if (block === null) return null;
  const [code, balance] = await Promise.all([
    onceBlockIsThere(() => codeAt(chainId, account, block), sleep).catch(() => null),
    onceBlockIsThere(() => balanceAt(chainId, account, block), sleep).catch(() => null),
  ]);
  if (code === null) return null;
  return code === "0x" ? balance : "not-its-own";
}

/** Fee terms for the next blocks: the next base fee, a tip within the bound, and twice the base fee plus the tip. */
export type FeeTerms = { baseFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint };

/** `maxTip`: the most the suggested tip counts for; null takes it as the node suggests it (Polygon has a floor of its own). */
export async function quoteFeeTerms(chainId: ChainId, maxTip: bigint | null = MAX_PRIORITY_FEE_PER_GAS): Promise<FeeTerms> {
  const [history, tip] = await Promise.all([
    rpc<{ baseFeePerGas?: unknown[] }>(chainId, "eth_feeHistory", ["0x1", "latest", []]),
    rpc(chainId, "eth_maxPriorityFeePerGas", []),
  ]);
  const bases = Array.isArray(history?.baseFeePerGas) ? history.baseFeePerGas : [];
  // The last entry is the base fee of the block after the newest one.
  const next = quantity(bases[bases.length - 1], "eth_feeHistory");
  const suggested = quantity(tip, "eth_maxPriorityFeePerGas");
  const maxPriorityFeePerGas = maxTip !== null && suggested > maxTip ? maxTip : suggested;
  return { baseFeePerGas: next, maxPriorityFeePerGas, maxFeePerGas: 2n * next + maxPriorityFeePerGas };
}

/** The account's next nonce as the node's pool sees it (pending transactions included). */
export async function pendingNonce(chainId: EthereumChainId, account: string): Promise<number> {
  const count = quantity(await rpc(chainId, "eth_getTransactionCount", [account, "pending"]), "eth_getTransactionCount");
  if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new RpcError("eth_getTransactionCount answered an impossible count", null);
  return Number(count);
}

/** The account's mined transaction count at `block`. */
export async function minedNonceAt(chainId: EthereumChainId, account: string, block: bigint): Promise<bigint> {
  return quantity(await rpc(chainId, "eth_getTransactionCount", [account, blockTag(block)]), "eth_getTransactionCount");
}

/** Whether the node knows the transaction `hash`, in its pool or mined. */
export async function knowsTransaction(chainId: EthereumChainId, hash: Hex): Promise<boolean> {
  const raw = await rpc<{ hash?: unknown } | null>(chainId, "eth_getTransactionByHash", [hash]);
  if (!raw) return false;
  if (typeof raw.hash !== "string" || raw.hash.toLowerCase() !== hash.toLowerCase()) throw new RpcError("RPC answered another transaction", null);
  return true;
}

export type Receipt = { status: "success" | "reverted"; fee: bigint | null; blockNumber: bigint; logs: readonly ReceiptLog[] };

/** A transaction's receipt, or null while the node has none. */
export async function receiptOf(chainId: EthereumChainId, hash: Hex): Promise<Receipt | null> {
  const raw = await rpc<{ transactionHash?: unknown; status?: unknown; blockNumber?: unknown; gasUsed?: unknown; effectiveGasPrice?: unknown; logs?: unknown } | null>(
    chainId,
    "eth_getTransactionReceipt",
    [hash],
  );
  if (!raw) return null;
  if (typeof raw.transactionHash !== "string" || raw.transactionHash.toLowerCase() !== hash.toLowerCase()) throw new RpcError("RPC answered another transaction's receipt", null);
  const status = quantity(raw.status, "eth_getTransactionReceipt");
  if (status !== 0n && status !== 1n) throw new RpcError("RPC answered a receipt with no status", null);
  const used = typeof raw.gasUsed === "string" && QUANTITY.test(raw.gasUsed) ? BigInt(raw.gasUsed) : null;
  const price = typeof raw.effectiveGasPrice === "string" && QUANTITY.test(raw.effectiveGasPrice) ? BigInt(raw.effectiveGasPrice) : null;
  return { status: status === 1n ? "success" : "reverted", fee: used !== null && price !== null ? used * price : null, blockNumber: quantity(raw.blockNumber, "eth_getTransactionReceipt"), logs: Array.isArray(raw.logs) ? raw.logs.filter(isLog) : [] };
}

function isLog(log: unknown): log is ReceiptLog {
  const { address, topics, data } = (log ?? {}) as Partial<Record<keyof ReceiptLog, unknown>>;
  return typeof address === "string" && typeof data === "string" && Array.isArray(topics) && topics.every((topic) => typeof topic === "string");
}

/**
 * How the pool answered a broadcast: `sent` (it took the transaction, or already had it), `refused` (a definitive
 * refusal: nothing was sent) or `unknown` (a transport error, a timeout, a server error, an answer it can't read: the
 * transaction may be on its way and is watched, never sent again).
 */
export type BroadcastOutcome = { kind: "sent" } | { kind: "refused"; reason: string } | { kind: "unknown" };

const DEFINITIVE = [
  /insufficient funds/i,
  /nonce too low/i,
  /intrinsic gas too low/i,
  /invalid sender/i,
  /invalid signature/i,
  /transaction type not supported/i,
  /replacement transaction underpriced/i,
];

/** Sorts a broadcast's error into the outcomes above. "already known" means the pool has it: sent. */
export function broadcastOutcome(error: unknown): BroadcastOutcome {
  if (!(error instanceof RpcError)) return { kind: "unknown" };
  // A JSON-RPC error carries a code; an HTTP failure carries the status, which says nothing of the transaction.
  if (error.code !== null && error.code >= 100 && error.code < 600) return { kind: "unknown" };
  if (/already known|\bknown transaction/i.test(error.message)) return { kind: "sent" };
  const refusal = DEFINITIVE.find((pattern) => pattern.test(error.message));
  return refusal ? { kind: "refused", reason: refusal.source } : { kind: "unknown" };
}

/** Broadcasts `raw` and sorts the answer. The raw transaction is never logged or kept. */
export async function broadcast(chainId: EthereumChainId, raw: Hex, hash: Hex): Promise<BroadcastOutcome> {
  try {
    const answer = await rpc(chainId, "eth_sendRawTransaction", [raw]);
    return typeof answer === "string" && answer.toLowerCase() === hash.toLowerCase() ? { kind: "sent" } : { kind: "unknown" };
  } catch (e) {
    return broadcastOutcome(e);
  }
}
