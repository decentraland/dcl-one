// A scripted Ethereum for the purchase tests: answers the JSON-RPC methods the sender, the resolver and the store use,
// from state a test sets, and records what was asked. Installed through `../lib/rpc`'s transport, so nothing reaches a
// network. The account signs with a key made per test run.
import { encodeFunctionResult, keccak256, parseAbi, toFunctionSelector, type Abi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import type { GasRules } from "@shop/market/lib/gasLimits";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { resetHeadsForTests } from "@web-core/shop-rpc";
import type { Pretend } from "./chain";
import { RpcError, setRpcTransport } from "../lib/rpc";
import type { ReceiptLog } from "../lib/tx";
import { TurnTakenError, type Turn } from "./lock";
import type { RecordStore, SendRecord } from "./records";
import type { SignableTransaction, TransactionSigner } from "./thirdweb";

/** `block`: the one an eth_call reads at, when it names one. */
export type ChainCall = { to: string; data: Hex; block?: bigint };

export type FakeChain = {
  block: bigint;
  /** When its blocks are made, in seconds. */
  time: bigint;
  pendingNonce: number;
  minedNonce: bigint;
  baseFee: bigint;
  tip: bigint;
  ethBalance: bigint;
  /** The account's ETH at a block, instead of `ethBalance` at any. It may throw (a failed read). */
  ethBalanceAt?: (block: bigint) => bigint;
  /** eth_call answers by `${to}:${selector}`; a function gets the call. Missing ones fail. */
  calls: Map<string, Hex | ((call: ChainCall) => Hex)>;
  /** eth_getCode: no code anywhere unless it says so. `chainId`: Polygon is asked too. */
  code?: (address: string, chainId: number) => string;
  /** eth_estimateGas: a number, or a function that may throw (a revert). `pretends`: asked with storage given (`Pretend`). */
  estimate: (call: ChainCall & { pretends: boolean }) => bigint;
  /** The rules its blocks say they were made by, and Osaka's unless set. */
  rules?: GasRules;
  /** What it answers for a block instead: one it can't read, or that doesn't say its rules. */
  blockAnswer?: () => unknown;
  /** Whether it reads the storage a call gives instead of its own. A node that doesn't answers as if none was given. */
  pretends: boolean;
  /** `price`: null when the node leaves it out of the receipt. */
  receipts: Map<string, { status: 0 | 1; gasUsed: bigint; price: bigint | null; block: bigint; logs?: ReceiptLog[] }>;
  /** What eth_sendRawTransaction does with a raw transaction: answer its hash, or throw. */
  broadcast: (raw: Hex) => Hex;
  /** Every method asked, in order. */
  asked: string[];
  sent: Hex[];
  headAnswers?: bigint[];
  /** The transactions eth_getTransactionByHash knows, besides those it was sent and took. */
  known: Set<string>;
  /** Milliseconds each answer takes, as a slow node's do; none when unset. */
  delay?: number;
  /** The account's mined count at a block, instead of `minedNonce` at any. */
  minedNonceAt?: (block: bigint) => bigint;
};

export function fakeChain(): FakeChain {
  return {
    block: 100n,
    time: 1_800_000_000n,
    pendingNonce: 4,
    minedNonce: 4n,
    baseFee: 10_000_000_000n,
    tip: 1_000_000_000n,
    ethBalance: 10n ** 18n,
    calls: new Map(),
    estimate: () => 50_000n,
    pretends: true,
    receipts: new Map(),
    broadcast: (raw) => keccak256(raw),
    asked: [],
    sent: [],
    known: new Set(),
  };
}

const hex = (value: bigint | number) => `0x${value.toString(16)}`;

/** Installs `chain` as the RPC; the returned function restores the previous transport. */
export function installChain(chain: FakeChain): () => void {
  resetHeadsForTests({ receipts: true });
  return setRpcTransport(async (chainId, method, params) => {
    chain.asked.push(method);
    if (chain.delay) await new Promise((r) => setTimeout(r, chain.delay));
    switch (method) {
      case "eth_blockNumber":
        return hex(chain.headAnswers?.length ? chain.headAnswers.shift()! : chain.block);
      case "eth_getBlockByNumber":
        if (chain.blockAnswer) return chain.blockAnswer();
        // Null past the newest one, as a node that is behind answers.
        return BigInt(params[0] as string) > chain.block ? null : { number: params[0], timestamp: hex(chain.time), ...(chain.rules === "amsterdam" ? { blockAccessListHash: `0x${"ab".repeat(32)}` } : {}) };
      case "eth_call": {
        const tag = params[1];
        const call = { ...(params[0] as ChainCall), ...(typeof tag === "string" && tag.startsWith("0x") ? { block: BigInt(tag) } : {}) };
        // An allowance read with storage given is what was given.
        if (params[2] && chain.pretends) return Object.values(Object.values(params[2] as Pretend)[0]!.stateDiff)[0];
        const answer = chain.calls.get(`${call.to.toLowerCase()}:${call.data.slice(0, 10)}`);
        if (answer === undefined) throw new RpcError(`no call scripted for ${call.to} ${call.data.slice(0, 10)}`, -32000);
        return typeof answer === "function" ? answer(call) : answer;
      }
      case "eth_estimateGas":
        return hex(chain.estimate({ ...(params[0] as ChainCall), pretends: params[2] !== undefined }));
      case "eth_getCode":
        return chain.code?.(params[0] as string, chainId) ?? "0x";
      case "eth_getBalance":
        return hex(chain.ethBalanceAt?.(BigInt(params[1] as string)) ?? chain.ethBalance);
      case "eth_feeHistory":
        return { baseFeePerGas: [hex(chain.baseFee), hex(chain.baseFee)] };
      case "eth_maxPriorityFeePerGas":
        return hex(chain.tip);
      case "eth_getTransactionCount":
        return params[1] === "pending" ? hex(chain.pendingNonce) : hex(chain.minedNonceAt?.(BigInt(params[1] as string)) ?? chain.minedNonce);
      case "eth_getTransactionByHash":
        return chain.known.has((params[0] as string).toLowerCase()) ? { hash: params[0] } : null;
      case "eth_getTransactionReceipt": {
        const receipt = chain.receipts.get((params[0] as string).toLowerCase());
        return receipt
          ? { transactionHash: params[0], logs: receipt.logs ?? [], status: hex(receipt.status), blockNumber: hex(receipt.block), gasUsed: hex(receipt.gasUsed), ...(receipt.price !== null ? { effectiveGasPrice: hex(receipt.price) } : {}) }
          : null;
      }
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex;
        chain.sent.push(raw);
        const hash = await chain.broadcast(raw);
        chain.known.add(hash);
        return hash;
      }
      default:
        throw new RpcError(`unscripted ${method}`, -32601);
    }
  });
}

