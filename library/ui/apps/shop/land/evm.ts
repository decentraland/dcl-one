// from: marketplace@f3956826:webapp/src/modules/rental/contract.ts, webapp/src/modules/rental/utils.ts (the
// nonce reads), catalyrst-v2 sites/src/data/lib/catalyst/marketplace/name-claim.ts (transaction + receipt)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
// Contract reads and writes for the LAND and NAME flows on the web Shop's EIP-1193 seam, with viem for the ABI
// (no ethers Web3Provider, no decentraland-dapps sendTransaction). Reads that need no wallet go to the
// node's read-only JSON-RPC relay (`/rpc/{network}`); writes always go through the buyer's wallet,
// only on the chain the caller names, and never switch it (the buyer does, from a click).

import { AllowanceClearedError, AuthorizationUnreadError, clearsFirst, tookEffect } from "@shop/market/lib/allowance";
import { bounded, READ_TIMEOUT_MS, readBudget } from "../../../../web-core/bounded";
import { resetApprovalQueueForTests, serialized } from "../../../../web-core/approvalQueue";
import { learnNonce, noteSent, overBy, type Ask } from "@shop/market/lib/sent";
import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { encodeFunctionData, erc20Abi, parseAbi, type Abi, type Hex } from "viem";

import type { Eip1193Provider } from "../../../../web-core/auth/eip1193";
import { subscribeWallet } from "../../../../web-core/auth/wallet-events";
import { catalystBase } from "../../../../web-core/catalyst/client";
import { defaultSleep } from "../../../../web-core/shop-rpc";
import { askingFor, requireChain } from "@shop/checkout/chain/wallet-network";
import { readContract, readContractAt, type ChainReader } from "@shop/land/read";

export { readContract };
export type { ChainReader };

export const erc721Abi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getApproved(uint256 tokenId) view returns (address)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function transferFrom(address from, address to, uint256 tokenId)",
]);

export { erc20Abi };

type RpcResponse = { result?: unknown; error?: { code?: number; message?: string } };

type ReadMethod = "eth_call" | "eth_getTransactionReceipt" | "eth_getBlockByNumber" | "eth_blockNumber";

/** A block number as JSON-RPC writes it. */
const blockTag = (block: bigint) => `0x${block.toString(16)}`;

/** A JSON-RPC quantity read back as a block number; anything else fails the read. */
function blockOf(value: unknown, what: string): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) throw new Error(`${what} returned no block number`);
  return BigInt(value);
}

/** What an `eth_call` answered, as data; anything else fails the read. */
function callData(result: unknown, what: string): Hex {
  if (typeof result !== "string" || !result.startsWith("0x")) throw new Error(`${what} returned no data`);
  return result as Hex;
}

let rpcId = 0;

/** The relay's network names (src/ops/rpc: `POST /rpc/{network}`). */
const RPC_NETWORK: Record<number, string> = { 1: "mainnet", 11155111: "sepolia", 137: "polygon", 80002: "amoy" };

/** JSON-RPC's "limit exceeded" (EIP-1474): the relay, or the node behind it, takes no more requests for now. */
const LIMIT_EXCEEDED = -32005;
/** The waits before a read refused for load is sent again, when the answer names none the page can read. */
const BUSY_WAITS_MS = [500, 1_000, 2_000];
/** The longest of them, whatever the answer asks: a page's read has about ten seconds in all. */
const MAX_BUSY_WAIT_MS = 2_000;

/** What `Retry-After` asks, in milliseconds: seconds or a date. NaN without one. */
function askedWait(res: Response): number {
  const value = res.headers.get("retry-after")?.trim();
  if (!value) return NaN;
  return /^\d+$/.test(value) ? Number(value) * 1_000 : Math.max(0, Date.parse(value) - Date.now());
}

