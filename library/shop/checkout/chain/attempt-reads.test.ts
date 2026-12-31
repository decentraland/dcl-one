import { beforeEach, describe, expect, it } from "vitest";
import { encodeFunctionData, parseAbi } from "viem";

import { reviewAttempt } from "../../model/review";
import { type AttemptReader, readerAttempts } from "./attempt-reads";
import { AttemptEndedError, AttemptOpenError, createAttempts } from "./attempts";

const OWNER = `0x${"a".repeat(40)}`;
const TOKEN = `0x${"c".repeat(40)}`;
const HASH = `0x${"1".repeat(64)}`;
const call = { chainId: 137, from: OWNER, to: TOKEN, data: encodeFunctionData({ abi: parseAbi(["function approve(address spender, uint256 amount)"]), functionName: "approve", args: [`0x${"b".repeat(40)}`, 5n] }) };

const kept = new Map<string, string>();
const storage = {
  get length() {
    return kept.size;
  },
  key: (i: number) => [...kept.keys()][i] ?? null,
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
};
let ids = 0;
/** The Shop as a page that just loaded has it: nothing of before but what the browser stored. */
const loaded = () => createAttempts({ storage: () => storage, locks: () => ({ request: async (_: string, __: unknown, run: (lock: object) => unknown) => run({}) }) as never, newId: () => String(++ids) });
beforeEach(() => kept.clear());

/** The wallet's transaction went out at the owner's nonce 7, which is the last thing that page did. `hash`: whether the wallet said it. */
async function paid({ hash = true, learnt = true } = {}) {
  const page = loaded();
  await page.inTurn(call, "wallet", { review: reviewAttempt(page.seenNow()), reads: { nonce: async () => 0n, over: async () => false } }, async (turn) => {
    const record = turn.open();
    if (hash) record.sent(HASH);
    if (hash && learnt) record.learnt(7n);
  });
}
const reader = (over: Partial<AttemptReader<137>> = {}): AttemptReader<137> => ({ receipt: async () => null, transactionSender: async () => null, blockNumber: async () => 100n, minedTransactionCount: async () => 7n, ...over });
/** The same thing asked of the relay, on a page that loaded since. */
async function relay(from: AttemptReader<137>) {
  const page = loaded();
  let sent = false;
  await page.inTurn(call, "relay", { review: reviewAttempt(page.seenNow()), reads: readerAttempts(from, 137, OWNER, async () => 0n) }, async () => void (sent = true));
  return sent;
}

describe("a wallet's transaction, for the relay after a reload", () => {
  it.each<[string, Partial<AttemptReader<137>>]>([
    ["has no receipt yet", {}],
    ["has a receipt of another transaction", { receipt: async () => ({ transactionHash: `0x${"2".repeat(64)}` }) }],
    ["has an answer that is no receipt", { receipt: async () => ({}) as never }],
    ["can't be read", { receipt: async () => Promise.reject(new Error("busy")), blockNumber: async () => Promise.reject(new Error("busy")) }],
  ])("holds it back while it %s", async (_, answers) => {
    await paid();
    await expect(relay(reader(answers))).rejects.toThrow(AttemptOpenError);
    await expect(relay(reader(answers))).rejects.toThrow(AttemptOpenError);
  });

  it.each<[string, Partial<AttemptReader<137>>, boolean]>([
    ["mined, whether it went through or was reverted", { receipt: async () => ({ transactionHash: HASH.toUpperCase().replace("0X", "0x") }) }, true],
    ["was replaced by another at its nonce", { minedTransactionCount: async () => 8n }, true],
    ["was replaced, and only a node that still has it says its nonce", { transactionSender: async () => ({ from: OWNER, nonce: 7n }), minedTransactionCount: async () => 8n }, false],
  ])("ends the press that finds that it %s, and lets the next one go", async (_, answers, learnt) => {
    await paid({ learnt });
    await expect(relay(reader(answers))).rejects.toThrow(AttemptEndedError);
    expect(await relay(reader(answers))).toBe(true);
  });

  it("reads the owner's count one block behind the newest, which every node has", async () => {
    await paid();
    const blocks: bigint[] = [];
    await relay(reader({ minedTransactionCount: async (_c, _a, block) => (blocks.push(block), 7n) })).catch(() => {});
    expect(blocks).toEqual([99n]);
  });

  it("never lets one go whose hash nobody told, nor takes another account's nonce for its own", async () => {
    await paid({ hash: false });
    await expect(relay(reader({ minedTransactionCount: async () => 99n }))).rejects.toThrow(AttemptOpenError);
    kept.clear();
    await paid({ learnt: false });
    await expect(relay(reader({ transactionSender: async () => ({ from: TOKEN, nonce: 1n }), minedTransactionCount: async () => 99n }))).rejects.toThrow(AttemptOpenError);
  });
});
