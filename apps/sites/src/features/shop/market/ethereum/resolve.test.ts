import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RpcError } from "../lib/rpc";
import { broadcastOutcome } from "./chain";
import { liveRecords, localRecordStore, RECORD_TTL_MS, RecordsUnreadableError, settleRecords, type SendRecord } from "./records";
import { LOST_AFTER_MS, nonceFor, resolveRecords, rivalOf, standingOf } from "./resolve";
import { fakeChain, installChain, TEST_CHAIN, type FakeChain } from "./testing";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const HASH = `0x${"cd".repeat(32)}` as Hex;
const record: SendRecord = { purchase: "1:name:juanito", step: "buy", attempt: "a1", hash: HASH, nonce: 4, maxFee: "1", sentAt: 1000 };
const NOW = 9000;
const OTHER_HASH = `0x${"ef".repeat(32)}` as Hex;

/** One record, resolved alone. */
const resolveRecord = async (chainId: typeof TEST_CHAIN, account: string, one: SendRecord) => (await resolveRecords(chainId, account, [one], NOW))[0];

describe("rivalOf", () => {
  let chain: FakeChain;
  let restore: () => void;
  const LAND = `0x${"1a".repeat(20)}`;
  const accepts = (offer: string, id = 7) => `${TEST_CHAIN}:action:acceptOffer:0x${"7a".repeat(20)}:${LAND}:${id}:0x${offer.repeat(32)}`;
  const gives = `${TEST_CHAIN}:transfer:${LAND}:7:0x${"bb".repeat(20)}`;
  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    chain.minedNonce = 4n;
    chain.pendingNonce = 4;
  });
  afterEach(() => restore());
  const rival = (over: Partial<SendRecord>, purchase = accepts("01"), now = 1000) => rivalOf(TEST_CHAIN, ACCOUNT, [{ ...record, ...over }], purchase, now);

  it("should find another send of the token the network has, or may be getting now", async () => {
    expect(await rival({ purchase: accepts("02") })).toEqual({ hash: HASH, earlierTransfer: false });
    expect(await rival({ purchase: gives })).toEqual({ hash: HASH, earlierTransfer: true });
    expect(await rival({ purchase: accepts("02") }, gives)).toEqual({ hash: HASH, earlierTransfer: false });
    chain.pendingNonce = 5;
    expect(await rival({ purchase: accepts("02") }, accepts("01"), 1000 + LOST_AFTER_MS)).toEqual({ hash: HASH, earlierTransfer: false });
  });

  it("should find none once it ended, or was lost at the nonce this one takes", async () => {
    expect(await rival({ purchase: accepts("02") }, accepts("01"), 1000 + LOST_AFTER_MS)).toBeNull();
    chain.receipts.set(HASH, { status: 1, gasUsed: 1n, price: 1n, block: 99n });
    expect(await rival({ purchase: accepts("02") })).toBeNull();
  });

  it.each([
    ["this one's own", accepts("01")],
    ["another token's", accepts("02", 77)],
    ["a removal's", `${TEST_CHAIN}:action:unlist:0x${"7a".repeat(20)}:0x${"02".repeat(32)}`],
    ["a purchase's", `${TEST_CHAIN}:name:juanito`],
    ["another chain's", accepts("02").replace(`${TEST_CHAIN}:`, "77:")],
  ])("should not count %s", async (_, purchase) => {
    expect(await rival({ purchase })).toBeNull();
  });
});