/** Reads through the node's read-only JSON-RPC relay for `chainId` (rpc.decentraland.org's contract). */
export function rpcReader(chainId: number, opts: { base?: string; fetchImpl?: typeof fetch } = {}): ChainReader & { request(method: ReadMethod, params: unknown[], signal?: AbortSignal): Promise<unknown> } {
  const network = RPC_NETWORK[chainId];
  if (!network) throw new RangeError(`No read relay for chain ${chainId}`);
  const url = `${catalystBase(opts.base)}/rpc/${network}`;
  const doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  async function request(method: ReadMethod, params: unknown[], signal?: AbortSignal): Promise<unknown> {
    for (let busy = 0; ; busy++) {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
        signal,
      });
      const asked = askedWait(res);
      let refused: boolean;
      let failure: string;
      if (res.ok) {
        const body = (await res.json()) as RpcResponse;
        if (!body.error) return body.result;
        refused = body.error.code === LIMIT_EXCEEDED;
        failure = body.error.message ?? "The chain read failed";
      } else {
        // The unread body is released, not left holding the connection; a stream that already failed can't
        // be, and that mustn't replace the status.
        void res.body?.cancel().catch(() => {});
        // A 503 that names a wait is the relay full; any other is an outage.
        refused = res.status === 429 || (res.status === 503 && !Number.isNaN(asked));
        failure = `The chain reader answered ${res.status}`;
      }
      const wait = refused ? BUSY_WAITS_MS[busy] : undefined;
      if (wait === undefined) throw new Error(failure);
      // Aborted meanwhile, it rejects as the request would.
      await defaultSleep(Math.min(asked || wait, MAX_BUSY_WAIT_MS), signal).catch(() => signal?.throwIfAborted());
    }
  }
  return {
    chainId,
    request,
    async call(to, data, signal) {
      return callData(await request("eth_call", [{ to, data }, "latest"], signal), "The chain read");
    },
    async blockNumber(signal) {
      return blockOf(await request("eth_blockNumber", [], signal), "The chain reader");
    },
    async callAt(to, data, block, signal) {
      return callData(await request("eth_call", [{ to, data }, blockTag(block)], signal), "The chain read");
    },
  };
}

/** Reads through the buyer's own wallet, which must already be on `chainId`. */
export function walletReader(provider: Eip1193Provider, chainId: number): ChainReader {
  return {
    chainId,
    async call(to, data) {
      await requireChain(provider, chainId);
      const result = await provider.request({ method: "eth_call", params: [{ to, data }, "latest"] });
      if (typeof result !== "string") throw new Error("The wallet returned no data for a contract read");
      return result as Hex;
    },
    async blockNumber() {
      await requireChain(provider, chainId);
      return blockOf(await provider.request({ method: "eth_blockNumber", params: [] }), "The wallet");
    },
    async callAt(to, data, block) {
      await requireChain(provider, chainId);
      return callData(await provider.request({ method: "eth_call", params: [{ to, data }, blockTag(block)] }), "The wallet's contract read");
    },
  };
}

export class TxRevertedError extends Error {
  override name = "TxRevertedError";
  constructor(readonly txHash: string) {
    super("The transaction was reverted by the network.");
  }
}

/**
 * The transaction was handed to the network but has not confirmed within the wait: it may still land. `clears`: it is the
 * clearing of an earlier allowance, so the new one is still to be approved. `allows`: what an approval would allow, which is
 * another amount than the one asked for now when it was sent for an earlier purchase.
 */
export class TxPendingError extends Error {
  override name = "TxPendingError";
  constructor(
    readonly txHash: string,
    readonly clears = false,
    readonly allows: bigint | null = null,
  ) {
    super("The transaction is still pending.");
  }
}

export type TxRequest = {
  chainId: number;
  from: string;
  to: string;
  data: Hex;
  value?: bigint;
  /** The confirmation this transaction is for (`@shop/model/review`): read right before the wallet is asked. */
  review: ReviewToken;
  /** How long each read before the wallet is asked may take (ReadTimeoutError); unbounded when unset. Never the prompt itself. */
  readTimeoutMs?: number;
};

/**
 * Sends one transaction from the buyer's wallet. Refuses (WrongNetworkError) instead of switching when
 * the wallet is on another chain, and checks the connected account is still the one the flow started
 * with, so an account switch mid-flow cannot send from someone else.
 */
