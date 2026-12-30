import { friendlyError } from "../lib/errors";
import { encodeFunctionData, parseAbi } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { reviewAttempt } from "../../model/review";
import { AttemptBusyError, AttemptEndedError, AttemptGrantOpenError, AttemptOpenError, AttemptStaleError, AttemptsUnreadableError, callSubject, createAttempts, type Route, subjectOf, type Turn, turnsOff } from "./attempts";

const ABI = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function cancelOrder(address nft, uint256 assetId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function setMinters(address[] minters, bool[] values)",
  "function issueTokens(address[] beneficiaries, uint256[] itemIds)",
]);
type Hex = `0x${string}`;
const [A, B, NFT] = ["a1", "b2", "c3"].map((byte) => `0x${byte.repeat(20)}`) as [Hex, Hex, Hex];
const HASH = `0x${"d4".repeat(32)}`;
const approve = (spender: Hex, amount: bigint) => encodeFunctionData({ abi: ABI, functionName: "approve", args: [spender, amount] });
const issue = (to: Hex, item = 1n) => encodeFunctionData({ abi: ABI, functionName: "issueTokens", args: [[to], [item]] });
const allow = (on: boolean) => encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [B, on] });
const call = (data: Hex, from = A) => ({ chainId: 137, from, to: NFT, data });

const kept = new Map<string, string>();
/** Which writes the storage refuses, and whether it drops them without a word. */
let refuses: ((key: string) => boolean) | null = null;
let drops = false;
let unread = false;
const held = new Set<string>();
const storage = {
  get length() {
    if (unread) throw new Error("blocked");
    return kept.size;
  },
  key: (i: number) => [...kept.keys()][i] ?? null,
  getItem: (key: string) => kept.get(key) ?? null,
  setItem(key: string, value: string) {
    if (refuses?.(key)) {
      if (drops) return;
      throw new Error("full");
    }
    kept.set(key, value);
  },
  removeItem: (key: string) => kept.delete(key),
};
const locks = {
  async request(name: string, _: unknown, run: (lock: object | null) => unknown) {
    if (held.has(name)) return run(null);
    held.add(name);
    try {
      return await run({ name });
    } finally {
      held.delete(name);
    }
  },
};
let browserLocks: { request: (...args: never[]) => Promise<never> } | typeof locks | null = locks;
let ids = 0;
const { inTurn, settleAttempt, openAttempts, openGrants, checkOpen, revisionsNow, seenNow, resetForTests } = createAttempts({
  storage: () => storage,
  locks: () => browserLocks as never,
  newId: () => String(++ids),
});
beforeEach(() => {
  refuses = null;
  browserLocks = locks;
  drops = unread = false;
  held.clear();
  resetForTests();
});

let mined: bigint | null = null;
const chain = (nonce: bigint | Error, over = false) => ({ nonce: async () => { if (typeof nonce !== "bigint") throw nonce; return mined ?? nonce; }, over: async () => over });
/** A receipt came for `HASH`, with the account's nonce at `nonce` by then. */
async function settle(nonce: bigint) {
  mined = nonce;
  await settleAttempt(HASH);
  mined = null;
}
const form = () => reviewAttempt(seenNow());
/** One request: what the relay or the wallet makes of it is `answer`. */
type Answer = "refused" | "lost" | "sent";
async function press(data: Hex, { route = "relay" as Route, answer = "lost" as Answer, nonce = 4n as bigint | Error, over = false, review = form(), from = A, reviewed = undefined as string | undefined, told = [] as string[] } = {}): Promise<Turn> {
  return inTurn(call(data, from), route, { review, reads: chain(nonce, over), reviewed, told }, async (turn) => {
    const record = turn.open(route === "relay" ? (turn.nonce ?? (nonce as bigint)) : undefined);
    if (answer === "sent") record.sent(HASH);
    if (answer === "refused") record.refused();
    return turn;
  });
}
const open = (data: Hex, from = A) => openAttempts(subjectOf(call(data, from)));

