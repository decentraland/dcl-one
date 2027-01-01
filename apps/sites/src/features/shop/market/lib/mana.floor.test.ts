// @vitest-environment jsdom
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { AuthorizationUnreadError } from "@shop/market/lib/allowance";
import { ERC20_ABI, latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import { resetSentForTests } from "@shop/market/lib/sent";
import { fakeWallet } from "../testing";
import { ensureManaAllowance, resetUnconfirmedApprovalsForTests } from "./mana";
import type { WaitOptions } from "./tx";
import { setRpcTransport } from "./rpc";

const MANA = manaToken(CHAIN.ETHEREUM).address.toLowerCase();
const SPENDER = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const PRICE = 80n * 10n ** 18n;
const wait = { sleep: async () => {}, pollMs: 0, readTimeoutMs: 200 };
const hex = (n: bigint) => `0x${n.toString(16)}`;

let restore: (() => void) | null = null;

beforeEach(() => {
  resetUnconfirmedApprovalsForTests();
  resetSentForTests();
});

afterEach(() => {
  restore?.();
  restore = null;
});

/**
 * Ethereum's MANA as nodes answer it. The chain mines each approval in a block of its own, and MANA reverts one that changes a
 * non-zero allowance into another. The node asked answers `lag` blocks behind the chain: `latest` is its own newest block,
 * and a call as of a block it hasn't got fails, as a node behind does. `catchUpAfter`: it is level again once its newest block
 * was read that many times.
 */
function chain(opts: { lag?: number; catchUpAfter?: number } = {}) {
  const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
  const state = {
    head: 99n,
    lag: BigInt(opts.lag ?? 0),
    history: [{ block: 99n, allowance: 0n }],
    approved: [] as bigint[],
    reverted: [] as bigint[],
    minedAt: new Map<string, bigint>(),
    heads: 0,
    calls: [] as string[],
    failCallsAt: 0,
    /** No receipt is shown yet for what mined. */
    hold: false,
    /** The node takes each read of its newest block and never answers it. */
    stalled: false,
    /** How long each next read of the node's newest block takes to answer, in order (Infinity: never). */
    headDelays: [] as number[],
    /** How long each read of the allowance as of a block takes to answer (Infinity: never). */
    callDelayMs: 0,
    /** The node tells each sent transaction's nonce and how many of the owner's mined by a block. */
    nonces: false,
    sentHashes: [] as string[],
    /** Once the owner's count is read, the next reads reach a node this many blocks behind. */
    lagAfterCount: 0n,
  };
  const allowanceAt = (block: bigint) => [...state.history].reverse().find((h) => h.block <= block)!.allowance;
  const mine = (allowance: bigint) => {
    state.head += 1n;
    state.history.push({ block: state.head, allowance });
  };
  const provider = {
    ...wallet,
    async request(args: { method: string; params?: unknown[] }) {
      const hash = (await wallet.request(args)) as string;
      if (args.method === "eth_sendTransaction") {
        state.sentHashes.push(hash);
        const amount = (decodeFunctionData({ abi: ERC20_ABI, data: wallet.sent.at(-1)!.data }).args as unknown as [string, bigint])[1];
        if (amount > 0n && allowanceAt(state.head) > 0n) state.reverted.push(amount);
        else {
          state.approved.push(amount);
          mine(amount);
          state.minedAt.set(hash, state.head);
        }
      }
      return hash;
    },
  };
  restore = setRpcTransport(async (_chainId, method, params) => {
    const node = state.head - state.lag;
    switch (method) {
      case "eth_getTransactionReceipt": {
        if (state.hold) return null;
        const block = state.minedAt.get(params[0] as string);
        return block === undefined ? { status: "0x0" } : { status: "0x1", blockNumber: hex(block) };
      }
      case "eth_blockNumber": {
        state.heads += 1;
        if (state.stalled) return new Promise(() => {});
        const delay = state.headDelays.shift() ?? 0;
        if (delay === Infinity) return new Promise(() => {});
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (opts.catchUpAfter !== undefined && state.heads >= opts.catchUpAfter) state.lag = 0n;
        return hex(node);
      }
      case "eth_call": {
        const [call, tag] = params as [{ to: string }, string];
        if (call.to.toLowerCase() !== MANA) throw new Error(`no contract at ${call.to}`);
        state.calls.push(tag);
        if (tag !== "latest" && state.callDelayMs === Infinity) return new Promise(() => {});
        if (tag !== "latest" && state.callDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.callDelayMs));
        if (tag !== "latest" && state.failCallsAt > 0) {
          state.failCallsAt -= 1;
          throw new Error("header not found");
        }
        const block = tag === "latest" ? node : BigInt(tag);
        if (block > node) throw new Error("header not found");
        return encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: allowanceAt(block) }) as Hex;
      }
      case "eth_getTransactionByHash": {
        if (!state.nonces) throw new Error(`unexpected ${method}`);
        const index = state.sentHashes.indexOf(params[0] as string);
        return index < 0 ? null : { hash: params[0], from: wallet.address, nonce: hex(BigInt(index)) };
      }
      case "eth_getTransactionCount": {
        if (!state.nonces) throw new Error(`unexpected ${method}`);
        const block = BigInt(params[1] as string);
        const count = state.sentHashes.filter((hash) => {
          const mined = state.minedAt.get(hash);
          return mined !== undefined && mined <= block;
        }).length;
        if (state.lagAfterCount > 0n) state.lag = state.lagAfterCount;
        return hex(BigInt(count));
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  });
  const ask = (amount = PRICE, w: WaitOptions = wait, queueTimeoutMs?: number, onStep?: (step: "clear" | "approve") => void) => ensureManaAllowance({ review: freshReview(), provider, chainId: CHAIN.ETHEREUM, spender: SPENDER, amount, wait: w, owner: wallet.address, queueTimeoutMs, onStep });
  return { state, ask, mine, wallet };
}