export async function sendTransaction(provider: Eip1193Provider, tx: TxRequest): Promise<string> {
  const read = <T>(answer: Promise<T>) => (tx.readTimeoutMs === undefined ? answer : bounded(answer, tx.readTimeoutMs));
  await read(requireChain(provider, tx.chainId));
  const accounts = await read(provider.request({ method: "eth_accounts" }));
  const current = Array.isArray(accounts) ? String(accounts[0] ?? "").toLowerCase() : "";
  if (current !== tx.from.toLowerCase()) throw new AccountChangedError(tx.from, current || null);
  const params: Record<string, string> = { from: tx.from, to: tx.to, data: tx.data };
  if (tx.value && tx.value > 0n) params.value = `0x${tx.value.toString(16)}`;
  assertReviewLive(tx.review);
  const hash = await provider.request(askingFor({ method: "eth_sendTransaction", params: [params] }, tx));
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("The wallet returned no transaction hash.");
  noteSent(hash, tx.from);
  void learnNonce(asking(provider), hash);
  return hash;
}

/** The chain's answers through the wallet's own node, which knows what it just sent. */
const asking =
  (provider: Eip1193Provider): Ask =>
  (method, params) =>
    provider.request({ method, params });

export class AccountChangedError extends Error {
  override name = "AccountChangedError";
  constructor(
    readonly expected: string,
    readonly current: string | null,
  ) {
    super("Your wallet is on a different account than the one this purchase started with.");
  }
}

export function encodeCall(abi: Abi, functionName: string, args: readonly unknown[]): Hex {
  return encodeFunctionData({ abi, functionName, args } as never);
}

type Receipt = { status?: string | number; blockNumber?: string | number } | null;

/** The block a receipt says its transaction mined in, or null when it says none that can be read. */
function minedIn(receipt: NonNullable<Receipt>): bigint | null {
  const block = receipt.blockNumber;
  if (typeof block === "number") return Number.isSafeInteger(block) && block >= 0 ? BigInt(block) : null;
  return typeof block === "string" && /^0x[0-9a-f]+$/i.test(block) ? BigInt(block) : null;
}

/**
 * Waits for `hash` to mine. Resolves on success with the block it mined in (null when the receipt says none that can be
 * read), throws TxRevertedError on a revert and TxPendingError
 * when the wait runs out: the transaction may still land, so the caller must not treat it as failed. A receipt read that
 * doesn't answer within `readTimeoutMs` counts as no receipt yet, so a wallet that stops answering still ends the wait.
 */
export async function waitForReceipt(
  provider: Eip1193Provider,
  hash: string,
  opts: { pollMs?: number; timeoutMs?: number; readTimeoutMs?: number; signal?: AbortSignal; now?: () => number } = {},
): Promise<bigint | null> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.timeoutMs ?? 300_000);
  for (;;) {
    opts.signal?.throwIfAborted();
    let receipt: Receipt;
    try {
      receipt = (await bounded(provider.request({ method: "eth_getTransactionReceipt", params: [hash] }), opts.readTimeoutMs ?? READ_TIMEOUT_MS)) as Receipt;
    } catch {
      receipt = null;
    }
    if (receipt) {
      const status = typeof receipt.status === "string" ? Number.parseInt(receipt.status, 16) : receipt.status;
      if (status === 1) return minedIn(receipt);
      throw new TxRevertedError(hash);
    }
    void learnNonce(asking(provider), hash);
    if (now() >= deadline) throw new TxPendingError(hash);
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 3000));
  }
}

/** `clearing`: the wallet is asked to take an earlier allowance to zero, and it is waited for. */
export type ApprovalStage = "checking" | "clearing" | "awaiting-approval" | "approving";

/**
 * The approval each owner sent for each spender whose end this page hasn't seen. While it may still mine, another one isn't
 * asked for: behind it, it would change one allowance into another and revert on Ethereum. It lives in this page's memory.
 */
const unconfirmedApprovals = new Map<string, { hash: string; clears: boolean; allows: bigint }>();

/** How long a decision waits for an earlier one on the same key, which may hold a wallet prompt or a confirmation. */
const QUEUE_WAIT_MS = 60_000;

/**
 * The newest block at which this page saw an approval or a clearing for each key confirm. A node behind it still answers
 * the allowance from before, and an approval asked for on that answer is a second one: on Ethereum it reverts, as it would
 * change one allowance into another. It lives in this page's memory.
 */
const approvalFloors = new Map<string, bigint>();

/** How many times, `FLOOR_READ_GAP_MS` apart, the allowance is read while no node answering it has reached the key's floor. */
const FLOOR_READS = 5;
const FLOOR_READ_GAP_MS = 1_000;
/**
 * How far past the newest block its chain's reader tells a nonce's block may be: that reader may be behind the wallet's node.
 * Past that, the block isn't taken as one of that chain's.
 */
