// @vitest-environment jsdom
import "../test-setup";
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem";
import { reviewAttempt } from "@shop/model/review";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ALLOWANCE_UNREAD } from "@shop/market/lib/allowance";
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
  };
  const allowanceAt = (block: bigint) => [...state.history].reverse().find((h) => h.block <= block)!.allowance;
  const answer = (block: bigint) => encodeFunctionResult({ abi: erc20Abi, functionName: "allowance", result: allowanceAt(block) }) as Hex;
  const nodeHead = () => {
    if (state.stalled) {
      state.heads += 1;
      return new Promise<bigint>(() => {});
    }
    const node = state.head - state.lag;
    state.heads += 1;
    if (opts.catchUpAfter !== undefined && state.heads >= opts.catchUpAfter) state.lag = 0n;
    return node;
  };
  const provider = {
    ...wallet,
    async request(args: { method: string; params?: unknown[] }) {
      switch (args.method) {
        case "eth_getTransactionReceipt": {
          if (state.hold) return null;
          const block = state.minedAt.get((args.params as [string])[0]);
          return block === undefined ? { status: "0x0" } : { status: "0x1", blockNumber: hex(block) };
        }
        case "eth_blockNumber":
          return hex(state.head);
        case "eth_call": {
          const [, tag] = args.params as [unknown, string];
          state.walletCalls.push(tag);
          return answer(tag === "latest" ? state.head : BigInt(tag));
        }
      }
      const hash = (await wallet.request(args)) as string;
      if (args.method === "eth_sendTransaction") {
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
            if (block > state.head - state.lag) throw new Error("header not found");
            return answer(block);
          },
        }),
  };
  const ask = (wait: { pollMs?: number; timeoutMs?: number } = { pollMs: 0 }) =>
    ensureAllowance(provider, { chainId: 1, token: MANA, owner: wallet.address, spender: RENTALS, required: PRICE, reader, review: reviewAttempt(), wait, readTimeoutMs: 200, floorReadGapMs: 0 });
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

    await expect(ask()).rejects.toThrow(ALLOWANCE_UNREAD);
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
      const unread = expect(ask()).rejects.toThrow(ALLOWANCE_UNREAD);
      await vi.advanceTimersByTimeAsync(1_000);
      await unread;
    } finally {
      vi.useRealTimers();
    }
    // Two reads spend the time of one whole try. Without that bound all five tries would wait.
    expect(state.heads).toBe(2);
    expect(wallet.sent).toHaveLength(1);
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