describe("what a call acts on", () => {
  it("is the same for an approval of another amount, and another for another spender", () => {
    expect(callSubject(approve(B, 1n))).toBe(callSubject(approve(B, 2n)));
    expect(callSubject(approve(B, 1n))).not.toBe(callSubject(approve(A, 1n)));
  });

  it("is the token a transfer or a cancellation names, and the collection for its sellers and copies", () => {
    const transfer = (to: Hex, id: bigint) => callSubject(encodeFunctionData({ abi: ABI, functionName: "safeTransferFrom", args: [A, to, id] }));
    const cancel = (id: bigint) => callSubject(encodeFunctionData({ abi: ABI, functionName: "cancelOrder", args: [NFT, id] }));
    const minters = (on: boolean) => callSubject(encodeFunctionData({ abi: ABI, functionName: "setMinters", args: [[B], [on]] }));
    expect(transfer(A, 1n)).toBe(transfer(B, 1n));
    expect(transfer(A, 1n)).not.toBe(transfer(A, 2n));
    expect(cancel(1n)).not.toBe(cancel(2n));
    expect(minters(true)).toBe(minters(false));
    expect(callSubject(issue(A))).toBe(callSubject(issue(B, 2n)));
  });

  it("is a call of another kind itself", () => expect(callSubject("0x12345678AA")).toBe("0x12345678aa"));

  it("tells a permission taken away from one given", () => {
    const minters = (values: boolean[]) => encodeFunctionData({ abi: ABI, functionName: "setMinters", args: [values.map(() => B), values] });
    expect([approve(B, 0n), allow(false), minters([false])].map(turnsOff)).toEqual([true, true, true]);
    expect([approve(B, 1n), allow(true), minters([true]), minters([false, true]), minters([]), issue(A)].map(turnsOff)).toEqual(Array(6).fill(false));
  });
});

describe("a request whose answer was lost", () => {
  it("lets only the same call go again, by the relay and at the nonce it signed", async () => {
    await press(issue(A));
    await expect(press(issue(A), { route: "wallet" })).rejects.toThrow(AttemptOpenError);
    await expect(press(issue(B))).rejects.toThrow(AttemptOpenError);
    await expect(press(issue(A), { nonce: 3n })).rejects.toThrow(AttemptOpenError);
    await expect(press(issue(A), { nonce: new Error("busy") })).rejects.toThrow(AttemptOpenError);
    const again = await press(issue(A));
    expect(again).toMatchObject({ nonce: 4n, earlier: true });
    expect(open(issue(A)).map(({ nonce }) => nonce)).toEqual(["4", "4"]);
  });

  it("stays open when the one after it is refused", async () => {
    await press(issue(A));
    await press(issue(A), { answer: "refused" });
    expect(open(issue(A))).toHaveLength(1);
    await expect(press(issue(A), { route: "wallet" })).rejects.toThrow(AttemptOpenError);
  });

  it("stays open while the nonce can't be read", async () => {
    await press(issue(A));
    await expect(press(issue(A), { route: "wallet", nonce: new Error("busy") })).rejects.toThrow(AttemptOpenError);
  });

  it("ends the press that finds its nonce past, whatever ran, and only what is read again after it asks for a new one", async () => {
    await press(issue(A));
    const review = form();
    await expect(press(issue(A), { nonce: 5n, review })).rejects.toThrow(AttemptEndedError);
    expect(open(issue(A))).toHaveLength(0);
    await expect(press(issue(A), { nonce: 5n, review })).rejects.toThrow(AttemptStaleError);
    expect(await press(issue(A), { nonce: 5n, review: form() })).toMatchObject({ nonce: undefined, earlier: false });
  });

  it("holds nothing back of another account or thing", async () => {
    await press(approve(B, 1n));
    expect(await press(approve(A, 1n), { answer: "refused" })).toMatchObject({ earlier: false });
    expect(await press(approve(B, 1n), { from: B, answer: "refused" })).toMatchObject({ earlier: false });
  });

  it("closes both ways when it was the wallet's, until its transaction is over", async () => {
    await press(issue(A), { route: "wallet", answer: "sent" });
    await expect(press(issue(A))).rejects.toThrow(AttemptOpenError);
    await expect(press(issue(A), { route: "wallet" })).rejects.toThrow(AttemptOpenError);
    await expect(press(issue(A), { over: true })).rejects.toThrow(AttemptEndedError);
    expect(open(issue(A))).toHaveLength(0);
  });

  it("is never over by a read when the wallet gave no hash", async () => {
    await press(issue(A), { route: "wallet" });
    await expect(press(issue(A), { over: true, nonce: 99n })).rejects.toThrow(AttemptOpenError);
  });
});