describe("resolveRecords", () => {
  let chain: FakeChain;
  let restore: () => void;

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => restore());

  describe("when the transaction was mined", () => {
    it.each([
      [1, "success"],
      [0, "reverted"],
    ] as const)("should read status %s as %s, with its fee", async (status, outcome) => {
      chain.receipts.set(HASH, { status, gasUsed: 21_000n, price: 2n, block: 99n });
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome, fee: "42000", block: "99", settledAt: NOW });
    });
  });

  describe("when there is no receipt and the nonce is not used", () => {
    it("should leave it on its way", async () => {
      chain.minedNonce = 4n;
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toBe(record);
    });
  });

  describe("when the nonce is used and a node at the pinned block has no receipt", () => {
    it("should read it as dropped", async () => {
      chain.minedNonce = 5n;
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome: "dropped", settledAt: NOW });
    });
  });

  describe("when the node answering the second read lags behind the pinned block", () => {
    it("should leave it on its way rather than call a mined purchase dropped", async () => {
      chain.minedNonce = 5n;
      chain.headAnswers = [100n, 99n];
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toBe(record);
    });
  });

  describe("when the receipt shows up on the second read", () => {
    it("should take it", async () => {
      chain.minedNonce = 5n;
      let reads = 0;
      const original = chain.receipts;
      chain.receipts = new Proxy(original, {
        get(target, key) {
          if (key === "get") return (hash: string) => (++reads > 1 ? { status: 1 as const, gasUsed: 1n, price: 1n, block: 100n } : target.get(hash));
          return Reflect.get(target, key);
        },
      });
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome: "success", fee: "1", block: "100", settledAt: NOW });
    });
  });

  describe("when the nonce was used only in the last few blocks", () => {
    it("should wait before it calls the step dropped, for a node that lags by less", async () => {
      chain.minedNonceAt = (block) => (block >= 96n ? 5n : 4n);
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toBe(record);
      chain.minedNonceAt = (block) => (block >= 95n ? 5n : 4n);
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome: "dropped", settledAt: NOW });
    });
  });

  describe("when two records share a nonce", () => {
    const replacement: SendRecord = { ...record, hash: OTHER_HASH, attempt: "a2", sentAt: 2000 };

    it("should drop the other at once when one is mined, whichever it is", async () => {
      for (const [mined, dropped] of [[record, replacement], [replacement, record]] as const) {
        chain.receipts.clear();
        chain.receipts.set(mined.hash, { status: 1, gasUsed: 1n, price: 1n, block: 100n });
        const settled = await resolveRecords(TEST_CHAIN, ACCOUNT, [record, replacement], NOW);
        expect(settled.find((r) => r.hash === mined.hash)?.outcome).toBe("success");
        expect(settled.find((r) => r.hash === dropped.hash)?.outcome).toBe("dropped");
      }
      expect(chain.asked).not.toContain("eth_getTransactionCount");
    });

    it("should drop one left open next to one already settled", async () => {
      const settled = await resolveRecords(TEST_CHAIN, ACCOUNT, [record, { ...replacement, outcome: "success", block: "100", settledAt: NOW }], NOW);
      expect(settled[0]?.outcome).toBe("dropped");
    });

    it("should leave another chain's record at that nonce alone", async () => {
      chain.receipts.set(HASH, { status: 1, gasUsed: 1n, price: 1n, block: 100n });
      const elsewhere = { ...replacement, purchase: "11155111:name:juanito" };
      const settled = await resolveRecords(TEST_CHAIN, ACCOUNT, [record, elsewhere], NOW);
      expect(settled[1]).toBe(elsewhere);
    });
  });
});

describe("standingOf", () => {
  let chain: FakeChain;
  let restore: () => void;

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => restore());

  it("should read a step the node doesn't know as reaching it, then as lost", async () => {
    await expect(standingOf(TEST_CHAIN, record, 4, record.sentAt + LOST_AFTER_MS - 1)).resolves.toBe("reaching");
    await expect(standingOf(TEST_CHAIN, record, 4, record.sentAt + LOST_AFTER_MS)).resolves.toBe("lost");
  });

  it("should read one in the pool, or whose nonce is used, as known however old", async () => {
    await expect(standingOf(TEST_CHAIN, record, 5, record.sentAt + LOST_AFTER_MS)).resolves.toBe("known");
    chain.known.add(HASH);
    await expect(standingOf(TEST_CHAIN, record, 4, record.sentAt + LOST_AFTER_MS)).resolves.toBe("known");
  });
});

