// Test doubles for the seller and marketplace flows: an EIP-1193 wallet backed by a real private key (so
// typed-data signatures recover to its address, as a wallet's would), recording every transaction it is
// asked to send, and an in-memory JSON-RPC answering the reads and receipts those flows make.

import { resetHeadsForTests } from "@web-core/shop-rpc";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, toFunctionSelector, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { noteSent } from "@shop/market/lib/sent";
import { createShopClient, type ShopClient } from "@shop/api/shop";
import type { ChainId } from "@shop/model/chain";
import { MULTICALL3, MULTICALL_ABI } from "@shop/model/multicall";
import type { Bid } from "@shop/market/lib/api";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, LEGACY_BID, LEGACY_BID_ABI, LEGACY_MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import { RpcError, setRpcTransport } from "./lib/rpc";
import { createManaListing, TRADE_ASSET, usdCentsToUsdWei, type TradeCreation, type TradeDeps } from "./lib/trades";
import type { ReceiptLog } from "./lib/tx";

/** What a collection answers of an item whose stub says nothing of it: 100 copies, none issued. */
const PLENTY = ["common", 100n, 0n, 0n, `0x${"0".repeat(40)}`, "", ""];
const GET_NONCE = toFunctionSelector("getNonce(address)");

export const TEST_KEY: Hex = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";

export type SentTx = { from: string; to: string; data: Hex; value?: string };

export type FakeWallet = Eip1193Provider & {
  address: string;
  chainId: number;
  sent: SentTx[];
  signed: unknown[];
  /** Make the next wallet request of `method` fail with this error. */
  failNext(method: string, error: unknown): void;
};

export function fakeWallet(opts: { key?: Hex; chainId?: number } = {}): FakeWallet {
  const account = privateKeyToAccount(opts.key ?? TEST_KEY);
  const failures = new Map<string, unknown>();
  let nonce = 0;
  const wallet: FakeWallet = {
    address: account.address.toLowerCase(),
    chainId: opts.chainId ?? 137,
    sent: [],
    signed: [],
    failNext(method, error) {
      failures.set(method, error);
    },
    async request({ method, params }) {
      const failure = failures.get(method);
      if (failure) {
        failures.delete(method);
        throw failure;
      }
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [wallet.address];
        case "eth_chainId":
          return `0x${wallet.chainId.toString(16)}`;
        case "eth_signTypedData_v4": {
          const [, json] = params as [string, string];
          const data = JSON.parse(json) as { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
          const { EIP712Domain: _domain, ...types } = data.types;
          wallet.signed.push(data);
          return account.signTypedData({ domain: data.domain, types, primaryType: data.primaryType, message: data.message } as never);
        }
        case "eth_sendTransaction": {
          const [tx] = params as [SentTx];
          wallet.sent.push(tx);
          nonce += 1;
          return `0x${nonce.toString(16).padStart(64, "0")}`;
        }
        case "wallet_switchEthereumChain": {
          const [{ chainId }] = params as [{ chainId: string }];
          wallet.chainId = Number.parseInt(chainId, 16);
          return null;
        }
        default:
          throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
      }
    },
  };
  return wallet;
}

/** A token's listing priced in dollars, signed as a MANA one is: the Shop signs none, and still shows, sells and removes them. */
export async function createDollarListing({ usdCents, ...terms }: Omit<Parameters<typeof createManaListing>[0], "priceWei"> & { usdCents: number }, deps?: TradeDeps): Promise<TradeCreation> {
  const amount = usdCentsToUsdWei(usdCents);
  const provider: Eip1193Provider = {
    request: ({ method, params }) => {
      if (method !== "eth_signTypedData_v4") return terms.provider.request({ method, params });
      const [signer, json] = params as [string, string];
      const typed = JSON.parse(json) as { message: { received: { assetType: string; value: string }[] } };
      Object.assign(typed.message.received[0]!, { assetType: String(TRADE_ASSET.USD_PEGGED_MANA), value: amount });
      return terms.provider.request({ method, params: [signer, JSON.stringify(typed)] });
    },
  };
  const made = await createManaListing({ ...terms, provider, priceWei: 1n }, deps);
  return { ...made, received: [{ ...made.received[0]!, assetType: TRADE_ASSET.USD_PEGGED_MANA, amount } as TradeCreation["received"][number]] };
}