/** Scripts `functionName` of `abi` at `to` to answer `result`. */
export function scriptCall<const abi extends Abi>(chain: FakeChain, to: string, abi: abi, functionName: string, result: unknown): void {
  const item = (abi as readonly { type: string; name?: string }[]).find((i) => i.type === "function" && i.name === functionName)!;
  const selector = toFunctionSelector(item as never);
  chain.calls.set(`${to.toLowerCase()}:${selector}`, encodeFunctionResult({ abi, functionName, result } as never));
}

const TOKEN_READS = parseAbi(["function ownerOf(uint256) view returns (address)", "function isApprovedForAll(address, address) view returns (bool)", "function getApproved(uint256) view returns (address)"]);

/** Scripts every token of `collection` as `seller`'s, who lets any marketplace take it, or none with `sells` off. */
export function scriptSeller(chain: FakeChain, collection: string, seller: string, { sells = true }: { sells?: boolean } = {}): void {
  scriptCall(chain, collection, TOKEN_READS, "ownerOf", seller);
  scriptCall(chain, collection, TOKEN_READS, "isApprovedForAll", sells);
  scriptCall(chain, collection, TOKEN_READS, "getApproved", `0x${"0".repeat(40)}`);
}

export const ERC20_READS = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);

/**
 * A signer for a key made now, as the in-app wallet would sign: it asks the attempt's guard first, and signs nothing when it
 * throws. `tamper` changes what it signs.
 */
export function testSigner(tamper?: (tx: SignableTransaction) => SignableTransaction): TransactionSigner & { signed: SignableTransaction[]; signTypedData: ReturnType<typeof privateKeyToAccount>["signTypedData"] } {
  const key = privateKeyToAccount(generatePrivateKey());
  const signed: SignableTransaction[] = [];
  return {
    address: key.address.toLowerCase(),
    signed,
    signTypedData: key.signTypedData,
    async signTransaction(tx, guard) {
      guard();
      signed.push(tx);
      const t = tamper ? tamper(tx) : tx;
      return key.signTransaction({ type: "eip1559", chainId: t.chainId, nonce: t.nonce, to: t.to, data: t.data, value: t.value, gas: t.gas, maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas });
    },
  };
}

