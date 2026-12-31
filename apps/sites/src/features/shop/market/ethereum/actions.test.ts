// What an email account's actions on Ethereum send (`actions.ts`), through the real store and sender. Over a chain whose
// cancelled signatures change only when a transaction is mined.
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Abi, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { actionGasLimit, type EthereumAction } from "@shop/market/lib/ethereumActions";
import { landNetwork } from "@shop/land/contracts";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import { ensRegistryAbi, registrarAbi } from "@shop/names/name";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { EthereumPurchaseStore } from "./purchase";
import { LOST_AFTER_MS } from "./resolve";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { actionState, listingRemoval, orderRemoval } from "./actions";
import { purchaseKey, venueOf, waitsForNobody, type EthereumPurchase } from "./venue";
import type { Trade } from "../lib/trades";
import type { ReceiptLog } from "../lib/tx";
import { orderCancelledLog } from "../testing";
import type { SendRecord } from "./records";
import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";

const M = 10n ** 18n;
const NOW = 1_800_000_000_000;
const net = landNetwork(TEST_CHAIN);
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const MARKET = latestOffChainMarketplace(TEST_CHAIN).address.toLowerCase();
const OLDER = deployedOffChainMarketplaces(TEST_CHAIN)[1]!.address.toLowerCase();
const SELLER = `0x${"b2".repeat(20)}` as const;
const TOKEN = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);
const STATE = parseAbi([
  "function paused() view returns (bool)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);
const ITEM = { name: "Parcel", kind: "LAND" };
const never = async () => Promise.reject(new Error("not read"));
/** The reads a rental's action never makes. */
const NEVER = { signed: never, allowed: never, offer: never, order: never, record: never };

describe("an account's listing taken down on Ethereum", () => {
  let chain: FakeChain;
  let restore: () => void;
  let account: string;
  let signer: ReturnType<typeof testSigner>;
  let records: ReturnType<typeof memoryRecords>;
  let clock: number;
  let cancelled: boolean;
  let uses: bigint;
  /** What was mined, by its call and contract. */
  let mined: string[];
  /** Whether what is sent is mined at once. */
  let mines: boolean;
  let status: 0 | 1;
  let turn: ReturnType<typeof pageTurn>;

  const store = (purchase: EthereumPurchase, sleep: (ms: number) => Promise<void> = async (ms) => void (clock += ms)) => {
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const lock = queueLock();
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(provider, (tx, intent, step, live) => send(account, tx, intent, step, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(purchase, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn, signedIn: () => true, now: () => clock, sleep });
  };
  const signed = (over: Partial<Trade> = {}): Trade =>
    ({
      id: "t",
      contract: MARKET,
      signer: account,
      signature: `0x${"11".repeat(65)}`,
      type: "public_nft_order",
      network: "ETHEREUM",
      chainId: TEST_CHAIN,
      checks: { uses: 1, expiration: NOW + 3_600_000, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }],
      received: [{ assetType: 1, contractAddress: MANA, amount: (5n * M).toString(), extra: "", beneficiary: account }],
      ...over,
    }) as Trade;
  const removal = (over: Partial<Trade> = {}): EthereumPurchase => ({ kind: "action", chainId: TEST_CHAIN, action: listingRemoval(signed(over), { contractAddress: net.land, tokenId: "7" }, account)!, item: ITEM });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(done()).toBe(true);
  };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    account = signer.address;
    records = memoryRecords();
    clock = NOW;
    cancelled = false;
    uses = 0n;
    mined = [];
    mines = true;
    status = 1;
    turn = pageTurn();
    const answer = (to: string, abi: typeof TOKEN | typeof STATE, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { name: string }[]).find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => 50n * M);
    answer(MANA, TOKEN, "allowance", () => 0n);
    for (const market of [MARKET, OLDER]) {
      answer(market, STATE, "paused", () => false);
      answer(market, STATE, "cancelledSignatures", () => cancelled);
      answer(market, STATE, "signatureUses", () => uses);
      answer(market, STATE, "contractSignatureIndex", () => 0n);
      answer(market, STATE, "signerSignatureIndex", () => 0n);
    }
    chain.estimate = () => 70_000n;
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      chain.pendingNonce += 1;
      if (!mines) return hash;
      const { functionName } = decodeFunctionData({ abi: MARKETPLACE_ABI, data: tx.data! });
      mined.push(`${functionName} ${tx.to!.toLowerCase()}`);
      if (status === 1) cancelled = true;
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      return hash;
    };
  });

  afterEach(() => restore());

  it("should send one call to its marketplace, with no MANA, and end unlisted", async () => {
    const s = store(removal());
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ funds: { mana: { needed: 0n } }, review: { price: 0n, approve: null, steps: ["unlist"], fee: { likely: 70_000n * 11_000_000_000n } } });
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([`cancelSignature ${MARKET}`]);
    expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "unlisted", steps: [{ step: "unlist", state: "confirmed", fee: 40_000n }] }, busy: false, mustStayOpen: false });
    // An older build reads only the three step names.
    expect(records.read(account)).toEqual([expect.objectContaining({ step: "buy", purchase: purchaseKey(removal(), TEST_CHAIN) })]);
  });

  it("should go to the older marketplace it was signed for", async () => {
    const s = store(removal({ contract: OLDER }));
    await s.refresh();
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([`cancelSignature ${OLDER}`]);
  });

  it("should say that it was bought, before the review or after it", async () => {
    uses = 1n;
    const late = store(removal());
    await late.refresh();
    expect(late.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause: "bought" } });
    uses = 0n;
    const s = store(removal());
    await s.refresh();
    uses = 1n;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause: "bought" } });
    expect(chain.sent).toEqual([]);
  });

  it.each<[string, () => EthereumPurchase]>([
    ["was cancelled already", () => ((cancelled = true), removal())],
    ["ran out", () => removal({ checks: { ...signed().checks, expiration: NOW - 1_000 } })],
    ["went with all the account's earlier signatures", () => removal({ checks: { ...signed().checks, signerSignatureIndex: 1 } })],
  ])("should have nothing to send when it %s", async (_, purchase) => {
    const s = store(purchase());
    expect(await s.refresh()).toBe(true);
    expect(s.snapshot()).toMatchObject({ done: { kind: "unlisted", steps: [] }, review: null });
    expect(chain.sent).toEqual([]);
  });

  it("should send nothing when it was cancelled after the review", async () => {
    const s = store(removal());
    await s.refresh();
    cancelled = true;
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should tell that the network turned it down, with what it cost", async () => {
    status = 0;
    const s = store(removal());
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "unlist", state: "failed", fee: 40_000n }] } });
  });

  it("should review nothing that takes more gas than its ceiling, and never ask for more than it", async () => {
    const ceiling = actionGasLimit({ name: "unlist" } as never, "osaka");
    chain.estimate = () => ceiling + 1n;
    const over = store(removal());
    await over.refresh();
    expect(over.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected" } });
    chain.estimate = () => ceiling;
    const at = store(removal());
    await at.refresh();
    expect(await at.confirm()).toBe(true);
    expect(signer.signed[0]!.gas).toBe(ceiling);
  });

  it("should be told after a reload, with what it cost", async () => {
    records.write(account, [{ purchase: purchaseKey(removal(), TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock }]);
    chain.receipts.set(`0x${"ab".repeat(32)}`, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
    const s = store(removal());
    s.start();
    await until(() => s.snapshot().done !== null);
    expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "unlisted", steps: [{ step: "unlist", state: "confirmed", fee: 3n }] } });
  });

  it("should tell a second listing of the token from the first", () => {
    expect(purchaseKey(removal({ signature: `0x${"22".repeat(64)}1b` }), TEST_CHAIN)).not.toBe(purchaseKey(removal(), TEST_CHAIN));
  });

  it.each<[string, () => EthereumPurchase]>([
    ["someone else's listing", () => removal({ signer: SELLER })],
    ["a listing of another token", () => removal({ sent: [{ assetType: 3, contractAddress: net.land, tokenId: "8", extra: "" }] } as never)],
    ["an offer", () => removal({ sent: signed().received, received: signed().sent } as never)],
  ])("should have nothing to review for %s", async (_, purchase) => {
    expect(venueOf(purchase(), account, TEST_CHAIN)).toBeNull();
    const s = store(purchase());
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should not be one for a trade on another contract", () => {
    expect(listingRemoval(signed({ contract: SELLER }), { contractAddress: net.land, tokenId: "7" }, account)).toBeNull();
  });

  describe("when something else of the account is on its way", () => {
    const hash = `0x${"ab".repeat(32)}` as Hex;
    const onItsWay = (purchase: string) => {
      records.write(account, [{ purchase, step: "buy", attempt: "a0", hash, nonce: 4, maxFee: "1", sentAt: clock }]);
      chain.known.add(hash);
      chain.pendingNonce = 5;
    };

    it("should go behind a purchase without waiting for it", async () => {
      onItsWay(`${TEST_CHAIN}:name:another`);
      const s = store(removal());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(signer.signed[0]!.nonce).toBe(5);
    });

    it("should hold no purchase behind it", async () => {
      onItsWay(purchaseKey(removal(), TEST_CHAIN));
      const s = store({ kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } });
      await s.refresh();
      expect(s.snapshot().waitsForAnother).toBeNull();
    });

    it("should not send the same one twice", async () => {
      onItsWay(purchaseKey(removal(), TEST_CHAIN));
      const s = store(removal());
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect(chain.sent).toEqual([]);
    });
  });
});