/** A stub's answer that never comes: the read stalls (an RPC that does not respond). */
export const STALL = Symbol("stall");

/** `block`: the one the call is asked as of, or null for the newest. */
export type ContractStub = { abi: Abi; answer: (functionName: string, args: readonly unknown[], block: number | null) => unknown };

/** A collection whose every token `seller` holds, and lets each of `operators` take. */
export const heldBy = (seller: string, ...operators: string[]): ContractStub => ({
  abi: [...ERC721_ABI, ...COLLECTION_V2_ABI],
  answer: (fn, args) => {
    const [owner, operator] = args.map((a) => String(a).toLowerCase());
    if (fn === "ownerOf") return seller;
    if (fn === "getApproved") return `0x${"0".repeat(40)}`;
    if (fn === "isApprovedForAll") return owner === seller.toLowerCase() && operators.some((o) => o.toLowerCase() === operator);
    return 0n;
  },
});

/** The marketplace of older orders, with `seller`'s order for each token at `price`, which ends in the year 2096. */
export const orderedBy = (seller: string, price: bigint, id: Hex = `0x${"01".repeat(32)}`): ContractStub => ({
  abi: LEGACY_MARKETPLACE_ABI,
  answer: (_, args) => [id, seller, args[0], price, 4_000_000_000n],
});

/** MANA of which everyone holds `holds` and lets any contract take `allows`: plenty of both by default. */
export function manaStub(holds: () => bigint = () => 10n ** 24n, allows: () => bigint = holds): ContractStub {
  return { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "balanceOf" ? holds() : fn === "allowance" ? allows() : 0n) };
}

/**
 * The Bid contract holding a legacy `bid` as its row says, or as `held` changes it: at index 3 of the token's `count` bids (4 by
 * default). A count of 3 or less holds it no more. Its bidder can pay it.
 */
export function legacyBidStub(bid: Bid, held: { id?: string; bidder?: string; price?: bigint; expiresAt?: bigint; count?: bigint } = {}): Record<string, ContractStub> {
  return {
    [manaToken(bid.chainId).address]: manaStub(),
    [LEGACY_BID[bid.chainId]!.address]: {
      abi: LEGACY_BID_ABI,
      answer: (fn, args) => {
        const asked = args.map((a) => String(a).toLowerCase()).join();
        if (fn === "bidIndexByBidId" && asked === bid.blockchainId) return 3n;
        if (fn === "bidCounterByToken" && asked === `${bid.contractAddress.toLowerCase()},${bid.tokenId}`) return held.count ?? 4n;
        // Only the bid's own token, at the index its id has.
        if (fn !== "getBidByToken" || asked !== `${bid.contractAddress.toLowerCase()},${bid.tokenId},3`) throw new Error(`the Bid contract holds nothing for ${fn}(${asked})`);
        return [held.id ?? bid.blockchainId, held.bidder ?? bid.bidder, held.price ?? BigInt(bid.price), held.expiresAt ?? BigInt(Math.floor(bid.expiresAt / 1000))];
      },
    },
  };
}

/** What `book` logs when it takes `seller`'s order `id` of the token down. */
export const orderCancelledLog = (book: string, id: string, seller: string, token: { contractAddress: string; tokenId: string }): ReceiptLog => ({
  address: book,
  topics: encodeEventTopics({ abi: LEGACY_MARKETPLACE_ABI, eventName: "OrderCancelled", args: { assetId: BigInt(token.tokenId), seller: seller as Hex } }) as Hex[],
  data: encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [id as Hex, token.contractAddress as Hex]),
});

/**
 * Installs an in-memory JSON-RPC: `eth_call` is decoded against the stubbed contract's ABI and answered
 * by `answer`; receipts are successful unless listed in `reverted` or `pending`. Returns the restore.
 */
