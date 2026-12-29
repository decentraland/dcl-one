import { afterEach, describe, expect, it, vi } from "vitest";

import { readEthereumFee, readEthereumHeld } from "../../market/ethereum/purchase";
import type { Trade } from "../../market/lib/trades";
import { keptReading, WALLET_FEE_DEADLINE_MS, WALLET_FEE_RECHECK_MS, walletFeeQuery, walletFeeRecheck, type WalletFeePurchase } from "./WalletFee";

vi.mock("../../market/ethereum/purchase", () => ({ readEthereumFee: vi.fn(), readEthereumHeld: vi.fn() }));

const ORDER: WalletFeePurchase = { kind: "legacy", order: { contractAddress: `0x${"AB".repeat(20)}`, tokenId: "7", price: "5000", chainId: 1, marketplaceAddress: `0x${"1".repeat(40)}` }, fingerprint: null };
const TRADE: WalletFeePurchase = { kind: "trade", trade: { id: "trade-1" } as Trade, manaQuote: null };
const BUYER = `0x${"B0".repeat(20)}`;
const OTHER = `0x${"C0".repeat(20)}`;

describe("walletFeeQuery", () => {
  it("should read only on Ethereum, for an account and a purchase", () => {
    expect(walletFeeQuery(ORDER, BUYER, 1).enabled).toBe(true);
    expect(walletFeeQuery(ORDER, BUYER, 11155111).enabled).toBe(true);
    expect(walletFeeQuery(ORDER, BUYER, 137).enabled).toBe(false);
    expect(walletFeeQuery(null, BUYER, 1).enabled).toBe(false);
    expect(walletFeeQuery(ORDER, null, 1).enabled).toBe(false);
  });

  it("should key a reading to its account, in any case, never another's", () => {
    expect(walletFeeQuery(ORDER, BUYER, 1).queryKey).toEqual(walletFeeQuery(ORDER, BUYER.toLowerCase(), 1).queryKey);
    expect(walletFeeQuery(ORDER, BUYER, 1).queryKey).not.toEqual(walletFeeQuery(ORDER, OTHER, 1).queryKey);
  });

  it.each([
    ["price", { ...ORDER, order: { ...ORDER.order, price: "6000" } }],
    ["token", { ...ORDER, order: { ...ORDER.order, tokenId: "8" } }],
    ["Estate fingerprint", { ...ORDER, fingerprint: `0x${"cd".repeat(32)}` }],
    ["chain", null],
  ] as const)("should key an order apart by its %s", (_, other) => {
    const base = walletFeeQuery(ORDER, BUYER, 1).queryKey;
    expect(other === null ? walletFeeQuery(ORDER, BUYER, 11155111).queryKey : walletFeeQuery(other as WalletFeePurchase, BUYER, 1).queryKey).not.toEqual(base);
  });

  it("should key a trade by its own id", () => {
    expect(walletFeeQuery(TRADE, BUYER, 1).queryKey).not.toEqual(walletFeeQuery({ ...TRADE, trade: { id: "trade-2" } as Trade } as WalletFeePurchase, BUYER, 1).queryKey);
  });
});

describe("walletFeeQuery's read", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should count a node that doesn't answer in time as unread, so Buy never waits longer", async () => {
    vi.useFakeTimers();
    vi.mocked(readEthereumFee).mockReturnValue(new Promise(() => {}));
    const read = walletFeeQuery(ORDER, BUYER, 1).queryFn();
    await vi.advanceTimersByTimeAsync(WALLET_FEE_DEADLINE_MS - 1);
    let settled: unknown = "pending";
    void read.then((value) => (settled = value));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeNull();
  });

  it("should give what was read in time, and read a failure as unread", async () => {
    const told = { likelyFee: 5n, maxFee: 9n, balance: 4n };
    vi.mocked(readEthereumFee).mockResolvedValueOnce(told);
    expect(await walletFeeQuery(ORDER, BUYER, 1).queryFn()).toEqual(told);
    vi.mocked(readEthereumFee).mockRejectedValueOnce(new Error("venue unreadable"));
    expect(await walletFeeQuery(ORDER, BUYER, 1).queryFn()).toBeNull();
  });

  it("should read the purchase for that account and chain", async () => {
    vi.mocked(readEthereumFee).mockResolvedValueOnce(null);
    await walletFeeQuery(ORDER, BUYER, 1).queryFn();
    expect(readEthereumFee).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "legacy", order: ORDER.order }), BUYER, 1, expect.any(Function));
  });

  it("should read the account's ETH alone for that account and chain, and count one not told in time, or failed, as unread", async () => {
    vi.mocked(readEthereumHeld).mockResolvedValueOnce(7n);
    expect(await walletFeeQuery(ORDER, BUYER, 1).held()).toBe(7n);
    expect(readEthereumHeld).toHaveBeenLastCalledWith(BUYER, 1, expect.any(Function));
    vi.mocked(readEthereumHeld).mockRejectedValueOnce(new Error("node down"));
    expect(await walletFeeQuery(ORDER, BUYER, 1).held()).toBeNull();
    vi.useFakeTimers();
    vi.mocked(readEthereumHeld).mockReturnValueOnce(new Promise(() => {}));
    let settled: unknown = "pending";
    void walletFeeQuery(ORDER, BUYER, 1).held().then((value) => (settled = value));
    await vi.advanceTimersByTimeAsync(WALLET_FEE_DEADLINE_MS);
    expect(settled).toBeNull();
  });
});