describe("an account's older listing taken down on Ethereum", () => {
  const BOOK = LEGACY_MARKETPLACE[TEST_CHAIN]!.address.toLowerCase();
  const TOKEN_7 = { contractAddress: net.land.toLowerCase(), tokenId: "7" };
  const [ORDER, NEWER] = [`0x${"7a".repeat(32)}`, `0x${"8b".repeat(32)}`] as const;
  const EMPTY = { id: `0x${"00".repeat(32)}`, seller: `0x${"00".repeat(20)}`, expiresAt: 0n };
  const HASH: Hex = `0x${"ab".repeat(32)}`;
  const ORDER_OF = parseAbi(["function orderByAssetId(address, uint256) view returns (bytes32, address, address, uint256, uint256)", "function ownerOf(uint256) view returns (address)"]);
  let chain: FakeChain;
  let restore: () => void;
  let account: string;
  let signer: ReturnType<typeof testSigner>;
  let records: ReturnType<typeof memoryRecords>;
  let clock: number;
  /** The order the marketplace holds for the token, and who holds the token. */
  let slot: { id: string; seller: string; expiresAt: bigint };
  let owner: string;
  let mined: string[];
  let status: 0 | 1;
  /** What a call that goes through logs. */
  let logged: () => ReceiptLog[];
  /** Whether the marketplace still holds the order once the call went through. */
  let stays: boolean;
  /** Runs as a call reaches the chain, before it is mined. */
  let before: () => void;

  const purchase = (order: string = ORDER): EthereumPurchase => ({ kind: "action", chainId: TEST_CHAIN, action: orderRemoval({ marketplace: BOOK, order }, TOKEN_7, account), item: ITEM });
  const store = (of: EthereumPurchase = purchase()) => {
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const lock = queueLock();
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(provider, (tx, intent, step, live) => send(account, tx, intent, step, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(of, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn: pageTurn(), signedIn: () => true, now: () => clock, sleep: async (ms) => void (clock += ms) });
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(done()).toBe(true);
  };
  const kept = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: purchaseKey(purchase(), TEST_CHAIN), step: "buy", attempt: "a1", hash: HASH, nonce: 4, maxFee: "1", sentAt: clock, ...over });

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    account = signer.address;
    records = memoryRecords();
    clock = NOW;
    slot = { id: ORDER, seller: account, expiresAt: chain.time + 3_600n };
    owner = account;
    mined = [];
    status = 1;
    logged = () => [orderCancelledLog(BOOK, slot.id, account, TOKEN_7)];
    stays = false;
    before = () => undefined;
    const answer = (to: string, abi: Abi, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to.toLowerCase()}:${toFunctionSelector((abi as readonly { name?: string }[]).find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => 0n);
    answer(MANA, TOKEN, "allowance", () => 0n);
    answer(BOOK, ORDER_OF, "orderByAssetId", () => [slot.id, slot.seller, net.land, 5n * M, slot.expiresAt]);
    answer(net.land, ORDER_OF, "ownerOf", () => owner);
    chain.estimate = () => 60_000n;
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      before();
      const { functionName, args } = decodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, data: tx.data! });
      mined.push([functionName, tx.to!.toLowerCase(), ...(args as readonly unknown[]).map((arg) => String(arg).toLowerCase())].join(" "));
      chain.pendingNonce += 1;
      chain.minedNonce += 1n;
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block, logs: status ? logged() : [] });
      if (status && !stays) slot = EMPTY;
      return hash;
    };
  });
  afterEach(() => restore());

  it("should send one call for the token to its marketplace, with no MANA, and end unlisted", async () => {
    const s = store();
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ funds: { mana: { needed: 0n } }, review: { price: 0n, approve: null, steps: ["unlist"], fee: { likely: 60_000n * 11_000_000_000n } } });
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([`cancelOrder ${BOOK} ${TOKEN_7.contractAddress} 7`]);
    expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "unlisted", steps: [{ step: "unlist", state: "confirmed", fee: 40_000n }] }, busy: false, mustStayOpen: false });
    expect(s.snapshot().done?.another).toBeUndefined();
    expect(records.read(account)).toEqual([expect.objectContaining({ step: "buy", purchase: purchaseKey(purchase(), TEST_CHAIN), outcome: "success", removed: ORDER })]);
  });

  it("should take it down for its seller once the token is somebody else's", async () => {
    owner = SELLER;
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(true);
    expect(s.snapshot().done).toMatchObject({ kind: "unlisted" });
  });

  it("should say that another listing of the token came down, when a newer one took its place as it was sent", async () => {
    before = () => void (slot = { ...slot, id: NEWER });
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(true);
    expect(s.snapshot().done).toMatchObject({ kind: "unlisted", another: true });
    expect(records.read(account)[0]).toMatchObject({ outcome: "success", removed: NEWER });
  });

  it("should read the marketplace again when its receipt doesn't say what came down", async () => {
    logged = () => [];
    const s = store();
    await s.refresh();
    await s.confirm();
    await until(() => s.snapshot().done !== null);
    expect(s.snapshot().done).toMatchObject({ kind: "unlisted" });
    expect(records.read(account)[0]).toMatchObject({ outcome: "success" });
    expect(records.read(account)[0]).not.toHaveProperty("removed");
  });

  it.each<[string, () => ReceiptLog[]]>([
    ["names nothing", () => []],
    ["names it from another contract", () => [orderCancelledLog(MARKET, ORDER, account, TOKEN_7)]],
  ])("should not say that it came down, and review it again, when its receipt %s and the marketplace still holds it", async (_, logs) => {
    logged = logs;
    stays = true;
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    await until(() => s.snapshot().review !== null && !s.snapshot().busy);
    expect(s.snapshot()).toMatchObject({ done: null, review: { steps: ["unlist"] } });
    expect(mined).toHaveLength(1);
    expect(records.read(account)[0]).not.toHaveProperty("removed");
  });

  it.each<[string, () => unknown]>([
    ["there is none", () => (slot = EMPTY)],
    ["there is a newer one", () => (slot = { ...slot, id: NEWER })],
  ])("should have nothing to send when %s and the account still has the token", async (_, change) => {
    change();
    const s = store();
    expect(await s.refresh()).toBe(true);
    expect(s.snapshot()).toMatchObject({ done: { kind: "unlisted", steps: [] }, review: null });
    expect(chain.sent).toEqual([]);
  });

  it.each<[string, string, () => unknown]>([
    ["it is gone and so is the token, which may have been sold", "moved", () => ([slot, owner] = [EMPTY, SELLER])],
    ["it ran out", "listing-ended", () => (slot = { ...slot, expiresAt: chain.time })],
  ])("should send nothing when %s, before the review or after it", async (_, cause, change) => {
    const s = store();
    await s.refresh();
    expect(s.snapshot().review).not.toBeNull();
    change();
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause } });
    const late = store();
    await late.refresh();
    expect(late.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause } });
    expect(chain.sent).toEqual([]);
  });

  it("should review nothing for an order of somebody else's", async () => {
    slot = { ...slot, seller: SELLER };
    const s = store();
    await s.refresh();
    expect(s.snapshot().review).toBeNull();
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should tell that the network turned it down, with what it cost", async () => {
    status = 0;
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "unlist", state: "failed", fee: 40_000n }] } });
  });

  describe("and told after a reload", () => {
    const reload = async (logs: ReceiptLog[]) => {
      records.write(account, [kept()]);
      chain.receipts.set(HASH, { status: 1, gasUsed: 3n, price: 1n, block: chain.block, logs });
      const s = store();
      s.start();
      await until(() => s.snapshot().done !== null || s.snapshot().review !== null);
      return s.snapshot();
    };

    it("should say it came down, with what it cost", async () => {
      slot = EMPTY;
      const { done } = await reload([orderCancelledLog(BOOK, ORDER, account, TOKEN_7)]);
      expect(done).toMatchObject({ kind: "unlisted", steps: [{ step: "unlist", state: "confirmed", fee: 3n }] });
      expect(done?.another).toBeUndefined();
    });

    it("should say that another one came down", async () => {
      slot = EMPTY;
      expect((await reload([orderCancelledLog(BOOK, NEWER, account, TOKEN_7)])).done).toMatchObject({ kind: "unlisted", another: true });
    });

    it.each<[string, () => ReceiptLog[]]>([
      ["nothing", () => []],
      ["one of another contract", () => [orderCancelledLog(MARKET, ORDER, account, TOKEN_7)]],
      ["one of another token", () => [orderCancelledLog(BOOK, ORDER, account, { ...TOKEN_7, tokenId: "8" })]],
      ["one of another seller", () => [orderCancelledLog(BOOK, ORDER, SELLER, TOKEN_7)]],
    ])("should review it again while the marketplace still has it, when its receipt names %s", async (_, logs) => {
      const now = await reload(logs());
      expect(now).toMatchObject({ done: null, review: { steps: ["unlist"] } });
    });

    it("should keep what came down from one page to the next", async () => {
      records.write(account, [kept({ outcome: "success", settledAt: clock, block: "100", fee: "3", removed: NEWER })]);
      const s = store();
      s.start();
      await until(() => s.snapshot().done !== null);
      expect(s.snapshot().done).toMatchObject({ kind: "unlisted", another: true });
    });
  });

  it("should tell one order of the token from the next", () => {
    expect(purchaseKey(purchase(NEWER), TEST_CHAIN)).not.toBe(purchaseKey(purchase(), TEST_CHAIN));
  });

  it("should hold no other send, nor wait for one", () => {
    expect(waitsForNobody(purchaseKey(purchase(), TEST_CHAIN))).toBe(true);
  });
});