const FLOOR_LEAD_BLOCKS = 64n;

export function resetUnconfirmedAllowancesForTests(): void {
  unconfirmedApprovals.clear();
  resetApprovalQueueForTests();
  approvalFloors.clear();
}

export { ApprovalBusyError } from "../../../../web-core/approvalQueue";

/** The allowance doesn't cover what is about to be spent, and the caller asked for no approval (`askNone`). Nothing was asked. */
export class AllowanceShortError extends Error {
  constructor() {
    super("The MANA authorization doesn't cover this any more.");
    this.name = "AllowanceShortError";
  }
}

/** The chain a transaction was sent on, and the reader of its newest block. */
type SentOn = { chainId: number; reader: ChainReader };

/** Whether a transaction sent on `on` is over: it has a receipt, good or bad, or it can't run any more. A read that fails says no. */
export async function hasEnded(provider: Eip1193Provider, hash: string, on: SentOn, readTimeoutMs = READ_TIMEOUT_MS): Promise<boolean> {
  return (await endedAt(provider, hash, readTimeoutMs, on)).ended;
}

/**
 * `hasEnded`, with a block by which what it did shows: the one a successful receipt says it mined in, or, when only its
 * nonce says it ended, the block by which its sender had used that nonce (`overBy`), whether it ran or another took its
 * place. Null when it reverted, or when the receipt names no block that can be read. The nonce is read on the wallet's
 * node only while the wallet is on the chain it was sent on, before and after, with no network change told in between, and the
 * block it names must be within `FLOOR_LEAD_BLOCKS` of that chain's newest, read through its own reader: otherwise it says
 * nothing ended, so another chain's nonce or block isn't taken for this one's when the wallet went there and back. From a
 * wallet that tells no network changes, only the two checks and the block say so.
 */
async function endedAt(
  provider: Eip1193Provider,
  hash: string,
  readTimeoutMs: number,
  on: SentOn
): Promise<{ ended: boolean; by: bigint | null }> {
  // A wallet that doesn't answer, such as a sleeping WalletConnect session, doesn't hold the purchase here.
  const answered = <T>(read: Promise<T>, otherwise: T) => bounded(read, readTimeoutMs).catch(() => otherwise);
  const receipt = (await answered(provider.request({ method: "eth_getTransactionReceipt", params: [hash] }), null)) as Receipt;
  if (receipt != null) {
    const status = typeof receipt.status === "string" ? Number.parseInt(receipt.status, 16) : receipt.status;
    return { ended: true, by: status === 1 ? minedIn(receipt) : null };
  }
  const none = { ended: false, by: null };
  const onChain = () => answered(requireChain(provider, on.chainId).then(() => true), false);
  let moved = false;
  const unsubscribe = subscribeWallet(provider, { onChainChanged: () => (moved = true) });
  try {
    if (!(await onChain())) return none;
    const by = await answered(overBy(asking(provider), hash), null);
    if (by === null || !(await onChain())) return none;
    const reader = on.reader.blockNumber ? on.reader : walletReader(provider, on.chainId);
    const newest = await answered(reader.blockNumber!(), null);
    if (moved || newest === null || by > newest + FLOOR_LEAD_BLOCKS) return none;
    return { ended: true, by };
  } finally {
    unsubscribe();
  }
}

/**
 * Makes sure `spender` may pull `required` of `token` from `owner`: skips a sufficient allowance, else
 * asks the wallet for one approval of exactly `required` and waits for it. On Ethereum one that is set but short is
 * cleared first (`@shop/market/lib/allowance`), and what stops it after that throws `AllowanceClearedError`. While one it sent
 * before hasn't ended, it throws `TxPendingError` with that one's hash and asks for nothing. The allowance says that it ended
 * too (`tookEffect`). Decisions for one chain, token, owner and spender run one after another (`serialized`) until the last
 * approval one sends is recorded, and once an approval or a clearing of theirs is seen to confirm, none reads the allowance
 * as of an earlier block (`allowanceSince`).
 */