describe("nonceFor", () => {
  let chain: FakeChain;
  let restore: () => void;
  const TOKEN = `${TEST_CHAIN}:transfer:0x${"1a".repeat(20)}:7:`;
  const TO_B = `${TOKEN}0x${"bb".repeat(20)}`;
  const TO_C = `${TOKEN}0x${"cc".repeat(20)}`;
  const CANCEL = `${TEST_CHAIN}:cancel:0x${"7a".repeat(20)}:0x${"ca".repeat(32)}`;
  const at = (purchase: string, nonce: number, hash: Hex): SendRecord => ({ purchase, step: "buy", attempt: purchase, hash, nonce, maxFee: "1", sentAt: NOW - LOST_AFTER_MS });
  /** An offer's cancel at 4 the node lost, and B's transfer at 5, above it. */
  const cancel = at(CANCEL, 4, HASH);
  const toB = at(TO_B, 5, OTHER_HASH);

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => restore());

  it("should hold a transfer to somebody else at the lost step's nonce, whether the node still has the earlier one or not", async () => {
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [cancel, toB], TO_C, NOW)).resolves.toEqual({ kind: "behind", hash: OTHER_HASH, earlierTransfer: true });
    chain.known.add(OTHER_HASH);
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [cancel, toB], TO_C, NOW)).resolves.toEqual({ kind: "behind", hash: OTHER_HASH, earlierTransfer: true });
  });

  it("should let the cancel, a purchase or another token's transfer take that nonce, which settles the earlier one", async () => {
    chain.known.add(OTHER_HASH);
    for (const purchase of [CANCEL, `${TEST_CHAIN}:name:juanito`, `${TEST_CHAIN}:transfer:0x${"1a".repeat(20)}:8:0x${"cc".repeat(20)}`])
      await expect(nonceFor(TEST_CHAIN, ACCOUNT, [cancel, toB], purchase, NOW)).resolves.toEqual({ kind: "free", nonce: 4 });
  });

  it("should let it take the very nonce of an earlier one the node lost: only one of the two is mined there", async () => {
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [at(TO_B, 4, OTHER_HASH)], TO_C, NOW)).resolves.toEqual({ kind: "free", nonce: 4 });
    // Once the nonce below is used, B's own is the one it takes.
    chain.pendingNonce = 5;
    chain.minedNonce = 5n;
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [{ ...cancel, outcome: "success", block: "90", settledAt: NOW }, toB], TO_C, NOW)).resolves.toEqual({ kind: "free", nonce: 5 });
  });

  it("should hold it behind one lost below the nonce it takes, which can still win that nonce", async () => {
    // A node whose answers disagree: it knows another purchase's step at 4, while its pending count says 4.
    chain.known.add(HASH);
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [at(TO_B, 4, OTHER_HASH), at(`${TEST_CHAIN}:name:juanito`, 4, HASH)], TO_C, NOW)).resolves.toEqual({ kind: "behind", hash: OTHER_HASH, earlierTransfer: true });
  });

  it("should hold an acceptance and any other send of its token behind each other, in every order", async () => {
    const accepts = (offer: string) => `${TEST_CHAIN}:action:acceptOffer:0x${"7a".repeat(20)}:0x${"1a".repeat(20)}:7:0x${offer.repeat(32)}`;
    const [one, another] = [accepts("01"), accepts("02")];
    chain.pendingNonce = 6;
    for (const [open, next, earlierTransfer] of [[one, another, false], [another, one, false], [TO_B, one, true], [one, TO_B, false]] as const)
      await expect(nonceFor(TEST_CHAIN, ACCOUNT, [at(open, 5, OTHER_HASH)], next, NOW)).resolves.toEqual({ kind: "behind", hash: OTHER_HASH, earlierTransfer });
    // Another token's goes, and so does anything else.
    for (const next of [one.replace(":7:", ":8:"), CANCEL]) await expect(nonceFor(TEST_CHAIN, ACCOUNT, [at(another, 5, OTHER_HASH)], next, NOW)).resolves.toEqual({ kind: "free", nonce: 6 });
  });

  it("should say which wait is for an earlier transfer, and which for another purchase", async () => {
    chain.pendingNonce = 6;
    const purchase = at(`${TEST_CHAIN}:name:juanito`, 4, HASH);
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [purchase], TO_C, NOW)).resolves.toEqual({ kind: "behind", hash: HASH, earlierTransfer: false });
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [purchase, toB], TO_C, NOW)).resolves.toEqual({ kind: "behind", hash: OTHER_HASH, earlierTransfer: true });
    // Its own steps keep today's rule.
    await expect(nonceFor(TEST_CHAIN, ACCOUNT, [toB], TO_B, NOW)).resolves.toEqual({ kind: "taken" });
  });
});

describe("broadcastOutcome", () => {
  it.each<[string, unknown, string]>([
    ["insufficient funds", new RpcError("insufficient funds for gas * price + value", -32000), "refused"],
    ["nonce too low", new RpcError("nonce too low", -32000), "refused"],
    ["intrinsic gas too low", new RpcError("intrinsic gas too low", -32000), "refused"],
    ["an underpriced replacement", new RpcError("replacement transaction underpriced", -32000), "refused"],
    ["already known", new RpcError("already known", -32000), "sent"],
    ["a known transaction", new RpcError("known transaction: 0xab", -32000), "sent"],
    ["an unknown one", new RpcError("unknown transaction type", -32000), "unknown"],
    ["an HTTP error", new RpcError("RPC eth_sendRawTransaction answered 503", 503), "unknown"],
    ["an internal error", new RpcError("internal error", -32603), "unknown"],
    ["a timeout", new DOMException("timed out", "TimeoutError"), "unknown"],
  ])("should sort %s", (_, error, kind) => {
    expect(broadcastOutcome(error).kind).toBe(kind);
  });
});