describe("an account's token sold to an offer on Ethereum", () => {
  const ERC721 = parseAbi(["function ownerOf(uint256) view returns (address)", "function isApprovedForAll(address,address) view returns (bool)", "function setApprovalForAll(address,bool)", "function verifyFingerprint(uint256,bytes) view returns (bool)"]);
  const LAND = net.land.toLowerCase();
  const ESTATE = net.estate.toLowerCase();
  const WORD = `0x${"00".repeat(32)}` as Hex;
  let chain: FakeChain;
  let restore: () => void;
  let signer: ReturnType<typeof testSigner>;
  let account: Hex;
  let records: ReturnType<typeof memoryRecords>;
  let clock: number;
  let trading: boolean;
  let status: 0 | 1;
  let now: { owner: string; allowed: boolean; balance: bigint; allowance: bigint; uses: bigint; cancelled: boolean; parcels: boolean; paused: boolean };
  let mined: string[];
  const permission = (): EthereumPurchase => ({ kind: "action", chainId: TEST_CHAIN, action: { name: "allowSales", args: { owner: account, collection: LAND, marketplace: MARKET } }, item: ITEM });
  const acceptance = (checks: object = {}, contract = LAND, signature: Hex = `0x${"11".repeat(64)}1b`): EthereumPurchase => ({
    kind: "action",
    chainId: TEST_CHAIN,
    action: {
      name: "acceptOffer",
      args: {
        marketplace: MARKET,
        token: { contract, tokenId: 7n },
        price: 5n * M,
        trade: {
          signer: SELLER,
          signature,
          checks: { uses: 1n, expiration: BigInt(NOW / 1000) + 3600n, effective: 0n, salt: WORD, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: WORD, allowedProof: [], externalChecks: [], ...checks },
          sent: [{ assetType: 1n, contractAddress: MANA as Hex, value: 5n * M, beneficiary: account, extra: "0x" }],
          received: [{ assetType: 3n, contractAddress: contract as Hex, value: 7n, beneficiary: SELLER, extra: contract === ESTATE ? `0x${"0f".repeat(32)}` : "0x" }],
        },
      },
    } satisfies EthereumAction,
    item: ITEM,
  });
  const store = (p: EthereumPurchase) => {
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const lock = queueLock();
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => trading });
    registerBoundSender(provider, (tx, intent, at, live) => send(account, tx, intent, at, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(p, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn: pageTurn(), signedIn: () => true, now: () => clock, sleep: async (ms) => void (clock += ms) });
  };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    account = signer.address as Hex;
    records = memoryRecords();
    clock = NOW;
    trading = true;
    status = 1;
    mined = [];
    now = { owner: account, allowed: true, balance: 5n * M, allowance: 5n * M, uses: 0n, cancelled: false, parcels: true, paused: false };
    const answer = (to: string, abi: readonly { name?: string }[], functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector(abi.find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => now.balance);
    answer(MANA, TOKEN, "allowance", () => now.allowance);
    for (const contract of [LAND, ESTATE]) {
      answer(contract, ERC721, "ownerOf", () => now.owner);
      answer(contract, ERC721, "isApprovedForAll", () => now.allowed);
    }
    answer(ESTATE, ERC721, "verifyFingerprint", () => now.parcels);
    answer(MARKET, STATE, "paused", () => now.paused);
    answer(MARKET, STATE, "cancelledSignatures", () => now.cancelled);
    answer(MARKET, STATE, "signatureUses", () => now.uses);
    answer(MARKET, STATE, "contractSignatureIndex", () => 0n);
    answer(MARKET, STATE, "signerSignatureIndex", () => 0n);
    chain.estimate = () => 70_000n;
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      const { functionName } = decodeFunctionData({ abi: [...MARKETPLACE_ABI, ...ERC721], data: tx.data! });
      mined.push(`${functionName} ${tx.to!.toLowerCase()} ${tx.value ?? 0n}`);
      if (status === 1) now = functionName === "accept" ? { ...now, owner: SELLER, uses: 1n } : { ...now, allowed: true };
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      chain.pendingNonce += 1;
      return hash;
    };
  });
  afterEach(() => restore());

  describe("and the token its permission is for was reported as stolen", () => {
    let asked: unknown[];
    let reported: boolean;
    beforeEach(() => {
      [asked, reported] = [[], true];
      setShopClient({ market: { reportedToken: async (token: unknown) => (asked.push(token), { ok: true, data: { reported } }) } } as unknown as ShopClient);
    });
    afterEach(() => setShopClient(null));
    const renting = (): EthereumPurchase => ({ kind: "action", chainId: TEST_CHAIN, action: { name: "allowRentals", args: { owner: account, collection: LAND } }, item: ITEM });

    it.each<[string, () => EthereumPurchase]>([["sell", permission], ["rent", renting]])("should pay for no permission to %s", async (_, purchase) => {
      now.allowed = false;
      const allow = store({ ...purchase(), token: { contractAddress: LAND, tokenId: "7" } } as EthereumPurchase);
      await allow.refresh();
      expect(await allow.confirm()).toBe(false);
      expect(mined).toEqual([]);
      expect(allow.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "reported" });
      expect(asked).toEqual([{ chainId: TEST_CHAIN, contractAddress: LAND.toLowerCase(), tokenId: "7" }]);
    });

    it.each<[string, () => EthereumPurchase]>([["sell", permission], ["rent", renting]])("should pay for the one to %s once it isn't", async (_, purchase) => {
      now.allowed = false;
      reported = false;
      const allow = store({ ...purchase(), token: { contractAddress: LAND, tokenId: "7" } } as EthereumPurchase);
      await allow.refresh();
      expect(await allow.confirm()).toBe(true);
      expect(mined).toHaveLength(1);
    });

    it.each<[string, () => EthereumPurchase]>([["sell", permission], ["rent", renting]])("should drop a permission's new fee to %s once it is for another token, though it can't be read again", async (_, purchase) => {
      now.allowed = false;
      reported = false;
      const named = (tokenId: string) => ({ ...purchase(), token: { contractAddress: LAND, tokenId } }) as EthereumPurchase;
      const allow = store(named("12"));
      await allow.refresh();
      chain.baseFee = 50_000_000_000n;
      await allow.confirm();
      expect(allow.snapshot().send).toMatchObject({ kind: "fee-moved" });
      chain.estimate = () => {
        throw new Error("no answer");
      };
      allow.adopt(named("12"));
      expect(allow.snapshot().send).toMatchObject({ kind: "fee-moved" });
      allow.adopt(named("13"));
      await allow.refresh();
      expect(allow.snapshot().send).toBeNull();
      expect(await allow.confirmFee()).toBe(false);
      expect(mined).toEqual([]);
    });

    it.each<[string, () => EthereumPurchase]>([["sell", permission], ["rent", renting]])("should pay for no permission to %s once what it is for stops holding while the report is read", async (_, purchase) => {
      now.allowed = false;
      reported = false;
      let holds = true;
      setShopClient({ market: { reportedToken: async () => ((holds = false), { ok: true, data: { reported } }) } } as unknown as ShopClient);
      const allow = store({ ...purchase(), token: { contractAddress: LAND, tokenId: "7" } } as EthereumPurchase);
      await allow.refresh();
      expect(await allow.confirmWith(null, undefined, undefined, () => holds)).toBe(false);
      expect(holds).toBe(false);
      expect(mined).toEqual([]);
      expect(allow.snapshot()).toMatchObject({ mustStayOpen: false, busy: false, send: { kind: "failed", reason: "rejected" } });
    });
  });

  it("should allow the marketplace once, and then sell for the offer, each its own send", async () => {
    now.allowed = false;
    const allow = store(permission());
    await allow.refresh();
    expect(allow.snapshot()).toMatchObject({ review: { price: 0n, approve: null, steps: ["allow"] } });
    expect(await allow.confirm()).toBe(true);
    expect(allow.snapshot()).toMatchObject({ done: { kind: "allowed" } });
    const sell = store(acceptance());
    await sell.refresh();
    expect(sell.snapshot()).toMatchObject({ review: { approve: null, steps: ["accept"] } });
    expect(await sell.confirm()).toBe(true);
    expect(sell.snapshot()).toMatchObject({ send: null, done: { kind: "sold", steps: [{ step: "accept", state: "confirmed" }] } });
    expect(mined).toEqual([`setApprovalForAll ${LAND} 0`, `accept ${MARKET} 0`]);
    const [first, second] = records.read(account);
    expect(first!.purchase).not.toBe(second!.purchase);
  });

  it("should send no permission the account gave already", async () => {
    const s = store(permission());
    expect(await s.refresh()).toBe(true);
    expect(s.snapshot()).toMatchObject({ review: null, done: { kind: "allowed", steps: [] } });
  });

  it("should ask again for a permission revoked since, whatever its record says", async () => {
    now.allowed = false;
    const s = store(permission());
    await s.refresh();
    await s.confirm();
    now.allowed = false;
    const again = store(permission());
    again.start();
    for (let i = 0; i < 200 && !again.snapshot().review; i++) await new Promise((r) => setTimeout(r, 0));
    expect(again.snapshot()).toMatchObject({ done: null, review: { steps: ["allow"] } });
    expect(await again.confirm()).toBe(true);
    expect(mined).toHaveLength(2);
  });

  it("should be told after a reload that it was sold", async () => {
    const s = store(acceptance());
    await s.refresh();
    await s.confirm();
    const again = store(acceptance());
    again.start();
    for (let i = 0; i < 200 && !again.snapshot().done; i++) await new Promise((r) => setTimeout(r, 0));
    expect(again.snapshot()).toMatchObject({ send: null, done: { kind: "sold" } });
  });

  it.each<[string, string | undefined, () => void, (() => EthereumPurchase)?]>([
    ["somebody took it", "offer-ended", () => (now.uses = 1n)],
    ["it was cancelled", "offer-ended", () => (now.cancelled = true)],
    ["it ran out", "offer-ended", () => {}, () => acceptance({ expiration: BigInt(NOW / 1000) - 1n })],
    ["its marketplace is paused", undefined, () => (now.paused = true)],
    ["the Estate's parcels changed", "offer-ended", () => (now.parcels = false), () => acceptance({}, ESTATE)],
    ["the token left the account", "moved", () => (now.owner = SELLER)],
    ["the buyer has less MANA", "bidder-short", () => (now.balance = 5n * M - 1n)],
    ["the buyer took back the permission over their MANA", "bidder-short", () => (now.allowance = 0n)],
  ])("should say why when %s, and send nothing", async (_, cause, change, purchase = acceptance) => {
    change();
    const s = store(purchase());
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ review: null, done: null, send: { kind: "failed", reason: "rejected", ...(cause ? { cause } : {}) } });
    if (!cause) expect(s.snapshot().send).not.toHaveProperty("cause");
    expect(chain.sent).toEqual([]);
  });

  it("should send nothing when the buyer can't pay any more after the review", async () => {
    const s = store(acceptance());
    await s.refresh();
    now.balance = 0n;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "failed", cause: "bidder-short" });
    expect(chain.sent).toEqual([]);
  });

  it.each<[string, () => EthereumPurchase]>([
    ["without the permission", () => ((now.allowed = false), acceptance())],
    ["before it starts", () => acceptance({ effective: BigInt(NOW / 1000) + 60n })],
  ])("should review nothing %s", async (_, purchase) => {
    const s = store(purchase());
    await s.refresh();
    expect(s.snapshot().review).toBeNull();
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should tell an offer that lacks only the permission from one it can't say anything of", async () => {
    const { venueOf, venueState } = await import("./venue");
    const read = (p = acceptance()) => venueState(venueOf(p, account, TEST_CHAIN)!, account, TEST_CHAIN, chain.block, async () => {});
    now.allowed = false;
    expect(await read()).toEqual({ kind: "unknown", needs: "permission" });
    expect(await read(acceptance({ effective: BigInt(NOW / 1000) + 60n }))).toEqual({ kind: "unknown" });
    chain.calls.set(`${MANA}:${toFunctionSelector(TOKEN.find((f) => f.name === "balanceOf") as never)}`, () => {
      throw new Error("no answer");
    });
    expect(await read()).toEqual({ kind: "unknown" });
  });

  it.each([permission, acceptance])("should sign nothing once the switch is off", async (purchase) => {
    if (purchase === permission) now.allowed = false;
    const s = store(purchase());
    await s.refresh();
    expect(s.snapshot().review).not.toBeNull();
    trading = false;
    expect(await s.confirm()).toBe(false);
    expect(signer.signed).toEqual([]);
  });

  it.each([
    ["allowSales", permission],
    ["acceptOffer", acceptance],
  ] as const)("should offer the new fee when %s takes more at the send, and never pass its ceiling", async (name, purchase) => {
    if (name === "allowSales") now.allowed = false;
    const ceiling = actionGasLimit({ name } as never, "osaka");
    const s = store(purchase());
    await s.refresh();
    chain.estimate = () => ceiling;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
    expect(chain.sent).toEqual([]);
    expect(await s.confirmFee()).toBe(true);
    expect(signer.signed.at(-1)!.gas).toBe(ceiling);
  });

  it.each([
    ["allowSales", permission],
    ["acceptOffer", acceptance],
  ] as const)("should stop when %s takes more than its ceiling at the send", async (name, purchase) => {
    if (name === "allowSales") now.allowed = false;
    const s = store(purchase());
    await s.refresh();
    chain.estimate = () => actionGasLimit({ name } as never, "osaka") + 1n;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected" });
    expect(chain.sent).toEqual([]);
  });

  describe("when another send of the token is on its way", () => {
    const second = () => acceptance({}, LAND, `0x${"22".repeat(64)}1b`);
    /** The network has what is sent, and mines nothing. */
    const pending = () => {
      chain.broadcast = (raw) => {
        chain.known.add(keccak256(raw));
        chain.pendingNonce += 1;
        return keccak256(raw);
      };
    };

    it("should send one of two offers reviewed in two tabs", async () => {
      const [one, two] = [store(acceptance()), store(second())];
      await one.refresh();
      await two.refresh();
      expect(two.snapshot().review).not.toBeNull();
      pending();
      await one.confirm();
      const { hash } = records.read(account)[0]!;
      expect(await two.confirm()).toBe(false);
      expect(two.snapshot()).toMatchObject({ waitsForAnother: { hash, earlierTransfer: false }, send: { kind: "failed", reason: "rejected" } });
      expect(chain.sent).toHaveLength(1);
    });

    const GWEI = 1_000_000_000n;
    /** A send the network lost, at the nonce the next one takes. */
    const lost = (purchase: string, tip: bigint, fee = 21n * GWEI) =>
      records.write(account, [{ purchase, step: "buy", attempt: "a0", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, feePerGas: fee.toString(), tipPerGas: tip.toString() }]);
    const other = () => purchaseKey(second(), TEST_CHAIN);
    const given = () => `${TEST_CHAIN}:transfer:${LAND}:7:${SELLER.toLowerCase()}`;

    it.each([
      ["another offer's acceptance", other],
      ["a transfer", given],
    ])("should offer more than %s it takes the place of, and say so in the review", async (_, purchase) => {
      lost(purchase(), 2n * GWEI);
      const s = store(acceptance());
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ replaces: true });
      expect(await s.confirm()).toBe(true);
      expect(signer.signed.at(-1)).toMatchObject({ nonce: 4, maxPriorityFeePerGas: 2_250_000_000n });
      expect(signer.signed.at(-1)!.maxFeePerGas).toBeGreaterThanOrEqual(23_625_000_000n);
    });

    it("should ask for the new fee when the other was lost since the review", async () => {
      const s = store(acceptance());
      await s.refresh();
      expect(s.snapshot().review).not.toHaveProperty("replaces");
      lost(other(), 2n * GWEI);
      expect(await s.confirm()).toBe(false);
      const moved = s.snapshot().send as { kind: string; replaces?: true; fee: { max: bigint } };
      expect(moved).toMatchObject({ kind: "fee-moved", replaces: true });
      expect(signer.signed).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      const sent = signer.signed.at(-1)!;
      expect(sent).toMatchObject({ nonce: 4, maxPriorityFeePerGas: 2_250_000_000n });
      // What was confirmed there is the fee that replaces the other: nothing more was asked for.
      expect(sent.gas * sent.maxFeePerGas).toBe(moved.fee.max);
      expect(sent.maxFeePerGas).toBeGreaterThanOrEqual(23_625_000_000n);
    });

    it("should not say that a moved fee replaces another it isn't enough for: it asks for a new one", async () => {
      const s = store(acceptance());
      await s.refresh();
      chain.baseFee *= 3n;
      // Lost once the new fee was read, as what is left to pay it with is.
      chain.ethBalanceAt = () => (lost(other(), 5n * GWEI, 500n * GWEI), chain.ethBalance);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      expect(s.snapshot().send).not.toHaveProperty("replaces");
      expect(await s.confirmFee()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", replaces: true });
      expect(signer.signed).toEqual([]);
    });

    it("should not say that a moved fee replaces another when it only follows the network", async () => {
      const s = store(acceptance());
      await s.refresh();
      chain.baseFee *= 3n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      expect(s.snapshot().send).not.toHaveProperty("replaces");
    });

    it("should offer up to what a transfer may, and stop past it", async () => {
      lost(other(), 5n * GWEI);
      const s = store(acceptance());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(signer.signed.at(-1)).toMatchObject({ maxPriorityFeePerGas: 5_625_000_000n });
      now = { ...now, owner: account, uses: 0n };
      chain.pendingNonce = 4;
      chain.minedNonce = 4n;
      lost(other(), 5_500_000_000n);
      const late = store(acceptance({}, LAND, `0x${"33".repeat(64)}1b`));
      await late.refresh();
      expect(late.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "too-many-tries" } });
    });

    it("should review nothing while a transfer of it may go through, and review it once that failed", async () => {
      const hash = `0x${"ab".repeat(32)}` as Hex;
      records.write(account, [{ purchase: `${TEST_CHAIN}:transfer:${LAND}:7:${SELLER.toLowerCase()}`, step: "buy", attempt: "a0", hash, nonce: 4, maxFee: "1", sentAt: clock }]);
      chain.known.add(hash);
      chain.pendingNonce = 5;
      const s = store(acceptance());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, waitsForAnother: { hash, earlierTransfer: true } });
      chain.receipts.set(hash, { status: 0, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 5n;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: { steps: ["accept"] } });
    });

    it("should neither outbid nor mention a send that ended while its page was closed", async () => {
      lost(other(), 5_500_000_000n);
      chain.receipts.set(`0x${"ab".repeat(32)}`, { status: 0, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 5n;
      chain.pendingNonce = 5;
      const s = store(acceptance());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, review: { steps: ["accept"] } });
      expect(s.snapshot().review).not.toHaveProperty("replaces");
    });

    it("should neither outbid nor mention one whose end is only seen once its failed read is made again", async () => {
      // Outbid, it would take more than an acceptance may offer.
      lost(other(), 5_500_000_000n);
      const hash = `0x${"ab".repeat(32)}` as Hex;
      chain.receipts.set(hash, { status: 0, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 5n;
      chain.pendingNonce = 5;
      const get = chain.receipts.get.bind(chain.receipts);
      let asked = 0;
      chain.receipts.get = (of) => {
        if (of === hash && asked++ === 0) throw new Error("no answer");
        return get(of);
      };
      const s = store(acceptance());
      await s.refresh();
      expect(asked).toBeGreaterThan(1);
      expect(s.snapshot()).toMatchObject({ send: null, review: { steps: ["accept"] } });
      expect(s.snapshot().review).not.toHaveProperty("replaces");
      expect(records.read(account)[0]).toMatchObject({ outcome: "reverted" });
    });
  });

  it.each([
    ["given", 1 as const, true, { send: null, done: { kind: "allowed" } }],
    ["refused by the network", 0 as const, false, { send: null, done: null, review: { steps: ["allow"] } }],
  ])("should say what the chain says of a permission found on its way after a reload, once %s", async (_, ends, allowed, shown) => {
    const hash = `0x${"ab".repeat(32)}` as Hex;
    records.write(account, [{ purchase: purchaseKey(permission(), TEST_CHAIN), step: "buy", attempt: "a0", hash, nonce: 4, maxFee: "1", sentAt: clock }]);
    chain.known.add(hash);
    chain.pendingNonce = 5;
    now.allowed = false;
    const s = store(permission());
    let polled = 0;
    const receipt = { status: ends, gasUsed: 1n, price: 1n, block: chain.block };
    s.subscribe(() => {
      if (s.snapshot().send?.kind !== "sending" || polled++ > 0) return;
      now.allowed = allowed;
      chain.minedNonce = 5n;
      chain.receipts.set(hash, receipt);
    });
    s.start();
    for (let i = 0; i < 300 && !(polled > 0 && s.snapshot().send === null && (s.snapshot().done || s.snapshot().review)); i++) await new Promise((r) => setTimeout(r, 0));
    expect(polled).toBeGreaterThan(0);
    expect(s.snapshot()).toMatchObject(shown);
    expect(chain.sent).toEqual([]);
  });

  it("should be the same send for one permission or offer, and another for the next", () => {
    expect(purchaseKey(acceptance({}, LAND, `0x${"22".repeat(64)}1b`), TEST_CHAIN)).not.toBe(purchaseKey(acceptance(), TEST_CHAIN));
    for (const p of [permission(), acceptance()]) expect(waitsForNobody(purchaseKey(p, TEST_CHAIN))).toBe(true);
  });
});