export function fakeChain(opts: {
  contracts?: Record<string, ContractStub>;
  reverted?: Set<string>;
  pending?: Set<string>;
  /** Receipts whose read never answers (a stalled RPC). */
  stalled?: Set<string>;
  /** The nonce of each transaction the page sent, by hash, and how many its sender has mined as of a block (the newest is 100). */
  nonces?: Map<string, number>;
  sender?: string;
  mined?: (block: number) => number;
  /** The code at each address, lowercase; without it nobody answers what is at one. `elsewhere`: on the other chain. */
  code?: Record<string, Hex>;
  elsewhere?: Record<string, Hex>;
  /** How many transactions an account has mined (`latest`) and sent (`pending`), read as they are when asked. */
  counts?: { latest: number; pending: number };
  calls?: { chainId: ChainId; method: string; params: unknown[] }[];
  /** The token's chain, when `code` is only that chain's. */
  chainId?: ChainId;
  /** The newest block of the node that answers each time (100 by default; anything but a number is answered as it is), and the block its receipts say they mined in (0 by default; null: they name none). */
  head?: () => unknown;
  minedIn?: number | null;
  /** What each transaction logged, by its hash; without it, nothing. */
  logs?: (hash: string) => ReceiptLog[];
  /** The newest block's time, in seconds; without it nobody answers what time it is. */
  time?: number;
  /** What a call sent by its own account takes (100,000 gas), at 100 gwei, and the balance that pays for it (1 whole token). `fails`: it would revert. Without it nobody answers them. */
  fee?: { gas?: bigint; fails?: boolean; balance?: bigint };
}): () => void {
  resetHeadsForTests();
  const contracts = Object.fromEntries(Object.entries(opts.contracts ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const sender = opts.sender ?? "0x00000000000000000000000000000000000000aa";
  for (const hash of opts.nonces?.keys() ?? []) noteSent(hash, sender);
  return setRpcTransport(async (chainId, method, params) => {
    opts.calls?.push({ chainId, method, params });
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: string; data: Hex }];
      if (to === MULTICALL3) {
        // One request answers them all: a read nobody answers is one that failed in it.
        const result = decodeFunctionData({ abi: MULTICALL_ABI, data }).args![1]!.map(({ target, callData }) => {
          try {
            const stub = target === MULTICALL3 ? { abi: MULTICALL_ABI, answer: () => (opts.time === undefined ? STALL : BigInt(opts.time)) } : contracts[target.toLowerCase()]!;
            const { functionName, args } = decodeFunctionData({ abi: stub.abi as Abi, data: callData });
            return { success: true, returnData: encodeFunctionResult({ abi: stub.abi, functionName, result: stub.answer(functionName, args ?? [], null) } as never) };
          } catch {
            return { success: false, returnData: "0x" as Hex };
          }
        });
        return encodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", result });
      }
      const stub = contracts[to.toLowerCase()];
      if (!stub) throw new Error(`no stub for ${to}`);
      // The nonce a relayed call signs: 0 at a contract whose stub doesn't say it.
      if (data.startsWith(GET_NONCE) && !stub.abi.some((item) => item.type === "function" && item.name === "getNonce")) return `0x${"0".repeat(64)}`;
      const decoded = decodeFunctionData({ abi: stub.abi, data });
      const asOf = (params as [unknown, string?])[1];
      const answered = stub.answer(decoded.functionName, decoded.args ?? [], asOf?.startsWith("0x") ? Number(asOf) : null);
      const result = decoded.functionName === "items" && typeof answered !== "object" && answered !== STALL ? PLENTY : answered;
      if (result === STALL) return new Promise(() => {});
      return encodeFunctionResult({ abi: stub.abi, functionName: decoded.functionName, result } as never);
    }
    if (opts.fee) {
      if (method === "eth_feeHistory") return { baseFeePerGas: ["0x0", `0x${(70n * 10n ** 9n).toString(16)}`] };
      if (method === "eth_maxPriorityFeePerGas") return `0x${(30n * 10n ** 9n).toString(16)}`;
      if (method === "eth_getBalance") return `0x${(opts.fee.balance ?? 10n ** 18n).toString(16)}`;
      if (method === "eth_getCode" && !opts.code) return "0x";
      if (method === "eth_estimateGas") {
        if (opts.fee.fails) throw new RpcError("execution reverted", 3);
        return `0x${(opts.fee.gas ?? 100_000n).toString(16)}`;
      }
    }
    if (method === "eth_getCode" && (opts.code || opts.elsewhere)) {
      const asked = (params[0] as string).toLowerCase();
      const here = opts.chainId === undefined || chainId === opts.chainId;
      // A chain with no map of its own doesn't answer what is at an address.
      const map = here ? opts.code : opts.elsewhere;
      if (!map) throw new Error(`unsupported ${method}`);
      return map[asked] ?? "0x";
    }
    if (method === "eth_getTransactionReceipt") {
      const [hash] = params as [string];
      if (opts.stalled?.has(hash)) return new Promise(() => {});
      if (opts.pending?.has(hash)) return null;
      return { status: opts.reverted?.has(hash) ? "0x0" : "0x1", transactionHash: hash, blockHash: `0x${"b".repeat(64)}`, transactionIndex: "0x0", logs: opts.logs?.(hash) ?? [], ...(opts.minedIn === null ? {} : { blockNumber: `0x${(opts.minedIn ?? 0).toString(16)}` }) };
    }
    if (method === "eth_getTransactionByHash" && opts.nonces) {
      const [hash] = params as [string];
      const nonce = opts.nonces.get(hash);
      return nonce === undefined ? null : { hash, from: sender, nonce: `0x${nonce.toString(16)}` };
    }
    if (method === "eth_blockNumber") {
      const head = opts.head ? opts.head() : 100;
      return typeof head === "number" ? `0x${head.toString(16)}` : head;
    }
    if (method === "eth_getBlockByNumber" && opts.time !== undefined) return { timestamp: `0x${opts.time.toString(16)}` };
    const tag = (params as [string, string])[1];
    if (method === "eth_getTransactionCount" && opts.counts && (tag === "latest" || tag === "pending")) return `0x${opts.counts[tag].toString(16)}`;
    if (method === "eth_getTransactionCount" && opts.mined) return `0x${opts.mined(Number((params as [string, string])[1])).toString(16)}`;
    throw new Error(`unsupported ${method}`);
  });
}

