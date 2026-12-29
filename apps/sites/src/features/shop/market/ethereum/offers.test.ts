// What an account's offers on Ethereum send: the approval they share, and a cancel. Over a chain whose allowance and
// cancelled signatures change only when a transaction is mined.
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { landNetwork } from "@shop/land/contracts";
import { deployedOffChainMarketplaces, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import type { ManaWei } from "@shop/model/money";
import { keptPurchase } from "./persisted";
import { EthereumPurchaseStore, UNCONFIRMED_AFTER_MS } from "./purchase";
import type { SendRecord } from "./records";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { purchaseKey, venueOf, type EthereumPurchase } from "./venue";
import { tradeTypedData, type Trade } from "../lib/trades";

const M = 10n ** 18n;
const NOW = 1_800_000_000_000;
const net = landNetwork(TEST_CHAIN);
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const MARKET = latestOffChainMarketplace(TEST_CHAIN).address.toLowerCase();
const OLDER = deployedOffChainMarketplaces(TEST_CHAIN)[1]!.address.toLowerCase();
const SELLER = `0x${"b2".repeat(20)}` as const;
const TOKEN = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256)"]);
const STATE = parseAbi([
  "function paused() view returns (bool)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);
const ITEM = { name: "Parcel", kind: "LAND" };

describe("an account's offers on Ethereum", () => {
  let chain: FakeChain;
  let restore: () => void;
  let account: string;
  let signer: ReturnType<typeof testSigner>;
  let records: ReturnType<typeof memoryRecords>;
  let clock: number;
  let allowance: bigint;
  let cancelled: boolean;
  let uses: bigint;
  /** What was mined: the approvals by their amount, and the rest by its call and contract. */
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
  const offer = (price: bigint, open = 0n): EthereumPurchase => ({ kind: "offer", chainId: TEST_CHAIN, open, price, item: ITEM });
  const signed = (over: Partial<Trade> = {}): Trade =>
    ({
      id: "t",
      contract: MARKET,
      signer: account,
      signature: `0x${"11".repeat(65)}`,
      type: "bid",
      network: "ETHEREUM",
      chainId: TEST_CHAIN,
      checks: { uses: 1, expiration: NOW + 3_600_000, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 1, contractAddress: MANA, amount: (5n * M).toString(), extra: "" }],
      received: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "", beneficiary: account }],
      ...over,
    }) as Trade;
  /** `trade` with the account's own signature for the marketplace it names. */
  const sign = async (trade: Trade): Promise<Trade> => {
    const market = deployedOffChainMarketplaces(TEST_CHAIN).find((m) => m.address.toLowerCase() === trade.contract.toLowerCase())!;
    return { ...trade, signature: await signer.signTypedData(tradeTypedData(trade, market) as never) };
  };
  const cancel = async (over: Partial<Trade> = {}): Promise<EthereumPurchase> => ({ kind: "cancel", trade: await sign(signed(over)), item: ITEM });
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
    allowance = 0n;
    cancelled = false;
    uses = 0n;
    mined = [];
    mines = true;
    status = 1;
    turn = pageTurn();
    const answer = (to: string, abi: typeof TOKEN | typeof STATE, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { name: string }[]).find((f) => f.name === functionName) as never)}`, () => encodeFunctionResult({ abi, functionName, result: result() } as never));
    answer(MANA, TOKEN, "balanceOf", () => 50n * M);
    answer(MANA, TOKEN, "allowance", () => allowance);
    for (const market of [MARKET, OLDER]) {
      answer(market, STATE, "paused", () => false);
      answer(market, STATE, "cancelledSignatures", () => cancelled);
      answer(market, STATE, "signatureUses", () => uses);
      answer(market, STATE, "contractSignatureIndex", () => 0n);
      answer(market, STATE, "signerSignatureIndex", () => 0n);
    }
    chain.estimate = (call) => (call.to.toLowerCase() === MANA ? 46_000n : 70_000n);
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const hash = keccak256(raw);
      chain.pendingNonce += 1;
      if (!mines) return hash;
      if (tx.to!.toLowerCase() === MANA) {
        const amount = decodeFunctionData({ abi: TOKEN, data: tx.data! }).args[1] as bigint;
        mined.push(`approve ${amount / M}`);
        if (status === 1) allowance = amount;
      } else {
        const { functionName } = decodeFunctionData({ abi: MARKETPLACE_ABI, data: tx.data! });
        mined.push(`${functionName} ${tx.to!.toLowerCase()}`);
        if (status === 1) cancelled = true;
      }
      chain.receipts.set(hash, { status, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      return hash;
    };
  });

  afterEach(() => restore());

  describe("when the allowance doesn't cover a new offer and the open ones", () => {
    it("should approve them all, and ask for the new one's MANA alone", async () => {
      const s = store(offer(5n * M, 20n * M));
      expect(await s.refresh()).toBe(false);
      expect(s.snapshot()).toMatchObject({
        funds: { mana: { needed: 5n * M, balance: 50n * M } },
        review: { price: 5n * M, approve: 25n * M, steps: ["approve"], allowanceLeft: null, fee: { likely: 46_000n * 11_000_000_000n, max: 55_200n * 21_000_000_000n } },
        done: null,
      });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ send: null, review: null, busy: false, mustStayOpen: false, done: { kind: "approved", steps: [{ step: "approve", state: "confirmed", fee: 40_000n }] } });
      expect(mined).toEqual(["approve 25"]);
    });

    describe("and its token is reported as stolen", () => {
      let asked: unknown[];
      /** Reported once `from` transactions were mined. */
      const reportedFrom = (from: number) => setShopClient({ market: { reportedToken: async (token: unknown) => (asked.push(token), { ok: true, data: { reported: mined.length >= from } }) } } as unknown as ShopClient);
      const onToken = (): EthereumPurchase => ({ ...(offer(5n * M, 20n * M) as Extract<EthereumPurchase, { kind: "offer" }>), token: { contractAddress: net.land, tokenId: "7" } });
      beforeEach(() => void (asked = []));
      afterEach(() => setShopClient(null));

      it.each<[string, bigint, number, string[], string]>([
        ["pay for no approval", 0n, 0, [], "waiting"],
        ["pay for no reset either", 20n * M, 0, [], "waiting"],
        ["stop between the reset and the approve", 20n * M, 1, ["approve 0"], "waiting"],
      ])("should %s", async (_, before, from, paid, state) => {
        allowance = before;
        reportedFrom(from);
        const s = store(onToken());
        await s.refresh();
        expect(await s.confirm()).toBe(false);
        expect(mined).toEqual(paid);
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "reported", steps: [{ step: "approve", state }] });
        expect(asked[0]).toEqual({ chainId: TEST_CHAIN, contractAddress: net.land.toLowerCase(), tokenId: "7" });
      });

      it("should still cover the open offers again, which are for no token of its own", async () => {
        reportedFrom(0);
        const s = store(offer(0n, 20n * M));
        await s.refresh();
        expect(await s.confirm()).toBe(true);
        expect([mined, asked]).toEqual([["approve 20"], []]);
      });
    });

    it("should reset it first when it is set, shown as one step", async () => {
      allowance = 20n * M;
      const s = store(offer(5n * M, 20n * M));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual(["approve 0", "approve 25"]);
      expect(s.snapshot().done).toEqual({ kind: "approved", steps: [{ step: "approve", state: "confirmed", fee: 80_000n }] });
    });

    describe("and the reset was mined, but the approve can't be sent", () => {
      /** The reset lands, with or without its price in the receipt; then `then`. */
      const afterReset = async (price: bigint | null, then: () => void) => {
        allowance = 20n * M;
        const take = chain.broadcast;
        chain.broadcast = (raw) => {
          const hash = take(raw);
          if (chain.sent.length === 1) {
            if (price === null) chain.receipts.set(hash, { ...chain.receipts.get(hash)!, price });
            then();
          }
          return hash;
        };
        const s = store(offer(5n * M, 20n * M));
        await s.refresh();
        expect(await s.confirm()).toBe(false);
        expect(mined).toEqual(["approve 0"]);
        expect(s.snapshot()).toMatchObject({ mustStayOpen: false, busy: false, done: null });
        return s.snapshot().send;
      };
      const unreachable = () => {
        chain.estimate = () => {
          throw new Error("no answer");
        };
      };
      const dearer = () => void (chain.baseFee = 50_000_000_000n);

      it.each<[string, bigint | null, { fee?: bigint }]>([
        ["what it cost", 1n, { fee: 40_000n }],
        ["that it was sent, when its receipt doesn't say what it cost", null, {}],
      ])("should stop with the approve waiting, the old one cleared, and %s", async (_, price, cost) => {
        expect(await afterReset(price, unreachable)).toEqual({ kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "waiting", ...cost, cleared: true }] });
      });

      it.each<[string, bigint | null, { fee?: bigint }]>([
        ["what it cost", 1n, { fee: 40_000n }],
        ["that it was sent, when its receipt doesn't say what it cost", null, {}],
      ])("should ask for a fee that moved with the old one cleared, and %s", async (_, price, cost) => {
        expect(await afterReset(price, dearer)).toMatchObject({ kind: "fee-moved", steps: [{ step: "approve", state: "waiting", ...cost, cleared: true }] });
      });

      it("should drop a new fee once the offer is for another token, though it can't be read again", async () => {
        const named = (tokenId: string): EthereumPurchase => ({ ...offer(5n * M, 20n * M), token: { contractAddress: net.land, tokenId } }) as EthereumPurchase;
        allowance = 0n;
        const s = store(named("12"));
        await s.refresh();
        dearer();
        await s.confirm();
        expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
        unreachable();
        s.adopt(named("13"));
        await s.refresh();
        expect(s.snapshot().send).toBeNull();
        expect(await s.confirmFee()).toBe(false);
        expect(chain.sent).toHaveLength(0);
      });

      it("should say that none is in place when the approve is turned down", async () => {
        allowance = 20n * M;
        const take = chain.broadcast;
        chain.broadcast = (raw) => {
          if (chain.sent.length === 2) status = 0;
          return take(raw);
        };
        const s = store(offer(5n * M, 20n * M));
        await s.refresh();
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot().send).toEqual({ kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "failed", fee: 80_000n, cleared: true }] });
      });

      it("should not say so when the reset itself is turned down: the old one stands", async () => {
        allowance = 20n * M;
        status = 0;
        const s = store(offer(5n * M, 20n * M));
        await s.refresh();
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot().send).toEqual({ kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "failed", fee: 40_000n }] });
      });

      it("should say so after a reload too", async () => {
        const reset: SendRecord = { purchase: `${TEST_CHAIN}:name:juanito`, step: "reset", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock, outcome: "success", block: "90", settledAt: clock };
        records.write(account, [reset]);
        const s = store({ kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } });
        s.start();
        await until(() => s.snapshot().send !== null);
        expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "waiting", cleared: true }, { step: "register", state: "waiting" }] });
      });
    });

    it("should cover the open ones alone when there is no new one", async () => {
      const s = store(offer(0n, 20n * M));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ funds: { mana: { needed: 0n } }, review: { price: 0n, approve: 20n * M } });
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual(["approve 20"]);
    });

    it("should tell that the approval was turned down", async () => {
      status = 0;
      const s = store(offer(5n * M));
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "failed" }] } });
    });

    it("should not be done when the allowance changed by the time the approval ended", async () => {
      const s = store(offer(5n * M));
      await s.refresh();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        const hash = take(raw);
        allowance = 1n * M;
        return hash;
      };
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, send: null, review: { approve: 5n * M } });
    });
  });

  describe("when the allowance covers them", () => {
    it("should have nothing to send, and no fee", async () => {
      allowance = 25n * M;
      const s = store(offer(5n * M, 20n * M));
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "approved", steps: [] }, review: null, send: null, funds: { eth: { likelyFee: 0n, maxFee: 0n, balance: 10n ** 18n } } });
      expect(await s.confirm()).toBe(false);
      expect(chain.sent).toEqual([]);
    });
  });

  describe("when the network fee can't be read", () => {
    beforeEach(() => {
      Object.defineProperty(chain, "baseFee", {
        get: () => {
          throw new Error("no answer");
        },
      });
    });

    it("should still have nothing to send for an offer the allowance covers", async () => {
      allowance = 25n * M;
      const s = store(offer(5n * M, 20n * M));
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "approved", steps: [] }, funds: { eth: { likelyFee: 0n, maxFee: 0n } } });
    });

    it("should say that it couldn't be read for one that takes an approval", async () => {
      const s = store(offer(5n * M));
      expect(await s.refresh()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, review: null, funds: { mana: { balance: 50n * M }, eth: null } });
    });
  });

  describe("when the form's amounts change", () => {
    it("should read again by itself, and confirm only what it shows then", async () => {
      const s = store(offer(5n * M));
      s.start();
      await until(() => s.snapshot().review !== null);
      s.adopt(offer(9n * M));
      expect(s.snapshot().review).toBeNull();
      expect(await s.confirm()).toBe(false);
      await until(() => s.snapshot().review !== null);
      expect(s.snapshot().review).toMatchObject({ approve: 9n * M });
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual(["approve 9"]);
      s.adopt(offer(12n * M));
      expect(s.snapshot().done).toBeNull();
      await until(() => s.snapshot().review !== null);
    });

    it("should not be done for amounts that changed while it was approving", async () => {
      const s = store(offer(5n * M));
      s.start();
      await until(() => s.snapshot().review !== null);
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        s.adopt(offer(9n * M));
        return take(raw);
      };
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, review: { approve: 9n * M } });
    });

    it("should read nothing again for the same amounts in another object", async () => {
      const s = store(offer(5n * M));
      s.start();
      await until(() => s.snapshot().review !== null);
      const asked = chain.asked.length;
      s.adopt(offer(5n * M));
      await new Promise((r) => setTimeout(r, 5));
      expect(chain.asked).toHaveLength(asked);
    });
  });

  it("should answer whoever asks while it reads with that same read", async () => {
    allowance = 5n * M;
    const s = store(offer(5n * M));
    const [first, second] = [s.refresh(), s.refresh()];
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(chain.asked.filter((m) => m === "eth_getBalance")).toHaveLength(1);
  });

  it.each([
    ["nothing at all", offer(0n)],
    ["a price below zero", offer(-1n, 5n)],
    ["more than a billion MANA", offer(10n ** 27n, 1n)],
  ])("should have no approval for %s", (_, purchase) => {
    expect(venueOf(purchase, account, TEST_CHAIN)).toBeNull();
  });

  describe("when the approval is found on its way after a reload", () => {
    const pending = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: purchaseKey(offer(1n), TEST_CHAIN), step: "approve", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock, ...over });

    it("should show it, then be done if the allowance covers the offer of the form now", async () => {
      records.write(account, [pending()]);
      chain.known.add(pending().hash);
      let polls = 0;
      const s = store(offer(5n * M), async (ms) => {
        clock += ms;
        if (++polls !== 3) return;
        allowance = 5n * M;
        chain.receipts.set(pending().hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
        chain.minedNonce = 5n;
      });
      const shown: unknown[] = [];
      s.subscribe(() => shown.push(s.snapshot().send));
      s.start();
      await until(() => s.snapshot().done !== null);
      expect(shown).toContainEqual({ kind: "sending", steps: [{ step: "approve", state: "sent" }] });
      expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "approved", steps: [] } });
      expect(chain.sent).toEqual([]);
    });

    it("should send no second one while it is", async () => {
      records.write(account, [pending({ sentAt: clock - UNCONFIRMED_AFTER_MS })]);
      chain.known.add(pending().hash);
      const s = store(offer(5n * M));
      s.start();
      await until(() => s.snapshot().send !== null);
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false });
      expect(await s.refresh()).toBe(false);
      expect(await s.confirm()).toBe(false);
      expect(chain.sent).toEqual([]);
    });

    it.each(["success", "reverted", "dropped"] as const)("should go by the chain, not by one that ended as %s", async (outcome) => {
      records.write(account, [pending({ outcome, settledAt: clock, ...(outcome === "success" ? { block: "90" } : {}) })]);
      const s = store(offer(5n * M));
      s.start();
      await until(() => s.snapshot().review !== null);
      expect(s.snapshot()).toMatchObject({ send: null, review: { approve: 5n * M } });
    });

    it("should never be taken for a purchase of a token", async () => {
      records.write(account, [pending(), pending({ purchase: purchaseKey(await cancel(), TEST_CHAIN), step: "buy" })]);
      expect(keptPurchase(account, { chainId: TEST_CHAIN, contractAddress: net.land, tokenId: "7" }, ITEM, records)).toBeNull();
    });
  });

  describe("when an offer is cancelled", () => {
    it("should send one call to its marketplace, with no MANA, and end cancelled", async () => {
      const s = store(await cancel());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ funds: { mana: { needed: 0n } }, review: { price: 5n * M, approve: null, steps: ["cancel"], fee: { likely: 70_000n * 11_000_000_000n } } });
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual([`cancelSignature ${MARKET}`]);
      expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "cancelled", steps: [{ step: "cancel", state: "confirmed", fee: 40_000n }] }, busy: false, mustStayOpen: false });
      // An older build reads only the three step names.
      expect(records.read(account)).toEqual([expect.objectContaining({ step: "buy", purchase: purchaseKey(await cancel(), TEST_CHAIN) })]);
      expect(records.read(account)[0]).not.toHaveProperty("token");
    });

    it("should go to the older marketplace it was signed for", async () => {
      const s = store(await cancel({ contract: OLDER }));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual([`cancelSignature ${OLDER}`]);
    });

    it("should cancel one priced in dollars exactly as it was signed, whatever address its price names", async () => {
      const trade = await sign(signed({ sent: [{ assetType: 2, contractAddress: SELLER, amount: (5n * M).toString(), extra: "" }] as never }));
      const s = store({ kind: "cancel", trade, item: ITEM });
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      const [sent] = decodeFunctionData({ abi: MARKETPLACE_ABI, data: signer.signed[0]!.data }).args![0] as unknown as [{ signature: string; sent: { assetType: bigint; contractAddress: string; value: bigint }[] }];
      expect(sent.signature).toBe(trade.signature);
      expect(sent.sent).toMatchObject([{ assetType: 2n, value: 5n * M }]);
      expect(sent.sent[0]!.contractAddress.toLowerCase()).toBe(SELLER);
    });

    it.each<[string, () => Promise<Trade>]>([
      ["of other terms", async () => ({ ...(await sign(signed())), sent: [{ assetType: 1, contractAddress: MANA, amount: (6n * M).toString(), extra: "" }] }) as Trade],
      ["for another marketplace", async () => ({ ...(await sign(signed({ contract: OLDER }))), contract: MARKET })],
      ["of another account", async () => ({ ...signed(), signature: await testSigner().signTypedData(tradeTypedData(signed(), latestOffChainMarketplace(TEST_CHAIN)) as never) })],
      ["that can't be read", async () => signed()],
    ])("should sign and send nothing for a trade with a signature %s", async (_, trade) => {
      const s = store({ kind: "cancel", trade: await trade(), item: ITEM });
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
    });

    it("should say that it was accepted, before the review or after it", async () => {
      uses = 1n;
      const late = store(await cancel());
      await late.refresh();
      expect(late.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause: "accepted" } });
      uses = 0n;
      const s = store(await cancel());
      await s.refresh();
      uses = 1n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "rejected", cause: "accepted" } });
      expect(chain.sent).toEqual([]);
    });

    it.each<[string, () => Promise<EthereumPurchase>]>([
      ["was cancelled already", () => ((cancelled = true), cancel())],
      ["ran out", () => cancel({ checks: { ...signed().checks, expiration: NOW - 1_000 } })],
      ["went with all the account's earlier signatures", () => cancel({ checks: { ...signed().checks, signerSignatureIndex: 1 } })],
      ["went with all the marketplace's earlier signatures", () => cancel({ checks: { ...signed().checks, contractSignatureIndex: 1 } })],
    ])("should have nothing to send when it %s", async (_, purchase) => {
      const s = store(await purchase());
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "cancelled", steps: [] }, review: null });
      expect(chain.sent).toEqual([]);
    });

    it.each<[string, number]>([
      ["runs ahead of its date", NOW + 2 * 3_600_000],
      ["runs behind", NOW - 86_400_000],
    ])("should cancel one the chain would still take, when this device's clock %s", async (_, deviceClock) => {
      clock = deviceClock;
      // To its very last second, as the marketplace counts it.
      chain.time = BigInt((NOW + 3_600_000) / 1000);
      const s = store(await cancel());
      expect(await s.refresh()).toBe(false);
      expect(s.snapshot()).toMatchObject({ done: null, review: { steps: ["cancel"] } });
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual([`cancelSignature ${MARKET}`]);
    });

    it("should have nothing to send for one that ran out on the chain, whatever this device's clock says", async () => {
      clock = NOW - 86_400_000;
      chain.time = BigInt((NOW + 3_600_000) / 1000) + 1n;
      const s = store(await cancel());
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot().done).toEqual({ kind: "cancelled", steps: [] });
    });

    it("should ask again for the time of a block the node doesn't have yet, and not guess it", async () => {
      chain.headAnswers = [101n];
      const s = store(await cancel(), async () => void (chain.block = 101n));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: { steps: ["cancel"] } });
      expect(chain.asked.filter((m) => m === "eth_getBlockByNumber")).toHaveLength(2);
    });

    it("should send nothing when it was cancelled after the review", async () => {
      const s = store(await cancel());
      await s.refresh();
      cancelled = true;
      expect(await s.confirm()).toBe(false);
      expect(chain.sent).toEqual([]);
    });

    it("should be told after a reload, with what it cost", async () => {
      records.write(account, [{ purchase: purchaseKey(await cancel(), TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock }]);
      chain.receipts.set(`0x${"ab".repeat(32)}`, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
      const s = store(await cancel());
      s.start();
      await until(() => s.snapshot().done !== null);
      expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "cancelled", steps: [{ step: "cancel", state: "confirmed", fee: 3n }] } });
    });

    it("should have no cancel for a trade on another contract", () => {
      expect(venueOf({ kind: "cancel", trade: signed({ contract: SELLER }), item: ITEM }, account, TEST_CHAIN)).toBeNull();
    });
  });

  describe("when something of the account is on its way", () => {
    const sentBefore = (purchase: string): SendRecord => ({ purchase, step: "buy", attempt: "a0", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock });
    const onItsWay = (purchase: string) => {
      records.write(account, [sentBefore(purchase)]);
      chain.known.add(sentBefore(purchase).hash);
      chain.pendingNonce = 5;
    };

    it("should hold an approval, and an offer the allowance covers, behind a purchase", async () => {
      onItsWay(`${TEST_CHAIN}:name:another`);
      for (allowance of [0n, 100n * M]) {
        const s = store(offer(5n * M));
        expect(await s.refresh()).toBe(false);
        expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: sentBefore("").hash }, done: null, review: null });
      }
    });

    it("should hold a purchase behind an approval", async () => {
      onItsWay(purchaseKey(offer(1n), TEST_CHAIN));
      const s = store({ kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } });
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: sentBefore("").hash }, review: null });
    });

    it("should send a cancel behind a purchase", async () => {
      onItsWay(`${TEST_CHAIN}:name:another`);
      const s = store(await cancel());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(signer.signed[0]!.nonce).toBe(5);
    });

    it("should review a cancel while a purchase may still be reaching the network", async () => {
      records.write(account, [sentBefore(`${TEST_CHAIN}:name:another`)]);
      const s = store(await cancel());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: { steps: ["cancel"] } });
    });

    it("should hold nothing behind a cancel", async () => {
      onItsWay(purchaseKey(await cancel(), TEST_CHAIN));
      const s = store(offer(5n * M));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(signer.signed[0]!.nonce).toBe(5);
    });
  });

  describe("when another purchase or offer has the account's turn", () => {
    const busy = () => {
      let end = () => {};
      void turn(account, TEST_CHAIN, () => new Promise<void>((resolve) => (end = resolve)));
      return () => end();
    };
    const order = (): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: ITEM });
    const listed = () => {
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]), "orderByAssetId", [`0x${"0a".repeat(32)}`, SELLER, net.land as Hex, 5n, 4_000_000_000n]);
      scriptCall(chain, net.land, ERC721_ABI, "ownerOf", SELLER);
    };

    it("should send no purchase, and say so", async () => {
      listed();
      const end = busy();
      const s = store(order());
      await s.refresh();
      await s.confirm();
      expect(chain.sent).toEqual([]);
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: null }, send: { kind: "failed", reason: "rejected" }, busy: false, mustStayOpen: false });
      // Only a transfer says that another transaction goes first: a purchase keeps its own words.
      expect(s.snapshot().send).not.toHaveProperty("cause");
      end();
      await new Promise((r) => setTimeout(r, 0));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, send: null, review: { steps: ["approve", "buy"] } });
    });

    it("should not approve the open offers again, which has nothing after it to hold the turn for", async () => {
      const end = busy();
      const s = store(offer(0n, 20n * M));
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect(chain.sent).toEqual([]);
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: null }, send: { kind: "failed", reason: "rejected" } });
      end();
      await new Promise((r) => setTimeout(r, 0));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(mined).toEqual(["approve 20"]);
    });

    it("should leave a new offer's approval to whoever holds its turn, and a cancel to none", async () => {
      busy();
      const approving = store(offer(5n * M));
      await approving.refresh();
      expect(await approving.confirm()).toBe(true);
      const cancelling = store(await cancel());
      await cancelling.refresh();
      expect(await cancelling.confirm()).toBe(true);
    });
  });

  describe("when a purchase by a trade uses the allowance offers count on", () => {
    const listing = (contract: string, assetType: 1 | 2): EthereumPurchase =>
      ({
        kind: "trade",
        trade: signed({ contract, signer: SELLER, type: "public_nft_order", sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }], received: [{ assetType, contractAddress: MANA, amount: (10n * M).toString(), extra: "", beneficiary: SELLER }] } as Partial<Trade>),
        manaQuote: assetType === 2 ? ((10n * M) as ManaWei) : null,
        item: ITEM,
      }) as EthereumPurchase;
    const CAP = (10n * M * 105n) / 100n;

    it.each<[string, () => EthereumPurchase, bigint, bigint | null]>([
      ["nothing, when it approves its own price", () => listing(MARKET, 1), 0n, 0n],
      ["the rest, when the allowance covered it", () => listing(MARKET, 1), 25n * M, 15n * M],
      ["nothing, when its price is in USD", () => listing(MARKET, 2), CAP, 0n],
      ["it alone, on an older marketplace", () => listing(OLDER, 1), 25n * M, null],
    ])("should say that it leaves %s", async (_, purchase, set, left) => {
      scriptCall(chain, net.land, ERC721_ABI, "ownerOf", SELLER);
      allowance = set;
      const s = store(await purchase());
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ allowanceLeft: left });
    });
  });
});