describe.each(["withdrawRental", "takeBack"] as const)("an account's LAND in the Rentals contract: %s", (name) => {
  const RENTALS = net.rentals.toLowerCase();
  const SECOND = BigInt(NOW / 1000);
  const UNTIL = SECOND - 86_400n;
  const step = name === "takeBack" ? "take-back" : "unlist";
  const kind = name === "takeBack" ? "taken-back" : "unlisted";
  let chain: FakeChain;
  let restore: () => void;
  let signer: ReturnType<typeof testSigner>;
  let account: Hex;
  let records: ReturnType<typeof memoryRecords>;
  let now: { lessor: Hex; until: bigint; index: bigint };
  let mined: string[];
  let status: 0 | 1;
  let clock: number;
  const purchase = (over: object = {}): EthereumPurchase => ({
    kind: "action",
    chainId: TEST_CHAIN,
    action: { name, args: { lessor: account, contract: net.land, tokenId: 7n, until: UNTIL, ...(name === "withdrawRental" ? { index: 2n, expiresAt: SECOND + 3_600n } : {}), ...over } } as never,
    item: ITEM,
  });
  const store = (p = purchase()) => {
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const lock = queueLock();
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(provider, (tx, intent, at, live) => send(account, tx, intent, at, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(p, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn: pageTurn(), signedIn: () => true, now: () => clock, sleep: async (ms) => void (clock += ms) });
  };
  const rentedAgain = () => (now = { lessor: account, until: SECOND + 86_400n, index: 3n });

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    account = signer.address as Hex;
    records = memoryRecords();
    now = { lessor: account, until: UNTIL, index: 2n };
    mined = [];
    status = 1;
    clock = NOW;
    const answer = (to: string, abi: typeof TOKEN | typeof RENTALS_ABI, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { name: string }[]).find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => 0n);
    answer(MANA, TOKEN, "allowance", () => 0n);
    answer(RENTALS, RENTALS_ABI, "getRental", () => [now.lessor, SELLER, now.until]);
    answer(RENTALS, RENTALS_ABI, "getAssetIndex", () => now.index);
    chain.estimate = () => 70_000n;
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      const call = decodeFunctionData({ abi: RENTALS_ABI, data: tx.data! });
      mined.push(`${call.functionName} ${tx.to!.toLowerCase()} ${tx.value ?? 0n}`);
      if (status === 1) now = name === "takeBack" ? { ...now, lessor: `0x${"00".repeat(20)}` } : { ...now, index: now.index + 1n };
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      chain.pendingNonce += 1;
      return hash;
    };
  });
  afterEach(() => restore());

  it("should send its one call to the Rentals contract, with no MANA and no ETH, and end", async () => {
    const s = store();
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ funds: { mana: { needed: 0n } }, review: { price: 0n, approve: null, steps: [step] } });
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([`${name === "takeBack" ? "claim" : "bumpAssetIndex"} ${RENTALS} 0`]);
    expect(s.snapshot()).toMatchObject({ send: null, done: { kind, steps: [{ step, state: "confirmed", fee: 40_000n }] } });
    // Asked again, nothing is left to send.
    const again = store();
    expect(await again.refresh()).toBe(true);
    expect(chain.sent).toHaveLength(1);
  });

  it("should say that somebody rented it, before the review or after it, and send nothing", async () => {
    const s = store();
    await s.refresh();
    rentedAgain();
    expect(await s.confirm()).toBe(false);
    const late = store();
    await late.refresh();
    for (const view of [s, late]) expect(view.snapshot()).toMatchObject({ review: null, done: null, send: { kind: "failed", reason: "rejected", cause: "rented" } });
    expect(chain.sent).toEqual([]);
  });

  it("should tell that the network turned it down, with what it cost", async () => {
    status = 0;
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "reverted", steps: [{ step, state: "failed", fee: 40_000n }] } });
  });

  it("should have nothing to review for somebody else's", async () => {
    const other = purchase({ lessor: SELLER });
    expect(venueOf(other, account, TEST_CHAIN)).toBeNull();
    const s = store(other);
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should be another one after the next rental, and wait for no purchase", () => {
    expect(purchaseKey(purchase(name === "takeBack" ? { until: UNTIL + 1n } : { index: 3n }), TEST_CHAIN)).not.toBe(purchaseKey(purchase(), TEST_CHAIN));
    expect(waitsForNobody(purchaseKey(purchase(), TEST_CHAIN))).toBe(true);
  });

  it("should review nothing the chain doesn't show as the page read it", async () => {
    // Its rental isn't over by the chain's clock, or the index went back.
    now = name === "takeBack" ? { ...now, until: SECOND + 60n } : { ...now, index: 1n };
    const s = store(purchase(name === "takeBack" ? { until: SECOND + 60n } : {}));
    await s.refresh();
    expect(s.snapshot().review).toBeNull();
    expect(await s.confirm()).toBe(false);
    expect(chain.sent).toEqual([]);
  });

  it("should offer the new fee when it takes more at the send, and stop its gas at the ceiling", async () => {
    const ceiling = actionGasLimit({ name } as never, "osaka");
    const s = store();
    await s.refresh();
    chain.estimate = () => ceiling;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step, state: "waiting" }] });
    expect(chain.sent).toEqual([]);
    expect(await s.confirmFee()).toBe(true);
    expect(signer.signed.at(-1)!.gas).toBe(ceiling);
  });

  it("should stop when it takes more than its ceiling at the send", async () => {
    const s = store();
    await s.refresh();
    chain.estimate = () => actionGasLimit({ name } as never, "osaka") + 1n;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected" });
    expect(chain.sent).toEqual([]);
  });
});

