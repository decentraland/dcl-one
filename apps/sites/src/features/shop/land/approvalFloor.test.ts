// @vitest-environment jsdom
import "../test-setup";
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem";
import { reviewAttempt } from "@shop/model/review";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuthorizationUnreadError } from "@shop/market/lib/allowance";
import { resetSentForTests } from "@shop/market/lib/sent";
import { ensureAllowance, erc20Abi, resetUnconfirmedAllowancesForTests, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { fakeWallet } from "../market/testing";

const MANA = "0x0f5d2fb29fb7d3cfee444a200298f468908cc942";
const RENTALS = "0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5";
const PRICE = 80n * 10n ** 18n;
const hex = (n: bigint) => `0x${n.toString(16)}`;

beforeEach(() => {
  resetUnconfirmedAllowancesForTests();
  resetSentForTests();
});

/**
 * Ethereum's MANA, as the node's relay (`reader`) and the wallet answer it. Each approval mines in a block of its own, and MANA
 * reverts one that changes a non-zero allowance into another. The relay answers `lag` blocks behind the chain: a call as of
 * a block it hasn't got fails, as a node behind does. `catchUpAfter`: it is level again once its newest block was read that
 * many times. `pinned: false`: a reader that can't read as of a block, which leaves those reads to the wallet's node.
 */
function chain(opts: { start?: bigint; lag?: number; catchUpAfter?: number; pinned?: boolean } = {}) {
  const wallet = fakeWallet({ chainId: 1 });
  const state = {
    head: 99n,
    lag: BigInt(opts.lag ?? 0),
    history: [{ block: 0n, allowance: opts.start ?? 0n }],
    approved: [] as bigint[],
    reverted: [] as bigint[],
    minedAt: new Map<string, bigint>(),
    heads: 0,
    calls: [] as string[],
    walletCalls: [] as string[],
    /** No receipt is shown yet for what mined. */
    hold: false,
    /** The relay takes each read of its newest block and never answers it. */
    stalled: false,
    /** How long each next read of the relay's newest block takes to answer, in order (Infinity: never). */
    headDelays: [] as number[],
    /** How long each read of the allowance as of a block takes to answer (Infinity: never). */
    callDelayMs: 0,
    /** The wallet's node tells each sent transaction's nonce and how many of the owner's mined by a block. */
    nonces: false,
    sentHashes: [] as string[],
    /** The newest block the wallet's node answers while the wallet is on another chain. */
    otherHead: 0n,
    /** The chains the wallet switches to, in order: each when it is next asked `method`, before it answers. */
    switches: [] as { method: string; chainId: number }[],
    /** How many of the owner's transactions the other chain has mined; unset, as many as Ethereum. */
    otherCount: undefined as bigint | undefined,
    /** The wallet is back on Ethereum once it answered the count from the other chain, before anything else is asked. */
    backAfterCount: false,
    /** The wallet tells its network changes (`chainChanged`). */
    tells: false,
    listeners: new Set<(...args: unknown[]) => void>(),
  };
  const allowanceAt = (block: bigint) => [...state.history].reverse().find((h) => h.block <= block)!.allowance;
  const answer = (block: bigint) => encodeFunctionResult({ abi: erc20Abi, functionName: "allowance", result: allowanceAt(block) }) as Hex;
  const nodeHead = async () => {
    if (state.stalled) {
      state.heads += 1;
      return new Promise<bigint>(() => {});
    }
    const delay = state.headDelays.shift() ?? 0;
    if (delay === Infinity) {
      state.heads += 1;
      return new Promise<bigint>(() => {});
    }
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const node = state.head - state.lag;
    state.heads += 1;
    if (opts.catchUpAfter !== undefined && state.heads >= opts.catchUpAfter) state.lag = 0n;
    return node;
  };
  const provider = {
    ...wallet,
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "chainChanged") state.listeners.add(listener);
    },
    removeListener(event: string, listener: (...args: unknown[]) => void) {
      if (event === "chainChanged") state.listeners.delete(listener);
    },
    async request(args: { method: string; params?: unknown[] }) {
      if (state.switches[0]?.method === args.method) {
        wallet.chainId = state.switches.shift()!.chainId;
        if (state.tells) for (const listener of [...state.listeners]) listener(hex(BigInt(wallet.chainId)));
      }
      switch (args.method) {
        case "eth_getTransactionReceipt": {
          if (state.hold) return null;
          const block = state.minedAt.get((args.params as [string])[0]);
          return block === undefined ? { status: "0x0" } : { status: "0x1", blockNumber: hex(block) };
        }
        case "eth_blockNumber":
          return hex(wallet.chainId === 1 ? state.head : state.otherHead);
        case "eth_call": {
          const [, tag] = args.params as [unknown, string];
          state.walletCalls.push(tag);
          return answer(tag === "latest" ? state.head : BigInt(tag));
        }
        case "eth_getTransactionByHash": {
          if (!state.nonces) break;
          const index = state.sentHashes.indexOf((args.params as [string])[0]);
          return index < 0 ? null : { hash: (args.params as [string])[0], from: wallet.address, nonce: hex(BigInt(index)) };
        }
        case "eth_getTransactionCount": {
          if (!state.nonces) break;
          if (wallet.chainId !== 1 && state.otherCount !== undefined) {
            if (state.backAfterCount) {
              wallet.chainId = 1;
              if (state.tells) for (const listener of [...state.listeners]) listener(hex(1n));
            }
            return hex(state.otherCount);
          }
          const block = BigInt((args.params as [string, string])[1]);
          return hex(
            BigInt(
              state.sentHashes.filter((hash) => {
                const mined = state.minedAt.get(hash);
                return mined !== undefined && mined <= block;
              }).length,
            ),
          );
        }
      }
      const hash = (await wallet.request(args)) as string;
      if (args.method === "eth_sendTransaction") {
        state.sentHashes.push(hash);
        const amount = (decodeFunctionData({ abi: erc20Abi, data: wallet.sent.at(-1)!.data }).args as unknown as [string, bigint])[1];
        if (amount > 0n && allowanceAt(state.head) > 0n) state.reverted.push(amount);
        else {
          state.approved.push(amount);
          state.head += 1n;
          state.history.push({ block: state.head, allowance: amount });
          state.minedAt.set(hash, state.head);
        }
      }
      return hash;
    },
  };
  const reader: ChainReader = {
    chainId: 1,
    async call() {
      state.calls.push("latest");
      return answer(state.head - state.lag);
    },
    ...(opts.pinned === false
      ? {}
      : {
          async blockNumber() {
            return nodeHead();
          },
          async callAt(_to: string, _data: Hex, block: bigint) {
            state.calls.push(hex(block));
            if (state.callDelayMs === Infinity) return new Promise<Hex>(() => {});
            if (state.callDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.callDelayMs));
            if (block > state.head - state.lag) throw new Error("header not found");
            return answer(block);
          },
        }),
  };
  const ask = (wait: { pollMs?: number; timeoutMs?: number } = { pollMs: 0 }, floorReadGapMs = 0) =>
    ensureAllowance(provider, { chainId: 1, token: MANA, owner: wallet.address, spender: RENTALS, required: PRICE, reader, review: reviewAttempt(), wait, readTimeoutMs: 200, floorReadGapMs });
  const mine = (allowance: bigint) => {
    state.head += 1n;
    state.history.push({ block: state.head, allowance });
  };
  return { state, ask, wallet, mine };
}