describe("the wallet's request whose answer came late", () => {
  const transfer = encodeFunctionData({ abi: ABI, functionName: "safeTransferFrom", args: [A, B, 7n] });
  /** The transfer the wallet was asked for and didn't answer yet: its tab went, and its lock with it. */
  async function unanswered() {
    let late!: ReturnType<Turn["open"]>;
    await inTurn(call(transfer), "wallet", { review: form(), reads: chain(4n) }, async (turn) => void (late = turn.open()));
    return late;
  }
  const refusal = (options: Parameters<typeof press>[1] = {}) => press(transfer, options).then(() => null, (e: unknown) => e);

  it("closes both ways while its receipt is pending, and ends with it", async () => {
    const late = await unanswered();
    expect(await refusal()).toBeInstanceOf(AttemptOpenError);
    late.sent(HASH);
    expect(await refusal({ route: "relay" })).toBeInstanceOf(AttemptOpenError);
    expect(await refusal({ route: "wallet" })).toBeInstanceOf(AttemptOpenError);
    expect(open(transfer)).toMatchObject([{ route: "wallet", hash: HASH }]);
    expect(await refusal({ over: true })).toBeInstanceOf(AttemptEndedError);
    expect(open(transfer)).toHaveLength(0);
  });

  it("can be checked again: that sends nothing, and only says it is over once the chain does", async () => {
    const late = await unanswered();
    const review = form();
    const before = (await refusal({ review, over: true })) as AttemptOpenError;
    expect(await before.check!()).toBe(true);
    late.sent(HASH);
    expect(await ((await refusal({ review })) as AttemptOpenError).check!()).toBe(true);
    expect(await before.check!()).toBe(false);
    expect(open(transfer)).toHaveLength(0);
    // What the form shows is from before it ended.
    expect(await refusal({ review })).toBeInstanceOf(AttemptStaleError);
    expect(await press(transfer)).toMatchObject({ earlier: false });
  });

  it("can't be told over while the storage fails", async () => {
    await unanswered();
    const { check } = (await refusal({ over: true })) as AttemptOpenError;
    unread = true;
    await expect(check!()).rejects.toThrow(AttemptsUnreadableError);
  });
});

it("lets an allowance of another amount go again, at the same nonce, and other calls only as they were", async () => {
  await press(approve(B, 10n));
  expect(await press(approve(B, 11n))).toMatchObject({ nonce: 4n, earlier: true });
  await expect(press(approve(B, 11n), { route: "wallet" })).rejects.toThrow(AttemptOpenError);
});

it("lets the removal of a token's order go again only for the order it was confirmed for", async () => {
  const cancel = encodeFunctionData({ abi: ABI, functionName: "cancelOrder", args: [NFT, 1n] });
  await press(cancel, { reviewed: "0xAA" });
  await expect(press(cancel, { reviewed: "0xbb" })).rejects.toThrow(AttemptOpenError);
  expect(await press(cancel, { reviewed: "0xaa" })).toMatchObject({ nonce: 4n, earlier: true });
});