describe("an allowance read once an approval this page sent confirmed", () => {
  it("asks for no second approval when the next purchase finds one whose wait ran out confirmed, with the node a block behind it", async () => {
    const { state, ask, wallet } = chain({ catchUpAfter: 2 });
    state.hold = true;
    await expect(ask(PRICE, { ...wait, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    // It mined at block 100, and its receipt shows now; the node that answers is at block 99 until its second head.
    state.hold = false;
    state.lag = 1n;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect([wallet.sent.length, state.reverted]).toEqual([1, []]);
    expect(state.calls.at(-1)).toBe(hex(100n));
  });

  it("asks for no second approval when the node that answers is a block behind the one it saw confirm", async () => {
    const { state, ask } = chain({ catchUpAfter: 2 });
    expect(await ask()).toMatch(/^0x/);
    expect(state.head).toBe(100n);
    state.lag = 1n;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect([state.approved, state.reverted]).toEqual([[PRICE], []]);
    // Behind it twice, then read as of the block the approval confirmed in, never as of the node's `latest`.
    expect(state.calls).toEqual([hex(100n)]);
  });

  it("sends nothing and says it couldn't read the allowance when no node reaches that block", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.lag = 1n;
    state.heads = 0;

    await expect(ask()).rejects.toThrow(new AuthorizationUnreadError(true));
    expect(state.heads).toBe(5);
    expect(wallet.sent).toHaveLength(1);
  });

  it("doesn't say that nothing was sent once an earlier one was cleared and the wallet declined the new one", async () => {
    const { state, ask, mine, wallet } = chain();
    mine(PRICE / 2n);
    const declines = Object.assign(new Error("User rejected the request."), { code: 4001 });
    await expect(ask(PRICE, wait, undefined, (step) => step === "approve" && wallet.failNext("eth_sendTransaction", declines))).rejects.toMatchObject({ name: "AllowanceClearedError" });
    state.lag = 5n;
    await expect(ask()).rejects.toThrow("We couldn't read your MANA authorization, so nothing else was sent. Try again in a moment.");
    expect(state.approved).toEqual([0n]);
  });

  it("gives up within two read limits in all, unsent, when the node stops answering", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.stalled = true;
    state.heads = 0;

    // On a fake clock each read waits exactly its limit (200 ms here), whatever else the machine is doing.
    vi.useFakeTimers();
    try {
      const unread = expect(ask()).rejects.toThrow(new AuthorizationUnreadError(true));
      await vi.advanceTimersByTimeAsync(1_000);
      await unread;
    } finally {
      vi.useRealTimers();
    }
    // Two reads spend the time of one whole try. Without that bound all five tries would wait.
    expect(state.heads).toBe(2);
    expect(wallet.sent).toHaveLength(1);
  });

  it("reads the allowance within its whole limit once a slow node gave a head at the block it saw confirm", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.heads = 0;
    // The first head never answers, the second takes most of the time left, and the allowance then half a limit.
    state.headDelays = [Infinity, 150];
    state.callDelayMs = 100;

    vi.useFakeTimers();
    try {
      const outcome = ask().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    expect(state.heads).toBe(2);
    expect(wallet.sent).toHaveLength(1);
  });

  it("gives up after two allowance reads in all, unsent, when the node answers its head but never the allowance", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.callDelayMs = Infinity;
    state.calls = [];
    const gaps: number[] = [];

    vi.useFakeTimers();
    try {
      const unread = expect(ask(PRICE, { ...wait, sleep: async (ms) => void gaps.push(ms) })).rejects.toThrow(new AuthorizationUnreadError(true));
      await vi.advanceTimersByTimeAsync(1_000);
      await unread;
    } finally {
      vi.useRealTimers();
    }
    // Each waits its whole limit, and the two spend the budget: no gap is waited after them.
    expect(state.calls).toEqual([hex(100n), hex(100n)]);
    expect(gaps).toHaveLength(1);
    expect(wallet.sent).toHaveLength(1);
  });

  it("reads the allowance no earlier than the block by which the approval's nonce was used, when no receipt shows", async () => {
    const { state, ask, wallet, mine } = chain({ catchUpAfter: 3 });
    state.nonces = true;
    state.hold = true;
    await expect(ask(PRICE, { ...wait, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    // It mined at block 100 and no receipt shows. One block later its nonce reads used, by block 100; the reads after that
    // reach a node two blocks behind until its third head.
    mine(PRICE);
    state.heads = 0;
    state.lagAfterCount = 2n;
    state.calls = [];

    // A wait that ends at once: a second approval would come back pending instead of hanging on a receipt.
    expect(await ask(PRICE, { ...wait, timeoutMs: 0 })).toBeNull();
    expect([wallet.sent.length, state.reverted]).toEqual([1, []]);
    expect(state.calls).toEqual([hex(101n)]);
  });

  it("asks again when the node it reached hasn't got the block it named yet", async () => {
    const { state, ask } = chain();
    await ask();
    state.failCallsAt = 1;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect(state.calls).toEqual([hex(100n), hex(100n)]);
    expect(state.approved).toEqual([PRICE]);
  });

  it("still approves again once what was approved has been spent since", async () => {
    const { state, ask, mine } = chain();
    await ask();
    // The purchase it was for took it all in the next block.
    mine(0n);

    expect(await ask()).toMatch(/^0x/);
    expect([state.approved, state.reverted]).toEqual([[PRICE, PRICE], []]);
  });

  it("reads as of the node's newest block, once, while no approval of this page has confirmed", async () => {
    const { state, ask } = chain({ lag: 1 });
    state.history.push({ block: 98n, allowance: PRICE });
    state.history.sort((a, b) => Number(a.block - b.block));

    expect(await ask()).toBeNull();
    expect([state.calls, state.heads]).toEqual([["latest"], 0]);
  });
});

describe("an allowance read once a relayed Polygon approval's meta-transaction nonce shows it ended", () => {
  const MANA_POLYGON = manaToken(CHAIN.POLYGON).address.toLowerCase();
  const NONCE_ABI = parseAbi(["function getNonce(address user) view returns (uint256 nonce)"]);
  const READS = [...ERC20_ABI, ...NONCE_ABI];

  /**
   * Polygon's MANA as nodes answer it, with the relay mining nothing until told. No receipt ever shows. `lagAfterNonce`: once
   * the owner's meta-transaction nonce is read as of a block, the next reads reach a node that many blocks behind, until its
   * newest block was read `catchUpAfter` times.
   */
  function polygon() {
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    const state = {
      head: 100n,
      lag: 0n,
      history: [{ block: 100n, allowance: 0n, nonce: 0n }],
      posts: 0,
      lagAfterNonce: 0n,
      heads: 0,
      catchUpAfter: Infinity,
      calls: [] as string[],
      /** A load-balanced node: the nonce read as of a block reaches one that hasn't got it. */
      nonceAtFails: false,
    };
    const at = (block: bigint) => [...state.history].reverse().find((h) => h.block <= block)!;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      if (!String(url).endsWith("/transactions")) throw new Error(`unexpected fetch ${url}`);
      state.posts += 1;
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }));
    }) as typeof fetch;
    const stopRpc = setRpcTransport(async (_chainId, method, params) => {
      switch (method) {
        case "eth_getTransactionReceipt":
          return null;
        case "eth_blockNumber":
          state.heads += 1;
          if (state.heads >= state.catchUpAfter) state.lag = 0n;
          return hex(state.head - state.lag);
        case "eth_call": {
          const [call, tag] = params as [{ to: string; data: Hex }, string];
          if (call.to.toLowerCase() !== MANA_POLYGON) throw new Error(`no contract at ${call.to}`);
          const node = state.head - state.lag;
          const block = tag === "latest" ? node : BigInt(tag);
          if (block > node) throw new Error("header not found");
          const { functionName } = decodeFunctionData({ abi: READS, data: call.data });
          state.calls.push(`${functionName}@${tag}`);
          if (functionName === "getNonce" && tag !== "latest" && state.nonceAtFails) throw new Error("header not found");
          if (functionName === "getNonce") {
            if (state.lagAfterNonce > 0n) state.lag = state.lagAfterNonce;
            return encodeFunctionResult({ abi: NONCE_ABI, functionName: "getNonce", result: at(block).nonce }) as Hex;
          }
          return encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: at(block).allowance }) as Hex;
        }
        default:
          throw new Error(`unexpected ${method}`);
      }
    });
    restore = () => {
      stopRpc();
      globalThis.fetch = originalFetch;
    };
    const ask = () =>
      ensureManaAllowance({ review: freshReview(), provider: wallet, chainId: CHAIN.POLYGON, spender: latestOffChainMarketplace(CHAIN.POLYGON).address, amount: PRICE, wait: { ...wait, timeoutMs: 0 }, owner: wallet.address });
    return { state, ask };
  }

  it("asks for no second approval when the node that answers next is a block behind the one that showed the nonce used", async () => {
    const { state, ask } = polygon();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    expect(state.posts).toBe(1);
    // The relay mined it at block 101; no receipt shows, and the node read after its nonce is a block behind until its
    // third head.
    state.head = 101n;
    state.history.push({ block: 101n, allowance: PRICE, nonce: 1n });
    state.lagAfterNonce = 1n;
    state.heads = 0;
    state.catchUpAfter = 3;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect(state.posts).toBe(1);
    expect(state.calls).toEqual([`getNonce@${hex(101n)}`, "getNonce@latest", `allowance@${hex(101n)}`]);
  });

  it("keeps the approval pending, with nothing posted again, when its nonce read as of the newest block fails", async () => {
    const { state, ask } = polygon();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    state.nonceAtFails = true;
    state.calls = [];

    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError", txHash: `0x${"e".repeat(64)}` });
    expect(state.posts).toBe(1);
    expect(state.calls).toEqual([`getNonce@${hex(100n)}`, "allowance@latest"]);
  });

  it("takes nothing as ended while its nonce as of the newest block is still the one it was signed with", async () => {
    const { state, ask } = polygon();
    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    // Not mined: the owner's nonce is still the one it was signed with.
    state.calls = [];

    await expect(ask()).rejects.toMatchObject({ name: "TxPendingError" });
    expect(state.posts).toBe(1);
    expect(state.calls).toEqual([`getNonce@${hex(100n)}`, "allowance@latest"]);
  });
});