it("should withdraw the listings of a LAND whose earlier rental is over, or that never had one", async () => {
  // Covered by `state`: only a rental that ends after the one the page read is somebody renting it.
  const reads = (until: bigint) => ({ rented: async () => ({ lessor: SELLER, until, index: 3n, time: 100n }), ...NEVER });
  const action = { name: "withdrawRental" as const, args: { lessor: SELLER, contract: net.land, tokenId: 7n, until: 50n, index: 2n, expiresAt: 200n } };
  expect(await actionState(action, reads(50n))).toEqual({ kind: "over" });
  expect(await actionState(action, reads(51n))).toEqual({ kind: "ended", cause: "rented" });
});

it("should pay to end no rental listing that ended by itself", async () => {
  const at = (time: bigint) => ({ rented: async () => ({ lessor: null, until: 0n, index: 2n, time }), ...NEVER });
  const action = { name: "withdrawRental" as const, args: { lessor: SELLER, contract: net.land, tokenId: 7n, until: 0n, index: 2n, expiresAt: 200n } };
  // Its last second can still be taken.
  expect(await actionState(action, at(200n))).toEqual({ kind: "live" });
  expect(await actionState(action, at(201n))).toEqual({ kind: "ended", cause: "listing-ended" });
});

it("should take a LAND back only once the block is past the end of its rental", async () => {
  const at = (time: bigint) => ({ rented: async () => ({ lessor: SELLER, until: 50n, index: 3n, time }), ...NEVER });
  const action = { name: "takeBack" as const, args: { lessor: SELLER, contract: net.land, tokenId: 7n, until: 50n } };
  // The contract still counts its last second as rented.
  expect(await actionState(action, at(50n))).toEqual({ kind: "unknown" });
  expect(await actionState(action, at(51n))).toEqual({ kind: "live" });
});

