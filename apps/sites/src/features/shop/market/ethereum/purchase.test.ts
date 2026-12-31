// @vitest-environment jsdom
import { noteHead } from "@web-core/shop-rpc";
import { keccak256, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { latestOffChainMarketplace, LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { ensRegistryAbi, NAME_PRICE_WEI, registrarAbi } from "@shop/names/name";
import { parseAbi } from "viem";
import { RpcError } from "../lib/rpc";
import { REMOTE_FLAG, primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";
import { ethereumWalletNow, walletHeld } from "./capability";
import { EthereumPurchaseStore, readEthereumFee, readEthereumHeld, UNCONFIRMED_AFTER_MS } from "./purchase";
import type { Turn } from "./lock";
import { localRecordStore, type RecordStore, type SendRecord } from "./records";
import { LOST_AFTER_MS } from "./resolve";
import { createEthereumSender, SendRefusedError } from "./sender";
import { ERC20_READS, fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, scriptSeller, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { pairedCause, purchaseKey, venueOf, type EthereumPurchase } from "./venue";

const net = landNetwork(TEST_CHAIN);
const MANA = manaToken(TEST_CHAIN).address;
const NAME: EthereumPurchase = { kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } };
const LEGACY_ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);

describe("an email account's Ethereum purchase", () => {
  let chain: FakeChain;
  let restore: () => void;
  let signer: ReturnType<typeof testSigner>;
  let records: RecordStore;
  let clock: number;
  let mined: (raw: Hex) => { status: 0 | 1 } | null;
  let sleeps = 0;
  let signedIn: boolean;
  /** The account's send lock: one for the store and the sender, as a page has. */
  let lock: ReturnType<typeof queueLock>;
  let turn: Turn;

  function store(purchase: EthereumPurchase = NAME, wait?: (ms: number) => Promise<void>, held: (confirmed: object, account: string) => boolean = () => true) {
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held });
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    registerBoundSender(provider, (tx, intent, step, live) => send(signer.address, tx, intent, step, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(purchase, {
      chainId: TEST_CHAIN,
      account: signer.address,
      provider: () => provider,
      records,
      lock,
      turn,
      signedIn: () => signedIn,
      now: () => clock,
      sleep:
        wait ??
        (async (ms) => {
          clock += ms;
          // A watch that never stops would loop here for ever: fail it instead.
          if (++sleeps > 10_000) throw new Error("the watch never ended");
        }),
    });
  }

  const settle = async (s: EthereumPurchaseStore) => {
    for (let i = 0; i < 50 && (s.snapshot().busy || s.snapshot().send?.kind === "sending"); i++) await new Promise((r) => setTimeout(r, 0));
  };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    signer = testSigner();
    records = memoryRecords();
    clock = 1_800_000_000_000;
    // The wrapper around the wallet reads this device's clock by itself: the same one the store and the sender are given.
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    mined = () => ({ status: 1 });
    sleeps = 0;
    signedIn = true;
    lock = queueLock();
    turn = pageTurn();
    scriptCall(chain, MANA, ERC20_READS, "balanceOf", 200n * 10n ** 18n);
    scriptCall(chain, MANA, ERC20_READS, "allowance", 0n);
    scriptCall(chain, net.nameRegistrar, registrarAbi, "available", true);
    chain.estimate = (call) => (call.to.toLowerCase() === MANA.toLowerCase() ? 46_000n : 200_000n);
    chain.broadcast = (raw) => {
      const hash = keccak256(raw);
      const outcome = mined(raw);
      if (outcome) chain.receipts.set(hash, { status: outcome.status, gasUsed: 40_000n, price: 11_000_000_000n, block: chain.block });
      chain.minedNonce += 1n;
      chain.pendingNonce += 1;
      return hash;
    };
  });

  afterEach(() => {
    restore();
    vi.restoreAllMocks();
  });

  describe("when the allowance is short", () => {
    it("should review an approve of the venue's own amount, then the registration", async () => {
      const s = store();
      await s.refresh();
      expect(s.snapshot().review).toEqual({
        spender: "the NAMEs contract",
        price: NAME_PRICE_WEI,
        approve: NAME_PRICE_WEI,
        fee: { likely: (46_000n + 200_000n) * 11_000_000_000n, max: (55_200n + 400_000n) * 21_000_000_000n },
        steps: ["approve", "register"],
        allowanceLeft: null,
      });
      expect(s.snapshot().funds).toEqual({
        mana: { needed: NAME_PRICE_WEI, balance: 200n * 10n ** 18n },
        eth: { likelyFee: (46_000n + 200_000n) * 11_000_000_000n, maxFee: (55_200n + 400_000n) * 21_000_000_000n, balance: 10n ** 18n },
      });
    });

    it("should send the approve, then the registration, and complete", async () => {
      const s = store();
      await s.refresh();
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toEqual({
        kind: "complete",
        item: NAME.item,
        price: NAME_PRICE_WEI,
        steps: [
          { step: "approve", state: "confirmed", fee: 40_000n * 11_000_000_000n },
          { step: "register", state: "confirmed", fee: 40_000n * 11_000_000_000n },
        ],
      });
      expect(chain.sent).toHaveLength(2);
      expect(s.snapshot().mustStayOpen).toBe(false);
    });
  });

  describe("held to the wallet the account confirmed with", () => {
    beforeEach(() => {
      primeRemoteFlags({ [`dapps-${REMOTE_FLAG.ethereumByEmail}`]: true });
      setThirdwebSession({ token: "example-session-1", address: signer.address });
    });
    afterEach(() => {
      setThirdwebSession(null);
      primeRemoteFlags(null);
    });

    it("should send it while the account's sign-in stays the one it confirmed with", async () => {
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
      expect(chain.sent).toHaveLength(2);
    });

    it("should send nothing once the account signed in again after it confirmed, while it waited for its turn", async () => {
      // The account's turn comes after it signed in again: what it confirmed was confirmed with the sign-in before.
      turn = async (_account, _chainId, run) => {
        setThirdwebSession({ token: "example-session-2", address: signer.address });
        return run();
      };
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "failed" });
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
    });

    it.each([
      ["the wallet the account has", true],
      ["a wallet the account had before it signed in again", false],
    ])("should send what it confirmed with %s on the press, and nothing otherwise", async (_what, current) => {
      // The wallet of the press, handed over by whoever read it there: the account may have signed in again since.
      const pressed = ethereumWalletNow(signer.address);
      if (!current) setThirdwebSession({ token: "example-session-2", address: signer.address });
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      await s.confirmWith(pressed);
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: current ? "complete" : "failed" });
      expect(chain.sent).toHaveLength(current ? 2 : 0);
      expect(signer.signed).toHaveLength(current ? 2 : 0);
      expect(records.read(signer.address)).toHaveLength(current ? 2 : 0);
    });

    it("should not confirm a review read since the press, and leave it there to be pressed itself", async () => {
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      const seen = s.snapshot().review;
      chain.baseFee *= 2n;
      await s.refresh();
      const now = s.snapshot().review;
      expect(now!.fee.max).toBeGreaterThan(seen!.fee.max);
      const onUpdated = vi.fn();
      expect(await s.confirmWith(ethereumWalletNow(signer.address), seen, onUpdated)).toBe(false);
      expect(onUpdated).toHaveBeenCalledOnce();
      expect(s.snapshot()).toMatchObject({ send: null, review: now, busy: false });
      expect([signer.signed.length, chain.sent.length]).toEqual([0, 0]);
      await s.confirmWith(ethereumWalletNow(signer.address), now);
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    });

    it("should tell it too while the review is still being read again", async () => {
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      const seen = s.snapshot().review;
      const reading = s.refresh();
      const onUpdated = vi.fn();
      expect(await s.confirmWith(ethereumWalletNow(signer.address), seen, onUpdated)).toBe(false);
      expect(onUpdated).toHaveBeenCalledOnce();
      await reading;
      expect(chain.sent).toEqual([]);
    });

    it("should tell nothing of a fee when nothing was sent for another reason, or something was", async () => {
      const onUpdated = vi.fn();
      const refused = store(NAME, undefined, walletHeld);
      await refused.refresh();
      const seen = refused.snapshot().review;
      await refused.confirmWith(null, seen, onUpdated);
      await settle(refused);
      expect(refused.snapshot().send).toMatchObject({ kind: "failed" });
      // Pressed once more on the same review: it has been used.
      await refused.confirmWith(ethereumWalletNow(signer.address), seen, onUpdated);
      // And while it is read again, how that try ended still on screen.
      const again = refused.refresh();
      expect(refused.snapshot().send).toMatchObject({ kind: "failed" });
      await refused.confirmWith(ethereumWalletNow(signer.address), seen, onUpdated);
      await again;
      const sent = store(NAME, undefined, walletHeld);
      await sent.refresh();
      const review = sent.snapshot().review;
      const sending = sent.confirmWith(ethereumWalletNow(signer.address), review, onUpdated);
      await sent.confirmWith(ethereumWalletNow(signer.address), review, onUpdated);
      await sending;
      await settle(sent);
      expect(sent.snapshot().send).toMatchObject({ kind: "complete" });
      expect(onUpdated).not.toHaveBeenCalled();
    });

    it("should send nothing it confirmed with no wallet", async () => {
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      await s.confirmWith(null);
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "failed" });
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
    });

    it.each([
      ["the wallet the account has", true],
      ["a wallet the account had before it signed in again", false],
    ])("should send the steps left after a new fee confirmed with %s on its press, and nothing more otherwise", async (_what, current) => {
      const s = store(NAME, undefined, walletHeld);
      await s.refresh();
      mined = () => {
        chain.baseFee = 50_000_000_000n;
        return { status: 1 };
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      // The new fee's own press reads the wallet there then; the account may sign in again before it is sent.
      const pressed = ethereumWalletNow(signer.address);
      if (!current) setThirdwebSession({ token: "example-session-2", address: signer.address });
      await s.confirmFeeWith(pressed);
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: current ? "complete" : "failed" });
      expect(chain.sent).toHaveLength(current ? 2 : 1);
      expect(signer.signed).toHaveLength(current ? 2 : 1);
      expect(records.read(signer.address).map((r) => r.step)).toEqual(current ? ["approve", "buy"] : ["approve"]);
    });
  });

  describe("when the allowance is set but short", () => {
    it("should reset it, approve the venue's amount and register, shown as one approve step", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", 10n ** 18n);
      const s = store();
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ approve: NAME_PRICE_WEI, steps: ["approve", "register"] });
      await s.confirm();
      await settle(s);
      expect(chain.sent).toHaveLength(3);
      expect(s.snapshot().send).toEqual({
        kind: "complete",
        item: NAME.item,
        price: NAME_PRICE_WEI,
        steps: [
          { step: "approve", state: "confirmed", fee: 2n * 40_000n * 11_000_000_000n },
          { step: "register", state: "confirmed", fee: 40_000n * 11_000_000_000n },
        ],
      });
    });
  });

  describe("when the allowance already covers the price", () => {
    it("should review the registration alone", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
      const s = store();
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ approve: null, steps: ["register"] });
    });
  });

  describe("when the fee rises past the confirmed ceiling before the registration", () => {
    it("should send nothing more until the new fee is confirmed", async () => {
      const s = store();
      await s.refresh();
      mined = (raw) => {
        chain.baseFee = 50_000_000_000n;
        return { status: 1 };
        void raw;
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "waiting" }] });
      expect(chain.sent).toHaveLength(1);
      await s.confirmFee();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
      expect(chain.sent).toHaveLength(2);
    });
  });

  describe("when the fee moves after a step that was paid", () => {
    const LEFT = 3n * 10n ** 15n;
    /** The approve is mined at block 101 and paid from the balance there; then the network's fee rises. */
    const moved = async (ethBalanceAt: FakeChain["ethBalanceAt"]) => {
      const s = store();
      await s.refresh();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        chain.block = 101n;
        return take(raw);
      };
      chain.estimate = (call) => {
        if (call.to.toLowerCase() === MANA.toLowerCase()) return 46_000n;
        // The next node asked is a block behind.
        chain.headAnswers = [100n];
        return 300_000n;
      };
      mined = () => {
        chain.baseFee = 50_000_000_000n;
        return { status: 1 };
      };
      chain.ethBalanceAt = ethBalanceAt;
      await s.confirm();
      return s.snapshot().send;
    };

    it("should hold the new fee against the ETH that is left, not what the review read", async () => {
      let asked = 0;
      const balanceAt = (block: bigint) => {
        if (++asked === 1) throw new RpcError("header not found", -32000);
        return block >= 101n ? LEFT : 10n ** 18n;
      };
      expect(await moved(balanceAt)).toMatchObject({ kind: "fee-moved", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "waiting" }], ethBalance: LEFT });
    });

    it("should keep what the review read when it can't be read again", async () => {
      const failing = () => {
        throw new RpcError("no answer", -32000);
      };
      expect(await moved(failing)).toMatchObject({ kind: "fee-moved", ethBalance: 10n ** 18n });
    });
  });

  describe("when the fee moves between the reset and the approve", () => {
    it("should confirm the rest at the new fee without resetting again", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", 10n ** 18n);
      const s = store();
      await s.refresh();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        if (chain.sent.length === 1) chain.baseFee = 50_000_000_000n;
        return take(raw);
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }, { step: "register", state: "waiting" }] });
      // The reset landed and nothing replaced what it took away: the approve step says so, at the reset's fee.
      const [approve] = (s.snapshot().send as { steps: readonly { cleared?: boolean; fee?: bigint }[] }).steps;
      expect(approve).toMatchObject({ cleared: true, fee: expect.any(BigInt) });
      expect(chain.sent).toHaveLength(1);
      await s.confirmFee();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "confirmed" }] });
      expect(records.read(signer.address).map((r) => r.step)).toEqual(["reset", "approve", "buy"]);
    });
  });

  describe("when the node that answers doesn't have the block yet", () => {
    it("should ask again rather than show nothing known, for the balances and for the venue", async () => {
      const late = new Map<string, number>();
      const missing = (key: string, answer: Hex | ((call: { to: string; data: Hex }) => Hex)) =>
        chain.calls.set(key, (call) => {
          const asks = (late.get(key) ?? 0) + 1;
          late.set(key, asks);
          if (asks === 1) throw new RpcError("header not found", -32000);
          return typeof answer === "function" ? answer(call) : answer;
        });
      for (const [key, answer] of [...chain.calls]) missing(key, answer);
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ funds: { mana: { balance: 200n * 10n ** 18n } }, review: { steps: ["approve", "register"] } });
      expect(late.size).toBe(3);
      expect([...late.values()].every((asks) => asks >= 2)).toBe(true);
    });
  });

  describe("when this browser can't keep the account's history", () => {
    it("should say so with the review", async () => {
      const s = store();
      const read = records.read;
      records.read = () => {
        throw new Error("blocked");
      };
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ historyBlocked: true, review: { steps: ["approve", "register"] } });
      records.read = read;
      await s.refresh();
      expect(s.snapshot().historyBlocked).toBe(false);
    });

    it("should say so once a send was refused for it", async () => {
      const s = store();
      await s.refresh();
      expect(s.snapshot().historyBlocked).toBe(false);
      records.write = () => {
        throw new Error("quota");
      };
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ historyBlocked: true, send: { kind: "failed", reason: "rejected" } });
      expect(chain.sent).toEqual([]);
    });
  });

  describe("when the fee moves within what was confirmed", () => {
    // Reviewed at a base fee of 10 gwei and a tip of 1: at most 21 gwei a gas.
    const MOST = 21_000_000_000n;
    /** The highest base fee at which two blocks of rise and the tip still fit the confirmed most. */
    const LIMIT = ((MOST - 1_000_000_000n) * 64n) / 81n;
    const bought = async (move: () => void) => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
      const s = store();
      await s.refresh();
      move();
      await s.confirm();
      await settle(s);
      return s.snapshot().send?.kind;
    };

    it.each([
      ["rises by 1 wei", 10_000_000_001n, MOST],
      ["falls", 9_000_000_000n, 19_000_000_000n],
      ["rises to the most that leaves two blocks of room", LIMIT, MOST],
    ])("should send without asking when the base fee %s", async (_, baseFee, signedAt) => {
      expect(await bought(() => (chain.baseFee = baseFee))).toBe("complete");
      expect(signer.signed[0]).toMatchObject({ maxFeePerGas: signedAt, maxPriorityFeePerGas: 1_000_000_000n });
    });

    it("should ask once it leaves less room", async () => {
      expect(await bought(() => (chain.baseFee = LIMIT + 1n))).toBe("fee-moved");
      expect(signer.signed).toEqual([]);
    });

    it("should ask once its call takes more gas at the send than was confirmed", async () => {
      // Reviewed at 200,000 gas, and 240,000 with its margin.
      expect(await bought(() => (chain.estimate = () => 300_000n))).toBe("fee-moved");
      expect(signer.signed).toEqual([]);
    });

    it("should send with the confirmed tip when only the suggested one rises", async () => {
      expect(await bought(() => (chain.tip = 2_900_000_000n))).toBe("complete");
      expect(signer.signed[0]).toMatchObject({ maxFeePerGas: MOST, maxPriorityFeePerGas: 1_000_000_000n });
    });
  });

  describe("when the price is in USD", () => {
    const STATE = parseAbi(["function paused() view returns (bool)", "function cancelledSignatures(bytes32) view returns (bool)", "function signatureUses(bytes32) view returns (uint256)", "function contractSignatureIndex() view returns (uint256)", "function signerSignatureIndex(address) view returns (uint256)"]);
    const MARKET = latestOffChainMarketplace(TEST_CHAIN).address;
    const SELLER = `0x${"b2".repeat(20)}`;
    const QUOTE = 100n * 10n ** 18n;
    const CAP = 105n * 10n ** 18n;
    const trade = (assetType: 1 | 2) =>
      ({
        kind: "trade",
        trade: {
          id: "t", contract: MARKET, signer: SELLER, signature: `0x${"11".repeat(65)}`, type: "public_nft_order", network: "ETHEREUM", chainId: TEST_CHAIN,
          checks: { uses: 1, expiration: clock + 3_600_000, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
          sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }],
          received: [{ assetType, contractAddress: MANA, amount: (assetType === 2 ? 5n * 10n ** 18n : CAP).toString(), extra: "", beneficiary: SELLER }],
        },
        manaQuote: assetType === 2 ? QUOTE : null,
        item: { name: "LAND", kind: "LAND" },
      }) as unknown as EthereumPurchase;
    const reviewed = async (assetType: 1 | 2, allowance: bigint) => {
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, MARKET, STATE, fn, result);
      scriptSeller(chain, net.land, SELLER);
      scriptCall(chain, MANA, ERC20_READS, "allowance", allowance);
      const s = store(trade(assetType));
      await s.refresh();
      return s;
    };
    const UNLIMITED = 2n ** 256n - 1n;

    it("should reset an allowance that isn't the cap, approve the cap and buy", async () => {
      const s = await reviewed(2, UNLIMITED);
      expect(s.snapshot().review).toMatchObject({ price: QUOTE, approve: CAP, steps: ["approve", "buy"] });
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        // The chain, after the reset and then the approve.
        scriptCall(chain, MANA, ERC20_READS, "allowance", chain.sent.length === 1 ? 0n : CAP);
        return take(raw);
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send?.kind).toBe("complete");
      expect(chain.sent).toHaveLength(3);
    });

    it("should review the newer quote, and its cap, when one comes while it reads", async () => {
      const s = await reviewed(2, 0n);
      const newer = { ...trade(2), manaQuote: 2n * QUOTE } as EthereumPurchase;
      const reading = s.refresh();
      s.adopt(newer);
      await reading;
      expect(s.snapshot()).toMatchObject({ review: { price: 2n * QUOTE, approve: 2n * CAP }, busy: false });
    });

    it("should show the price that was confirmed after a reload, whatever the quote is then", async () => {
      const s = await reviewed(2, CAP);
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete", price: QUOTE });
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      const reloaded = async () => {
        const again = store({ ...trade(2), manaQuote: 90n * 10n ** 18n } as EthereumPurchase);
        again.start();
        for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
        return again.snapshot().send;
      };
      expect(await reloaded()).toMatchObject({ kind: "complete", price: QUOTE });
      // A record from before that was kept: today's quote, never the cap.
      records.write(signer.address, records.read(signer.address).map(({ price: _, ...r }) => r));
      expect(await reloaded()).toMatchObject({ kind: "complete", price: 90n * 10n ** 18n });
    });

    it("should take the cap already allowed as it is", async () => {
      expect((await reviewed(2, CAP)).snapshot().review).toMatchObject({ approve: null, steps: ["buy"] });
    });

    it("should leave a larger allowance alone when the price is fixed", async () => {
      expect((await reviewed(1, UNLIMITED)).snapshot().review).toMatchObject({ approve: null, steps: ["buy"] });
    });

    it("should send nothing when the allowance was raised after the review", async () => {
      const s = await reviewed(2, CAP);
      scriptCall(chain, MANA, ERC20_READS, "allowance", CAP + 1n);
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected" });
      expect(signer.signed).toEqual([]);
    });
  });

  describe("when the purchase is tried before its approve is paid for", () => {
    const nothingPaid = async (s = store()) => {
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect([s.snapshot().review, chain.sent, signer.signed]).toEqual([null, [], []]);
      return s.snapshot().send;
    };
    /** The registration as it answers with the approve's allowance given, and without it. */
    const registration = (answer: () => bigint) => {
      chain.estimate = (call) => {
        if (call.to.toLowerCase() === MANA.toLowerCase()) return 46_000n;
        if (!call.pretends || !chain.pretends) throw new RpcError("execution reverted", 3);
        return answer();
      };
    };

    it("should pay for nothing when it would take more than its limit", async () => {
      registration(() => 400_001n);
      expect(await nothingPaid()).toEqual({ kind: "failed", reason: "rejected", steps: [] });
      chain.rules = "amsterdam";
      registration(() => 1_330_001n);
      expect(await nothingPaid()).toEqual({ kind: "failed", reason: "rejected", steps: [] });
    });

    it("should pay for nothing when it would be turned down", async () => {
      registration(() => {
        throw new RpcError("execution reverted", 3);
      });
      expect(await nothingPaid()).toEqual({ kind: "failed", reason: "rejected", steps: [] });
    });

    it("should go on when no node can tell, for its limit", async () => {
      const expected = { likely: (46_000n + 400_000n) * 11_000_000_000n, max: (55_200n + 400_000n) * 21_000_000_000n };
      registration(() => {
        throw new RpcError("no answer", null);
      });
      const down = store();
      await down.refresh();
      expect(down.snapshot().review).toMatchObject({ steps: ["approve", "register"], fee: expected });
      // A node that ignores the allowance it is given: its revert is only the missing approve's.
      chain.pretends = false;
      const deaf = store();
      await deaf.refresh();
      expect(deaf.snapshot().review).toMatchObject({ steps: ["approve", "register"], fee: expected });
    });
  });

  describe("when the chain runs Amsterdam's rules", () => {
    beforeEach(() => {
      chain.rules = "amsterdam";
      chain.estimate = (call) => (call.to.toLowerCase() === MANA.toLowerCase() ? 129_561n : 1_056_162n);
    });

    it("should reset, approve and register within their limits there", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", 3n);
      const s = store();
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ steps: ["approve", "register"], fee: { max: (2n * 165_000n + 1_330_000n) * 21_000_000_000n } });
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
      expect(signer.signed.map((tx) => tx.gas)).toEqual([165_000n, 155_474n, 1_267_395n]);
    });

    it("should pay for nothing while the sender doesn't read the same, and go once it does", async () => {
      const s = store();
      await s.refresh();
      expect(s.snapshot().review).not.toBeNull();
      // The sender's own read of a block fails to say its rules: the lower limits.
      chain.rules = "osaka";
      expect(await s.confirm()).toBe(false);
      expect([signer.signed, chain.sent]).toEqual([[], []]);
      chain.rules = "amsterdam";
      const again = store();
      await again.refresh();
      await again.confirm();
      await settle(again);
      expect(again.snapshot().send).toMatchObject({ kind: "complete" });
    });

    it("should review nothing by Osaka's limits when its block can't be read", async () => {
      chain.blockAnswer = () => {
        throw new RpcError("no answer", null);
      };
      const s = store();
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect([s.snapshot().review, chain.sent]).toEqual([null, []]);
    });
  });

  describe("when the registration, estimated once the approve landed, needs more gas than was confirmed", () => {
    it("should stop there past its limit, and keep the approve", async () => {
      const s = store();
      await s.refresh();
      mined = () => {
        chain.estimate = (call) => (call.to.toLowerCase() === MANA.toLowerCase() ? 46_000n : 400_001n);
        return { status: 1 };
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "waiting" }] });
      expect(chain.sent).toHaveLength(1);
    });

    it("should send nothing more until the new fee is confirmed, when the chain's rules changed meanwhile", async () => {
      const s = store();
      await s.refresh();
      mined = () => {
        chain.rules = "amsterdam";
        chain.estimate = (call) => (call.to.toLowerCase() === MANA.toLowerCase() ? 46_000n : 1_050_000n);
        return { status: 1 };
      };
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "waiting" }] });
      expect(chain.sent).toHaveLength(1);
    });
  });

  describe("when the registration reverts", () => {
    it("should fail as reverted, the approve confirmed", async () => {
      const s = store();
      await s.refresh();
      let sends = 0;
      mined = () => ({ status: ++sends === 2 ? 0 : 1 });
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "failed" }] });
    });
  });

  describe("when no receipt comes within the window", () => {
    it("should read as unconfirmed, never sent again", async () => {
      const s = store();
      await s.refresh();
      mined = () => null;
      chain.broadcast = (raw) => keccak256(raw);
      await s.confirm();
      for (let i = 0; i < 200 && s.snapshot().send?.kind !== "unconfirmed"; i++) await new Promise((r) => setTimeout(r, 0));
      expect(clock).toBeGreaterThanOrEqual(1_800_000_000_000 + UNCONFIRMED_AFTER_MS);
      expect(s.snapshot().send).toEqual({ kind: "unconfirmed" });
      expect(chain.sent).toHaveLength(1);
    });
  });

  describe("when the venue no longer sells before the first step", () => {
    it("should name a taken NAME, with no step", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      const s = store();
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "name-taken", steps: [] });
      expect(s.snapshot().review).toBeNull();
    });

    it("should name a gone legacy order as ended, never taken", async () => {
      const legacy = LEGACY_MARKETPLACE[TEST_CHAIN]!.address;
      scriptCall(chain, legacy, LEGACY_ORDER, "orderByAssetId", [`0x${"00".repeat(32)}`, `0x${"00".repeat(20)}`, `0x${"00".repeat(20)}`, 0n, 0n]);
      const purchase: EthereumPurchase = { kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } };
      const s = store(purchase);
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "listing-ended", steps: [] });
    });
  });

  describe("when another order takes the place of the one on the page, at the same price", () => {
    const SELLER = `0x${"b2".repeat(20)}` as const;
    const [A, B] = [`0x${"0a".repeat(32)}`, `0x${"0b".repeat(32)}`] as const;
    const listed = (id: string | null): EthereumPurchase => ({ kind: "legacy", order: { id, contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } });
    const onSale = (id: string) => scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [id as Hex, SELLER, net.land as Hex, 5n, 4_000_000_000n]);

    beforeEach(() => scriptSeller(chain, net.land, SELLER));

    it("should review nothing on a page that still shows the first one", async () => {
      onSale(B);
      const s = store(listed(A));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "listing-ended", steps: [] } });
    });

    it.each([["the marketplace's ID", A], ["that ID in capitals", A.toUpperCase().replace("0X", "0x")], ["only the catalog's name for it", "order-1"], ["no ID", null]])("should buy the one it reviewed: %s", async (_, id) => {
      onSale(A);
      const s = store(listed(id));
      await s.refresh();
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send?.kind).toBe("complete");
      expect(chain.sent).toHaveLength(2);
    });

    it.each([["the marketplace's ID", A], ["only the catalog's name for it", "order-1"], ["no ID", null]])("should send nothing of the one that came after the review: %s", async (_, id) => {
      onSale(A);
      const s = store(listed(id));
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ price: 5n });
      onSale(B);
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", cause: "listing-ended" });
      expect(chain.sent).toEqual([]);
    });
  });

  describe("when a newer block is found while a sale is reviewed", () => {
    const SELLER = `0x${"b2".repeat(20)}` as const;
    const LAND: EthereumPurchase = { kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } };
    const ALL = `${net.land.toLowerCase()}:0xe985e9c5`;
    const allowed = (yes: boolean) => `0x${(yes ? "1" : "0").padStart(64, "0")}` as Hex;

    beforeEach(() => {
      scriptSeller(chain, net.land, SELLER);
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [`0x${"0a".repeat(32)}`, SELLER, net.land as Hex, 5n, 4_000_000_000n]);
    });

    it("should review it again there, where its seller no longer sells it", async () => {
      chain.calls.set(ALL, (call) => {
        if (call.block! >= 101n) return allowed(false);
        chain.block = 101n;
        noteHead(TEST_CHAIN, 101n);
        return allowed(true);
      });
      const s = store(LAND);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "not-selling" } });
    });

    it("should offer nothing when one is found at every try", async () => {
      let reads = 0;
      chain.calls.set(ALL, () => {
        reads++;
        chain.block += 1n;
        noteHead(TEST_CHAIN, chain.block);
        return allowed(true);
      });
      const s = store(LAND);
      await s.refresh();
      expect([s.snapshot().review, reads]).toEqual([null, 3]);
    });

    it("should review it again there when it is found while the fee is estimated", async () => {
      chain.calls.set(ALL, (call) => allowed(call.block! < 101n));
      chain.estimate = () => {
        chain.block = 101n;
        noteHead(TEST_CHAIN, 101n);
        return 50_000n;
      };
      const s = store(LAND);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "not-selling" } });
    });

    it("should offer nothing when one is found at every estimate", async () => {
      let estimates = 0;
      chain.estimate = () => {
        estimates++;
        chain.block += 1n;
        noteHead(TEST_CHAIN, chain.block);
        return 50_000n;
      };
      const s = store(LAND);
      await s.refresh();
      expect([s.snapshot().review, estimates]).toEqual([null, 6]);
    });
  });

  describe("when a wallet's fee for an order or a trade is read", () => {
    const SELLER = `0x${"b2".repeat(20)}`;
    const MARKET = latestOffChainMarketplace(TEST_CHAIN).address;
    const STATE = parseAbi(["function paused() view returns (bool)", "function cancelledSignatures(bytes32) view returns (bool)", "function signatureUses(bytes32) view returns (uint256)", "function contractSignatureIndex() view returns (uint256)", "function signerSignatureIndex(address) view returns (uint256)"]);
    const LISTED = {
      order: (): Extract<EthereumPurchase, { kind: "legacy" }> => ({ kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } }),
      trade: () =>
        ({
          kind: "trade",
          trade: {
            id: "t", contract: MARKET, signer: SELLER, signature: `0x${"11".repeat(65)}`, type: "public_nft_order", network: "ETHEREUM", chainId: TEST_CHAIN,
            checks: { uses: 1, expiration: Number(chain.time + 3_600n) * 1000, effective: Number(chain.time) * 1000, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
            sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }],
            received: [{ assetType: 1, contractAddress: MANA, amount: "5", extra: "", beneficiary: SELLER }],
          },
          manaQuote: null,
          item: { name: "Parcel", kind: "LAND" },
        }) as unknown as Extract<EthereumPurchase, { kind: "trade" }>,
    };
    const read = (purchase: Extract<EthereumPurchase, { kind: "legacy" | "trade" }>) => readEthereumFee(purchase, signer.address, TEST_CHAIN, async () => {});

    beforeEach(() => {
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, chain.time + 3_600n]);
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, MARKET, STATE, fn, result);
      scriptSeller(chain, net.land, SELLER);
      scriptCall(chain, net.estate, parseAbi(["function getEstateSize(uint256) view returns (uint256)"]), "getEstateSize", 10n);
    });

    it("should count an approve's estimate and what the purchase was measured to take when the allowance is short, its ceiling at most, against the ETH held", async () => {
      expect(await read(LISTED.order())).toEqual({ likelyFee: (46_000n + 230_766n) * 11_000_000_000n, maxFee: (55_200n + 300_000n) * 21_000_000_000n, balance: 10n ** 18n });
    });

    it("should count what an Estate's purchase was measured to take, its own ceiling at most, when the allowance is short", async () => {
      const estate: Extract<EthereumPurchase, { kind: "legacy" }> = { kind: "legacy", order: { contractAddress: net.estate, tokenId: "7", price: "5", chainId: TEST_CHAIN }, fingerprint: `0x${"cd".repeat(32)}`, item: { name: "Riverside", kind: "Estate" } } as Extract<EthereumPurchase, { kind: "legacy" }>;
      expect(await read(estate)).toEqual({ likelyFee: (46_000n + 273_081n) * 11_000_000_000n, maxFee: (55_200n + 400_000n + 10n * 2_800n) * 21_000_000_000n, balance: 10n ** 18n });
    });

    it("should count what an Estate's trade was measured to take, more than a LAND's, when the allowance is short", async () => {
      const estate = LISTED.trade();
      estate.trade.sent = [{ ...estate.trade.sent[0]!, contractAddress: net.estate }];
      expect(await read(estate)).toEqual({ likelyFee: (46_000n + 339_013n) * 11_000_000_000n, maxFee: (55_200n + 480_000n + 10n * 2_800n) * 21_000_000_000n, balance: 10n ** 18n });
      expect(await read(LISTED.trade())).toEqual({ likelyFee: (46_000n + 296_879n) * 11_000_000_000n, maxFee: (55_200n + 480_000n) * 21_000_000_000n, balance: 10n ** 18n });
    });

    it("should estimate the purchase itself once the allowance covers it", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", 10n ** 21n);
      expect(await read(LISTED.order())).toEqual({ likelyFee: 200_000n * 11_000_000_000n, maxFee: 240_000n * 21_000_000_000n, balance: 10n ** 18n });
    });

    // What each purchase was measured to take, once its approve lands: a LAND's order, a trade.
    const AFTER_APPROVE = { order: 230_766n, trade: 296_879n };

    describe.each([
      ["no allowance", 0n, true],
      ["an allowance to clear first", 3n, true],
      ["an allowance that covers it", 10n ** 21n, false],
    ])("with %s", (_, allowance, approves) => {
      it.each(["order", "trade"] as const)("should read for a %s what an email account's review counts, save the purchase's likely gas once its approve lands", async (kind) => {
        scriptCall(chain, MANA, ERC20_READS, "allowance", allowance);
        const s = store(LISTED[kind]());
        await s.refresh();
        const funds = s.snapshot().funds;
        const shown = funds && funds !== "checking" ? funds.eth : null;
        expect(shown).toBeTruthy();
        const measured = AFTER_APPROVE[kind];
        expect(await read(LISTED[kind]())).toEqual({ ...shown, likelyFee: shown!.likelyFee + (approves ? (measured - 200_000n) * 11_000_000_000n : 0n) });
      });
    });

    it("should tell nothing when the purchase's estimate fails", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", 10n ** 21n);
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      expect(await read(LISTED.trade())).toBeNull();
    });

    it("should tell nothing when the allowance can't be read", async () => {
      chain.calls.delete([...chain.calls.keys()].find((k) => k.startsWith(`${MANA.toLowerCase()}:0xdd62ed3e`))!);
      expect(await read(LISTED.order())).toBeNull();
    });

    describe("with an account that has code", () => {
      const holding = (code: string) => (address: string) => (address.toLowerCase() === signer.address.toLowerCase() ? code : "0x");

      it.each([
        ["a contract (a Safe, a smart wallet)", `0x6080604052${"00".repeat(40)}`],
        ["a key delegated to a contract (EIP-7702)", `0xef0100${"aa".repeat(20)}`],
      ])("should tell nothing for %s with no ETH, so it can buy as it does today", async (_what, code) => {
        chain.ethBalance = 0n;
        chain.code = holding(code);
        expect(await read(LISTED.order())).toBeNull();
        expect(await read(LISTED.trade())).toBeNull();
      });

      it("should tell nothing when the account's code can't be read", async () => {
        chain.ethBalance = 0n;
        chain.code = () => {
          throw new RpcError("header not found", -32000);
        };
        expect(await read(LISTED.order())).toBeNull();
      });

      it("should still count a plain account with no ETH as short of the fee, so it can't buy", async () => {
        chain.ethBalance = 0n;
        chain.code = holding("0x");
        const told = await read(LISTED.order());
        expect(told).toEqual({ likelyFee: (46_000n + 230_766n) * 11_000_000_000n, maxFee: (55_200n + 300_000n) * 21_000_000_000n, balance: 0n });
        expect(told!.balance! < told!.likelyFee).toBe(true);
      });
    });

    describe("with the ETH read alone", () => {
      const held = () => readEthereumHeld(signer.address, TEST_CHAIN, async () => {});

      it("should read the account's ETH", async () => {
        chain.ethBalance = 3n;
        expect(await held()).toBe(3n);
      });

      it("should say its own ETH tells nothing once the account has code", async () => {
        chain.code = (address: string) => (address.toLowerCase() === signer.address.toLowerCase() ? `0xef0100${"aa".repeat(20)}` : "0x");
        expect(await held()).toBe("not-its-own");
      });

      it("should tell nothing while the code or the ETH can't be read", async () => {
        chain.ethBalanceAt = () => {
          throw new RpcError("header not found", -32000);
        };
        expect(await held()).toBeNull();
        chain.code = () => {
          throw new RpcError("header not found", -32000);
        };
        expect(await held()).toBeNull();
      });
    });

    it("should keep the fee and leave the balance untold when only the ETH can't be read", async () => {
      chain.ethBalanceAt = () => {
        throw new RpcError("header not found", -32000);
      };
      expect(await read(LISTED.order())).toEqual({ likelyFee: (46_000n + 230_766n) * 11_000_000_000n, maxFee: (55_200n + 300_000n) * 21_000_000_000n, balance: null });
    });
  });

  describe("when this device's clock is wrong", () => {
    const YEAR = 365 * 86_400_000;
    const SELLER = `0x${"b2".repeat(20)}`;
    const MARKET = latestOffChainMarketplace(TEST_CHAIN).address;
    const STATE = parseAbi(["function paused() view returns (bool)", "function cancelledSignatures(bytes32) view returns (bool)", "function signatureUses(bytes32) view returns (uint256)", "function contractSignatureIndex() view returns (uint256)", "function signerSignatureIndex(address) view returns (uint256)"]);
    /** A listing of a parcel that runs out an hour after the chain's time. */
    const LISTED = {
      order: (): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } }),
      trade: () =>
        ({
          kind: "trade",
          trade: {
            id: "t", contract: MARKET, signer: SELLER, signature: `0x${"11".repeat(65)}`, type: "public_nft_order", network: "ETHEREUM", chainId: TEST_CHAIN,
            checks: { uses: 1, expiration: Number(chain.time + 3_600n) * 1000, effective: Number(chain.time) * 1000, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
            sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }],
            received: [{ assetType: 1, contractAddress: MANA, amount: "5", extra: "", beneficiary: SELLER }],
          },
          item: { name: "Parcel", kind: "LAND" },
        }) as unknown as EthereumPurchase,
    };

    beforeEach(() => {
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, chain.time + 3_600n]);
      for (const [fn, result] of [["paused", false], ["cancelledSignatures", false], ["signatureUses", 0n], ["contractSignatureIndex", 0n], ["signerSignatureIndex", 0n]] as const) scriptCall(chain, MARKET, STATE, fn, result);
      scriptSeller(chain, net.land, SELLER);
    });

    describe.each([
      ["an order", "order"],
      ["a signed trade", "trade"],
    ] as const)("and it buys from %s", (_, kind) => {
      it.each([
        ["ahead", YEAR],
        ["behind", -YEAR],
      ])("should buy what the chain still sells with it a year %s", async (_, off) => {
        const listed = LISTED[kind]();
        clock += off;
        const s = store(listed);
        await s.refresh();
        expect(s.snapshot().review).toMatchObject({ price: 5n, steps: ["approve", "buy"] });
        await s.confirm();
        await settle(s);
        expect(s.snapshot().send?.kind).toBe("complete");
        expect(chain.sent).toHaveLength(2);
      });

      it.each([
        ["ahead", YEAR],
        ["behind", -YEAR],
      ])("should say that it ended once the chain's time is past it, with it a year %s", async (_, off) => {
        const listed = LISTED[kind]();
        clock += off;
        chain.time += 3_600n;
        const s = store(listed);
        await s.refresh();
        expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "listing-ended", steps: [] } });
      });
    });
  });

  describe("when it buys a used NAME", () => {
    const SELLER = `0x${"b2".repeat(20)}` as const;
    const ENS = `0x${"e5".repeat(20)}` as const;
    const USED: EthereumPurchase = { kind: "legacy", order: { contractAddress: net.nameRegistrar, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "nacho.dcl.eth", kind: "NAME" } };
    const [NOW_FEE, TOP_FEE] = [11_000_000_000n, 21_000_000_000n];

    beforeEach(() => {
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.nameRegistrar as Hex, 5n, chain.time + 3_600n]);
      scriptSeller(chain, net.nameRegistrar, SELLER);
      scriptCall(chain, net.nameRegistrar, registrarAbi, "registry", ENS);
      scriptCall(chain, net.nameRegistrar, registrarAbi, "domainNameHash", `0x${"d0".repeat(32)}`);
      scriptCall(chain, ENS, ensRegistryAbi, "owner", SELLER);
    });
    const reviewed = async () => {
      const s = store(USED);
      await s.refresh();
      return s;
    };

    it("should count taking over its ENS record in the steps and the fee, and keep the most confirmed for it", async () => {
      const own = await (async () => {
        scriptCall(chain, ENS, ensRegistryAbi, "owner", signer.address as Hex);
        const s = await reviewed();
        scriptCall(chain, ENS, ensRegistryAbi, "owner", SELLER);
        return s.snapshot().review!;
      })();
      expect(own.steps).toEqual(["approve", "buy"]);
      const s = await reviewed();
      const review = s.snapshot().review!;
      expect(review.steps).toEqual(["approve", "buy", "take-record"]);
      expect([review.fee.likely - own.fee.likely, review.fee.max - own.fee.max]).toEqual([44_266n * NOW_FEE, 80_000n * TOP_FEE]);
      expect(s.snapshot().funds).toMatchObject({ eth: { maxFee: review.fee.max } });
      expect(s.snapshot().recordMax).toBeNull();
      const seen: unknown[] = [];
      s.subscribe(() => {
        const send = s.snapshot().send;
        if (send?.kind === "sending") seen.push(send.steps.map(({ step, state }) => `${step} ${state}`));
      });
      await s.confirm();
      await settle(s);
      expect(seen[0]).toEqual(["approve waiting", "buy waiting", "take-record waiting"]);
      // The purchase is complete with its own steps: the record is another send.
      expect(s.snapshot()).toMatchObject({ recordMax: 80_000n * TOP_FEE, send: { kind: "complete", steps: [{ step: "approve" }, { step: "buy" }] } });
      expect(chain.sent).toHaveLength(2);
    });

    it("should count it when who has it can't be read", async () => {
      scriptCall(chain, net.nameRegistrar, registrarAbi, "registry", `0x${"00".repeat(20)}`);
      expect((await reviewed()).snapshot().review!.steps).toEqual(["approve", "buy", "take-record"]);
    });

    it("should confirm nothing for one the account has already", async () => {
      scriptCall(chain, ENS, ensRegistryAbi, "owner", signer.address as Hex);
      const s = await reviewed();
      await s.confirm();
      await settle(s);
      expect(s.snapshot()).toMatchObject({ recordMax: null, send: { kind: "complete" } });
    });

    it("should count it in a fee that moved, and keep the new most", async () => {
      const s = await reviewed();
      const confirmed = s.snapshot().review!.fee.max;
      mined = () => {
        chain.baseFee = 50_000_000_000n;
        return { status: 1 };
      };
      await s.confirm();
      await settle(s);
      const send = s.snapshot().send as Extract<NonNullable<ReturnType<typeof s.snapshot>["send"]>, { kind: "fee-moved" }>;
      expect(send.steps.map(({ step }) => step)).toEqual(["approve", "buy", "take-record"]);
      // What is left of what was confirmed: all but the approve's.
      expect(send.confirmedMax).toBe(confirmed - 55_200n * TOP_FEE);
      const top = 101_000_000_000n;
      expect(send.fee.max % top).toBe(0n);
      await s.confirmFee();
      await settle(s);
      expect(s.snapshot()).toMatchObject({ recordMax: 80_000n * top, send: { kind: "complete" } });
    });
  });

  describe("when the page passes a newer listing while the review is being read", () => {
    const listed = (price: string): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price, chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } });
    const SELLER = `0x${"b2".repeat(20)}` as const;
    let reads: number;
    /** What the page does while the order is read for the first time. */
    let meanwhile: () => void;

    beforeEach(() => {
      const legacy = LEGACY_MARKETPLACE[TEST_CHAIN]!.address;
      // The seller asks 6 now.
      scriptCall(chain, legacy, LEGACY_ORDER, "orderByAssetId", [`0x${"0a".repeat(32)}`, SELLER, net.land as Hex, 6n, 4_000_000_000n]);
      scriptSeller(chain, net.land, SELLER);
      const key = [...chain.calls.keys()].find((k) => k.startsWith(legacy.toLowerCase()))!;
      const order = chain.calls.get(key) as Hex;
      reads = 0;
      chain.calls.set(key, () => {
        if (++reads === 1) meanwhile();
        return order;
      });
    });

    it("should review the newer one, never tell that the earlier one ended", async () => {
      const s = store(listed("5"));
      meanwhile = () => s.adopt(listed("6"));
      const told: unknown[] = [];
      s.subscribe(() => told.push(s.snapshot().send));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: { price: 6n }, send: null, busy: false });
      expect(told.every((send) => send === null)).toBe(true);
    });

    it("should read once when it is the same listing in another object", async () => {
      const s = store(listed("6"));
      meanwhile = () => s.adopt(listed("6"));
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ price: 6n });
      expect(reads).toBe(1);
    });
  });

  describe("when the records hold this purchase", () => {
    const recorded = (overrides: Partial<SendRecord>): SendRecord => ({
      purchase: purchaseKey(NAME, TEST_CHAIN),
      step: "approve",
      attempt: "a1",
      hash: `0x${"cd".repeat(32)}`,
      nonce: 4,
      maxFee: "1",
      sentAt: clock - 1000,
      ...(overrides.outcome === "success" ? { block: "90", settledAt: clock - 500 } : {}),
      ...overrides,
    });

    it("should show a step on its way, with no review and no new confirm", async () => {
      records.write(signer.address, [recorded({})]);
      // The step stays on its way: the watch waits for a receipt that doesn't come in this test.
      const s = store(NAME, () => new Promise(() => {}));
      s.start();
      for (let i = 0; i < 20 && s.snapshot().send === null; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot().send).toEqual({ kind: "sending", steps: [{ step: "approve", state: "sent" }, { step: "register", state: "waiting" }] });
      expect(s.snapshot().review).toBeNull();
      await s.confirm();
      expect(chain.sent).toEqual([]);
    });

    it("should show an approve that went through before the page closed as stopped, the approve kept", async () => {
      records.write(signer.address, [recorded({ outcome: "success", fee: "7" })]);
      const s = store();
      s.start();
      for (let i = 0; i < 20 && s.snapshot().send === null; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed", fee: 7n }, { step: "register", state: "waiting" }] });
    });
  });

  describe("when another purchase of the account is on its way", () => {
    const another = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: `${TEST_CHAIN}:name:another`, step: "buy", attempt: "a0", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock, ...over });
    /** The node has it, and the allowance it is about to spend covers this purchase too. */
    const pending = () => {
      records.write(signer.address, [another()]);
      chain.known.add(another().hash);
      chain.pendingNonce = 5;
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
    };

    it("should review nothing until it ends, then what it left", async () => {
      pending();
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: another().hash, earlierTransfer: false }, review: null, send: null, busy: false });
      await s.confirm();
      expect(chain.sent).toEqual([]);
      // Mined: the allowance is spent, so this one takes an approve of its own.
      chain.receipts.set(another().hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 5n;
      scriptCall(chain, MANA, ERC20_READS, "allowance", 0n);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: { approve: NAME_PRICE_WEI, steps: ["approve", "register"] } });
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    });

    it("should send nothing when it was sent after the review", async () => {
      const s = store();
      await s.refresh();
      pending();
      await s.confirm();
      expect(chain.sent).toEqual([]);
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: another().hash }, send: { kind: "failed", reason: "rejected" }, busy: false, mustStayOpen: false });
      // Only a transfer says that another transaction goes first: a purchase keeps its own words.
      expect(s.snapshot().send).not.toHaveProperty("cause");
    });

    it("should tell which one it waits for, beside one the network never got", async () => {
      pending();
      const lost = another({ purchase: `${TEST_CHAIN}:name:lost`, hash: `0x${"ef".repeat(32)}`, nonce: 5, sentAt: clock - LOST_AFTER_MS });
      for (const kept of [[another(), lost], [lost, another()]]) {
        records.write(signer.address, kept);
        const s = store();
        await s.refresh();
        expect(s.snapshot().waitsForAnother).toEqual({ hash: another().hash, earlierTransfer: false });
      }
    });

    it("should wait for one that may still be reaching the network", async () => {
      records.write(signer.address, [another()]);
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: another().hash }, review: null });
    });

    it("should not wait for one the network never got, and take its nonce", async () => {
      records.write(signer.address, [another({ sentAt: clock - LOST_AFTER_MS })]);
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: { steps: ["approve", "register"] } });
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
      expect(signer.signed[0]!.nonce).toBe(4);
    });

    it("should not wait for one on another chain", async () => {
      records.write(signer.address, [another({ purchase: "11155111:name:another" })]);
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: { steps: ["approve", "register"] } });
    });

    it("should know nothing, rather than review, when it can't tell whether it ended", async () => {
      pending();
      Object.defineProperty(chain, "pendingNonce", {
        get: () => {
          throw new RpcError("no answer", -32000);
        },
      });
      const s = store();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, review: null, funds: { mana: { balance: null }, eth: null }, busy: false });
    });

    it("should read what it left where it shows, when the node that answers is behind", async () => {
      // Another chain's blocks say nothing of this one's.
      const elsewhere = another({ purchase: "11155111:name:another", hash: `0x${"cd".repeat(32)}`, outcome: "success", block: "9000", settledAt: clock });
      records.write(signer.address, [another({ outcome: "success", block: "101", settledAt: clock }), elsewhere]);
      chain.headAnswers = [100n, 101n];
      const read: bigint[] = [];
      chain.ethBalanceAt = (block) => {
        read.push(block);
        return 10n ** 18n;
      };
      await store().refresh();
      expect(read).toEqual([101n]);
    });
  });

  describe("when another tab is sending the same purchase", () => {
    const other = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "other-tab", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock, ...over });

    it("should send nothing and let the dialog close, the other tab's step shown on its way", async () => {
      const s = store(NAME, () => new Promise(() => {}));
      await s.refresh();
      records.write(signer.address, [other()]);
      await s.confirm();
      expect(chain.sent).toHaveLength(0);
      expect(s.snapshot()).toMatchObject({ send: { kind: "sending" }, sentHere: false, busy: false, mustStayOpen: false });
    });

    it("should tell its own step on its way from the other tab's", async () => {
      const s = store(NAME, () => new Promise(() => {}));
      await s.refresh();
      void s.confirm();
      await vi.waitFor(() => expect(s.snapshot()).toMatchObject({ send: { kind: "sending" }, sentHere: true }));
    });

    it("should let the dialog close when that step reads as unconfirmed", async () => {
      const s = store();
      await s.refresh();
      records.write(signer.address, [other({ sentAt: clock - UNCONFIRMED_AFTER_MS })]);
      chain.known.add(other().hash);
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, busy: false, mustStayOpen: false });
    });

    it("should let the dialog close when that step is mined meanwhile", async () => {
      const s = store();
      await s.refresh();
      const step = other();
      records.write(signer.address, [step]);
      // The sender reads no receipt yet; the store, right after, reads it mined.
      let reads = 0;
      const get = chain.receipts.get.bind(chain.receipts);
      chain.receipts.get = (hash) => (hash === step.hash && ++reads > 1 ? { status: 1, gasUsed: 1n, price: 1n, block: chain.block } : get(hash));
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "complete" }, busy: false, mustStayOpen: false });
    });

    it("should stop as rejected, closable, when the records say nothing", async () => {
      const provider = { request: async () => Promise.reject(new Error("plain request")) };
      registerBoundSender(provider, async () => Promise.reject(new SendRefusedError("pending")), () => TEST_CHAIN);
      const s = new EthereumPurchaseStore(NAME, { chainId: TEST_CHAIN, account: signer.address, provider: () => provider, records, lock: queueLock(), turn, signedIn: () => true, now: () => clock, sleep: async () => {} });
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, busy: false, mustStayOpen: false });
    });
  });

  describe("when another tab writes its record while a followed step is being settled", () => {
    it("should keep that record and settle only its own", async () => {
      const mine: SendRecord = { purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock };
      const theirs: SendRecord = { purchase: `${TEST_CHAIN}:name:other`, step: "buy", attempt: "b1", hash: `0x${"cd".repeat(32)}`, nonce: 5, maxFee: "1", sentAt: clock };
      records.write(signer.address, [mine]);
      let reads = 0;
      const get = chain.receipts.get.bind(chain.receipts);
      chain.receipts.get = (hash) => {
        if (hash !== mine.hash) return get(hash);
        // The first read finds the step on its way; the other tab writes while the watch reads it mined.
        if (++reads === 2) records.write(signer.address, [...records.read(signer.address), theirs]);
        return reads === 1 ? undefined : { status: 1, gasUsed: 1n, price: 1n, block: chain.block };
      };
      const s = store();
      s.start();
      await settle(s);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(reads).toBeGreaterThanOrEqual(2);
      const kept = records.read(signer.address);
      expect(kept.find((r) => r.hash === theirs.hash)).toEqual(theirs);
      expect(kept.find((r) => r.hash === mine.hash)?.outcome).toBe("success");
    });
  });

  describe("when the network never gets a step", () => {
    /** Every broadcast fails before the network, until `reach`. */
    const unreachable = () => {
      const reach = chain.broadcast;
      chain.broadcast = () => {
        throw new TypeError("fetch failed");
      };
      return () => void (chain.broadcast = reach);
    };
    /** Covers the price, so the purchase is the one step. */
    const allowed = () => scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
    /** A store whose watch stops where the test lets it: each sleep waits for `tick`. */
    const stepped = () => {
      let wake = () => {};
      const s = store(NAME, (ms) => new Promise<void>((resolve) => (wake = () => ((clock += ms), resolve()))));
      const tick = async (times = 1) => {
        for (let i = 0; i < times; i++) {
          wake();
          for (let j = 0; j < 8; j++) await new Promise((r) => setTimeout(r, 0));
        }
      };
      return { s, tick };
    };

    it("should read as unconfirmed, closable, with a new review that takes its nonce and completes", async () => {
      allowed();
      const reach = unreachable();
      const { s, tick } = stepped();
      await s.refresh();
      void s.confirm();
      await tick(LOST_AFTER_MS / 3_000 + 12);
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true, busy: false, mustStayOpen: false });

      reach();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, replaceable: false, review: { steps: ["register"] } });
      clock += 1;
      void s.confirm();
      await tick(2);
      expect(signer.signed.map((tx) => tx.nonce)).toEqual([4, 4]);
      expect(s.snapshot()).toMatchObject({ send: { kind: "complete" }, busy: false, mustStayOpen: false });
    });

    it("should complete the purchase when the first one was mined after all", async () => {
      allowed();
      const reach = unreachable();
      const { s, tick } = stepped();
      await s.refresh();
      void s.confirm();
      await tick(LOST_AFTER_MS / 3_000 + 12);
      const first = records.read(signer.address)[0]!;

      reach();
      // The replacement gets to the pool, and the first one is the one mined.
      chain.broadcast = (raw) => keccak256(raw);
      chain.baseFee += 1n;
      await s.refresh();
      void s.confirm();
      await tick();
      expect(records.read(signer.address)).toHaveLength(2);
      chain.receipts.set(first.hash, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
      await tick(2);
      expect(s.snapshot()).toMatchObject({ send: { kind: "complete", steps: [{ step: "register", state: "confirmed", fee: 3n }] }, busy: false, mustStayOpen: false });
      expect(records.read(signer.address).map((r) => r.outcome)).toEqual(["success", "dropped"]);
    });

    it("should offer no new review while an earlier lost step holds it back, and offer it once that one is gone", async () => {
      allowed();
      const lost = { maxFee: "1", sentAt: clock - LOST_AFTER_MS, step: "buy" as const };
      records.write(signer.address, [
        { ...lost, purchase: `${TEST_CHAIN}:name:other`, attempt: "b1", hash: `0x${"0a".repeat(32)}`, nonce: 4 },
        { ...lost, purchase: purchaseKey(NAME, TEST_CHAIN), attempt: "a1", hash: `0x${"0b".repeat(32)}`, nonce: 5 },
      ]);
      const { s, tick } = stepped();
      s.start();
      await tick();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false });
      // Another transaction takes the first one's nonce: the second can be replaced at its own.
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      await tick(14);
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      await s.refresh();
      void s.confirm();
      await tick(2);
      expect(signer.signed.map((tx) => tx.nonce)).toEqual([5]);
    });

    it("should leave the view to the new purchase when the first one's watch ends", async () => {
      allowed();
      unreachable();
      const { s, tick } = stepped();
      await s.refresh();
      void s.confirm();
      await tick(LOST_AFTER_MS / 3_000 + 12);
      const first = records.read(signer.address)[0]!;
      await s.refresh();
      const review = s.snapshot().review;
      expect(review).not.toBeNull();
      chain.receipts.set(first.hash, { status: 0, gasUsed: 3n, price: 1n, block: chain.block });
      const asked = chain.asked.length;
      await tick(3);
      expect(s.snapshot()).toMatchObject({ send: null, review });
      // The first one's watch stops: it asks for nothing more.
      expect(chain.asked).toHaveLength(asked);
    });

    it("should leave the view to a new purchase started while the first one is read mined", async () => {
      allowed();
      unreachable();
      const { s, tick } = stepped();
      await s.refresh();
      void s.confirm();
      await tick(LOST_AFTER_MS / 3_000 + 12);
      const first = records.read(signer.address)[0]!;
      // Another tab holds the lock, so the first one's watch waits to write what it read.
      let release = () => {};
      void lock(signer.address, () => new Promise<void>((resolve) => (release = resolve)));
      chain.receipts.set(first.hash, { status: 0, gasUsed: 3n, price: 1n, block: chain.block });
      await tick(2);
      await s.refresh();
      const review = s.snapshot().review;
      expect(review).not.toBeNull();
      release();
      await tick(2);
      expect(records.read(signer.address)[0]!.outcome).toBe("reverted");
      expect(s.snapshot()).toMatchObject({ send: null, review, busy: false });
    });

    it("should not offer a new review over one the network knows, and look for it again when asked", async () => {
      allowed();
      mined = () => null;
      chain.broadcast = (raw) => keccak256(raw);
      const s = store();
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false });
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false, review: null, busy: false });
      // Dropped from the pool later: the next look finds it lost.
      chain.known.clear();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
    });
  });

  describe("when how a step ended is read long after it was sent", () => {
    const HOUR = 60 * 60 * 1000;
    const sent = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - 20 * HOUR, ...over });
    /** `hash` is mined, so the NAME is taken: by this purchase. */
    const buys = (hash: Hex) => {
      chain.receipts.set(hash, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
    };
    const shown = async (s: EthereumPurchaseStore) => {
      s.start();
      for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
      return s.snapshot();
    };

    it("should read as complete, never as taken by someone else", async () => {
      const step = sent({ sentAt: clock - 70 * 60_000 });
      records.write(signer.address, [step]);
      buys(step.hash);
      expect((await shown(store())).send).toMatchObject({ kind: "complete", steps: [{ step: "register", fee: 3n }] });
    });

    it("should read as complete when the step replaced the next day is the one mined, also after a reload", async () => {
      const first = sent();
      const second = sent({ attempt: "a2", hash: `0x${"cd".repeat(32)}`, sentAt: clock });
      records.write(signer.address, [first, second]);
      chain.known.add(second.hash);
      let polls = 0;
      const s = store(NAME, async (ms) => {
        clock += ms;
        if (++polls === 2) buys(first.hash);
      });
      expect((await shown(s)).send).toMatchObject({ kind: "complete" });
      expect(records.read(signer.address).map((r) => r.outcome)).toEqual(["success", "dropped"]);
      expect((await shown(store())).send).toMatchObject({ kind: "complete" });
    });

    it("should start a new review once that was learned a while ago", async () => {
      records.write(signer.address, [sent({ outcome: "success", block: "90", settledAt: clock - HOUR })]);
      expect(await shown(store())).toMatchObject({ send: null, review: { steps: ["approve", "register"] } });
    });
  });

  describe("when another tab learned a while ago how an unconfirmed step ended", () => {
    const HOUR = 60 * 60 * 1000;
    const ended = async (outcome: "success" | "reverted") => {
      const step: SendRecord = { purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - UNCONFIRMED_AFTER_MS };
      records.write(signer.address, [step]);
      chain.known.add(step.hash);
      const s = store();
      s.start();
      await settle(s);
      for (let i = 0; i < 20 && s.snapshot().send === null; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false });
      records.write(signer.address, [{ ...step, outcome, block: "100", fee: "3", settledAt: clock }]);
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", outcome !== "success");
      clock += 2 * HOUR;
      await s.refresh();
      return s.snapshot();
    };

    it("should tell that it went through, never that someone else has the NAME", async () => {
      expect(await ended("success")).toMatchObject({ send: { kind: "complete", price: NAME_PRICE_WEI, steps: [{ step: "register", state: "confirmed", fee: 3n }] }, busy: false });
    });

    it("should tell that it was turned down, with what it cost", async () => {
      expect(await ended("reverted")).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "register", state: "failed", fee: 3n }] }, busy: false });
    });
  });

  describe("when the records are gone while a step is on its way", () => {
    const pending = () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
      chain.broadcast = (raw) => keccak256(raw);
      let polls = 0;
      return store(NAME, async (ms) => {
        clock += ms;
        if (++polls === 2) records.write(signer.address, []);
      });
    };

    it("should read as unconfirmed, never as nothing charged", async () => {
      const s = pending();
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false, busy: false, mustStayOpen: false });
    });

    it("should keep saying so while nothing can be read, and review again once it can", async () => {
      const s = pending();
      await s.refresh();
      await s.confirm();
      const calls = new Map(chain.calls);
      chain.calls.clear();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, review: null, busy: false });
      for (const [key, answer] of calls) chain.calls.set(key, answer);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, review: { steps: ["register"] }, busy: false });
    });

    it("should not stay on its way when the step was found in the records", async () => {
      const step: SendRecord = { purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(signer.address, [step]);
      const s = pending();
      s.start();
      for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false });
    });
  });

  describe("when the site's data is cleared while a step is on its way", () => {
    const original = globalThis.localStorage;
    const data = new Map<string, string>();
    /** Whether the network gets the step that is sent. */
    let reaches: boolean;
    const mine = () => {
      chain.receipts.set(keccak256(chain.sent[0]!), { status: 1, gasUsed: 40_000n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
    };

    beforeEach(() => {
      data.clear();
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } });
      records = localRecordStore(() => clock);
      reaches = true;
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
      chain.broadcast = (raw) => {
        if (!reaches) throw new TypeError("fetch failed");
        chain.pendingNonce += 1;
        return keccak256(raw);
      };
    });
    afterEach(() => void Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original }));

    /** Sends the registration, and clears the data at the second look for its receipt. */
    const cleared = async (then: () => void = () => {}) => {
      let polls = 0;
      const s = store(NAME, async (ms) => {
        clock += ms;
        if (++polls !== 2) return;
        data.clear();
        then();
      });
      await s.refresh();
      await s.confirm();
      return s;
    };

    it("should still follow it to its end", async () => {
      const s = await cleared(mine);
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    });

    it("should look for it again before a new review, and make none while the network knows it", async () => {
      const s = await cleared();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: false, mustStayOpen: false });
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, review: null, busy: false });
      await s.confirm();
      expect(chain.sent).toHaveLength(1);
      // Mined since: that is what the next look shows.
      mine();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "complete" }, review: null });
    });

    it("should make a new review at its nonce once the network turns out not to know it", async () => {
      reaches = false;
      const s = await cleared();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, review: { steps: ["register"] } });
      reaches = true;
      await s.confirm();
      const [first, second] = signer.signed.map((tx) => tx.nonce);
      expect(signer.signed).toHaveLength(2);
      expect(second).toBe(first);
    });

    it("should refuse a second send of it from another review", async () => {
      await cleared();
      const other = store();
      await other.refresh();
      await other.confirm();
      // The one on its way is shown instead.
      expect(other.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, review: null });
      expect(signer.signed).toHaveLength(1);
    });
  });

  describe("when a record of another chain has the same nonce", () => {
    it("should leave it alone", async () => {
      const elsewhere: SendRecord = { purchase: "11155111:name:other", step: "buy", attempt: "b1", hash: `0x${"ee".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(signer.address, [elsewhere]);
      const s = store();
      await s.refresh();
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
      expect(records.read(signer.address)).toContainEqual(elsewhere);
    });
  });

  describe("when another of the account's transactions takes a step's nonce", () => {
    it("should read as dropped", async () => {
      scriptCall(chain, MANA, ERC20_READS, "allowance", NAME_PRICE_WEI);
      chain.broadcast = (raw) => {
        chain.minedNonce += 1n;
        chain.pendingNonce += 1;
        return keccak256(raw);
      };
      const s = store();
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "dropped" }, busy: false, mustStayOpen: false });
    });
  });

  describe("when another tab reads a step mined first", () => {
    it("should go on with the rest of the purchase", async () => {
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        const hash = take(raw);
        // The other tab's send settles this account's records before this one reads the receipt.
        if (chain.sent.length === 1) {
          const get = chain.receipts.get.bind(chain.receipts);
          let asks = 0;
          chain.receipts.get = (asked) => {
            if (asked !== hash || ++asks > 1) return get(asked);
            records.write(signer.address, records.read(signer.address).map((r) => ({ ...r, outcome: "success" as const, block: "100", fee: "5", settledAt: clock })));
            return undefined;
          };
        }
        return hash;
      };
      const s = store();
      await s.refresh();
      await s.confirm();
      await settle(s);
      expect(s.snapshot().send).toMatchObject({ kind: "complete", steps: [{ step: "approve", fee: 5n }, { step: "register" }] });
    });
  });

  describe("when the records hold an earlier confirmation of the purchase", () => {
    it("should show only the last one", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1" };
      records.write(signer.address, [
        { ...base, step: "approve", attempt: "a1", hash: `0x${"01".repeat(32)}`, nonce: 1, sentAt: clock - 5000, outcome: "success", block: "90", fee: "7", settledAt: clock - 4500 },
        { ...base, step: "reset", attempt: "a2", hash: `0x${"02".repeat(32)}`, nonce: 2, sentAt: clock - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - 3500 },
      ]);
      const s = store();
      s.start();
      for (let i = 0; i < 20 && s.snapshot().send === null; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "waiting", fee: 8n, cleared: true }, { step: "register", state: "waiting" }] });
    });
  });

  describe("when a failure that cleared an authorization is read again", () => {
    it("should keep the authorization that was cleared and not replaced when the read ends in a refusal", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1" };
      records.write(signer.address, [{ ...base, step: "reset", attempt: "a1", hash: `0x${"02".repeat(32)}`, nonce: 2, sentAt: clock - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - 3500 }]);
      const s = store();
      s.start();
      for (let i = 0; i < 20 && s.snapshot().send === null; i++) await new Promise((r) => setTimeout(r, 0));
      const cleared = [{ step: "approve", state: "waiting", fee: 8n, cleared: true }, { step: "register", state: "waiting" }];
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", steps: cleared });
      // Someone else registered it since: it can't be bought, and the clearing still cost its fee.
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "name-taken", steps: cleared });
    });
  });

  describe("when a purchase the network lost after its authorization went is tried again", () => {
    it("should keep the authorization that went, with its fee, when the read ends in a refusal", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1", attempt: "a1" };
      records.write(signer.address, [
        { ...base, step: "approve", hash: `0x${"03".repeat(32)}`, nonce: 4, sentAt: clock - LOST_AFTER_MS - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - LOST_AFTER_MS - 3500 },
        { ...base, step: "buy", hash: `0x${"04".repeat(32)}`, nonce: 5, sentAt: clock - LOST_AFTER_MS },
      ]);
      // The network never got the registration: its nonce is free.
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      const s = store();
      s.start();
      for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      // Someone else registered it since: it can't be bought, and the authorization still cost its fee.
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "name-taken", steps: [{ step: "approve", state: "confirmed", fee: 8n }, { step: "register", state: "waiting" }] });
    });

    it("should show the purchase through, not refused, when the lost registration landed after all", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1", attempt: "a1" };
      const lost = `0x${"04".repeat(32)}` as const;
      records.write(signer.address, [
        { ...base, step: "approve", hash: `0x${"03".repeat(32)}`, nonce: 4, sentAt: clock - LOST_AFTER_MS - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - LOST_AFTER_MS - 3500 },
        { ...base, step: "buy", hash: lost, nonce: 5, sentAt: clock - LOST_AFTER_MS },
      ]);
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      const s = store();
      s.start();
      for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      // The registration is mined after all, so the NAME is this account's: Try again finds it taken.
      chain.receipts.set(lost, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ kind: "complete", steps: [{ step: "approve", state: "confirmed", fee: 8n }, { step: "register", state: "confirmed", fee: 3n }] });
      // Read again, it is still through: the registration that landed stays why the NAME isn't available.
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    });

    it("should show the purchase through when the lost registration lands between the new review and its confirmation", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1", attempt: "a1" };
      const lost = `0x${"04".repeat(32)}` as const;
      records.write(signer.address, [
        { ...base, step: "approve", hash: `0x${"03".repeat(32)}`, nonce: 4, sentAt: clock - LOST_AFTER_MS - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - LOST_AFTER_MS - 3500 },
        { ...base, step: "buy", hash: lost, nonce: 5, sentAt: clock - LOST_AFTER_MS },
      ]);
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      const s = store();
      s.start();
      for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
      await s.refresh();
      expect(s.snapshot().review).not.toBeNull();
      // Mined after all once the new review was made: the NAME is this account's, and a new registration is refused.
      chain.receipts.set(lost, { status: 1, gasUsed: 3n, price: 1n, block: chain.block });
      chain.minedNonce = 6n;
      chain.pendingNonce = 6;
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "complete", steps: [{ step: "approve", state: "confirmed", fee: 8n }, { step: "register", state: "confirmed", fee: 3n }] });
      expect(chain.sent).toHaveLength(0);
    });

    it("should say once that the lost registration reverted when a new one is refused, and then why it was", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1", attempt: "a1" };
      const lost = `0x${"04".repeat(32)}` as const;
      records.write(signer.address, [
        { ...base, step: "approve", hash: `0x${"03".repeat(32)}`, nonce: 4, sentAt: clock - LOST_AFTER_MS - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - LOST_AFTER_MS - 3500 },
        { ...base, step: "buy", hash: lost, nonce: 5, sentAt: clock - LOST_AFTER_MS },
      ]);
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      const s = store();
      s.start();
      for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
      await s.refresh();
      expect(s.snapshot().review).not.toBeNull();
      // Mined once the new review was made, and reverted; someone else registered the NAME, so the new one is refused.
      chain.receipts.set(lost, { status: 0, gasUsed: 3n, price: 1n, block: chain.block });
      chain.minedNonce = 6n;
      chain.pendingNonce = 6;
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted" });
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "name-taken" });
      expect(chain.sent).toHaveLength(0);
    });

    it("should keep the refusal when the lost registration is still lost after the read", async () => {
      const base = { purchase: purchaseKey(NAME, TEST_CHAIN), maxFee: "1", attempt: "a1" };
      records.write(signer.address, [
        { ...base, step: "approve", hash: `0x${"03".repeat(32)}`, nonce: 4, sentAt: clock - LOST_AFTER_MS - 4000, outcome: "success", block: "91", fee: "8", settledAt: clock - LOST_AFTER_MS - 3500 },
        { ...base, step: "buy", hash: `0x${"04".repeat(32)}`, nonce: 5, sentAt: clock - LOST_AFTER_MS },
      ]);
      chain.pendingNonce = 5;
      chain.minedNonce = 5n;
      const s = store();
      s.start();
      for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
      scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false);
      await s.refresh();
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "name-taken", steps: [{ step: "approve", state: "confirmed", fee: 8n }, { step: "register", state: "waiting" }] });
    });

    const SELLER = `0x${"b2".repeat(20)}` as const;
    /** What a lost try had sent, in order, and what landed: the network never got the last one, and its nonce is free. */
    const tries = [
      ["its authorization landed and the purchase was lost", [["approve", "7"], ["buy"]], [{ step: "approve", state: "confirmed", fee: 7n }, { state: "waiting" }]],
      ["the reset landed and the authorization after it was lost", [["reset", "8"], ["approve"]], [{ step: "approve", state: "waiting", fee: 8n, cleared: true }, { state: "waiting" }]],
      ["the reset and the authorization landed and the purchase was lost", [["reset", "8"], ["approve", "7"], ["buy"]], [{ step: "approve", state: "confirmed", fee: 15n }, { state: "waiting" }]],
      ["the reset was lost", [["reset"]], []],
      ["the authorization was lost", [["approve"]], []],
    ] as const;
    /** How each purchase is refused when it is read again: a NAME someone registered, a LAND listing past its end. */
    const refusals = [
      ["a NAME", "name-taken", "register", (): EthereumPurchase => NAME, () => scriptCall(chain, net.nameRegistrar, registrarAbi, "available", false), () => {}],
      [
        "a LAND on an order",
        "listing-ended",
        "buy",
        (): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: net.land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } }),
        () => {
          scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, LEGACY_ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, net.land, 5n, chain.time + 3_600n]);
          scriptSeller(chain, net.land, SELLER);
        },
        () => void (chain.time += 3_600n),
      ],
    ] as const;

    describe.each(refusals)("and %s is refused when read again", (_, cause, buyStep, purchase, listed, refuse) => {
      it.each(tries)("should keep what went, with its fee, when %s", async (_, sent, kept) => {
        listed();
        const key = purchaseKey(purchase(), TEST_CHAIN);
        const at = 4;
        records.write(
          signer.address,
          sent.map(([step, fee], i) => ({
            purchase: key, maxFee: "1", attempt: "a1", step, hash: `0x${(i + 1).toString(16).padStart(2, "0").repeat(32)}`, nonce: at + i, sentAt: clock - LOST_AFTER_MS - 4000 + i,
            ...(fee ? { outcome: "success" as const, block: "91", fee, settledAt: clock - LOST_AFTER_MS - 3500 + i } : {}),
          })),
        );
        chain.pendingNonce = at + sent.length - 1;
        chain.minedNonce = BigInt(at + sent.length - 1);
        const s = store(purchase());
        s.start();
        for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
        expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
        refuse();
        await s.refresh();
        expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause, steps: kept.map((step) => ("step" in step ? step : { step: buyStep, ...step })) });
      });

      it("should keep why it was refused when the lost authorization landed since", async () => {
        listed();
        const approve = `0x${"01".repeat(32)}` as const;
        records.write(signer.address, [{ purchase: purchaseKey(purchase(), TEST_CHAIN), maxFee: "1", attempt: "a1", step: "approve", hash: approve, nonce: 4, sentAt: clock - LOST_AFTER_MS }]);
        chain.pendingNonce = 4;
        chain.minedNonce = 4n;
        const s = store(purchase());
        s.start();
        for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
        expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
        // The authorization is mined after all, and the purchase is refused for a reason of its own: the authorization
        // can't be that reason, so the screen keeps it, read after read.
        chain.receipts.set(approve, { status: 1, gasUsed: 7n, price: 1n, block: chain.block });
        chain.minedNonce = 5n;
        chain.pendingNonce = 5;
        refuse();
        await s.refresh();
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause });
        await s.refresh();
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause });
      });

      it("should say once that the lost purchase reverted, and then why it is refused", async () => {
        listed();
        const buy = `0x${"01".repeat(32)}` as const;
        records.write(signer.address, [{ purchase: purchaseKey(purchase(), TEST_CHAIN), maxFee: "1", attempt: "a1", step: "buy", hash: buy, nonce: 4, sentAt: clock - LOST_AFTER_MS }]);
        chain.pendingNonce = 4;
        chain.minedNonce = 4n;
        const s = store(purchase());
        s.start();
        for (let i = 0; i < 40 && !s.snapshot().replaceable; i++) await new Promise((r) => setTimeout(r, 0));
        expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
        // The lost purchase is mined after all and reverts, and the purchase is refused for a reason of its own: the
        // revert is said once, and the next read says that reason.
        chain.receipts.set(buy, { status: 0, gasUsed: 7n, price: 1n, block: chain.block });
        chain.minedNonce = 5n;
        chain.pendingNonce = 5;
        refuse();
        await s.refresh();
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted" });
        await s.refresh();
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause });
      });
    });
  });

  describe("when the account signs out or changes between two steps", () => {
    it("should write nothing to its records once its store ended, even what it had already read", async () => {
      const step: SendRecord = { purchase: purchaseKey(NAME, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(signer.address, [step]);
      chain.receipts.set(step.hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      let release = () => {};
      void lock(signer.address, () => new Promise<void>((resolve) => (release = resolve)));
      const s = store();
      s.start();
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      s.end();
      release();
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(records.read(signer.address)).toEqual([step]);
      expect(s.snapshot().send).toBeNull();
    });

    it("should send no further step, and watch nothing for it, once its store ended", async () => {
      const s = store();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        s.end();
        return take(raw);
      };
      await s.refresh();
      await s.confirm();
      expect(chain.sent).toHaveLength(1);
      expect(chain.asked.slice(chain.asked.indexOf("eth_sendRawTransaction") + 1)).toEqual([]);
    });

    it("should ask the wallet nothing once its store ended before it was asked", async () => {
      const s = store();
      const sign = signer.signTransaction;
      signer.signTransaction = (tx, guard) => (s.end(), sign(tx, guard));
      await s.refresh();
      await s.confirm();
      expect(signer.signed).toEqual([]);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should drop what the wallet signs once its store ended, the same account back or not", async () => {
      const s = store();
      const sign = signer.signTransaction;
      signer.signTransaction = (tx, guard) =>
        sign(tx, () => {
          guard();
          s.end();
        });
      await s.refresh();
      await s.confirm();
      expect(signer.signed).toHaveLength(1);
      expect(chain.sent).toEqual([]);
      expect(records.read(signer.address)).toEqual([]);
    });

    it("should send no further step after a sign-out", async () => {
      const s = store();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        signedIn = false;
        return take(raw);
      };
      await s.refresh();
      await s.confirm();
      expect(chain.sent).toHaveLength(1);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed" }, { step: "register", state: "waiting" }] }, mustStayOpen: false });
    });
  });

  describe("when a node that lags answers after the approve", () => {
    it("should estimate the registration where the approve shows", async () => {
      const s = store();
      const take = chain.broadcast;
      chain.broadcast = (raw) => {
        chain.block += 1n;
        const hash = take(raw);
        if (chain.sent.length === 1) chain.headAnswers = [100n, 100n];
        return hash;
      };
      const asked: string[] = [];
      const estimate = chain.estimate;
      chain.estimate = (call) => {
        // The registration reverts where the approve isn't mined.
        if (chain.headAnswers?.length && call.to.toLowerCase() !== MANA.toLowerCase()) throw new Error("execution reverted");
        asked.push(call.to);
        return estimate(call);
      };
      await s.refresh();
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    });
  });

  it.each([
    ["a token id that is no number", { sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7x", extra: "" }], received: [{ assetType: 1, contractAddress: MANA, amount: "5", extra: "", beneficiary: MANA }] }],
    ["an amount that is no number", { sent: [{ assetType: 3, contractAddress: net.land, tokenId: "7", extra: "" }], received: [{ assetType: 1, contractAddress: MANA, amount: "5.5", extra: "", beneficiary: MANA }] }],
  ])("should offer to look again, never stay looking, over a trade with %s", async (_, legs) => {
    const trade = { id: "t", contract: latestOffChainMarketplace(TEST_CHAIN).address, signer: MANA, signature: `0x${"11".repeat(65)}`, type: "public_nft_order", network: "ETHEREUM", chainId: TEST_CHAIN, checks: { uses: 1, expiration: clock + 1, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] }, ...legs };
    const purchase: EthereumPurchase = { kind: "trade", trade: trade as never, item: { name: "LAND", kind: "LAND" } };
    expect(venueOf(purchase, signer.address, TEST_CHAIN)).toBeNull();
    const s = store(purchase);
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ funds: { mana: { balance: null }, eth: null }, review: null, busy: false });
  });

  it("should offer to look again when a read throws", async () => {
    records.show = () => {
      throw new Error("unexpected");
    };
    const s = store();
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ funds: { mana: { balance: null }, eth: null }, review: null, busy: false });
  });

  it("should not confirm an earlier review once a new one can't be read", async () => {
    const s = store();
    await s.refresh();
    chain.calls.clear();
    await s.refresh();
    expect(s.snapshot().review).toBeNull();
    await s.confirm();
    expect(s.snapshot().send).toBeNull();
    expect(chain.sent).toEqual([]);
  });

  it("should confirm a review once", async () => {
    const s = store();
    await s.refresh();
    await s.confirm();
    await s.confirm();
    expect(chain.sent).toHaveLength(2);
  });
});

describe("pairedCause", () => {
  const legacy = { kind: "legacy", marketplace: LEGACY_MARKETPLACE[TEST_CHAIN]!.address, nft: net.land, tokenId: 7n, price: 5n, fingerprint: null } as const;
  const name = { kind: "name", controller: net.nameController, name: "juanito" } as const;

  it("should keep a listing's cause only for a purchase", () => {
    expect(pairedCause("sold", legacy)).toBe("sold");
    expect(pairedCause("listing-ended", legacy)).toBe("listing-ended");
    expect(pairedCause("name-taken", legacy)).toBeNull();
  });

  it("should keep the NAME's cause only for a registration", () => {
    expect(pairedCause("name-taken", name)).toBe("name-taken");
    expect(pairedCause("sold", name)).toBeNull();
    expect(pairedCause("listing-ended", name)).toBeNull();
  });
});