describe("the next purchase's approval decision while an earlier approval confirms", () => {
  /** Polls that take real time, until the test shows the receipt. */
  const patient: WaitOptions = { pollMs: 5, timeoutMs: 10_000, readTimeoutMs: 200, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

  it("runs at once, without waiting for that approval's receipt", async () => {
    const { state, ask, wallet } = chain();
    state.hold = true;
    const first = ask(PRICE, patient);
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(1));
    // The allowance already shows it, so the next purchase needs no approval of its own.
    await expect(ask(PRICE, wait, 500)).resolves.toBeNull();
    state.hold = false;
    await expect(first).resolves.toMatch(/^0x/);
    expect(state.approved).toEqual([PRICE]);
  });

  it("keeps it waiting while a cleared allowance's new approval is still to be signed", async () => {
    const { state, ask, wallet } = chain();
    state.history[0]!.allowance = PRICE / 2n;
    const request = wallet.request.bind(wallet);
    let sends = 0;
    let sign = () => {};
    // The second prompt, the approval after the clearing, stays open until the test signs it.
    wallet.request = (args) => (args.method === "eth_sendTransaction" && ++sends === 2 ? new Promise((resolve) => (sign = () => resolve(request(args)))) : request(args));
    const first = ask(PRICE, patient);
    await vi.waitFor(() => expect(sends).toBe(2));
    await expect(ask(PRICE, wait, 100)).rejects.toMatchObject({ name: "ApprovalBusyError" });
    expect(state.approved).toEqual([0n]);
    sign();
    await expect(first).resolves.toMatch(/^0x/);
    expect(state.approved).toEqual([0n, PRICE]);
  });
});
