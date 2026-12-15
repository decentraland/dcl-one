import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RpcError } from "../lib/rpc";
import { broadcastOutcome } from "./chain";
import { liveRecords, localRecordStore, RECORD_TTL_MS, type SendRecord } from "./records";
import { LOST_AFTER_MS, resolveRecords, standingOf } from "./resolve";
import { fakeChain, installChain, TEST_CHAIN, type FakeChain } from "./testing";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const HASH = `0x${"cd".repeat(32)}` as Hex;
const record: SendRecord = { purchase: "1:name:juanito", step: "buy", attempt: "a1", hash: HASH, nonce: 4, maxFee: "1", sentAt: 1000 };
const NOW = 9000;
const OTHER_HASH = `0x${"ef".repeat(32)}` as Hex;

/** One record, resolved alone. */
const resolveRecord = async (chainId: typeof TEST_CHAIN, account: string, one: SendRecord) => (await resolveRecords(chainId, account, [one], NOW))[0];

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

describe("broadcastOutcome", () => {
  it.each<[string, unknown, string]>([
    ["insufficient funds", new RpcError("insufficient funds for gas * price + value", -32000), "refused"],
    ["nonce too low", new RpcError("nonce too low", -32000), "refused"],
    ["intrinsic gas too low", new RpcError("intrinsic gas too low", -32000), "refused"],
    ["an underpriced replacement", new RpcError("replacement transaction underpriced", -32000), "refused"],
    ["already known", new RpcError("already known", -32000), "sent"],
    ["an HTTP error", new RpcError("RPC eth_sendRawTransaction answered 503", 503), "unknown"],
    ["an internal error", new RpcError("internal error", -32603), "unknown"],
    ["a timeout", new DOMException("timed out", "TimeoutError"), "unknown"],
  ])("should sort %s", (_, error, kind) => {
    expect(broadcastOutcome(error).kind).toBe(kind);
  });
});

describe("the send records", () => {
  it("should keep only well-formed records younger than the TTL", () => {
    const now = 10 * RECORD_TTL_MS;
    const fresh = { ...record, sentAt: now - 1 };
    const { attempt: _, ...unattempted } = fresh;
    const bad = [{ ...record, sentAt: now - RECORD_TTL_MS }, { ...fresh, hash: "0x12" }, { ...fresh, outcome: "maybe" }, unattempted, { ...fresh, attempt: "" }, { ...fresh, outcome: "success", settledAt: now - 1 }, { ...fresh, outcome: "dropped" }, { ...fresh, block: "0x1" }, null];
    // One sent before that and settled since is kept: how it ended is news to this browser.
    const settled = { ...record, sentAt: now - RECORD_TTL_MS, outcome: "success" as const, block: "1", settledAt: now - 1 };
    expect(liveRecords([fresh, settled, ...bad], now)).toEqual([fresh, settled]);
  });

  it("should refuse to go on when the browser can't keep a record", () => {
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => null, setItem: () => { throw new Error("quota"); } },
    });
    try {
      expect(() => localRecordStore(() => 2000).write(ACCOUNT, [record])).toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
    }
  });
});
