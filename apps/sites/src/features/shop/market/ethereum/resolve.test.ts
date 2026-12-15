import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RpcError } from "../lib/rpc";
import { broadcastOutcome } from "./chain";
import { liveRecords, localRecordStore, RECORD_TTL_MS, type SendRecord } from "./records";
import { resolveRecord } from "./resolve";
import { fakeChain, installChain, TEST_CHAIN, type FakeChain } from "./testing";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const HASH = `0x${"cd".repeat(32)}` as Hex;
const record: SendRecord = { purchase: "1:name:juanito", step: "buy", hash: HASH, nonce: 4, maxFee: "1", sentAt: 1000 };

describe("resolveRecord", () => {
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
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome, fee: "42000" });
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
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome: "dropped" });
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
      await expect(resolveRecord(TEST_CHAIN, ACCOUNT, record)).resolves.toEqual({ ...record, outcome: "success", fee: "1" });
    });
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
    expect(liveRecords([fresh, { ...record, sentAt: now - RECORD_TTL_MS }, { ...fresh, hash: "0x12" }, { ...fresh, outcome: "maybe" }, null], now)).toEqual([fresh]);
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
