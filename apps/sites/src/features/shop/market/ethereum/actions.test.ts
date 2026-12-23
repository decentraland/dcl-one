// What an email account's actions on Ethereum send (`actions.ts`), through the real store and sender. Over a chain whose
// cancelled signatures change only when a transaction is mined.
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { actionGasCeiling } from "@shop/market/lib/ethereumActions";
import { landNetwork } from "@shop/land/contracts";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { listingRemoval } from "./actions";
import { purchaseKey, venueOf, type EthereumPurchase } from "./venue";
import type { Trade } from "../lib/trades";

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
    const ceiling = actionGasCeiling({ name: "removeListing" } as never);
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
    expect(purchaseKey(removal({ signature: `0x${"22".repeat(65)}` }), TEST_CHAIN)).not.toBe(purchaseKey(removal(), TEST_CHAIN));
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