describe("a permission taken away", () => {
  const grants = () => openGrants(call(allow(false)));

  it("goes over a grant that may still land only once its owner was told of that one", async () => {
    await press(allow(true));
    const first = grants();
    await expect(press(allow(false))).rejects.toMatchObject({ name: "AttemptGrantOpenError", open: first });
    await press(allow(true));
    await expect(press(allow(false), { told: first })).rejects.toThrow(AttemptGrantOpenError);
    expect(await press(allow(false), { told: grants() })).toMatchObject({ nonce: 4n });
  });

  it("goes by the relay over a grant that may still land, which stays recorded", async () => {
    await press(allow(true));
    expect(await press(allow(false), { told: grants() })).toMatchObject({ nonce: 4n, earlier: true });
    expect(open(allow(true))).toHaveLength(2);
    // Off again, nothing new has to be said of its own first try.
    expect(grants()).toHaveLength(1);
    await expect(press(allow(false), { route: "wallet" })).rejects.toThrow(AttemptOpenError);
  });

  it("goes over the wallet's grant too, and giving it again doesn't", async () => {
    await press(allow(true), { route: "wallet" });
    expect(await press(allow(false), { told: grants(), answer: "refused" })).toMatchObject({ earlier: true });
    await expect(press(allow(true))).rejects.toThrow(AttemptOpenError);
    expect(open(allow(true))).toHaveLength(1);
  });

  it("keeps the grant until the chain shows it over, and then lets it go without sending anything", async () => {
    await press(allow(true), { route: "wallet", answer: "sent" });
    expect(await checkOpen(call(allow(false)), chain(9n))).toBe(true);
    expect(grants()).toHaveLength(1);
    expect(await checkOpen(call(allow(false)), chain(9n, true))).toBe(false);
    expect(grants()).toHaveLength(0);
  });
});

describe("an order bought by its token alone", () => {
  const buy = encodeFunctionData({ abi: parseAbi(["function executeOrder(address nft, uint256 assetId, uint256 price)"]), functionName: "executeOrder", args: [NFT, 1n, 5n] });
  it("goes again only for the order that was reviewed, whatever its bytes", async () => {
    await press(buy, { reviewed: "0xA" });
    await expect(press(buy, { reviewed: "0xb" })).rejects.toThrow(AttemptOpenError);
    await expect(press(buy)).rejects.toThrow(AttemptOpenError);
    expect(await press(buy, { reviewed: "0xa" })).toMatchObject({ nonce: 4n, earlier: true });
  });
});

it("keeps with a request who asked for it and the newest block by then", async () => {
  await inTurn(call(issue(A)), "wallet", { review: reviewAttempt(seenNow(), 3), reads: { ...chain(4n), block: async () => 77n } }, async (turn) => void turn.open());
  await Promise.resolve();
  expect(open(issue(A))[0]).toMatchObject({ block: "77", by: expect.stringMatching(/:3$/) });
});

describe("a form", () => {
  it("is old when the data it shows began to be read before another request, even if it opens after it", async () => {
    const read = revisionsNow();
    await press(issue(A), { answer: "refused" });
    const seen = seenNow([read]);
    await expect(press(issue(A), { review: reviewAttempt(seen) })).rejects.toThrow(AttemptStaleError);
    seen.refresh([read]);
    await expect(press(issue(A), { review: reviewAttempt(seen) })).rejects.toThrow(AttemptStaleError);
    seen.refresh([revisionsNow()]);
    expect(await press(issue(A), { review: reviewAttempt(seen) })).toMatchObject({ earlier: false });
  });

  it("is old once another one asked for the same thing, even if that sent nothing", async () => {
    const old = form();
    await press(issue(A), { answer: "refused" });
    await expect(press(issue(A), { review: old })).rejects.toThrow(AttemptStaleError);
    expect(await press(approve(B, 1n), { review: old, answer: "refused" })).toBeDefined();
  });

  it("opened during a request is old once that request is over", async () => {
    const first = form();
    await press(issue(A), { review: first, answer: "sent" });
    const second = form();
    await settle(5n);
    expect(open(issue(A))).toHaveLength(0);
    await expect(press(issue(A), { review: second, nonce: 5n })).rejects.toThrow(AttemptStaleError);
    await expect(press(issue(A), { review: second, route: "wallet", nonce: 5n })).rejects.toThrow(AttemptStaleError);
    // Its own form saw how it ended.
    expect(await press(issue(A), { review: first, nonce: 5n })).toMatchObject({ earlier: false });
  });

  it("stays old when its own request is settled after another tab's", async () => {
    const first = form();
    await press(issue(A), { review: first, answer: "sent" });
    await press(issue(A));
    await settle(5n);
    await expect(press(issue(A), { review: first, nonce: 5n })).rejects.toThrow(AttemptStaleError);
  });

  it("follows its own refusal to the choice to pay", async () => {
    const review = form();
    await press(issue(A), { review, answer: "refused" });
    expect(await press(issue(A), { review, route: "wallet", answer: "refused" })).toMatchObject({ earlier: false });
  });
});