describe("an account's NAME, whose ENS record it takes over", () => {
  const REGISTRAR = net.nameRegistrar.toLowerCase();
  const ENS = `0x${"e5".repeat(20)}`;
  const NAME_ITEM = { name: "nacho.dcl.eth", kind: "NAME" };
  let chain: FakeChain;
  let restore: () => void;
  let account: Hex;
  let now: { owner: string; controller: string };
  let status: 0 | 1;
  let mined: unknown[];
  let store: (owner?: string) => EthereumPurchaseStore;

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    const signer = testSigner();
    account = signer.address as Hex;
    const records = memoryRecords();
    now = { owner: account, controller: SELLER };
    status = 1;
    mined = [];
    let clock = NOW;
    const answer = (to: string, abi: Abi, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { name: string }[]).find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => 0n);
    answer(MANA, TOKEN, "allowance", () => 0n);
    answer(REGISTRAR, parseAbi(["function ownerOf(uint256) view returns (address)"]), "ownerOf", () => now.owner);
    answer(REGISTRAR, registrarAbi, "registry", () => ENS);
    answer(REGISTRAR, registrarAbi, "domainNameHash", () => `0x${"d0".repeat(32)}`);
    answer(ENS, ensRegistryAbi, "owner", () => now.controller);
    chain.estimate = () => 44_266n;
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      const call = decodeFunctionData({ abi: registrarAbi, data: tx.data! });
      mined.push([tx.to!.toLowerCase(), call.functionName, ...(call.args ?? []).map((arg) => (typeof arg === "string" ? arg.toLowerCase() : arg)), tx.value ?? 0n]);
      if (status === 1) now = { ...now, controller: account };
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      chain.pendingNonce += 1;
      return hash;
    };
    store = (owner = account) => {
      const provider = { request: async () => Promise.reject(new Error("plain request")) };
      const lock = queueLock();
      const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => true });
      registerBoundSender(provider, (tx, intent, at, live) => send(account, tx, intent, at, live), () => TEST_CHAIN);
      const purchase: EthereumPurchase = { kind: "action", chainId: TEST_CHAIN, action: { name: "takeRecord", args: { owner, token: { contract: net.nameRegistrar, tokenId: 9n } } }, item: NAME_ITEM };
      return new EthereumPurchaseStore(purchase, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn: pageTurn(), signedIn: () => true, now: () => clock, sleep: async (ms) => void (clock += ms) });
    };
  });
  afterEach(() => restore());

  it("should ask the registrar for it, for the account itself, and end", async () => {
    const s = store();
    await s.refresh();
    expect(s.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["take-record"] });
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([[REGISTRAR, "reclaim", 9n, account.toLowerCase(), 0n]]);
    expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "record-taken", steps: [{ step: "take-record", state: "confirmed", fee: 40_000n }] } });
  });

  it("should take it whatever the NAME's marketplace may take, which it never asks", async () => {
    let asked = 0;
    const allows = parseAbi(["function isApprovedForAll(address,address) view returns (bool)", "function getApproved(uint256) view returns (address)"]);
    const none = (functionName: "isApprovedForAll" | "getApproved", result: unknown) =>
      chain.calls.set(`${REGISTRAR}:${toFunctionSelector(allows.find((f) => f.name === functionName)!)}`, () => {
        asked += 1;
        return encodeFunctionResult({ abi: allows, functionName, result } as never);
      });
    none("isApprovedForAll", false);
    none("getApproved", `0x${"0".repeat(40)}`);
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(true);
    expect(mined).toEqual([[REGISTRAR, "reclaim", 9n, account.toLowerCase(), 0n]]);
    expect(asked).toBe(0);
  });

  it("should send nothing when it is the account's already", async () => {
    now.controller = account;
    const s = store();
    expect(await s.refresh()).toBe(true);
    expect(s.snapshot()).toMatchObject({ review: null, done: { kind: "record-taken", steps: [] } });
    expect(chain.sent).toEqual([]);
  });

  it("should send nothing once the NAME isn't the account's", async () => {
    const s = store();
    await s.refresh();
    now.owner = SELLER;
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "moved" });
    expect(chain.sent).toEqual([]);
  });

  it("should tell what a refusal of the network cost, and review it again", async () => {
    status = 0;
    const s = store();
    await s.refresh();
    expect(await s.confirm()).toBe(false);
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted", steps: [{ step: "take-record", state: "failed", fee: 40_000n }] });
    status = 1;
    await s.refresh();
    expect(await s.confirm()).toBe(true);
  });

  it("should take it again when somebody else got it since", async () => {
    const s = store();
    await s.refresh();
    await s.confirm();
    now.controller = SELLER;
    const again = store();
    expect(await again.refresh()).toBe(false);
    expect(await again.confirm()).toBe(true);
    expect(mined).toHaveLength(2);
  });

  it("should say nothing of an earlier end while it reads again, on the same store", async () => {
    const s = store();
    await s.refresh();
    await s.confirm();
    expect(s.snapshot().done).not.toBeNull();
    // Given away with its record, and bought back without it.
    now.controller = SELLER;
    const reading = s.refresh();
    expect(s.snapshot()).toMatchObject({ done: null, send: null, review: null, busy: true });
    expect(await reading).toBe(false);
    expect(s.snapshot()).toMatchObject({ done: null, review: { steps: ["take-record"] } });
    expect(await s.confirm()).toBe(true);
    expect(mined).toHaveLength(2);
  });

  it("should never take it for another account", () => {
    const purchase = { kind: "action", chainId: TEST_CHAIN, action: { name: "takeRecord", args: { owner: SELLER, token: { contract: net.nameRegistrar, tokenId: 9n } } }, item: NAME_ITEM } as EthereumPurchase;
    expect(venueOf(purchase, account, TEST_CHAIN)).toBeNull();
  });
});