/** Records in memory, and every write kept. */
export function memoryRecords(initial: Record<string, SendRecord[]> = {}): RecordStore & { writes: SendRecord[][]; data: Map<string, SendRecord[]> } {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k.toLowerCase(), v]));
  const writes: SendRecord[][] = [];
  return {
    data,
    writes,
    read: (account) => [...(data.get(account.toLowerCase()) ?? [])],
    show: (account) => [...(data.get(account.toLowerCase()) ?? [])],
    write(account, records) {
      writes.push([...records]);
      data.set(account.toLowerCase(), [...records]);
    },
  };
}

/** A lock that runs one holder at a time, like Web Locks within one origin. */
export function queueLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(_account: string, run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
}

/** A turn within this page: one holder at a time, and the next is refused. */
export function pageTurn(): Turn {
  const held = new Set<string>();
  return async (account, chainId, run) => {
    const name = `${chainId}:${account.toLowerCase()}`;
    if (held.has(name)) throw new TurnTakenError();
    held.add(name);
    try {
      return await run();
    } finally {
      held.delete(name);
    }
  };
}

export const TEST_CHAIN: EthereumChainId = 1;

/** What a test's Magic answers a signature with: its raw bytes, the object Magic's SDK answers with, or something else. */
export type MagicAnswer = (raw: Hex, request: Record<string, string>) => unknown;

/**
 * A Magic client for a key made now, as Magic's SDK answers: logged in as that key's address on `chainId`, signing what it
 * is asked (`tamper` changes what it signs, `answer` how it answers), and recording every method asked. `gate` holds a
 * signature until the test lets it go; `holdChainId` holds the answer to the nth `eth_chainId` read (the first proves a
 * new client, the next ones each signature) until its promise settles.
 */
export function fakeMagic(chainId: EthereumChainId = TEST_CHAIN) {
  const key = privateKeyToAccount(generatePrivateKey());
  const state = {
    address: key.address.toLowerCase(),
    loggedIn: true,
    accounts: [key.address] as string[],
    chainId: `0x${chainId.toString(16)}` as unknown,
    asked: [] as string[],
    requests: [] as Record<string, string>[],
    answer: ((raw) => ({ raw, tx: {} })) as MagicAnswer,
    tamper: (tx: Record<string, string>) => tx,
    gate: null as Promise<void> | null,
    chainIdReads: 0,
    holdChainId: null as { at: number; until: Promise<void> } | null,
  };
  const client = {
    user: { isLoggedIn: async () => state.loggedIn, logout: async () => undefined, getIdToken: async () => "" },
    oauth2: { loginWithRedirect: async () => undefined, getRedirectResult: async () => ({}) },
    rpcProvider: {
      async request({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> {
        state.asked.push(method);
        if (method === "eth_accounts") return state.accounts;
        if (method === "eth_chainId") {
          const read = ++state.chainIdReads;
          if (state.holdChainId?.at === read) await state.holdChainId.until;
          return state.chainId;
        }
        if (method === "eth_signTransaction") {
          const request = params[0] as Record<string, string>;
          state.requests.push(request);
          if (state.gate) await state.gate;
          const t = state.tamper(request);
          const raw = await key.signTransaction({ type: "eip1559", chainId: Number(t.chainId), nonce: Number(t.nonce), to: t.to as Hex, data: t.data as Hex, value: BigInt(t.value!), gas: BigInt(t.gas!), maxFeePerGas: BigInt(t.maxFeePerGas!), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas!) });
          return state.answer(raw, request);
        }
        if (method === "eth_signTypedData_v4") {
          if (state.gate) await state.gate;
          const typed = JSON.parse(params[1] as string) as { types: Record<string, unknown> } & Record<string, unknown>;
          const { EIP712Domain: _domain, ...types } = typed.types;
          return key.signTypedData({ ...typed, types } as never);
        }
        throw new Error(`fake Magic: ${method} isn't answered`);
      },
    },
  };
  return { state, client };
}