describe("a settled request", () => {
  it("stays open when a receipt came and its nonce wasn't spent", async () => {
    await press(issue(A), { answer: "sent" });
    await settle(4n);
    expect(open(issue(A))).toHaveLength(1);
  });

  it("stays open when the revision can't be written", async () => {
    await press(issue(A), { answer: "sent" });
    refuses = (key) => key.includes("revision");
    await settle(5n);
    expect(open(issue(A))).toHaveLength(1);
  });
});

describe("nothing goes out", () => {
  const sends = vi.fn();
  const tries = (review = form()) => inTurn(call(issue(A)), "relay", { review, reads: chain(4n) }, async (turn) => { turn.open(4n); sends(); });
  beforeEach(() => void sends.mockClear());

  it.each([["the revision", "revision"], ["the record", "attempt:"]])("when %s can't be written, said or not", async (_, part) => {
    refuses = (key) => key.includes(part);
    await expect(tries()).rejects.toThrow(AttemptsUnreadableError);
    drops = true;
    await expect(tries()).rejects.toThrow(AttemptsUnreadableError);
    expect(sends).not.toHaveBeenCalled();
  });

  it("when the storage or a record can't be read", async () => {
    unread = true;
    await expect(tries()).rejects.toMatchObject({ missing: "storage" });
    unread = false;
    for (const text of ["", "{", "null", "{}", JSON.stringify({ route: "relay", call: "0x", at: 1 }), JSON.stringify({ route: "wallet", call: "0x", at: 1, hash: "0x1" })]) {
      kept.set(`dcl-shop-attempt:v1:${subjectOf(call(issue(A)))}:x`, text);
      await expect(tries()).rejects.toThrow(AttemptsUnreadableError);
    }
    expect(sends).not.toHaveBeenCalled();
  });

  it("without locks, or when the browser refuses one", async () => {
    browserLocks = null;
    await expect(tries()).rejects.toMatchObject({ missing: "locks" });
    browserLocks = { request: () => Promise.reject(new Error("denied")) };
    await expect(tries()).rejects.toMatchObject({ missing: "locks" });
    expect(sends).not.toHaveBeenCalled();
  });

  it("while another request for the same thing holds the lock", async () => {
    let done = () => {};
    const first = inTurn(call(issue(A)), "relay", { review: form(), reads: chain(4n) }, () => new Promise<void>((resolve) => { done = resolve; }));
    await vi.waitFor(() => expect(held.size).toBe(1));
    await expect(tries()).rejects.toThrow(AttemptBusyError);
    done();
    await first;
    await tries();
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

it("keeps the record without its hash when that can't be added", async () => {
  await inTurn(call(issue(A)), "wallet", { review: form(), reads: chain(4n) }, async (turn) => {
    const record = turn.open();
    refuses = (key) => key.includes("attempt:");
    record.sent(HASH);
  });
  refuses = null;
  expect(open(issue(A))).toEqual([expect.objectContaining({ route: "wallet", hash: undefined })]);
  await expect(press(issue(A), { over: true })).rejects.toThrow(AttemptOpenError);
});

it("says why nothing was sent without naming a wallet, which an email account doesn't have", () => {
  const errors = [new AttemptsUnreadableError("storage"), new AttemptsUnreadableError("locks"), new AttemptBusyError(), new AttemptOpenError(["wallet"]), new AttemptEndedError(), new AttemptStaleError()];
  const said = errors.map((error) => friendlyError(error, "fallback"));
  expect(said).toEqual(errors.map((error) => error.message));
  expect(said.filter((text) => /wallet|fallback/i.test(text) || !/nothing (new )?was sent/i.test(text))).toEqual([]);
});