describe("a rental's allowance read once an approval this page sent confirmed", () => {
  it("asks for no second approval when the relay is a block behind the one it saw confirm", async () => {
    const { state, ask } = chain({ catchUpAfter: 2 });
    expect(await ask()).toMatch(/^0x/);
    state.lag = 1n;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect([state.approved, state.reverted]).toEqual([[PRICE], []]);
    expect(state.calls).toEqual([hex(100n)]);
  });

  it("sends nothing and says it couldn't read the allowance when the relay never reaches that block", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.lag = 1n;
    state.heads = 0;

    await expect(ask()).rejects.toThrow(new AuthorizationUnreadError(true));
    expect(state.heads).toBe(5);
    expect(wallet.sent).toHaveLength(1);
  });

  it("asks for no second approval when the next decision finds one whose wait ran out confirmed, with the relay a block behind it", async () => {
    const { state, ask, wallet } = chain({ catchUpAfter: 2 });
    state.hold = true;
    await expect(ask({ pollMs: 0, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    // It mined at block 100, and its receipt shows now; the relay answers block 99 until its second head.
    state.hold = false;
    state.lag = 1n;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect([wallet.sent.length, state.reverted]).toEqual([1, []]);
    expect(state.calls.at(-1)).toBe(hex(100n));
  });

  it("reads as of the approval's block, not the clearing's, after clearing a short one first", async () => {
    const { state, ask } = chain({ start: PRICE / 2n });
    await ask();
    expect(state.approved).toEqual([0n, PRICE]);
    state.calls = [];

    expect(await ask()).toBeNull();
    expect(state.calls).toEqual([hex(101n)]);
  });

  it("still approves again once what was approved has been spent since", async () => {
    const { state, ask, mine } = chain();
    await ask();
    // The rental it was for took it all in the next block.
    mine(0n);

    expect(await ask()).toMatch(/^0x/);
    expect([state.approved, state.reverted]).toEqual([[PRICE, PRICE], []]);
  });

  it("gives up within two read limits in all, unsent, when the relay stops answering", async () => {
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

  it("reads the allowance within its whole limit once a slow relay gave a head at the block it saw confirm", async () => {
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

  it("gives up after two allowance reads in all, unsent, when the relay answers its head but never the allowance", async () => {
    const { state, ask, wallet } = chain();
    await ask();
    state.callDelayMs = Infinity;
    state.calls = [];

    vi.useFakeTimers();
    try {
      const start = Date.now();
      const failed = ask({ pollMs: 0 }, 50).catch((e: unknown) => [e, Date.now() - start]);
      await vi.advanceTimersByTimeAsync(1_000);
      // Each waits its whole limit, and the two spend the budget: no gap is waited after them.
      expect(await failed).toEqual([new AuthorizationUnreadError(true), 450]);
    } finally {
      vi.useRealTimers();
    }
    expect(state.calls).toEqual([hex(100n), hex(100n)]);
    expect(wallet.sent).toHaveLength(1);
  });

  it("reads the allowance no earlier than the block by which the approval's nonce was used, when no receipt shows", async () => {
    const { state, ask, wallet, mine } = chain({ catchUpAfter: 2 });
    state.nonces = true;
    state.hold = true;
    await expect(ask({ pollMs: 0, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    // It mined at block 100 and no receipt shows. One block later the wallet's node reads its nonce used, by block 100,
    // while the relay is two blocks behind until its second head.
    mine(PRICE);
    state.heads = 0;
    state.lag = 2n;
    state.calls = [];

    // A wait that ends at once: a second approval would come back pending instead of hanging on a receipt.
    expect(await ask({ pollMs: 0, timeoutMs: 0 })).toBeNull();
    expect([wallet.sent.length, state.reverted]).toEqual([1, []]);
    expect(state.calls).toEqual([hex(101n)]);
  });

  // `left`: switches still to come once it decided. The first check stops one that starts on the other chain before its nonce
  // is read.
  it.each<[string, { chainId: number; switches: { method: string; chainId: number }[]; pinned?: false; left?: number; stalled?: true }]>([
    ["is on another chain", { chainId: 137, switches: [] }],
    ["switches to another chain while its nonce is read", { chainId: 1, switches: [{ method: "eth_blockNumber", chainId: 137 }] }],
    ["is on another chain until its nonce is read", { chainId: 137, switches: [{ method: "eth_getTransactionCount", chainId: 1 }], left: 1 }],
    [
      "goes to another chain for its nonce and is back before the last check",
      { chainId: 1, switches: [{ method: "eth_blockNumber", chainId: 137 }, { method: "eth_chainId", chainId: 1 }] },
    ],
    [
      "goes to another chain for its nonce and is back before the last check, with a relay that can't read as of a block",
      { chainId: 1, switches: [{ method: "eth_blockNumber", chainId: 137 }, { method: "eth_chainId", chainId: 1 }], pinned: false },
    ],
    [
      "goes to another chain for its nonce and is back before the last check, while the relay doesn't answer its newest block",
      { chainId: 1, switches: [{ method: "eth_blockNumber", chainId: 137 }, { method: "eth_chainId", chainId: 1 }], stalled: true },
    ],
  ])("takes no floor from another chain when the wallet %s", async (_, { chainId, switches, pinned, left = 0, stalled = false }) => {
    const { state, ask, wallet, mine } = chain({ pinned });
    state.nonces = true;
    state.hold = true;
    await expect(ask({ pollMs: 0, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    mine(PRICE);
    // Polygon's blocks are far higher, and the owner's count there is past the approval's nonce.
    state.otherHead = 70_000_000n;
    wallet.chainId = chainId;
    state.switches = [...switches];
    state.stalled = stalled;
    state.calls = [];

    expect(await ask({ pollMs: 0, timeoutMs: 0 })).toBeNull();
    expect(state.calls).toEqual(["latest"]);
    state.stalled = false;
    expect(state.switches).toHaveLength(left);
    // Back on Ethereum, nothing from the other chain holds the next read.
    state.switches = [];
    wallet.chainId = 1;
    state.calls = [];
    expect(await ask({ pollMs: 0, timeoutMs: 0 })).toBeNull();
    expect([wallet.sent.length, state.calls]).toEqual([1, ["latest"]]);
  });

  it.each([
    ["for the next read", false],
    ["before it answers", true],
  ])("keeps an approval that is still pending when the wallet goes to another chain only for its nonce count, and is back %s", async (_, backAfterCount) => {
    const { state, ask, wallet } = chain();
    state.nonces = true;
    state.tells = true;
    state.hold = true;
    await expect(ask({ pollMs: 0, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError" });
    // Not mined after all: Ethereum counts none of the owner's, and Polygon one, at a block Ethereum has too.
    state.minedAt.clear();
    state.history = [{ block: 0n, allowance: 0n }];
    state.otherCount = 1n;
    state.backAfterCount = backAfterCount;
    state.switches = [{ method: "eth_getTransactionCount", chainId: 137 }, ...(backAfterCount ? [] : [{ method: "eth_chainId", chainId: 1 }])];

    await expect(ask({ pollMs: 0, timeoutMs: 0 })).rejects.toMatchObject({ name: "TxPendingError", txHash: state.sentHashes[0] });
    expect(state.switches).toHaveLength(0);
    expect(wallet.sent).toHaveLength(1);
    expect(state.listeners.size).toBe(0);
  });

  it("reads through the wallet when the relay can't read as of a block", async () => {
    const { state, ask } = chain({ pinned: false });
    await ask();
    state.lag = 1n;
    state.calls = [];

    expect(await ask()).toBeNull();
    expect([state.calls, state.walletCalls, state.approved]).toEqual([[], [hex(100n)], [PRICE]]);
  });

  it("reads once, as of the relay's newest block, while no approval of this page has confirmed", async () => {
    const { state, ask } = chain({ start: PRICE, lag: 1 });

    expect(await ask()).toBeNull();
    expect([state.calls, state.heads]).toEqual([["latest"], 0]);
  });
});