describe("walletFeeRecheck", () => {
  it("should read again while the ETH falls short of the likely fee, and not otherwise", () => {
    expect(walletFeeRecheck({ likelyFee: 5n, maxFee: 9n, balance: 4n })).toBe(WALLET_FEE_RECHECK_MS);
    expect(walletFeeRecheck({ likelyFee: 5n, maxFee: 9n, balance: 5n })).toBe(false);
    expect(walletFeeRecheck({ likelyFee: 5n, maxFee: 9n, balance: null })).toBe(false);
    expect(walletFeeRecheck(null)).toBe(false);
    expect(walletFeeRecheck(undefined)).toBe(false);
  });
});

describe("keptReading", () => {
  const short = { likelyFee: 5n, maxFee: 9n, balance: 4n };

  it("should keep a shortfall it knew, and its reading again, when a reading again can't tell the ETH and nor can the ETH read alone", () => {
    expect(keptReading(null, short)).toEqual(short);
    expect(keptReading(null, short, null)).toEqual(short);
    expect(walletFeeRecheck(keptReading(null, short))).toBe(WALLET_FEE_RECHECK_MS);
  });

  it("should set the fee a reading again told, when only its ETH can't be told, against the last balance or the ETH read alone", () => {
    expect(keptReading({ likelyFee: 6n, maxFee: 9n, balance: null }, short)).toEqual({ likelyFee: 6n, maxFee: 9n, balance: 4n });
    expect(keptReading({ likelyFee: 6n, maxFee: 9n, balance: null }, short, 6n)).toEqual({ likelyFee: 6n, maxFee: 9n, balance: 6n });
  });

  it("should set the ETH read alone against the last fee when a reading again can't tell the fee, so ETH that arrives lets Buy go", () => {
    expect(keptReading(null, short, 3n)).toEqual({ likelyFee: 5n, maxFee: 9n, balance: 3n });
    expect(walletFeeRecheck(keptReading(null, short, 3n))).toBe(WALLET_FEE_RECHECK_MS);
    const arrived = keptReading(null, short, 5n);
    expect(arrived).toEqual({ likelyFee: 5n, maxFee: 9n, balance: 5n });
    expect(walletFeeRecheck(arrived)).toBe(false);
  });

  it("should tell nothing, as on a first reading, once the account has code", () => {
    expect(keptReading(null, short, "not-its-own")).toBeNull();
    expect(keptReading({ likelyFee: 6n, maxFee: 9n, balance: null }, short, "not-its-own")).toBeNull();
  });

  it("should take any reading that tells the ETH, short or not", () => {
    const funded = { likelyFee: 5n, maxFee: 9n, balance: 5n };
    expect(keptReading(funded, short)).toBe(funded);
    const shorter = { likelyFee: 5n, maxFee: 9n, balance: 1n };
    expect(keptReading(shorter, short)).toBe(shorter);
  });

  it("should leave a reading that can't tell as it is when none before was short, so Buy works as before", () => {
    expect(keptReading(null, undefined)).toBeNull();
    expect(keptReading(null, null)).toBeNull();
    expect(keptReading(null, { likelyFee: 5n, maxFee: 9n, balance: 5n })).toBeNull();
    const untold = { likelyFee: 5n, maxFee: 9n, balance: null };
    expect(keptReading(untold, undefined)).toBe(untold);
    expect(keptReading(null, { likelyFee: 5n, maxFee: 9n, balance: 5n }, 1n)).toBeNull();
  });
});