export async function ensureAllowance(
  provider: Eip1193Provider,
  opts: {
    chainId: number;
    token: string;
    owner: string;
    spender: string;
    required: bigint;
    reader?: ChainReader;
    onStage?(stage: ApprovalStage): void;
    wait?: Parameters<typeof waitForReceipt>[2];
    /** The confirmation the approval is for: read right before the wallet is asked. */
    review: ReviewToken;
    /**
     * What must still hold for the approval to be wanted, checked once this decision's turn comes, right before each
     * approval prompt, within the decision's read limit. What it throws ends the decision, with nothing more asked.
     */
    beforePrompt?: () => Promise<void>;
    /** Only checks: an allowance that is short throws `AllowanceShortError`, and the wallet is asked for nothing. */
    askNone?: boolean;
    /** How long to wait behind an earlier decision on the same key; tests shorten it. */
    queueTimeoutMs?: number;
    /** How long each read of the decision may take, receipts included; tests shorten it. */
    readTimeoutMs?: number;
    /** How long to wait between reads of an allowance no node has shown at its floor yet; tests shorten it. */
    floorReadGapMs?: number;
  },
): Promise<string | null> {
  const key = [opts.chainId, opts.token, opts.owner, opts.spender].join(":").toLowerCase();
  return serialized(key, (release) => decideAllowance(provider, opts, key, release), opts.queueTimeoutMs ?? QUEUE_WAIT_MS);
}

/**
 * `owner`'s allowance for `spender`, read as of the newest block a node answers and never before `floor`, the newest block
 * at which this page saw an approval for them confirm: a node behind it would answer the allowance that approval replaced.
 * A head behind the floor, or a read that fails or doesn't answer within `readMs`, is tried again with a new head, up to
 * `FLOOR_READS` tries `gapMs` apart. Their reads share one budget of two reads (`readBudget`): a head gets what is left of
 * it, and the allowance as of a head at the floor its whole `readMs`, so a slow node isn't cut short with a head in hand.
 * A node that stops answering holds the key for about three reads and the gaps. Once the budget is spent it throws
 * AuthorizationUnreadError, and nothing is asked. A reader that can't read as of a block leaves
 * those reads to the wallet's. With no floor it is read once, as of the newest block, as it always was.
 */