export const noWait = { sleep: async () => {}, pollMs: 0, timeoutMs: 0 };

export type FakeReply = { status?: number; body: unknown };

/** A reply that never comes: the page's loading state stays on screen. */
export const PENDING = (): Promise<FakeReply> => new Promise<FakeReply>(() => {});

export type FakeRoute = {
  method: string;
  /** Matched against the path under /shop-api (canonical mode). */
  path: RegExp;
  reply: (req: { url: URL; body: unknown; headers: Record<string, string> }) => FakeReply | Promise<FakeReply>;
};

/** An account's open listings, as the node lists them: none unless a test says. */
export const openListings = (rows: () => unknown[] | Promise<unknown[]> = () => []): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/orders$/,
  reply: async () => {
    const data = await rows();
    return { body: { data, total: data.length } };
  },
});

/** What the node says of `seller`'s open listing of a token: signed, or on the older marketplace's contract with no `tradeId`. */
export const listingRow = (token: { contractAddress: string; tokenId: string; chainId: number }, seller: string, over: { tradeId?: string | null; marketplaceAddress: string }) => ({
  id: "own-1",
  tradeId: "own-1",
  ...token,
  owner: seller,
  status: "open",
  price: "9000000000000000000",
  expiresAt: Date.now() + 86_400_000,
  ...over,
});

export type FakeShop = { client: ShopClient; requests: { method: string; url: URL; body: unknown; signed: boolean }[] };

/** A ShopClient over an in-memory transport: unmatched routes answer 501 (never an invented body). */
export function fakeShop(routes: FakeRoute[], opts: { signer?: string | null } = {}): FakeShop {
  const requests: FakeShop["requests"] = [];
  const signerAddress = opts.signer === undefined ? "0x0000000000000000000000000000000000000b0b" : opts.signer;
  const client = createShopClient({
    base: "https://node.test",
    mode: "canonical",
    signer: signerAddress ? { address: signerAddress, sign: async () => ({ "x-test-signed": "1" }) } : null,
    transport: async (req) => {
      const url = new URL(req.url);
      const body = req.body ? (JSON.parse(req.body) as unknown) : undefined;
      requests.push({ method: req.method, url, body, signed: req.signed });
      const path = url.pathname.replace(/^\/shop-api/, "");
      const route = routes.find((r) => r.method === req.method && r.path.test(path));
      if (!route) return { status: 501, body: JSON.stringify({ error: `no fake for ${req.method} ${path}` }) };
      const reply = await route.reply({ url, body, headers: req.headers });
      return { status: reply.status ?? 200, body: JSON.stringify(reply.body) };
    },
  });
  return { client, requests };
}
