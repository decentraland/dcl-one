import { decodeFunctionData, encodeFunctionResult, getAbiItem, keccak256, parseAbi, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { deployedOffChainMarketplaces, ERC721_ABI, LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { confirmIntent } from "@shop/market/lib/intentProvider";
import { registrarAbi } from "@shop/names/name";
import { NAME_PRICE_WEI } from "@shop/names/name";
import { approveCallData, resetCallData, venueCallData, venueContract, type EthereumPurchaseIntent, type EthereumVenue, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { RpcError } from "../lib/rpc";
import type { SendRecord } from "./records";
import { createEthereumSender, intentPurchaseKey, SendRefusedError } from "./sender";
import { fakeChain, installChain, memoryRecords, queueLock, scriptCall, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { purchaseKey, tradeSignatureKeys, venueOf, type EthereumPurchase } from "./venue";

const NOW = 1_800_000_000_000;
const net = landNetwork(TEST_CHAIN);
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const SELLER = `0x${"b2".repeat(20)}` as Hex;
const TRADES = deployedOffChainMarketplaces(TEST_CHAIN)[0]!.address.toLowerCase();
const LEGACY = LEGACY_MARKETPLACE[TEST_CHAIN]!.address.toLowerCase();
const TRADES_STATE = parseAbi([
  "function paused() view returns (bool)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);
const LEGACY_ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);

function intentFor(account: string, venue: EthereumVenue, amount: bigint): EthereumPurchaseIntent {
  return {
    kind: "ethereumPurchase",
    account,
    chainId: TEST_CHAIN,
    venue,
    approve: { token: MANA, spender: venue.kind === "name" ? venue.controller : venue.marketplace, amount, reset: false },
    fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
  };
}

const nameVenue: EthereumVenue = { kind: "name", controller: net.nameController.toLowerCase(), name: "juanito" };

function requestOf(intent: EthereumPurchaseIntent, step: SendStep, overrides: Partial<SendRequest> = {}): SendRequest {
  return {
    chainId: TEST_CHAIN,
    from: intent.account,
    to: step === "approve" ? intent.approve!.token : venueContract(intent),
    data: step === "approve" ? approveCallData(intent)! : venueCallData(intent),
    value: 0n,
    gas: step === "approve" ? 60_000n : 300_000n,
    maxFeePerGas: 30_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    ...overrides,
  };
}

describe("the Ethereum purchase sender", () => {
  let chain: FakeChain;
  let restore: () => void;
  let signer: ReturnType<typeof testSigner>;
  let records: ReturnType<typeof memoryRecords>;
  let capable: boolean;

  const sender = (lock = queueLock()) =>
    createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => NOW, lock, records, signer: async () => signer, capable: () => capable });

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    records = memoryRecords();
    capable = true;
    scriptCall(chain, net.nameRegistrar, registrarAbi, "available", true);
  });

  afterEach(() => restore());

  const record = (intent: EthereumPurchaseIntent, overrides: Partial<SendRecord>): SendRecord => ({
    purchase: intentPurchaseKey(intent),
    step: "approve",
    hash: `0x${"cd".repeat(32)}`,
    nonce: 3,
    maxFee: "1",
    sentAt: NOW - 1000,
    ...overrides,
  });

  describe("when the approve is sent", () => {
    it("should write its record before broadcasting it, and answer its hash", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      let recordedFirst = false;
      chain.broadcast = (raw) => {
        recordedFirst = records.read(signer.address).some((r) => r.hash === keccak256(raw) && r.outcome === undefined);
        return keccak256(raw);
      };
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve");
      expect(recordedFirst).toBe(true);
      expect(hash).toBe(keccak256(chain.sent[0]!));
      expect(records.read(signer.address)).toEqual([expect.objectContaining({ step: "approve", hash, nonce: 4, maxFee: (60_000n * 30_000_000_000n).toString() })]);
    });

    it("should never take a nonce below one of its own unresolved sends", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { purchase: "1:name:other", nonce: 6, hash: `0x${"ee".repeat(32)}` })]);
      await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve");
      expect(signer.signed[0]!.nonce).toBe(7);
    });
  });

  describe("when a step of the same purchase is still on its way", () => {
    it("should refuse without signing", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { nonce: 4 })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "pending" });
      expect(signer.signed).toEqual([]);
    });

    it("should refuse a new try over an unconfirmed one", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { nonce: 4, sentAt: NOW - 60 * 60 * 1000 })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "pending" });
    });

    it("should let only one of two tabs sign", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const send = sender(queueLock());
      const results = await Promise.allSettled([
        send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve"),
        send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve"),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ reason: "pending" });
      expect(chain.sent).toHaveLength(1);
    });
  });

  describe("when the capability is gone", () => {
    it("should refuse", async () => {
      capable = false;
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "capability" });
    });
  });

  describe("when the venue no longer sells before the approve", () => {
    it("should name a taken NAME", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
      expect(chain.sent).toEqual([]);
    });

    it("should name a trade whose uses are spent as sold", async () => {
      const t = {
        signer: SELLER,
        signature: `0x${"11".repeat(65)}` as Hex,
        checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 3600), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: net.land.toLowerCase() as Hex, value: 7n, beneficiary: signer.address as Hex, extra: "0x" as Hex }],
        received: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n, beneficiary: SELLER, extra: "0x" as Hex }],
      };
      const venue: EthereumVenue = { kind: "trade", marketplace: TRADES, nft: { contract: net.land.toLowerCase(), tokenId: 7n }, trade: t, manaCap: 5n };
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 1n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
      scriptCall(chain, net.land, ERC721_ABI, "ownerOf", SELLER);
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "sold" });
    });

    it.each([0, 1, 2])("should read a trade's uses and cancellation under each generation's key (key %i)", async (index) => {
      const t = {
        signer: SELLER,
        signature: `0x${"11".repeat(65)}` as Hex,
        checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 3600), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: net.land.toLowerCase() as Hex, value: 7n, beneficiary: signer.address as Hex, extra: "0x" as Hex }],
        received: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n, beneficiary: SELLER, extra: "0x" as Hex }],
      };
      const venue: EthereumVenue = { kind: "trade", marketplace: TRADES, nft: { contract: net.land.toLowerCase(), tokenId: 7n }, trade: t, manaCap: 5n };
      const key = tradeSignatureKeys(t, TRADES, TEST_CHAIN)[index]!;
      // Only the one key holds anything, as on chain: every other reads zero.
      const keyed = (fn: "signatureUses" | "cancelledSignatures", hit: unknown, miss: unknown) =>
        chain.calls.set(`${TRADES}:${toFunctionSelector(getAbiItem({ abi: TRADES_STATE, name: fn }) as never)}`, (call) => {
          const [asked] = decodeFunctionData({ abi: TRADES_STATE, data: call.data }).args as readonly [Hex];
          return encodeFunctionResult({ abi: TRADES_STATE, functionName: fn, result: asked === key ? hit : miss } as never);
        });
      for (const [fn, result] of [["paused", false], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
      scriptCall(chain, net.land, ERC721_ABI, "ownerOf", SELLER);
      const intent = intentFor(signer.address, venue, 5n);
      keyed("signatureUses", 1n, 0n);
      keyed("cancelledSignatures", false, false);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "sold" });
      keyed("signatureUses", 0n, 0n);
      keyed("cancelledSignatures", true, false);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should name a gone legacy order as ended, never sold", async () => {
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"00".repeat(32)}`, `0x${"00".repeat(20)}`, `0x${"00".repeat(20)}`, 0n, 0n]);
      const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: net.land.toLowerCase(), tokenId: 7n, price: 5n, fingerprint: null };
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should name an Estate whose composition changed since the review as ended", async () => {
      const estate = net.estate.toLowerCase();
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, estate, 5n, BigInt(NOW / 1000 + 3600)]);
      scriptCall(chain, estate, ERC721_ABI, "ownerOf", SELLER);
      scriptCall(chain, estate, parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"]), "verifyFingerprint", false);
      const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: estate, tokenId: 3n, price: 5n, fingerprint: `0x${"f0".repeat(32)}` };
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should give no cause when the read fails", async () => {
      chain.calls.clear();
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const refusal = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve").catch((e: SendRefusedError) => e);
      expect(refusal).toMatchObject({ reason: "unreadable", cause: null });
    });
  });

  describe("when the step's simulation fails", () => {
    it("should sign nothing, with no cause while the venue still sells", async () => {
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "simulation", cause: null });
      expect(signer.signed).toEqual([]);
    });

    it("should name what the chain shows when the purchase step reverts", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { outcome: "success" })]);
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy")).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
    });

    it("should refuse a step whose estimate no longer fits its gas", async () => {
      chain.estimate = () => 60_001n;
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "fee" });
    });
  });

  describe("when the purchase step comes before its approve was mined", () => {
    it("should refuse it", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy")).rejects.toMatchObject({ reason: "intent" });
    });

    it("should send it once the approve's record is mined", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { outcome: "success" })]);
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy")).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });
  });

  describe("when the allowance is reset first", () => {
    it("should refuse the approve until the reset is mined, then send it", async () => {
      const base = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const intent = { ...base, approve: { ...base.approve!, reset: true } };
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "intent" });
      records.write(signer.address, [record(intent, { step: "reset", outcome: "success" })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should check that the venue still sells before the reset", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      const base = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const intent = { ...base, approve: { ...base.approve!, reset: true } };
      const reset = { ...requestOf(intent, "approve"), data: resetCallData(intent)! };
      await expect(sender()(signer.address, reset, confirmIntent(intent), "reset")).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
    });
  });

  describe("when the wallet signs something else", () => {
    it("should broadcast nothing and keep no record", async () => {
      signer = testSigner((tx) => ({ ...tx, gas: tx.gas + 1n }));
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "signer" });
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });
  });

  describe("when the pool answers", () => {
    it("should mark a definitive refusal as refused, nothing sent", async () => {
      chain.broadcast = () => {
        throw new RpcError("insufficient funds for gas * price + value", -32000);
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve")).rejects.toMatchObject({ reason: "pool" });
      expect(records.read(signer.address)).toEqual([expect.objectContaining({ outcome: "refused" })]);
    });

    it.each([
      ["already known", new RpcError("already known", -32000)],
      ["a server error", new RpcError("RPC eth_sendRawTransaction answered 502", 502)],
      ["a transport failure", new TypeError("fetch failed")],
    ])("should count %s as sent and watch it", async (_, error) => {
      chain.broadcast = () => {
        throw error;
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve");
      const kept = records.read(signer.address);
      expect(kept).toEqual([expect.objectContaining({ hash })]);
      expect(kept[0]).not.toHaveProperty("outcome");
    });
  });
});

describe("the purchase key", () => {
  it("is the same from the page's purchase and from the intent the sender gets", () => {
    const buyer = `0x${"a1".repeat(20)}`;
    const trade = {
      id: "t1",
      contract: TRADES,
      signer: SELLER,
      signature: `0x${"11".repeat(65)}`,
      type: "public_nft_order" as const,
      network: "ETHEREUM" as const,
      chainId: TEST_CHAIN,
      checks: { uses: 1, expiration: NOW + 3_600_000, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 3 as const, contractAddress: net.land, tokenId: "7", extra: "" }],
      received: [{ assetType: 1 as const, contractAddress: MANA, amount: "5", extra: "", beneficiary: SELLER }],
    };
    const purchases: EthereumPurchase[] = [
      { kind: "legacy", order: { contractAddress: net.land.toUpperCase().replace("0X", "0x"), tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "LAND", kind: "LAND" } },
      { kind: "trade", trade, item: { name: "LAND", kind: "LAND" } },
      { kind: "name", name: "JuanITO", item: { name: "JuanITO", kind: "NAME" } },
    ];
    for (const purchase of purchases) {
      const venue = venueOf(purchase, buyer, TEST_CHAIN)!;
      expect(intentPurchaseKey(intentFor(buyer, venue, 5n)), purchase.kind).toBe(purchaseKey(purchase, TEST_CHAIN));
    }
  });

  it("is the same for a token id written with leading zeros and for an address in capitals", () => {
    const buyer = `0x${"a1".repeat(20)}`;
    const padded: EthereumPurchase = { kind: "legacy", order: { contractAddress: net.land, tokenId: "007", price: "5", chainId: TEST_CHAIN }, item: { name: "LAND", kind: "LAND" } };
    const plain: EthereumPurchase = { kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "LAND", kind: "LAND" } };
    const venue = venueOf(padded, buyer, TEST_CHAIN)!;
    expect(purchaseKey(padded, TEST_CHAIN)).toBe(purchaseKey(plain, TEST_CHAIN));
    expect(intentPurchaseKey(intentFor(buyer, venue, 5n))).toBe(purchaseKey(padded, TEST_CHAIN));
    const shouted = { ...venue, nft: venue.kind === "legacy" ? (`0x${venue.nft.slice(2).toUpperCase()}` as `0x${string}`) : "" } as typeof venue;
    expect(intentPurchaseKey(intentFor(buyer, shouted, 5n))).toBe(purchaseKey(padded, TEST_CHAIN));
  });
});