async function allowanceSince(
  provider: Eip1193Provider,
  reader: ChainReader,
  opts: { chainId: number; token: string; owner: string; spender: string },
  floor: bigint | undefined,
  readMs: number,
  gapMs: number,
): Promise<bigint> {
  const args = [opts.owner, opts.spender];
  if (floor === undefined) return bounded(readContract<bigint>(reader, opts.token, erc20Abi, "allowance", args), readMs);
  const pinned = reader.blockNumber && reader.callAt ? reader : walletReader(provider, opts.chainId);
  const budget = readBudget(2 * readMs, readMs);
  for (let attempt = 0; attempt < FLOOR_READS; attempt++) {
    if (attempt > 0) {
      if (budget.spent()) break;
      await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
    try {
      const head = await budget.capped(pinned.blockNumber!());
      if (head >= floor) return await budget.whole(readContractAt<bigint>(pinned, head, opts.token, erc20Abi, "allowance", args));
    } catch {
      // No answer, or a node that hasn't got that block: tried again with a new head.
    }
  }
  throw new AuthorizationUnreadError(true);
}

async function decideAllowance(provider: Eip1193Provider, opts: Parameters<typeof ensureAllowance>[1], key: string, release: () => void): Promise<string | null> {
  const reader = opts.reader ?? walletReader(provider, opts.chainId);
  // The send after it reads within the same limit, whichever of the two the caller gave.
  const readMs = opts.readTimeoutMs ?? opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  opts.onStage?.("checking");
  const earlier = unconfirmedApprovals.get(key);
  // No later decision on this key reads the allowance as of a block before one its approval or clearing mined in.
  const raiseFloor = (block: bigint | null) => {
    if (block !== null && block > (approvalFloors.get(key) ?? -1n)) approvalFloors.set(key, block);
  };
  let ended = !earlier;
  if (earlier) {
    // One whose wait ran out may have confirmed since: its block is a floor as much as one seen confirming here.
    const end = await endedAt(provider, earlier.hash, readMs, { chainId: opts.chainId, reader });
    ended = end.ended;
    raiseFloor(end.by);
  }
  const settled = async (hash: string, allows: bigint) => {
    const clears = allows === 0n;
    const record = { hash, clears, allows };
    unconfirmedApprovals.set(key, record);
    // A clearing has its approval still to come, which the key holds for. Once the approval is recorded, the next decision
    // finds it.
    if (!clears) release();
    // The next decision may have ended this record and set its own: only this one is taken away.
    const forget = () => {
      if (unconfirmedApprovals.get(key) === record) unconfirmedApprovals.delete(key);
    };
    let block: bigint | null;
    try {
      block = await waitForReceipt(provider, hash, { ...opts.wait, readTimeoutMs: opts.wait?.readTimeoutMs ?? readMs });
    } catch (e) {
      if (e instanceof TxPendingError) throw new TxPendingError(hash, clears, allows);
      forget();
      throw e;
    }
    forget();
    raiseFloor(block);
  };
  const allowance = await allowanceSince(provider, reader, opts, approvalFloors.get(key), readMs, opts.floorReadGapMs ?? FLOOR_READ_GAP_MS);
  if (earlier && !ended && !tookEffect(opts.chainId, earlier.clears, allowance)) {
    // What an unfinished clearing is about to take away covers nothing.
    if (!earlier.clears && allowance >= opts.required) return null;
    throw new TxPendingError(earlier.hash, earlier.clears, earlier.allows);
  }
  // Ended: it no longer holds a second approval back.
  if (earlier && unconfirmedApprovals.get(key) === earlier) unconfirmedApprovals.delete(key);
  if (allowance >= opts.required) return null;
  if (opts.askNone) throw new AllowanceShortError();
  const approve = async (amount: bigint) => {
    if (opts.beforePrompt) await bounded(opts.beforePrompt(), readMs);
    return sendTransaction(provider, { chainId: opts.chainId, from: opts.owner, to: opts.token, data: encodeCall(erc20Abi, "approve", [opts.spender, amount]), review: opts.review, readTimeoutMs: readMs });
  };
  const clears = clearsFirst(opts.chainId, allowance);
  if (clears) {
    opts.onStage?.("clearing");
    await settled(await approve(0n), 0n);
  }
  try {
    opts.onStage?.("awaiting-approval");
    const hash = await approve(opts.required);
    opts.onStage?.("approving");
    await settled(hash, opts.required);
    return hash;
  } catch (e) {
    // One still confirming says so with its own hash.
    throw clears && !(e instanceof TxPendingError) ? new AllowanceClearedError(e) : e;
  }
}

/** Makes sure `operator` may move every token of `registry` the owner holds (ERC-721 setApprovalForAll). */
export async function ensureOperatorApproval(
  provider: Eip1193Provider,
  opts: {
    chainId: number;
    registry: string;
    owner: string;
    operator: string;
    reader?: ChainReader;
    onStage?(stage: ApprovalStage): void;
    wait?: Parameters<typeof waitForReceipt>[2];
    /** The confirmation the approval is for: read right before the wallet is asked. */
    review: ReviewToken;
  },
): Promise<string | null> {
  const reader = opts.reader ?? walletReader(provider, opts.chainId);
  opts.onStage?.("checking");
  const approved = await readContract<boolean>(reader, opts.registry, erc721Abi, "isApprovedForAll", [opts.owner, opts.operator]);
  if (approved) return null;
  opts.onStage?.("awaiting-approval");
  const hash = await sendTransaction(provider, {
    chainId: opts.chainId,
    from: opts.owner,
    to: opts.registry,
    data: encodeCall(erc721Abi, "setApprovalForAll", [opts.operator, true]),
    review: opts.review,
  });
  opts.onStage?.("approving");
  await waitForReceipt(provider, hash, opts.wait);
  return hash;
}

function explorerHost(chainId: number): string {
  return (
    chainId === 1
      ? "https://etherscan.io"
      : chainId === 11155111
        ? "https://sepolia.etherscan.io"
        : chainId === 137
          ? "https://polygonscan.com"
          : chainId === 80002
            ? "https://amoy.polygonscan.com"
            : "https://etherscan.io"
  );
}

/** A block explorer link for a transaction. */
export function txHref(chainId: number, hash: string): string {
  return `${explorerHost(chainId)}/tx/${hash}`;
}

/** A block explorer link for a contract or account. */
export function addressHref(chainId: number, address: string): string {
  return `${explorerHost(chainId)}/address/${address}`;
}