describe("the send records", () => {
  const now = 10 * RECORD_TTL_MS;
  const fresh: SendRecord = { ...record, sentAt: now - 1 };
  const KEY = `dcl:shop:eth-sends:v1:${ACCOUNT}`;
  const original = globalThis.localStorage;
  const useStorage = (value: unknown) => Object.defineProperty(globalThis, "localStorage", { configurable: true, value });
  /** A storage that works, over `data`. */
  const working = (data: Map<string, string>) => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });

  afterEach(() => void useStorage(original));

  it("should keep the records younger than the TTL, counted from how they ended once known", () => {
    // One sent before that and settled since is kept: how it ended is news to this browser.
    const settled = { ...record, sentAt: now - RECORD_TTL_MS, outcome: "success" as const, block: "1", settledAt: now - 1 };
    expect(liveRecords([fresh, settled, { ...record, sentAt: now - RECORD_TTL_MS }], now)).toEqual([fresh, settled]);
  });

  const { attempt: _, ...unattempted } = fresh;
  it.each([
    ["a hash that is none", { ...fresh, hash: "0x12" }],
    ["an unknown outcome", { ...fresh, outcome: "maybe" }],
    ["no attempt", unattempted],
    ["an empty attempt", { ...fresh, attempt: "" }],
    ["a success without its block", { ...fresh, outcome: "success", settledAt: now - 1 }],
    ["an outcome without when it was learned", { ...fresh, outcome: "dropped" }],
    ["a block that is no number", { ...fresh, block: "0x1" }],
    ["a price that is no number", { ...fresh, price: "1.5" }],
    ["nothing", null],
  ])("should not read past an entry with %s: it could be a step on its way", (_name, bad) => {
    expect(() => liveRecords([fresh, bad], now)).toThrow(RecordsUnreadableError);
  });

  it("should leave out an entry it can't read once it is too old to matter", () => {
    expect(liveRecords([fresh, { ...fresh, hash: "0x12", sentAt: now - RECORD_TTL_MS }], now)).toEqual([fresh]);
  });

  it("should read only a missing key as an empty history", () => {
    const data = new Map<string, string>();
    useStorage(working(data));
    const store = localRecordStore(() => now);
    expect(store.read(ACCOUNT)).toEqual([]);
    store.write(ACCOUNT, [fresh]);
    expect(store.read(ACCOUNT)).toEqual([fresh]);
    for (const bad of ["{", "", "null", "{}", `"[]"`]) {
      data.set(KEY, bad);
      expect(() => store.read(ACCOUNT), bad).toThrow(RecordsUnreadableError);
      expect(localRecordStore(() => now).show(ACCOUNT)).toEqual([]);
      expect(store.show(ACCOUNT), bad).toEqual([fresh]);
      expect(data.get(KEY)).toBe(bad);
    }
  });

  it("should still know, until the page is closed, what it read or wrote and the browser lost", () => {
    const data = new Map<string, string>();
    useStorage(working(data));
    const other = { ...fresh, hash: `0x${"0b".repeat(32)}` as const };
    const writer = localRecordStore(() => now);
    writer.write(ACCOUNT, [fresh]);
    const reader = localRecordStore(() => now);
    expect(reader.show(ACCOUNT.toUpperCase().replace("0X", "0x"))).toEqual([fresh]);
    data.clear();
    for (const store of [writer, reader]) {
      expect(store.read(ACCOUNT)).toEqual([fresh]);
      expect(store.show(ACCOUNT)).toEqual([fresh]);
      expect(store.read(`0x${"b2".repeat(20)}`)).toEqual([]);
    }
    expect(localRecordStore(() => now).read(ACCOUNT)).toEqual([]);
    // Another tab wrote since: what is kept counts, with what it lacks, and a settle keeps it all again.
    data.set(KEY, JSON.stringify([other]));
    expect(reader.read(ACCOUNT)).toEqual([other, fresh]);
    settleRecords(reader, ACCOUNT, [{ ...fresh, outcome: "dropped", settledAt: now }]);
    expect(JSON.parse(data.get(KEY)!)).toEqual([other, { ...fresh, outcome: "dropped", settledAt: now }]);
  });

  it("should take what is kept over what it saw before, and forget what is too old to matter", () => {
    const data = new Map<string, string>();
    useStorage(working(data));
    let clock = now;
    const store = localRecordStore(() => clock);
    store.write(ACCOUNT, [fresh]);
    const settled = { ...fresh, outcome: "success" as const, block: "1", settledAt: now };
    data.set(KEY, JSON.stringify([settled]));
    expect(store.read(ACCOUNT)).toEqual([settled]);
    data.clear();
    expect(store.read(ACCOUNT)).toEqual([settled]);
    clock = now + RECORD_TTL_MS;
    expect(store.read(ACCOUNT)).toEqual([]);
  });

  it("should show the records it can read beside one it can't, and settle none of them", () => {
    const held = JSON.stringify([fresh, { ...fresh, hash: "0x12" }]);
    const data = new Map([[KEY, held]]);
    useStorage(working(data));
    const store = localRecordStore(() => now);
    expect(store.show(ACCOUNT)).toEqual([fresh]);
    expect(() => store.read(ACCOUNT)).toThrow(RecordsUnreadableError);
    expect(() => settleRecords(store, ACCOUNT, [{ ...fresh, outcome: "dropped", settledAt: now }])).toThrow(RecordsUnreadableError);
    expect(data.get(KEY)).toBe(held);
  });

  it("should never write a record it wouldn't read back", () => {
    const data = new Map<string, string>();
    useStorage(working(data));
    expect(() => localRecordStore(() => now).write(ACCOUNT, [{ ...fresh, attempt: "" }])).toThrow(RecordsUnreadableError);
    expect(() => localRecordStore(() => now).write(ACCOUNT, [{ ...fresh, token: 7 as never }])).toThrow(RecordsUnreadableError);
    expect(() => localRecordStore(() => now).write(ACCOUNT, [{ ...fresh, dismissed: "yes" as never }])).toThrow(RecordsUnreadableError);
    expect(() => localRecordStore(() => now).write(ACCOUNT, [{ ...fresh, removed: "7" }])).toThrow(RecordsUnreadableError);
    expect(data.size).toBe(0);
  });

  // As builds have written them, letter for letter. One that stops reading locks its account out of sending.
  it.each([
    ["on its way", `{"purchase":"1:name:juanito","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"8400000000000000","sentAt":1800000000000}`],
    ["a success", `{"purchase":"1:legacy:0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d:7","step":"approve","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"outcome":"success","settledAt":1800000012000,"block":"26635278","fee":"510928000000000"}`],
    ["a revert", `{"purchase":"1:name:juanito","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"outcome":"reverted","settledAt":1800000012000,"block":"26635278","fee":"510928000000000"}`],
    ["a dropped step", `{"purchase":"1:name:juanito","step":"reset","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"outcome":"dropped","settledAt":1800000012000}`],
    ["a success with the price its review showed", `{"purchase":"1:name:juanito","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"price":"100000000000000000000","outcome":"success","settledAt":1800000012000,"block":"26635278"}`],
    ["a trade with its token", `{"purchase":"1:trade:0x0f11e2b1d5b4a0ad3ba0a0a0a0a0a0a0a0a041cd:0xaa","token":"0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d:7","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000}`],
    ["a lost step that was dismissed", `{"purchase":"1:name:juanito","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"dismissed":true}`],
    ["the removal of an older listing, with the one its receipt names", `{"purchase":"1:action:removeOrder:0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d:7:${HASH}","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"outcome":"success","settledAt":1800000012000,"block":"26635278","fee":"5109280000","removed":"${HASH}"}`],
    ["a refused step", `{"purchase":"1:name:juanito","step":"buy","attempt":"0f","hash":"${HASH}","nonce":4,"maxFee":"1","sentAt":1800000000000,"outcome":"refused"}`],
  ])("should still read a v1 record of %s", (_name, kept) => {
    useStorage(working(new Map([[KEY, `[${kept}]`]])));
    expect(localRecordStore(() => 1_800_000_060_000).read(ACCOUNT)).toEqual([JSON.parse(kept)]);
  });

  it.each<[string, unknown]>([
    ["there is no storage", undefined],
    ["a write throws", { getItem: () => null, setItem: () => { throw new Error("quota"); } }],
    ["a write keeps nothing", { getItem: () => null, setItem: () => {} }],
  ])("should not take a record for kept when %s", (_name, storage) => {
    useStorage(storage);
    expect(() => localRecordStore(() => now).write(ACCOUNT, [fresh])).toThrow();
  });

  it("should not read a storage that can't be read as empty", () => {
    for (const storage of [undefined, { getItem: () => { throw new Error("blocked"); }, setItem: () => {} }]) {
      useStorage(storage);
      expect(() => localRecordStore(() => now).read(ACCOUNT)).toThrow();
    }
  });
});
