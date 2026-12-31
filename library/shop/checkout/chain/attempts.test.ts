import { friendlyError } from "../lib/errors";
import { encodeFunctionData, parseAbi } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { deployedOffChainMarketplaces, COUPON_MANAGER_ABI, COUPON_MANAGERS, LEGACY_BID, LEGACY_MARKETPLACE, MANA_TOKEN, MARKETPLACE_ABI } from "../../market/lib/contracts";
import { reviewAttempt, type ReviewToken } from "../../model/review";
import { AttemptBusyError, AttemptEndedError, AttemptGrantOpenError, AttemptOpenError, AttemptStaleError, AttemptsUnreadableError, callSubject, type AttemptReads, createAttempts, type Exit, mayRepeat, type Route, subjectOf, type Turn, turnsOff } from "./attempts";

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
const BOOK = LEGACY_MARKETPLACE[137]!.address as Hex;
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
const { inTurn, whileFree, settleAttempt, openAttempts, openGrants, openBatch, checkOpen, revisionsNow, seenNow, resetForTests } = createAttempts({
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
async function press(data: Hex, { route = "relay" as Route, answer = "lost" as Answer, nonce = 4n as bigint | Error, over = false, review = form(), from = A, to = NFT as Hex, reviewed = undefined as string | undefined, told = [] as string[] } = {}): Promise<Turn> {
  return inTurn({ ...call(data, from), to }, route, { review, reads: chain(nonce, over), reviewed, told }, async (turn) => {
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

  it("keeps a batch of copies whole while it may still run, for its own account and collection", async () => {
    await press(issue(A));
    await press(issue(A));
    expect(openBatch(call(issue(B)))).toBe(issue(A));
    expect(openBatch(call(issue(A), B))).toBeNull();
    expect(openBatch({ ...call(issue(A)), to: BOOK })).toBeNull();
    await expect(press(issue(A), { nonce: 5n })).rejects.toThrow(AttemptEndedError);
    expect(openBatch(call(issue(A)))).toBeNull();
    expect([...kept.values()].join()).not.toContain(issue(A));
  });

  it("gives no batch when the one kept isn't the one sent, isn't there or can't be read", async () => {
    await press(issue(A));
    const [key, text] = [...kept].find(([, value]) => value.includes(issue(A)))!;
    for (const data of [issue(B), undefined, 7]) {
      kept.set(key, JSON.stringify({ ...JSON.parse(text), data }));
      expect(openBatch(call(issue(A)))).toBeNull();
      expect(open(issue(A))).toHaveLength(1);
    }
    kept.set(key, "{");
    expect(openBatch(call(issue(A)))).toBeNull();
  });

  it("asks nobody to sign for a batch that the browser has no room to keep", async () => {
    refuses = (key) => key.includes("probe");
    await expect(press(issue(A))).rejects.toThrow(AttemptsUnreadableError);
    expect(open(issue(A))).toHaveLength(0);
  });

  it("keeps no other call's bytes", async () => {
    await press(allow(true));
    expect([...kept.values()].join()).not.toContain(allow(true));
    expect(openBatch(call(allow(true)))).toBeNull();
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

  it.each<Route>(["relay", "wallet"])("never goes again, by any route, while one by the %s may still run and nobody says which order it is of", async (route) => {
    await press(buy, { route, to: BOOK });
    for (const next of ["relay", "wallet"] as const) await expect(press(buy, { route: next, to: BOOK })).rejects.toMatchObject({ name: "AttemptOpenError", exit: undefined });
    expect(openAttempts(subjectOf({ ...call(buy), to: BOOK }))).toHaveLength(1);
  });

  const again = (reviewed: string, more: Parameters<typeof press>[1] = {}) => press(buy, { to: BOOK, reviewed, ...more });
  const warnedOf = (reviewed: string, more: Parameters<typeof press>[1] = {}) => again(reviewed, more).then(() => undefined, (e: AttemptOpenError) => e.exit);
  const chose = (exit: Exit | undefined) => ({ review: reviewAttempt(seenNow(), undefined, exit) });

  it("goes again for the same order only once its owner is warned, at the nonce that the relay's signed", async () => {
    await again("0xaa");
    const exit = await warnedOf("0xaa");
    expect(exit).toMatchObject({ other: false, pays: false });
    expect(await again("0xaa", { ...chose(exit), nonce: 4n })).toMatchObject({ nonce: 4n });
  });

  it("isn't paid for beside one the relay may still run until the relay says that it sent nothing of the retry", async () => {
    await again("0xaa");
    await expect(again("0xaa", { route: "wallet", ...chose(await warnedOf("0xaa", { route: "wallet" })) })).rejects.toThrow(AttemptOpenError);
    const turn = await again("0xaa", { ...chose(await warnedOf("0xaa")), answer: "refused" });
    const paying = chose(turn.exit!());
    await again("0xaa", { route: "wallet", ...paying });
    // The choice was of one payment.
    await expect(again("0xaa", { route: "wallet", ...paying })).rejects.toThrow(AttemptOpenError);
  });

  it("isn't paid for once the chain shows the relay's over, nor while it can't be read", async () => {
    await again("0xaa");
    const turn = await again("0xaa", { ...chose(await warnedOf("0xaa")), answer: "refused" });
    const paying = chose(turn.exit!());
    await expect(again("0xaa", { route: "wallet", ...paying, nonce: new Error("no answer") })).rejects.toThrow(AttemptOpenError);
    await expect(again("0xaa", { route: "wallet", ...paying, nonce: 5n })).rejects.toThrow(AttemptEndedError);
  });

  it("goes by the relay, or paid for, beside one from the wallet, and each time with a warning of its own", async () => {
    await again("0xaa", { route: "wallet" });
    const exit = await warnedOf("0xaa");
    await again("0xaa", { route: "wallet", ...chose(exit) });
    await expect(again("0xaa", chose(exit))).rejects.toThrow(AttemptOpenError);
  });

  it("never goes for another order of the token, at its price or another one", async () => {
    await again("0xaa", { route: "wallet" });
    expect(await warnedOf("0xbb")).toBeUndefined();
    const dearer = encodeFunctionData({ abi: parseAbi(["function executeOrder(address nft, uint256 assetId, uint256 price)"]), functionName: "executeOrder", args: [NFT, 1n, 6n] });
    await expect(press(dearer, { to: BOOK, reviewed: "0xaa" })).rejects.toMatchObject({ name: "AttemptOpenError", exit: undefined });
  });

  it("never goes on a contract that isn't Polygon's older marketplace", async () => {
    expect(mayRepeat({ ...call(buy), to: BOOK }, "0xaa")).toBe(true);
    expect(mayRepeat({ ...call(buy), to: BOOK }, undefined)).toBe(false);
    expect(mayRepeat(call(buy), "0xaa")).toBe(false);
    expect(mayRepeat({ ...call(buy), to: BOOK, chainId: 80002 }, "0xaa")).toBe(false);
  });

  it("lets what serves it go only beside the retry its owner chose, which is still there for the purchase", async () => {
    await again("0xaa", { route: "wallet" });
    const of = { ...call(buy), to: BOOK };
    const serves = (review: ReviewToken) => whileFree(of, chain(4n), review, async () => "sent", "0xaa");
    const held = await serves(form()).then(() => undefined, (e: AttemptOpenError) => e.exit);
    expect(held).toBeDefined();
    const { review } = chose(held);
    expect(await serves(review)).toBe("sent");
    await again("0xaa", { review });
    await expect(serves(review)).rejects.toThrow(AttemptOpenError);
  });

  /** A request that only serves the purchase, such as its permission; resolves to how often it went out. */
  const serve = async (reads: AttemptReads, review = form(), during: () => Promise<void> = async () => {}) => {
    let sent = 0;
    await whileFree(call(buy), reads, review, async () => {
      sent++;
      await during();
    });
    return sent;
  };

  it("holds back what only serves it too, until that one is over", async () => {
    await press(buy);
    const review = form();
    await expect(serve(chain(4n), review)).rejects.toThrow(AttemptOpenError);
    await expect(serve(chain(5n), review)).rejects.toThrow(AttemptEndedError);
    await expect(press(buy, { review })).rejects.toThrow(AttemptStaleError);
    expect(await serve(chain(5n), form())).toBe(1);
  });

  it("holds back what serves it for a form from before a purchase that is over by now, with none left", async () => {
    const before = form();
    await press(buy);
    await expect(serve(chain(5n), form())).rejects.toThrow(AttemptEndedError);
    expect(open(buy)).toHaveLength(0);
    await expect(serve(chain(5n), before)).rejects.toThrow(AttemptStaleError);
  });

  it("lets no purchase begin while what serves another one is being asked for, nor the other way round", async () => {
    expect(await serve(chain(4n), form(), () => expect(press(buy)).rejects.toThrow(AttemptBusyError))).toBe(1);
    expect(open(buy)).toHaveLength(0);
    // One is being made, with no record of it yet.
    let asked: Promise<unknown> | undefined;
    await inTurn(call(buy), "relay", { review: form(), reads: chain(4n) }, async () => {
      asked = serve(chain(4n)).catch((e: unknown) => e);
      await asked;
    });
    expect(await asked).toBeInstanceOf(AttemptBusyError);
  });
});

describe("taking an older offer down", () => {
  const BID = LEGACY_BID[137]!.address;
  const data = encodeFunctionData({ abi: parseAbi(["function cancelBid(address,uint256)"]), functionName: "cancelBid", args: [NFT, 1n] });
  const cancel = (route: Route, reviewed: string | undefined, { exit, lost = true, to = BID, chainId = 137 }: { exit?: Exit; lost?: boolean; to?: string; chainId?: number } = {}) =>
    inTurn({ ...call(data), to, chainId }, route, { review: reviewAttempt(seenNow(), undefined, exit), reads: chain(4n), reviewed }, async (turn) => {
      const record = turn.open(route === "relay" ? (turn.nonce ?? 4n) : undefined);
      if (!lost) record.refused();
      return { nonce: turn.nonce, exit: turn.exit?.() };
    });
  const stopped = (sent: Promise<unknown>) => sent.catch((e: unknown) => e) as Promise<AttemptOpenError>;

  it("goes again for the same offer once warned, after a wallet's answer was lost", async () => {
    await cancel("wallet", "one");
    const { exit } = await stopped(cancel("relay", "one"));
    expect(exit).toMatchObject({ other: false });
    // The relay turned it down: it may be paid for too, once chosen.
    const { exit: pays } = await cancel("relay", "one", { exit, lost: false });
    expect(pays).toBeDefined();
    await expect(cancel("wallet", "one", { exit: pays })).resolves.toBeDefined();
  });

  it("goes again for the offer that took its place only through the relay, at the nonce of the one that was lost", async () => {
    await cancel("relay", "one");
    const { exit } = await stopped(cancel("relay", "two"));
    expect(exit).toMatchObject({ other: true });
    await expect(cancel("wallet", "two", { exit })).rejects.toThrow(AttemptOpenError);
    expect(await cancel("relay", "two", { exit, lost: false })).toEqual({ nonce: 4n, exit: undefined });
    // Another offer than the one warned of takes a warning of its own.
    await expect(cancel("relay", "three", { exit })).rejects.toThrow(AttemptOpenError);
  });

  it.each([
    ["on another contract", { to: NFT }],
    ["on another network", { chainId: 1 }],
  ])("never goes again %s", async (_, where) => {
    await cancel("wallet", "one", where);
    expect((await stopped(cancel("relay", "one", where))).exit).toBeUndefined();
  });

  it("never goes again without saying which offer it is for", async () => {
    await cancel("wallet", undefined);
    expect((await stopped(cancel("relay", undefined))).exit).toBeUndefined();
  });
});

describe("trying again after a warning", () => {
  const send = (to: Hex) => encodeFunctionData({ abi: ABI, functionName: "safeTransferFrom", args: [A, to, 1n] });
  const cancel = encodeFunctionData({ abi: ABI, functionName: "cancelOrder", args: [NFT, 1n] });
  /** The one retry a press is offered, over what may still run. */
  const warned = async (data: Hex, over: Parameters<typeof press>[1] = {}) => ((await press(data, over).catch((e: unknown) => e)) as AttemptOpenError).exit;
  const chosen = (exit: Exit | undefined, signIn?: number) => reviewAttempt(seenNow(), signIn, exit);

  it("goes once for what was warned, which stays recorded and warns again", async () => {
    await press(send(B), { route: "wallet" });
    const exit = await warned(send(B));
    expect(exit).toBeDefined();
    expect(await press(send(B), { review: chosen(exit), answer: "refused" })).toMatchObject({ earlier: true });
    expect(open(send(B))).toHaveLength(1);
    await expect(press(send(B), { review: chosen(exit) })).rejects.toThrow(AttemptOpenError);
    expect(await warned(send(B))).toBeDefined();
  });

  it.each([
    ["another recipient", send(B), send(NFT)],
    ["another amount of what isn't MANA", approve(B, 5n), approve(B, 7n)],
  ])("never sends %s, nor offers to", async (_, first, edited) => {
    await press(first, { route: "wallet" });
    const exit = await warned(first);
    for (const route of ["relay", "wallet"] as const) await expect(press(edited, { route, review: chosen(exit) })).rejects.toMatchObject({ name: "AttemptOpenError", exit: undefined });
    expect(open(first)).toHaveLength(1);
  });

  describe("allowing another amount of MANA", () => {
    const MAX = 2n ** 256n - 1n;
    const allows = (amount: bigint, route: Route, exit?: Exit, answer: "lost" | "refused" = "lost", spender = B) =>
      inTurn({ ...call(approve(spender, amount)), to: MANA_TOKEN[137]!.address }, route, { review: reviewAttempt(seenNow(), undefined, exit), reads: chain(4n) }, async (turn) => {
        const record = turn.open(route === "relay" ? (turn.nonce ?? 4n) : undefined);
        if (answer === "refused") record.refused();
        return turn;
      });
    const stopped = (sent: Promise<unknown>) => sent.catch((e: unknown) => e) as Promise<AttemptOpenError>;

    it("takes a warning of its own for each amount: one left open on another sends nothing", async () => {
      await allows(5n, "wallet");
      const seven = (await stopped(allows(7n, "relay"))).exit;
      expect(seven).toMatchObject({ other: true, pays: false });
      // Edited with the warning on screen.
      const nine = await stopped(allows(9n, "relay", seven));
      expect(nine).toMatchObject({ name: "AttemptOpenError", exit: { other: true } });
      await expect(allows(7n, "relay", seven)).resolves.toMatchObject({ earlier: true });
      // Every earlier one is still there, and each is told of.
      expect((await stopped(allows(9n, "relay", nine.exit))).exit?.open).toHaveLength(2);
    });

    it.each([
      ["the same amount", 5n, 5n, false],
      ["no limit twice", MAX, MAX, false],
      ["no limit after an amount", 5n, MAX, true],
      ["an amount after no limit", MAX, 5n, true],
    ])("says whether it is another: %s", async (_, first, then, other) => {
      await allows(first, "wallet");
      expect((await stopped(allows(then, "relay"))).exit).toMatchObject({ other });
    });

    it("says that it is paid for only where the wallet sends it, with none the relay may still run", async () => {
      await allows(5n, "wallet");
      expect((await stopped(allows(5n, "wallet"))).exit).toMatchObject({ pays: true });
      const relayed = (await stopped(allows(5n, "relay"))).exit;
      await allows(5n, "relay", relayed);
      const { exit } = await stopped(allows(5n, "wallet"));
      expect(exit).toMatchObject({ pays: false });
      await expect(allows(5n, "wallet", exit)).rejects.toThrow(AttemptOpenError);
    });

    it("never goes over one that takes the permission away, nor for another spender's warning", async () => {
      await allows(5n, "wallet");
      const { exit } = await stopped(allows(5n, "relay"));
      await allows(5n, "wallet", undefined, "lost", NFT);
      await expect(allows(5n, "relay", exit, "lost", NFT)).rejects.toThrow(AttemptOpenError);
      resetForTests();
      await allows(0n, "wallet");
      expect((await stopped(allows(5n, "relay"))).exit).toBeUndefined();
    });
  });

  it("ends with another sign-in, another request or a newer revision", async () => {
    await press(send(B), { route: "wallet" });
    const exit = await warned(send(B));
    await expect(press(send(B), { review: chosen(exit, 2) })).rejects.toThrow(AttemptOpenError);
    // Another tab chose it first.
    const mine = chosen(exit);
    await press(send(B), { review: chosen(exit), route: "wallet" });
    await expect(press(send(B), { review: mine })).rejects.toThrow(AttemptStaleError);
    await expect(press(send(B), { review: chosen(exit) })).rejects.toThrow(AttemptOpenError);
  });

  it("is spent even when its owner then signs nothing", async () => {
    await press(send(B), { route: "wallet" });
    const exit = await warned(send(B));
    await expect(inTurn(call(send(B)), "relay", { review: chosen(exit), reads: chain(4n) }, async () => Promise.reject(new Error("declined")))).rejects.toThrow("declined");
    await expect(press(send(B), { review: chosen(exit) })).rejects.toThrow(AttemptOpenError);
  });

  it("sends nothing when one ended meanwhile", async () => {
    await press(send(B), { route: "wallet", answer: "sent" });
    const exit = await warned(send(B));
    await expect(press(send(B), { review: chosen(exit), over: true })).rejects.toThrow(AttemptEndedError);
    expect(open(send(B))).toHaveLength(0);
  });

  it("opens the wallet's way only for its own refusal, at the revision that one left", async () => {
    await press(send(B), { route: "wallet" });
    const first = await warned(send(B));
    const turn = await press(send(B), { review: chosen(first), answer: "refused" });
    const pay = turn.exit!();
    expect(pay!.revision).not.toBe(first!.revision);
    expect(await press(send(B), { route: "wallet", review: chosen(pay) })).toMatchObject({ earlier: true });
  });

  it("pays nothing when the earlier one ended between the refusal and the choice to pay", async () => {
    await press(send(B), { route: "wallet", answer: "sent" });
    const pay = (await press(send(B), { review: chosen(await warned(send(B))), answer: "refused" })).exit!();
    await expect(press(send(B), { route: "wallet", review: chosen(pay), over: true })).rejects.toThrow(AttemptEndedError);
    expect(open(send(B))).toHaveLength(0);
  });

  it("never pays beside one the relay may still run, and signs at its nonce", async () => {
    await press(send(B));
    const again = await press(send(B), { answer: "refused" });
    expect([again.nonce, again.exit!()]).toEqual([4n, undefined]);
    await expect(press(send(B), { route: "wallet", review: chosen(await warned(send(B), { route: "wallet" })) })).rejects.toThrow(AttemptOpenError);
  });

  it("takes another order of the token down only so, at the nonce the relay's signed", async () => {
    await press(cancel, { reviewed: "0xaa" });
    expect(await warned(cancel)).toBeUndefined();
    const exit = await warned(cancel, { reviewed: "0xbb" });
    await expect(press(cancel, { reviewed: "0xcc", review: chosen(exit) })).rejects.toThrow(AttemptOpenError);
    expect(await press(cancel, { reviewed: "0xbb", review: chosen(exit), nonce: 4n })).toMatchObject({ nonce: 4n });
  });

  it("is for no other call: an order on a contract it doesn't know, copies, a permission taken away, or one it doesn't know", () => {
    const order = encodeFunctionData({ abi: parseAbi(["function executeOrder(address nft, uint256 assetId, uint256 price)"]), functionName: "executeOrder", args: [NFT, 1n, 5n] });
    const toOffer = encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]), functionName: "safeTransferFrom", args: [A, B, 1n, "0x12"] });
    expect([order, issue(A), approve(B, 0n), allow(false), toOffer, "0x12345678" as Hex].map((data) => mayRepeat(call(data), "0xaa"))).toEqual(Array(6).fill(false));
    expect([send(B), approve(B, 1n), allow(true)].map((data) => mayRepeat(call(data)))).toEqual([true, true, true]);
  });

  describe("ending a discount", () => {
    const zero = `0x${"0".repeat(64)}` as Hex;
    const coupon = (expiration: bigint) => ({
      signature: "0x12" as Hex,
      checks: { uses: 1n, expiration, effective: 1n, salt: zero, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: zero, allowedProof: [], externalChecks: [] },
      couponAddress: B,
      data: "0x12" as Hex,
      callerData: "0x" as Hex,
    });
    const end = (...coupons: ReturnType<typeof coupon>[]) => encodeFunctionData({ abi: COUPON_MANAGER_ABI, functionName: "cancelSignature", args: [coupons] } as never);

    it.each([
      ["the one of today", COUPON_MANAGERS.v3[137]!.address, 137, 1, true],
      ["an older one", COUPON_MANAGERS.v2[137]!.address, 137, 1, true],
      ["two at a time", COUPON_MANAGERS.v3[137]!.address, 137, 2, false],
      ["another contract", B, 137, 1, false],
      ["the contract of another network", COUPON_MANAGERS.v3[137]!.address, 80002, 1, false],
    ])("goes again on %s: %s", (_, to, chainId, count, goes) => {
      expect(mayRepeat({ ...call(end(...Array.from({ length: count }, () => coupon(9n)))), to, chainId })).toBe(goes);
    });
  });

  describe("accepting an offer", () => {
    const [V3, V2] = deployedOffChainMarketplaces(137).map(({ address }) => address as Hex) as [Hex, Hex];
    const BID = LEGACY_BID[137]!.address as Hex;
    const zero = `0x${"0".repeat(64)}` as Hex;
    const trade = (uses: bigint, assetType: bigint) => ({
      signer: B,
      signature: "0x12" as Hex,
      checks: { uses, expiration: 9n, effective: 1n, salt: zero, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: zero, allowedProof: [], externalChecks: [] },
      sent: [{ assetType: 1n, contractAddress: B, value: 1n, beneficiary: A, extra: "0x" as Hex }],
      received: [{ assetType, contractAddress: NFT, value: 1n, beneficiary: B, extra: "0x" as Hex }],
    });
    const accept = (...trades: ReturnType<typeof trade>[]) => encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [trades] } as never);
    const hand = (to: Hex, data: Hex) => encodeFunctionData({ abi: parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]), functionName: "safeTransferFrom", args: [A, to, 1n, data] });

    it.each<[string, Hex, Hex, number, boolean]>([
      ["one the newest marketplace takes once", V3, accept(trade(1n, 3n)), 137, true],
      ["one it takes twice", V3, accept(trade(2n, 3n)), 137, false],
      ["two at a time", V3, accept(trade(1n, 3n), trade(1n, 3n)), 137, false],
      ["one for a new copy of an item", V3, accept(trade(1n, 4n)), 137, false],
      ["one on an older marketplace", V2, accept(trade(1n, 3n)), 137, false],
      ["one on another network", V3, accept(trade(1n, 3n)), 1, false],
      ["an older offer, handed over to its contract", NFT, hand(BID, zero), 137, true],
      ["a transfer with data to anyone else", NFT, hand(B, zero), 137, false],
      ["one that names no offer", NFT, hand(BID, "0x12"), 137, false],
    ])("%s: %#", (_, to, data, chainId, may) => expect(mayRepeat({ chainId, from: A, to, data })).toBe(may));
  });
});

it("asks nobody to sign when the storage is full", async () => {
  refuses = () => true;
  let asked = false;
  await expect(inTurn(call(issue(A)), "relay", { review: form(), reads: chain(4n) }, async () => void (asked = true))).rejects.toMatchObject({ name: "AttemptsUnreadableError", missing: "storage" });
  expect(asked).toBe(false);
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
