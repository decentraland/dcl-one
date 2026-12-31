import { noteHead } from "@web-core/shop-rpc";
import { decodeFunctionData, encodeFunctionResult, getAbiItem, keccak256, parseAbi, toFunctionSelector, type Hex } from "viem";
import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WalletError } from "@/data/lib/auth/wallet";
import { landNetwork } from "@shop/land/contracts";
import { deployedOffChainMarketplaces, ERC721_ABI, LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { confirmIntent } from "@shop/market/lib/intentProvider";
import { registrarAbi } from "@shop/names/name";
import { NAME_PRICE_WEI } from "@shop/names/name";
import { approveCallData, resetCallData, venueCallData, venueContract, type EthereumPurchaseIntent, type EthereumVenue, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { ReviewEndedError } from "@shop/model/review";
import { RpcError } from "../lib/rpc";
import { RPC_DEADLINE_MS } from "./chain";
import { SendLockUnavailableError } from "./lock";
import { localRecordStore, type SendRecord } from "./records";
import { LOST_AFTER_MS } from "./resolve";
import { createEthereumSender, SendRefusedError, SIGNER_DEADLINE_MS } from "./sender";
import { ERC20_READS, fakeChain, fakeMagic, installChain, memoryRecords, queueLock, scriptCall, scriptSeller, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { magicSigner, resetMagicForTests, setMagicConnectForTests } from "./magic";
import { sameEthereumWallet, type EthereumWallet } from "./capability";
import { createWalletSigner } from "./wallets";
import { intentPurchaseKey, purchaseKey, tradeSignatureKeys, venueOf, type EthereumPurchase } from "./venue";

// What happens while the sender checks a signature: viem's own recovery, after a hook a test may set.
const recovering = vi.hoisted(() => ({ hook: null as null | (() => void) }));
vi.mock("viem", async (original) => {
  const viem = await original<typeof import("viem")>();
  return { ...viem, recoverTransactionAddress: (async (...args) => (recovering.hook?.(), viem.recoverTransactionAddress(...args))) as typeof viem.recoverTransactionAddress };
});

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
    approve: { token: MANA, spender: venueContract({ venue }), amount, reset: false },
    fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
    clock: venue.kind === "trade" ? { chain: BigInt(NOW / 1000), device: NOW } : null,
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

const LIVE = () => true;
/** A record as this browser keeps it. */
const V1 = { sent: { purchase: "1:name:other", step: "buy", attempt: "a1", hash: `0x${"ee".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: NOW - 1000 } };

describe("the Ethereum purchase sender", () => {
  let chain: FakeChain;
  let restore: () => void;
  let signer: ReturnType<typeof testSigner>;
  let records: ReturnType<typeof memoryRecords>;
  let holds: boolean;
  let clock: number;
  let slept: number;

  const sender = (lock = queueLock()) =>
    createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => void slept++, lock, records, signer: async () => signer, held: () => holds });

  /** The transaction `hash` is mined now: its receipt, and the account's counts past it. */
  const mine = (hash: Hex) => {
    chain.receipts.set(hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
    chain.minedNonce += 1n;
    chain.pendingNonce += 1;
  };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    records = memoryRecords();
    holds = true;
    clock = NOW;
    slept = 0;
    scriptCall(chain, net.nameRegistrar, registrarAbi, "available", true);
    scriptCall(chain, net.estate, parseAbi(["function getEstateSize(uint256) view returns (uint256)"]), "getEstateSize", 2n);
  });

  afterEach(() => {
    restore();
    recovering.hook = null;
  });

  const record = (intent: EthereumPurchaseIntent, overrides: Partial<SendRecord>): SendRecord => ({
    purchase: intentPurchaseKey(intent),
    step: "approve",
    attempt: "earlier",
    hash: `0x${"cd".repeat(32)}`,
    nonce: 3,
    maxFee: "1",
    sentAt: NOW - 1000,
    ...(overrides.outcome === "success" ? { block: "90", settledAt: NOW - 500 } : {}),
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
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(recordedFirst).toBe(true);
      expect(hash).toBe(keccak256(chain.sent[0]!));
      expect(records.read(signer.address)).toEqual([expect.objectContaining({ step: "approve", hash, nonce: 4, maxFee: (60_000n * 30_000_000_000n).toString() })]);
    });

    it("should keep one attempt for the steps of one confirmation, and another for the next", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const confirmed = confirmIntent(intent);
      const send = sender();
      mine(await send(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE));
      mine(await send(signer.address, requestOf(intent, "buy"), confirmed, "buy", LIVE));
      mine(await send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE));
      const [first, second, third] = records.read(signer.address);
      expect(first!.attempt).toBe(second!.attempt);
      expect(third!.attempt).not.toBe(first!.attempt);
    });
  });

  describe("when a token is given away in the place of a lost transfer to somebody else", () => {
    const LAND = net.land.toLowerCase();
    const TO = `0x${"d4".repeat(20)}`;
    const FIRST = { maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_001n };
    const give = (to = TO): EthereumPurchaseIntent => ({
      ...intentFor(signer.address, { kind: "transfer", contract: LAND, tokenId: 7n, to, fingerprint: null, record: false }, 0n),
      approve: null,
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gas: { approve: null, buy: 300_000n } },
    });
    const send = (over: Partial<SendRequest>) => {
      const intent = give();
      return sender()(signer.address, requestOf(intent, "buy", over), confirmIntent(intent), "buy", LIVE);
    };
    beforeEach(() => {
      scriptCall(chain, LAND, ERC721_ABI, "ownerOf", signer.address);
      const lost = record(give(`0x${"e5".repeat(20)}`), { step: "buy", nonce: 4, sentAt: NOW - LOST_AFTER_MS, feePerGas: FIRST.maxFeePerGas.toString(), tipPerGas: FIRST.maxPriorityFeePerGas.toString() });
      records.write(signer.address, [lost]);
    });

    it.each([
      ["the most per gas", { maxFeePerGas: 22_499_999_999n, maxPriorityFeePerGas: 1_125_000_002n }],
      ["the tip", { maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_001n }],
    ])("should not sign one that raises %s by less than an eighth", async (_, fees) => {
      await expect(send(fees)).rejects.toMatchObject({ reason: "fee" });
      expect(signer.signed).toEqual([]);
    });

    it("should hold it to the same over an offer's acceptance that the network lost", async () => {
      const [lost] = records.read(signer.address);
      records.write(signer.address, [{ ...lost!, purchase: `${TEST_CHAIN}:action:acceptOffer:${TRADES}:${LAND}:7:0x${"ab".repeat(32)}` }]);
      await expect(send({ maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_001n })).rejects.toMatchObject({ reason: "fee" });
      expect(signer.signed).toEqual([]);
      await send({ maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_002n });
      expect(signer.signed.at(-1)).toMatchObject({ nonce: 4 });
    });

    it("should send one that raises both by an eighth, at the same nonce", async () => {
      await send({ maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_002n });
      expect(signer.signed).toEqual([expect.objectContaining({ nonce: 4 })]);
    });

    it("should still let another send of the account take that nonce when the lost tries can't be outbid", async () => {
      // An eighth more than this tip is past the most a transfer may offer.
      const lost = record(give(`0x${"e5".repeat(20)}`), { step: "buy", nonce: 4, sentAt: NOW - LOST_AFTER_MS, feePerGas: "30000000000", tipPerGas: "5500000000" });
      records.write(signer.address, [lost]);
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(signer.signed).toEqual([expect.objectContaining({ nonce: 4, maxPriorityFeePerGas: 1_000_000_000n })]);
    });
  });

  describe("when an earlier transfer of the token to somebody else may still be mined above a step the network lost", () => {
    const LAND = net.land.toLowerCase();
    const TO = `0x${"d4".repeat(20)}`;
    const give = (to = TO, tokenId = 7n): EthereumPurchaseIntent => ({
      ...intentFor(signer.address, { kind: "transfer", contract: LAND, tokenId, to, fingerprint: null, record: false }, 0n),
      approve: null,
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gas: { approve: null, buy: 300_000n } },
    });
    const send = (intent = give(), over: Partial<SendRequest> = {}) => sender()(signer.address, requestOf(intent, "buy", over), confirmIntent(intent), "buy", LIVE);
    /** An offer's cancel at 4, and the earlier transfer at 5, sent above it before the node lost the cancel. */
    let cancel: SendRecord;
    let earlier: SendRecord;
    beforeEach(() => {
      scriptCall(chain, LAND, ERC721_ABI, "ownerOf", signer.address);
      cancel = record(give(), { purchase: `${TEST_CHAIN}:cancel:${TRADES}:0x${"ca".repeat(32)}`, step: "buy", hash: `0x${"ca".repeat(32)}`, nonce: 4, sentAt: NOW - LOST_AFTER_MS });
      earlier = record(give(`0x${"e5".repeat(20)}`), { step: "buy", hash: `0x${"e5".repeat(32)}`, nonce: 5, sentAt: NOW - LOST_AFTER_MS, feePerGas: "20000000000", tipPerGas: "1000000001" });
      records.write(signer.address, [cancel, earlier]);
    });

    it("should sign nothing at the lost step's nonce while the node still has the earlier one", async () => {
      chain.known.add(earlier.hash);
      await expect(send()).rejects.toMatchObject({ reason: "behind", another: earlier.hash, earlierTransfer: true });
      expect(signer.signed).toEqual([]);
    });

    it("should sign nothing either when the node lost it too, and take its nonce once the one below is used, at an eighth more", async () => {
      await expect(send()).rejects.toMatchObject({ reason: "behind", another: earlier.hash, earlierTransfer: true });
      // The cancel goes through at 4: at 5, only one of the two can be mined.
      mine(cancel.hash);
      await expect(send(give(), { maxFeePerGas: 22_499_999_999n, maxPriorityFeePerGas: 1_125_000_002n })).rejects.toMatchObject({ reason: "fee" });
      await expect(send(give(), { maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_001n })).rejects.toMatchObject({ reason: "fee" });
      expect(signer.signed).toEqual([]);
      await send(give(), { maxFeePerGas: 22_500_000_000n, maxPriorityFeePerGas: 1_125_000_002n });
      expect(signer.signed).toEqual([expect.objectContaining({ nonce: 5 })]);
    });

    it("should hold it behind a dismissed one too: putting it away settles nothing", async () => {
      records.write(signer.address, [cancel, { ...earlier, dismissed: true }]);
      await expect(send()).rejects.toMatchObject({ reason: "behind", another: earlier.hash, earlierTransfer: true });
      expect(signer.signed).toEqual([]);
    });

    it("should sign nothing when it can't tell what the node has", async () => {
      chain.known = {
        has: () => {
          throw new RpcError("down", null);
        },
        add: () => {},
      } as never;
      await expect(send()).rejects.toMatchObject({ reason: "unreadable" });
      expect(signer.signed).toEqual([]);
    });

    it("should still send another token, and a purchase, at the lost step's nonce", async () => {
      chain.known.add(earlier.hash);
      await send(give(TO, 8n));
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [cancel, earlier]);
      await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(signer.signed.map((tx) => tx.nonce)).toEqual([4, 4]);
    });
  });

  describe("when the account has other sends of its own", () => {
    const other = (intent: EthereumPurchaseIntent, over: Partial<SendRecord>) => record(intent, { purchase: "1:name:other", hash: `0x${"ee".repeat(32)}`, ...over });
    const approve = () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      return { intent, send: () => sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE) };
    };

    it.each([
      ["counts", 5],
      ["doesn't count yet", 4],
    ])("should send nothing behind one the node knows and %s", async (_name, pendingNonce) => {
      const { intent, send } = approve();
      const pending = other(intent, { nonce: 4 });
      records.write(signer.address, [pending]);
      chain.known.add(pending.hash);
      chain.pendingNonce = pendingNonce;
      await expect(send()).rejects.toMatchObject({ reason: "behind", another: pending.hash, earlierTransfer: false });
      expect(signer.signed).toEqual([]);
    });

    it("should send nothing past one the node may still be getting", async () => {
      const { intent, send } = approve();
      records.write(signer.address, [other(intent, { nonce: 4 })]);
      await expect(send()).rejects.toMatchObject({ reason: "pending" });
      expect(signer.signed).toEqual([]);
      expect(slept).toBeGreaterThan(0);
    });

    it("should send nothing behind one the node gets while it waits", async () => {
      const { intent, send } = approve();
      const reaching = other(intent, { nonce: 4 });
      records.write(signer.address, [reaching]);
      const asked = chain.known.has.bind(chain.known);
      let looks = 0;
      chain.known.has = (hash) => (hash === reaching.hash ? ++looks > 1 : asked(hash));
      await expect(send()).rejects.toMatchObject({ reason: "behind" });
      expect(signer.signed).toEqual([]);
    });

    it("should take the nonce of one the network never got, below one it knows", async () => {
      const { intent, send } = approve();
      const queued = other(intent, { nonce: 5, hash: `0x${"dd".repeat(32)}` });
      records.write(signer.address, [other(intent, { nonce: 4, sentAt: NOW - LOST_AFTER_MS }), queued]);
      chain.known.add(queued.hash);
      await send();
      expect(signer.signed[0]!.nonce).toBe(4);
    });

    it("should not be held back by two the network never got, at two nonces", async () => {
      const { intent, send } = approve();
      const lost = { sentAt: NOW - LOST_AFTER_MS };
      records.write(signer.address, [other(intent, { ...lost, nonce: 4 }), other(intent, { ...lost, nonce: 5, purchase: "1:name:third", hash: `0x${"dd".repeat(32)}` })]);
      await send();
      expect(signer.signed[0]!.nonce).toBe(4);
    });

    it("should count a mined step of its own the node's count doesn't show yet", async () => {
      const { intent, send } = approve();
      records.write(signer.address, [other(intent, { nonce: 4, outcome: "success", block: "90" })]);
      await send();
      expect(signer.signed[0]!.nonce).toBe(5);
    });

    it("should simulate where one that was mined shows, when the node that answers is behind", async () => {
      const { intent, send } = approve();
      records.write(signer.address, [other(intent, { nonce: 3, outcome: "success", block: "101" })]);
      chain.block = 101n;
      chain.headAnswers = [100n, 101n];
      await send();
      expect(slept).toBe(1);
      expect(chain.headAnswers).toEqual([]);
    });

    it("should leave another chain's nonces out", async () => {
      const { intent, send } = approve();
      records.write(signer.address, [other(intent, { purchase: "11155111:name:other", nonce: 40, outcome: "success", block: "90" })]);
      await send();
      expect(signer.signed[0]!.nonce).toBe(4);
    });
  });

  describe("when a step of the same purchase is still on its way", () => {
    it("should refuse without signing", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { nonce: 4 })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
      expect(signer.signed).toEqual([]);
    });

    it("should refuse a new try over an unconfirmed one the node knows, however old", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const unconfirmed = record(intent, { nonce: 4, sentAt: NOW - 60 * 60 * 1000 });
      records.write(signer.address, [unconfirmed]);
      chain.known.add(unconfirmed.hash);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
    });

    it("should let only one of two tabs sign", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const send = sender(queueLock());
      const results = await Promise.allSettled([
        send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE),
        send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ reason: "pending" });
      expect(chain.sent).toHaveLength(1);
    });
  });

  describe("when the network never got a step of the same purchase", () => {
    const lost = (intent: EthereumPurchaseIntent, over: Partial<SendRecord> = {}) => record(intent, { nonce: 4, sentAt: NOW - LOST_AFTER_MS, ...over });

    it("should send the new one at its nonce, and keep it unresolved", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [lost(intent)]);
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(signer.signed[0]!.nonce).toBe(4);
      const kept = records.read(signer.address);
      expect(kept.map((r) => [r.hash, r.nonce, r.outcome])).toEqual([[lost(intent).hash, 4, undefined], [hash, 4, undefined]]);
    });

    it("should refuse at any other nonce, where both could be mined", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [lost(intent, { nonce: 5 })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
      expect(signer.signed).toEqual([]);
    });

    it("should refuse within its first minutes", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [lost(intent, { sentAt: NOW - LOST_AFTER_MS + 1 })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
    });

    it("should say it is still on its way when the pool refuses the replacement: the first may have been mined", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [lost(intent)]);
      chain.broadcast = () => {
        throw new RpcError("nonce too low", -32000);
      };
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
      expect(records.read(signer.address).map((r) => r.outcome)).toEqual([undefined, "refused"]);
    });

    it("should keep one record when the new one signs to the same transaction, never marked refused", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      chain.broadcast = () => {
        throw new TypeError("fetch failed");
      };
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      const [first] = records.read(signer.address);
      clock += LOST_AFTER_MS;
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toBe(hash);
      const again = records.read(signer.address);
      expect(again).toEqual([{ ...first, attempt: expect.any(String), sentAt: clock }]);
      expect(again[0]!.attempt).not.toBe(first!.attempt);
      clock += LOST_AFTER_MS;
      chain.broadcast = () => {
        throw new RpcError("nonce too low", -32000);
      };
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pending" });
      expect(records.read(signer.address).map((r) => r.outcome)).toEqual([undefined]);
    });
  });

  describe("when the purchase was confirmed before", () => {
    it("should send its approve again after an earlier one was mined", async () => {
      const base = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const intent = { ...base, approve: { ...base.approve!, reset: true } };
      records.write(signer.address, [record(intent, { outcome: "success" })]);
      const confirmed = confirmIntent(intent);
      const reset = { ...requestOf(intent, "approve"), data: resetCallData(intent)! };
      mine(await sender()(signer.address, reset, confirmed, "reset", LIVE));
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should not take an earlier approve for this confirmation's", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { outcome: "success" })]);
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE)).rejects.toMatchObject({ reason: "intent" });
    });

    it("should simulate at a block no older than its last mined step", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { step: "buy", outcome: "success", block: "101" })]);
      chain.block = 101n;
      chain.headAnswers = [100n, 100n, 101n];
      await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(slept).toBe(2);
    });

    it("should refuse when no node gets to that block", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      records.write(signer.address, [record(intent, { step: "buy", outcome: "success", block: "101" })]);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable" });
      expect(signer.signed).toEqual([]);
    });
  });

  describe("when the capability is gone", () => {
    it("should refuse", async () => {
      holds = false;
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "capability" });
    });
  });

  /** A LAND its seller lists for 5, as the chain holds it: a signed listing, or an order of the older marketplace. */
  const listedVenue = (kind: "trade" | "legacy"): EthereumVenue => {
    scriptSeller(chain, net.land, SELLER);
    scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, BigInt(Math.floor(NOW / 1000) + 3_600)]);
    for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
    const nft = net.land.toLowerCase() as Hex;
    if (kind === "legacy") return { kind, marketplace: LEGACY, nft, tokenId: 7n, price: 5n, fingerprint: null, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
    const trade = {
      signer: SELLER,
      signature: `0x${"11".repeat(65)}` as Hex,
      checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 3600), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
      sent: [{ assetType: 3n, contractAddress: nft, value: 7n, beneficiary: signer.address as Hex, extra: "0x" as Hex }],
      received: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n, beneficiary: SELLER, extra: "0x" as Hex }],
    };
    return { kind, marketplace: TRADES, nft: { contract: nft, tokenId: 7n }, trade, manaCap: 5n };
  };

  describe("when another order takes the place of the one reviewed, at the same price", () => {
    const AGAIN = `0x${"b4".repeat(20)}` as Hex;
    /** Order B for the same LAND: the same seller's again, or its next owner's. */
    const replace = (by: Hex, id: Hex = `0x${"02".repeat(32)}`) => {
      scriptSeller(chain, net.land, by);
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [id, by, net.land, 5n, BigInt(Math.floor(NOW / 1000) + 3_600)]);
    };
    const covered = (intent: EthereumPurchaseIntent) => ({ ...intent, approve: null, fee: { ...intent.fee, gas: { ...intent.fee.gas, approve: null } } });

    it.each([["its seller's", SELLER, undefined], ["its next owner's", AGAIN, undefined], ["its next owner's under the same ID", AGAIN, `0x${"01".repeat(32)}` as Hex]] as const)("should ask for nothing at either step: %s", async (_, by, id) => {
      const intent = intentFor(signer.address, listedVenue("legacy"), 5n);
      replace(by, id);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(covered(intent)), "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
    });

    it("should buy nothing once its approval went out for the first one", async () => {
      const intent = intentFor(signer.address, listedVenue("legacy"), 5n);
      const confirmed = confirmIntent(intent);
      mine(await sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE));
      replace(SELLER);
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmed, "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
      expect([signer.signed.length, chain.sent.length]).toEqual([1, 1]);
    });

    it("should drop what was signed when it happens while the wallet signs", async () => {
      const intent = covered(intentFor(signer.address, listedVenue("legacy"), 5n));
      const sign = signer.signTransaction.bind(signer);
      signer.signTransaction = async (tx, ask) => {
        const raw = await sign(tx, ask);
        replace(SELLER);
        return raw;
      };
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
      expect([signer.signed.length, chain.sent, records.read(signer.address)]).toEqual([1, [], []]);
    });
  });

  describe("when the nodes don't answer alike about the seller's permission", () => {
    const ALL = `${net.land.toLowerCase()}:${toFunctionSelector("isApprovedForAll(address,address)")}`;
    const ONE = `${net.land.toLowerCase()}:${toFunctionSelector("getApproved(uint256)")}`;
    const never = () => new Promise<Hex>(() => {}) as unknown as Hex;
    const yes = `0x${"1".padStart(64, "0")}` as Hex;
    const no = `0x${"0".repeat(64)}` as Hex;

    afterEach(() => void vi.useRealTimers());

    it("should take no answer from before a block it already read", async () => {
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      chain.block = 201n;
      chain.calls.set(ALL, (call) => (call.block! >= 201n ? no : yes));
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ cause: "not-selling" });
      chain.block = 200n;
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable" });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
      chain.block = 202n;
      chain.calls.set(ALL, yes);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x/);
    });

    /** Another read of this page finds a newer block, while `during` is answered from the one before. */
    const newerDuring = (during: "the head" | "a permission", from = 1) => {
      let asks = 0;
      const seen = () => void (++asks === from && noteHead(TEST_CHAIN, 201n));
      if (during === "a permission")
        chain.calls.set(ALL, () => {
          seen();
          return yes;
        });
      else {
        const { block } = chain;
        Object.defineProperty(chain, "block", {
          configurable: true,
          get: () => {
            seen();
            return block;
          },
        });
      }
    };

    it.each((["trade", "legacy"] as const).flatMap((kind) => (["the head", "a permission"] as const).map((during) => [kind, during] as const)))("should sign nothing for a %s on a permission older than a block found while %s was read", async (kind, during) => {
      chain.block = 200n;
      const intent = intentFor(signer.address, listedVenue(kind), 5n);
      newerDuring(during);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable" });
      expect([signer.signed, chain.sent, records.read(signer.address)]).toEqual([[], [], []]);
    });

    it("should sign nothing when the newer block is found right before the wallet signs", async () => {
      chain.block = 200n;
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      const sign = signer.signTransaction.bind(signer);
      signer.signTransaction = async (tx, ask) => {
        noteHead(TEST_CHAIN, 201n);
        return sign(tx, ask);
      };
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable" });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
    });

    it.each(["trade", "legacy"] as const)("should send nothing signed for a %s when the last permission comes late, from before a newer block", async (kind) => {
      chain.block = 200n;
      const intent = intentFor(signer.address, listedVenue(kind), 5n);
      const sign = signer.signTransaction.bind(signer);
      let asked = (_: (permission: Hex) => void) => {};
      const lastRead = new Promise<(permission: Hex) => void>((resolve) => (asked = resolve));
      signer.signTransaction = async (tx, ask) => {
        const raw = await sign(tx, ask);
        chain.calls.set(ALL, () => new Promise<Hex>(asked) as unknown as Hex);
        return raw;
      };
      const failed = sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE).catch((e: unknown) => e);
      const answer = await lastRead;
      expect(signer.signed).toHaveLength(1);
      noteHead(TEST_CHAIN, 201n);
      answer(yes);
      expect(await failed).toMatchObject({ reason: "unreadable" });
      expect([chain.sent, records.read(signer.address)]).toEqual([[], []]);
      // At a head that got there it goes out.
      signer.signTransaction = sign;
      chain.block = 201n;
      chain.calls.set(ALL, yes);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x/);
      expect(chain.sent).toHaveLength(1);
    });

    it("should not wait for one permission once the other is read as given", async () => {
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      chain.calls.set(ONE, never);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x/);
    });

    it.each(["before it signs", "once it signed"] as const)("should end at one deadline while the other permission stalls, %s, and heed no late answer", async (when) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      let late = (_: Hex) => {};
      const stall = () => {
        chain.calls.set(ALL, () => new Promise<Hex>((resolve) => (late = resolve)) as unknown as Hex);
      };
      const sign = signer.signTransaction.bind(signer);
      signer.signTransaction = async (tx, ask) => {
        const raw = await sign(tx, ask);
        if (when === "once it signed") stall();
        return raw;
      };
      if (when === "before it signs") stall();
      const failed = sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE).catch((e: unknown) => e);
      await vi.waitFor(() => expect(chain.asked.length).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(RPC_DEADLINE_MS + 1_000);
      expect(await failed).toMatchObject({ reason: "unreadable" });
      late(yes);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([signer.signed.length, chain.sent]).toEqual([when === "once it signed" ? 1 : 0, []]);
    });

    it("should count every retry of a slow node in that deadline", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      let tries = 0;
      chain.calls.set(ALL, () => {
        tries++;
        return new Promise<Hex>((_, reject) => setTimeout(() => reject(new RpcError("header not found", -32000)), 6_000)) as unknown as Hex;
      });
      const failed = sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE).catch((e: unknown) => e);
      await vi.waitFor(() => expect(tries).toBe(1));
      await vi.advanceTimersByTimeAsync(RPC_DEADLINE_MS);
      expect(await failed).toMatchObject({ reason: "unreadable" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect([tries, signer.signed, chain.sent]).toEqual([3, [], []]);
    });
  });

  describe("when the venue no longer sells before the approve", () => {
    it("should name a taken NAME", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
      expect(chain.sent).toEqual([]);
    });

    it.each(["trade", "legacy"] as const)("should name a %s whose seller lets no marketplace take it, before each step", async (kind) => {
      const intent = intentFor(signer.address, listedVenue(kind), 5n);
      scriptSeller(chain, net.land, SELLER, { sells: false });
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "not-selling" });
      const covered = { ...intent, approve: null, fee: { ...intent.fee, gas: { ...intent.fee.gas, approve: null } } };
      await expect(sender()(signer.address, requestOf(covered, "buy"), confirmIntent(covered), "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "not-selling" });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
      scriptSeller(chain, net.land, SELLER);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x/);
    });

    it("should ask for nothing while the seller's permission can't be read", async () => {
      const intent = intentFor(signer.address, listedVenue("trade"), 5n);
      chain.calls.delete(`${net.land.toLowerCase()}:${toFunctionSelector("isApprovedForAll(address,address)")}`);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable", cause: null });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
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
      scriptSeller(chain, net.land, SELLER);
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "sold" });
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
      scriptSeller(chain, net.land, SELLER);
      const intent = intentFor(signer.address, venue, 5n);
      keyed("signatureUses", 1n, 0n);
      keyed("cancelledSignatures", false, false);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "sold" });
      keyed("signatureUses", 0n, 0n);
      keyed("cancelledSignatures", true, false);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should hold a USD price to its cap by the allowance, read where the purchase is simulated", async () => {
      const t = {
        signer: SELLER,
        signature: `0x${"11".repeat(65)}` as Hex,
        checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 3600), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: net.land.toLowerCase() as Hex, value: 7n, beneficiary: signer.address as Hex, extra: "0x" as Hex }],
        received: [{ assetType: 2n, contractAddress: MANA as Hex, value: 4n, beneficiary: SELLER, extra: "0x" as Hex }],
      };
      const venue = { kind: "trade" as const, marketplace: TRADES, nft: { contract: net.land.toLowerCase(), tokenId: 7n }, trade: t, manaCap: 10n };
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
      scriptSeller(chain, net.land, SELLER);
      const buy = (v: EthereumVenue) => {
        const base = intentFor(signer.address, v, 10n);
        const intent = { ...base, approve: null, fee: { ...base.fee, gas: { approve: null, buy: 300_000n } } };
        return sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE);
      };
      await expect(buy(venue)).rejects.toMatchObject({ reason: "unreadable" });
      scriptCall(chain, MANA, ERC20_READS, "allowance", 11n);
      await expect(buy(venue)).rejects.toMatchObject({ reason: "intent" });
      expect(signer.signed).toEqual([]);
      // A fixed price can't take more than its amount, whatever is allowed.
      const fixed = { ...venue, manaCap: 4n, trade: { ...t, received: [{ ...t.received[0]!, assetType: 1n }] } };
      await expect(buy(fixed)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
      // Its key has only the trade's signature: the token is kept beside it.
      expect(records.read(signer.address)).toEqual([expect.objectContaining({ purchase: intentPurchaseKey({ chainId: TEST_CHAIN, venue }), token: `${net.land.toLowerCase()}:7` })]);
      mine(records.read(signer.address)[0]!.hash);
      scriptCall(chain, MANA, ERC20_READS, "allowance", 10n);
      await expect(buy(venue)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should name an Estate's trade as ended once the Estate no longer holds what was signed for", async () => {
      const estate = net.estate.toLowerCase() as Hex;
      const t = {
        signer: SELLER,
        signature: `0x${"11".repeat(65)}` as Hex,
        checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 3600), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: estate, value: 3n, beneficiary: signer.address as Hex, extra: `0x${"f0".repeat(32)}` as Hex }],
        received: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n, beneficiary: SELLER, extra: "0x" as Hex }],
      };
      const venue: EthereumVenue = { kind: "trade", marketplace: TRADES, nft: { contract: estate, tokenId: 3n }, trade: t, manaCap: 5n };
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
      scriptSeller(chain, estate, SELLER);
      const VERIFY = parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"]);
      const asked: readonly unknown[][] = [];
      const answer = (same: boolean) =>
        chain.calls.set(`${estate}:${toFunctionSelector(getAbiItem({ abi: VERIFY, name: "verifyFingerprint" }) as never)}`, (call) => {
          (asked as unknown[][]).push([...decodeFunctionData({ abi: VERIFY, data: call.data }).args]);
          return encodeFunctionResult({ abi: VERIFY, functionName: "verifyFingerprint", result: same } as never);
        });
      const intent = intentFor(signer.address, venue, 5n);
      answer(false);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
      expect(asked).toEqual([[3n, t.sent[0]!.extra]]);
      answer(true);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should not ask the wallet to sign for a token reported as stolen", async () => {
      const reportedToken = vi.fn(async () => ({ ok: true, data: { reported: true } }));
      setShopClient({ market: { reportedToken } } as unknown as ShopClient);
      try {
        const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: net.land.toLowerCase(), tokenId: 7n, price: 5n, fingerprint: null, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
        const asked = intentFor(signer.address, venue, 5n);
        const intent = { ...asked, approve: null, fee: { ...asked.fee, gas: { ...asked.fee.gas, approve: null } } };
        scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, BigInt(Math.floor(NOW / 1000) + 3_600)]);
        scriptSeller(chain, net.land, SELLER);
        await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "reported" });
        expect(reportedToken).toHaveBeenCalledWith({ chainId: TEST_CHAIN, contractAddress: net.land.toLowerCase(), tokenId: "7" });
        expect(signer.signed).toEqual([]);
      } finally {
        setShopClient(null);
      }
    });

    it("should pay for no approval of a sale whose token is reported while the send waits for its turn", async () => {
      let reported = false;
      setShopClient({ market: { reportedToken: async () => ({ ok: true, data: { reported } }) } } as unknown as ShopClient);
      try {
        const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: net.land.toLowerCase(), tokenId: 7n, price: 5n, fingerprint: null, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
        const intent = intentFor(signer.address, venue, 5n);
        scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, BigInt(Math.floor(NOW / 1000) + 3_600)]);
        scriptSeller(chain, net.land, SELLER);
        const lock = queueLock();
        let release = () => {};
        void lock(signer.address, () => new Promise<void>((resolve) => (release = resolve)));
        const sent = sender(lock)(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
        const refused = expect(sent).rejects.toMatchObject({ reason: "simulation", cause: "reported" });
        await new Promise((resolve) => setTimeout(resolve, 0));
        reported = true;
        release();
        await refused;
        expect([signer.signed, chain.sent]).toEqual([[], []]);
      } finally {
        setShopClient(null);
      }
    });

    it("should name a gone legacy order as ended, never sold", async () => {
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"00".repeat(32)}`, `0x${"00".repeat(20)}`, `0x${"00".repeat(20)}`, 0n, 0n]);
      const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: net.land.toLowerCase(), tokenId: 7n, price: 5n, fingerprint: null, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should name an Estate whose composition changed since the review as ended", async () => {
      const estate = net.estate.toLowerCase();
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, estate, 5n, BigInt(NOW / 1000 + 3600)]);
      scriptSeller(chain, estate, SELLER);
      scriptCall(chain, estate, parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"]), "verifyFingerprint", false);
      const venue: EthereumVenue = { kind: "legacy", marketplace: LEGACY, nft: estate, tokenId: 3n, price: 5n, fingerprint: `0x${"f0".repeat(32)}`, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
      const intent = intentFor(signer.address, venue, 5n);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "listing-ended" });
    });

    it("should give no cause when the read fails", async () => {
      chain.calls.clear();
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const refusal = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE).catch((e: SendRefusedError) => e);
      expect(refusal).toMatchObject({ reason: "unreadable", cause: null });
    });
  });

  describe("when the step's simulation fails", () => {
    it("should sign nothing, with no cause while the venue still sells", async () => {
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: null });
      expect(signer.signed).toEqual([]);
    });

    it.each([
      ["a node that is busy", new RpcError("RPC eth_estimateGas answered 429", 429)],
      ["a node that fails", new RpcError("RPC eth_estimateGas answered 502", 502)],
      ["no answer", new TypeError("fetch failed")],
    ])("should not call %s a step that would fail", async (_, error) => {
      chain.estimate = () => {
        throw error;
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "unreadable", cause: null });
      expect(signer.signed).toEqual([]);
    });

    it("should simulate again when the node that answers doesn't have the block yet", async () => {
      let asks = 0;
      chain.estimate = () => {
        if (++asks === 1) throw new RpcError("header not found", -32000);
        return 50_000n;
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
      expect(asks).toBe(2);
    });

    it("should name what the chain shows when the purchase step reverts", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const confirmed = confirmIntent(intent);
      mine(await sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE));
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmed, "buy", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
    });

    it("should refuse a step whose estimate no longer fits its gas", async () => {
      chain.estimate = () => 60_001n;
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "fee" });
    });
  });

  describe("when a step asks for more gas than it may take", () => {
    const wearable = `0x${"c3".repeat(20)}`;
    const order = (nft: string): EthereumVenue => {
      scriptCall(chain, LEGACY, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, nft, 5n, BigInt(NOW / 1000 + 3600)]);
      scriptSeller(chain, nft, SELLER);
      scriptCall(chain, nft, parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"]), "verifyFingerprint", true);
      return { kind: "legacy", marketplace: LEGACY, nft: nft.toLowerCase(), tokenId: 3n, price: 5n, fingerprint: nft === net.estate ? `0x${"f0".repeat(32)}` : null, order: { id: `0x${"01".repeat(32)}`, seller: SELLER.toLowerCase() } };
    };
    /** Its approve, sent with a purchase confirmed for `buy` gas after it. */
    const approve = (venue: EthereumVenue, buy: bigint, gas = 60_000n) => {
      const base = intentFor(signer.address, venue, venue.kind === "name" ? NAME_PRICE_WEI : 5n);
      const intent = { ...base, fee: { ...base.fee, gas: { approve: gas, buy } } };
      return sender()(signer.address, requestOf(intent, "approve", { gas }), confirmIntent(intent), "approve", LIVE);
    };
    const refused = async (sent: Promise<unknown>, reason = "fee") => {
      await expect(sent).rejects.toMatchObject({ reason });
      expect([signer.signed, chain.sent]).toEqual([[], []]);
    };

    // Past any limit the intent itself is refused; an Estate's depends on its parcels, which only the chain tells.
    it.each([
      ["a NAME", () => nameVenue, 400_000n, 1_330_000n, "intent"],
      ["a LAND's order", () => order(net.land), 300_000n, 790_000n, "intent"],
      ["a wearable's order", () => order(wearable), 300_000n, 790_000n, "intent"],
      ["an order for an Estate of 2 parcels", () => order(net.estate), 405_600n, 908_100n, "fee"],
    ] as const)("should sign not even the approve before %s, by the rules it reads itself", async (_, venue, osaka, amsterdam, past) => {
      await refused(approve(venue(), osaka + 1n));
      chain.rules = "amsterdam";
      await refused(approve(venue(), amsterdam + 1n), past);
      await expect(approve(venue(), amsterdam)).resolves.toMatch(/^0x/);
    });

    it("should hold the approve to its own limit", async () => {
      await refused(approve(nameVenue, 400_000n, 80_001n));
      chain.rules = "amsterdam";
      await refused(approve(nameVenue, 400_000n, 165_001n), "intent");
      await expect(approve(nameVenue, 400_000n, 165_000n)).resolves.toMatch(/^0x/);
    });

    it("should keep to Osaka's limits when a block doesn't say its rules, or can't be read", async () => {
      chain.rules = "amsterdam";
      for (const block of [() => ({ number: "0x64" }), () => ({ blockAccessListHash: null }), () => ({ blockAccessListHash: "0x" }), () => null]) {
        chain.blockAnswer = block;
        await refused(approve(nameVenue, 400_001n));
      }
      chain.blockAnswer = () => {
        throw new RpcError("no answer", null);
      };
      await refused(approve(nameVenue, 400_001n));
      await expect(approve(nameVenue, 400_000n)).resolves.toMatch(/^0x/);
    });

    it("should read an Estate's parcels itself, and sign nothing when it can't", async () => {
      const size = (parcels: bigint) => scriptCall(chain, net.estate, parseAbi(["function getEstateSize(uint256) view returns (uint256)"]), "getEstateSize", parcels);
      size(100n);
      await refused(approve(order(net.estate), 680_001n));
      size(9_559n);
      await refused(approve(order(net.estate), 6_000_001n));
      for (const key of [...chain.calls.keys()]) if (key.endsWith(toFunctionSelector("getEstateSize(uint256)"))) chain.calls.delete(key);
      await refused(approve(order(net.estate), 400_000n), "unreadable");
    });
  });

  describe("when the purchase step comes before its approve was mined", () => {
    it("should refuse it", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE)).rejects.toMatchObject({ reason: "intent" });
    });

    it("should send it once the approve's record is mined", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const confirmed = confirmIntent(intent);
      mine(await sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE));
      await expect(sender()(signer.address, requestOf(intent, "buy"), confirmed, "buy", LIVE)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should send each of its steps once", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const confirmed = confirmIntent(intent);
      mine(await sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE));
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE)).rejects.toMatchObject({ reason: "intent" });
    });
  });

  describe("when the allowance is reset first", () => {
    it("should refuse the approve until the reset is mined, then send it", async () => {
      const base = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const intent = { ...base, approve: { ...base.approve!, reset: true } };
      const confirmed = confirmIntent(intent);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE)).rejects.toMatchObject({ reason: "intent" });
      mine(await sender()(signer.address, { ...requestOf(intent, "approve"), data: resetCallData(intent)! }, confirmed, "reset", LIVE));
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmed, "approve", LIVE)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    });

    it("should check that the venue still sells before the reset", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      const base = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const intent = { ...base, approve: { ...base.approve!, reset: true } };
      const reset = { ...requestOf(intent, "approve"), data: resetCallData(intent)! };
      await expect(sender()(signer.address, reset, confirmIntent(intent), "reset", LIVE)).rejects.toMatchObject({ reason: "simulation", cause: "name-taken" });
    });
  });

  describe("when the wallet signs something else", () => {
    it("should broadcast nothing and keep no record", async () => {
      signer = testSigner((tx) => ({ ...tx, gas: tx.gas + 1n }));
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should say the sign-in ended, not that the wallet failed, when it ended while the wallet signed", async () => {
      const wrong = testSigner((tx) => ({ ...tx, gas: tx.gas + 1n }));
      // The guard passes, then the account's sign-in goes before the wallet answers.
      signer = { ...wrong, signTransaction: (tx: Parameters<typeof wrong.signTransaction>[0], guard: () => void) => wrong.signTransaction(tx, () => (guard(), (holds = false))) };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "capability" });
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should say the sign-in ended, not that the wallet failed, when it ended while the signature was checked", async () => {
      // The same transaction, signed by another key: it is read whole, and its signer is recovered.
      signer = { ...signer, signTransaction: testSigner().signTransaction };
      recovering.hook = () => void (holds = false);
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "capability" });
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should say the wallet failed when another key signed it and nothing else changed", async () => {
      signer = { ...signer, signTransaction: testSigner().signTransaction };
      let recovered = 0;
      recovering.hook = () => void recovered++;
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(recovered).toBe(1);
      expect(chain.sent).toEqual([]);
    });
  });

  describe("when a transfer is signed", () => {
    const LAND = net.land.toLowerCase();
    const give = (): EthereumPurchaseIntent => ({
      ...intentFor(signer.address, { kind: "transfer", contract: LAND, tokenId: 7n, to: `0x${"d4".repeat(20)}`, fingerprint: null, record: false }, 0n),
      approve: null,
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gas: { approve: null, buy: 300_000n } },
    });
    const send = () => {
      const intent = give();
      return sender()(signer.address, requestOf(intent, "buy"), confirmIntent(intent), "buy", LIVE);
    };

    it("should say the wallet failed when it signs something else, and read the token no more", async () => {
      let signedAt = -1;
      signer = testSigner((tx) => ((signedAt = chain.asked.length), { ...tx, gas: tx.gas + 1n }));
      scriptCall(chain, LAND, ERC721_ABI, "ownerOf", signer.address);
      await expect(send()).rejects.toMatchObject({ reason: "signer" });
      expect(signedAt).toBeGreaterThan(0);
      expect(chain.asked.slice(signedAt)).toEqual([]);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should send it for a token reported as stolen, without asking whether it was: only sales are refused for that", async () => {
      const reportedToken = vi.fn(async () => ({ ok: true, data: { reported: true } }));
      setShopClient({ market: { reportedToken } } as unknown as ShopClient);
      try {
        scriptCall(chain, LAND, ERC721_ABI, "ownerOf", signer.address);
        await expect(send()).resolves.toMatch(/^0x[0-9a-f]{64}$/);
        expect(reportedToken).not.toHaveBeenCalled();
        expect(chain.sent).toHaveLength(1);
      } finally {
        setShopClient(null);
      }
    });

    it("should drop the signature when the sign-in ends while the token is read again", async () => {
      let signed = false;
      const sign = signer.signTransaction;
      signer.signTransaction = async (tx, guard) => {
        const raw = await sign(tx, guard);
        signed = true;
        return raw;
      };
      scriptCall(chain, LAND, ERC721_ABI, "ownerOf", signer.address);
      const key = `${LAND}:${toFunctionSelector(getAbiItem({ abi: ERC721_ABI, name: "ownerOf" }) as never)}`;
      const owned = chain.calls.get(key) as Hex;
      chain.calls.set(key, () => {
        if (signed) holds = false;
        return owned;
      });
      await expect(send()).rejects.toMatchObject({ reason: "capability" });
      expect(signed).toBe(true);
      expect(holds).toBe(false);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });
  });

  describe("when the account's wallet is Magic", () => {
    let magic: ReturnType<typeof fakeMagic>;

    beforeEach(() => {
      magic = fakeMagic();
      setMagicConnectForTests(async () => magic.client);
    });
    afterEach(() => {
      resetMagicForTests();
      setMagicConnectForTests(null);
    });

    /** The sender as the site makes it for a Magic account. */
    const magicSender = () =>
      createEthereumSender({
        buildChainId: () => TEST_CHAIN,
        now: () => clock,
        sleep: async () => {},
        lock: queueLock(),
        records,
        signer: createWalletSigner({ wallet: () => ({ kind: "magic", key: "pk_example_magic", mark: "example-mark-1" }), thirdweb: async () => Promise.reject(new Error("not thirdweb")), magic: magicSigner }),
        held: () => holds,
      });

    it("should have Magic sign it only, keep its record, then broadcast exactly what Magic signed", async () => {
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      let recordedFirst = false;
      chain.broadcast = (raw) => {
        recordedFirst = records.read(magic.state.address).some((r) => r.hash === keccak256(raw));
        return keccak256(raw);
      };
      const hash = await magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      expect(recordedFirst).toBe(true);
      expect(hash).toBe(keccak256(chain.sent[0]!));
      expect(records.read(magic.state.address)).toEqual([expect.objectContaining({ step: "approve", hash, nonce: 4 })]);
      expect(magic.state.asked.filter((method) => method === "eth_signTransaction")).toHaveLength(1);
      expect(magic.state.asked).not.toContain("eth_sendTransaction");
    });

    it("should broadcast nothing and keep no record when Magic signs something else", async () => {
      magic.state.tamper = (request) => ({ ...request, maxFeePerGas: "0x1" });
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(chain.sent).toEqual([]);
      expect(records.read(magic.state.address)).toEqual([]);
    });

    it("should broadcast nothing and keep no record when Magic answers with a hash", async () => {
      magic.state.answer = () => `0x${"ab".repeat(32)}`;
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(chain.sent).toEqual([]);
      expect(records.read(magic.state.address)).toEqual([]);
    });

    it.each(["its time ran out", "its review ended"])(
      "should ask Magic for no signature when %s while Magic's login was proven again, and a fresh attempt still goes through",
      async (why) => {
        const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
        vi.useFakeTimers();
        try {
          let release!: () => void;
          // The first chain-id read proves the new client; the second, each signature's proof.
          magic.state.holdChainId = { at: 2, until: new Promise<void>((resolve) => (release = resolve)) };
          let live = true;
          const attempt = magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", () => live).catch((e: unknown) => e);
          if (why === "its time ran out") {
            await vi.advanceTimersByTimeAsync(SIGNER_DEADLINE_MS + 1);
          } else {
            await vi.advanceTimersByTimeAsync(100);
            live = false;
          }
          expect(magic.state.chainIdReads).toBe(2);
          release();
          await vi.advanceTimersByTimeAsync(1);
          const error = await attempt;
          if (why === "its time ran out") expect(error).toMatchObject({ reason: "signer" });
          else expect(error).toBeInstanceOf(ReviewEndedError);
          await vi.advanceTimersByTimeAsync(1);
          expect(magic.state.asked).not.toContain("eth_signTransaction");
          expect(chain.sent).toEqual([]);
          expect(records.read(magic.state.address)).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
        const hash = await magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
        expect(chain.sent.map((raw) => keccak256(raw))).toEqual([hash]);
        expect(magic.state.asked.filter((method) => method === "eth_signTransaction")).toHaveLength(1);
      },
    );

    it("should broadcast nothing, and say the sign-in ended, when Magic logged out", async () => {
      magic.state.loggedIn = false;
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "capability" });
      expect(magic.state.asked).not.toContain("eth_signTransaction");
      expect(chain.sent).toEqual([]);
    });

    it("should broadcast nothing, and keep it the wallet's failure, when Magic answers for another chain or can't say who is logged in", async () => {
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      const chainId = magic.state.chainId;
      // Sepolia, where the step is on mainnet.
      magic.state.chainId = "0xaa36a7";
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      magic.state.chainId = chainId;
      magic.client.user.isLoggedIn = async () => Promise.reject(new Error("Magic is unreachable"));
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(magic.state.asked).not.toContain("eth_signTransaction");
      expect(chain.sent).toEqual([]);
    });

    it.each<[string, () => void]>([
      ["no list of accounts", () => void (magic.state.accounts = null as unknown as string[])],
      ["an account that is no address", () => void (magic.state.accounts = ["not-an-address"])],
      [
        "a refused read of the accounts, with the code of an ended sign-in",
        () => {
          const request = magic.client.rpcProvider.request;
          magic.client.rpcProvider.request = async (args) => (args.method === "eth_accounts" ? Promise.reject(new WalletError("refused", 4100)) : request(args));
        },
      ],
    ])("should broadcast nothing, and keep it the wallet's failure, when Magic answers %s", async (_, answer) => {
      answer();
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      await expect(magicSender()(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "signer" });
      expect(magic.state.asked).not.toContain("eth_signTransaction");
      expect(chain.sent).toEqual([]);
    });

    it("should broadcast nothing, and say the sign-in ended, when the account's wallet changes while Magic signs", async () => {
      let wallet: EthereumWallet = { kind: "magic", key: "pk_example_magic", mark: "example-mark-1" };
      let release!: () => void;
      magic.state.gate = new Promise<void>((resolve) => (release = resolve));
      const send = createEthereumSender({
        buildChainId: () => TEST_CHAIN,
        now: () => clock,
        sleep: async () => {},
        lock: queueLock(),
        records,
        signer: createWalletSigner({ wallet: () => wallet, thirdweb: async () => Promise.reject(new Error("not thirdweb")), magic: magicSigner }),
        held: () => holds,
      });
      const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
      const attempt = send(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE).catch((e: unknown) => e);
      await vi.waitFor(() => expect(magic.state.requests).toHaveLength(1));
      wallet = { kind: "thirdweb", session: "another sign-in" };
      release();
      expect(await attempt).toMatchObject({ reason: "capability" });
      expect(chain.sent).toEqual([]);
      expect(records.read(magic.state.address)).toEqual([]);
    });

    describe("held to the Magic sign-in it was confirmed with", () => {
      let mark: string;
      beforeEach(() => void (mark = "example-mark-1"));
      /** The account's wallet now: its Magic sign-in, whose mark changes when the account signs in through Magic again. */
      const now = (): EthereumWallet => ({ kind: "magic", key: "pk_example_magic", mark });
      /** The sender as the site makes it, held to the wallet the account had when it confirmed (`walletHeld`). */
      const heldSender = (factory: typeof magicSigner = magicSigner) => {
        const confirmedWith = now();
        return createEthereumSender({
          buildChainId: () => TEST_CHAIN,
          now: () => clock,
          sleep: async () => {},
          lock: queueLock(),
          records,
          signer: createWalletSigner({ wallet: now, thirdweb: async () => Promise.reject(new Error("not thirdweb")), magic: factory }),
          held: () => sameEthereumWallet(now(), confirmedWith),
        });
      };
      /** Signatures Magic was asked for, transactions broadcast, records kept. */
      const counts = () => [magic.state.requests.length, chain.sent.length, records.read(magic.state.address).length];
      const sendIt = (factory?: typeof magicSigner, live: () => boolean = LIVE) => {
        const intent = intentFor(magic.state.address, nameVenue, NAME_PRICE_WEI);
        return heldSender(factory)(magic.state.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", live);
      };

      it("should sign, keep and broadcast it while the sign-in stays the one it was confirmed with", async () => {
        await sendIt();
        expect(counts()).toEqual([1, 1, 1]);
      });

      it("should ask Magic for no signature once the account signed in through Magic again while the step was estimated", async () => {
        const estimate = chain.estimate;
        chain.estimate = (call) => ((mark = "example-mark-2"), estimate(call));
        await expect(sendIt()).rejects.toMatchObject({ reason: "capability" });
        expect(counts()).toEqual([0, 0, 0]);
      });

      it("should drop Magic's signature once the account signed in through Magic again while it signed", async () => {
        magic.state.answer = (raw) => ((mark = "example-mark-2"), { raw, tx: {} });
        await expect(sendIt()).rejects.toMatchObject({ reason: "capability" });
        expect(counts()).toEqual([1, 0, 0]);
      });

      it.each([
        ["say the review ended when it ended while Magic's client was made, and the client then failed", true],
        ["keep it the wallet's failure when Magic's client fails with nothing else changed", false],
      ] as const)("should %s", async (_, ends) => {
        let live = true;
        const failing = async (): Promise<never> => {
          if (ends) live = false;
          throw new Error("connect failed");
        };
        const answer = await sendIt(failing, () => live).catch((e: unknown) => e);
        if (ends) expect(answer).toBeInstanceOf(ReviewEndedError);
        else expect(answer).toMatchObject({ reason: "signer" });
        expect(counts()).toEqual([0, 0, 0]);
      });

      it("should say the review ended when it ended while Magic signed, and Magic then failed", async () => {
        let live = true;
        magic.state.answer = () => {
          live = false;
          throw new Error("Magic is down");
        };
        await expect(sendIt(magicSigner, () => live)).rejects.toBeInstanceOf(ReviewEndedError);
        expect(counts()).toEqual([1, 0, 0]);
      });
    });
  });

  describe("when something changes while the wallet signs", () => {
    /** A wallet that signs once `then` has happened: after it was asked, the attempt's guard passed. */
    const sendWhile = (then: () => void, intent: EthereumPurchaseIntent, live: () => boolean = LIVE) => {
      const slow = {
        ...signer,
        signTransaction: async (tx: Parameters<typeof signer.signTransaction>[0], guard: () => void) =>
          signer.signTransaction(tx, () => {
            guard();
            then();
          }),
      };
      const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records, signer: async () => slow, held: () => holds });
      return send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", live);
    };
    const nothingLeft = () => {
      expect(signer.signed).toHaveLength(1);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    };

    it.each([
      ["the sign-in ended when thirdweb fails after the account's wallet changed", true, "capability"],
      ["the wallet failed when thirdweb fails on the same sign-in", false, "signer"],
    ] as const)("should say %s", async (_, changes, reason) => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      let wallet: EthereumWallet = { kind: "thirdweb", session: "one sign-in" };
      const magic = vi.fn();
      const failing = {
        address: signer.address,
        signTransaction: async () => {
          if (changes) wallet = { kind: "thirdweb", session: "another sign-in" };
          throw new Error("thirdweb is down");
        },
      };
      const send = createEthereumSender({
        buildChainId: () => TEST_CHAIN,
        now: () => clock,
        sleep: async () => {},
        lock: queueLock(),
        records,
        signer: createWalletSigner({ wallet: () => wallet, thirdweb: async () => failing, magic }),
        held: () => holds,
      });
      await expect(send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason });
      // Nothing falls back to Magic, and nothing is kept or sent.
      expect(magic).not.toHaveBeenCalled();
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should ask the wallet nothing when the review ended or the switch went before it was asked", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      let live = true;
      const before = { ...signer, signTransaction: async (tx: Parameters<typeof signer.signTransaction>[0], guard: () => void) => ((live = false), signer.signTransaction(tx, guard)) };
      const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records, signer: async () => before, held: () => holds });
      await expect(send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", () => live)).rejects.toBeInstanceOf(ReviewEndedError);
      const gone = { ...signer, signTransaction: async (tx: Parameters<typeof signer.signTransaction>[0], guard: () => void) => ((holds = false), signer.signTransaction(tx, guard)) };
      const send2 = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records, signer: async () => gone, held: () => holds });
      await expect(send2(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "capability" });
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it.each([
      ["right", 0],
      ["a year ahead", 365 * 86_400_000],
      ["a year behind", -365 * 86_400_000],
    ])("should drop the signature of a trade that expired, with this device's clock %s", async (_, off) => {
      clock += off;
      const t = {
        signer: SELLER,
        signature: `0x${"11".repeat(65)}` as Hex,
        checks: { uses: 1n, expiration: BigInt(NOW / 1000 + 30), effective: 0n, salt: `0x${"00".repeat(32)}` as Hex, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: `0x${"00".repeat(32)}` as Hex, allowedProof: [], externalChecks: [] },
        sent: [{ assetType: 3n, contractAddress: net.land.toLowerCase() as Hex, value: 7n, beneficiary: signer.address as Hex, extra: "0x" as Hex }],
        received: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n, beneficiary: SELLER, extra: "0x" as Hex }],
      };
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, TRADES, TRADES_STATE, fn, result);
      scriptSeller(chain, net.land, SELLER);
      const intent = { ...intentFor(signer.address, { kind: "trade", marketplace: TRADES, nft: { contract: net.land.toLowerCase(), tokenId: 7n }, trade: t, manaCap: 5n }, 5n), clock: { chain: chain.time, device: clock } };
      await expect(sendWhile(() => (clock += 31_000), intent)).rejects.toMatchObject({ reason: "intent", cause: "listing-ended" });
      nothingLeft();
    });

    it.each(["trade", "legacy"] as const)("should drop the signature of a %s whose seller stopped letting the marketplace take it", async (kind) => {
      const intent = intentFor(signer.address, listedVenue(kind), 5n);
      await expect(sendWhile(() => scriptSeller(chain, net.land, SELLER, { sells: false }), intent)).rejects.toMatchObject({ reason: "simulation", cause: "not-selling" });
      nothingLeft();
    });

    it("should drop it when the in-app session or the switch is gone", async () => {
      await expect(sendWhile(() => (holds = false), intentFor(signer.address, nameVenue, NAME_PRICE_WEI))).rejects.toMatchObject({ reason: "capability" });
      nothingLeft();
    });

    it("should drop it when the account changed, the in-app session still here", async () => {
      let account = true;
      await expect(sendWhile(() => (account = false), intentFor(signer.address, nameVenue, NAME_PRICE_WEI), () => account)).rejects.toBeInstanceOf(ReviewEndedError);
      nothingLeft();
    });
  });

  describe("when the account changes while the send waits for the lock", () => {
    it("should read nothing and never ask the wallet", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const lock = queueLock();
      let release = () => {};
      void lock(signer.address, () => new Promise<void>((resolve) => (release = resolve)));
      let account = true;
      const waiting = expect(sender(lock)(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", () => account)).rejects.toBeInstanceOf(ReviewEndedError);
      await new Promise((resolve) => setTimeout(resolve, 0));
      account = false;
      release();
      await waiting;
      expect(chain.asked).toEqual([]);
      expect(signer.signed).toEqual([]);
    });
  });

  describe("when this browser has no Web Locks", () => {
    it("should refuse as any other step that isn't sent", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const refused = sender((() => Promise.reject(new SendLockUnavailableError())) as never)(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      await expect(refused).rejects.toMatchObject({ name: "SendRefusedError", reason: "lock", code: 4100 });
    });
  });

  describe("when this browser can't read or keep the account's records", () => {
    it.each([
      ["read", { read: () => { throw new Error("blocked"); } }],
      ["keep", { write: () => { throw new Error("quota"); } }],
    ] as const)("should send nothing when it can't %s them", async (_, broken) => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records: { ...records, ...broken }, signer: async () => signer, held: () => true });
      await expect(send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "storage" });
      expect(chain.sent).toEqual([]);
      expect(records.writes).toEqual([]);
    });

    it("should send nothing when it can't keep how an earlier step ended", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      const earlier = record(intent, { purchase: "1:name:other" });
      records.write(signer.address, [earlier]);
      mine(earlier.hash);
      const broken = { ...records, write: () => { throw new Error("quota"); } };
      const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records: broken, signer: async () => signer, held: () => true });
      await expect(send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "storage" });
      expect(signer.signed).toEqual([]);
    });

    it.each([
      ["reading throws", "[]", true],
      ["it holds something else", "{not a list", false],
      ["one entry can't be read, beside one that can", `[${JSON.stringify(V1.sent)},{"hash":"0x12"}]`, false],
      ["one says what it offered per gas in no number", `[${JSON.stringify({ ...V1.sent, feePerGas: "0x1", tipPerGas: "1" })}]`, false],
    ])("should leave what the browser holds as it was when %s", async (_, held, blocked) => {
      const key = `dcl:shop:eth-sends:v1:${signer.address}`;
      const data = new Map([[key, held]]);
      const original = globalThis.localStorage;
      const getItem = (k: string) => {
        if (blocked) throw new Error("blocked");
        return data.get(k) ?? null;
      };
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem, setItem: (k: string, v: string) => void data.set(k, v) } });
      try {
        const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
        const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock: queueLock(), records: localRecordStore(() => clock), signer: async () => signer, held: () => true });
        await expect(send(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "storage" });
      } finally {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
      }
      expect(data.get(key)).toBe(held);
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
    });
  });

  describe("when something never answers", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("should give the wallet up after a while, drop its late signature and let the next send go", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      let answer = (_: typeof signer) => {};
      const lock = queueLock();
      const deps = { buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, held: () => true };
      const hung = createEthereumSender({ ...deps, signer: () => new Promise<typeof signer>((resolve) => (answer = resolve)) })(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      const refused = expect(hung).rejects.toMatchObject({ reason: "signer" });
      const next = createEthereumSender({ ...deps, signer: async () => signer })(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      await vi.advanceTimersByTimeAsync(SIGNER_DEADLINE_MS);
      await refused;
      answer(signer);
      await expect(next).resolves.toMatch(/^0x[0-9a-f]{64}$/);
      expect(chain.sent).toHaveLength(1);
    });

    it("should count a broadcast that times out as sent, and watch it", async () => {
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      chain.broadcast = () => new Promise(() => {}) as never;
      const sent = sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
      const settled = expect(sent).resolves.toMatch(/^0x[0-9a-f]{64}$/);
      await vi.advanceTimersByTimeAsync(RPC_DEADLINE_MS);
      await settled;
      expect(records.read(signer.address).map((r) => r.outcome)).toEqual([undefined]);
    });
  });

  describe("when the pool answers", () => {
    it("should mark a definitive refusal as refused, nothing sent", async () => {
      chain.broadcast = () => {
        throw new RpcError("insufficient funds for gas * price + value", -32000);
      };
      const intent = intentFor(signer.address, nameVenue, NAME_PRICE_WEI);
      await expect(sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE)).rejects.toMatchObject({ reason: "pool" });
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
      const hash = await sender()(signer.address, requestOf(intent, "approve"), confirmIntent(intent), "approve", LIVE);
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
