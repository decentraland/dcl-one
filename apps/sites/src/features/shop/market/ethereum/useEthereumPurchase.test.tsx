// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect, type ReactNode } from "react";
import { parseAbi, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { NAME_PRICE_WEI, registrarAbi } from "@shop/names/name";
import { clearIdentity } from "@/data/lib/auth/session";
import { createEthereumSender } from "./sender";
import { ERC20_READS, fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, scriptSeller, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import type { EthereumWallet } from "./capability";
import { keptPurchase, persistedEthereumSend } from "./persisted";
import { UNCONFIRMED_AFTER_MS } from "./purchase";
import type { SendRecord } from "./records";
import { purchaseKey, type EthereumPurchase } from "./venue";

// The account's wallet here (`wallet`), and the one each confirmed operation was held to (`held`).
const capability = vi.hoisted(() => ({ on: false, wallet: null as object | null, held: new WeakMap<object, object>() }));
vi.mock("./capability", () => ({
  useEthereumByEmail: () => capability.on,
  holdWallet: (confirmed: object, wallet: object | null) => void (wallet && capability.held.set(confirmed, wallet)),
  ethereumWalletNow: () => capability.wallet,
}));
const forgetWalletsExcept = vi.hoisted(() => vi.fn());
vi.mock("./wallets", async (original) => ({ ...(await original<typeof import("./wallets")>()), forgetWalletsExcept }));
const wallet = vi.hoisted(() => ({ account: `0x${"a1".repeat(20)}`, host: { provider: () => null as object | null } }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", () => ({
  useShopWallet: () => ({ session: { kind: "web2", account: wallet.account }, host: wallet.host }),
}));

const { purchaseStore, resetEthereumPurchasesForTests, useEthereumPurchase } = await import("./useEthereumPurchase");
const { useEthereumAction } = await import("../components/useEthereumAction");

const ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
const NAME: EthereumPurchase = { kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } };

describe("useEthereumPurchase", () => {
  let chain: FakeChain;
  let restore: () => void;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  const env = { chainId: TEST_CHAIN, signedInAs: () => wallet.account, records: memoryRecords(), lock: queueLock(), turn: pageTurn(), now: () => 0, sleep: async () => {} };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => {
    restore();
    resetEthereumPurchasesForTests();
    forgetWalletsExcept.mockClear();
    capability.on = false;
    capability.wallet = null;
    wallet.account = `0x${"a1".repeat(20)}`;
    wallet.host = { provider: () => null };
  });

  describe("when there is a purchase and the page can pay for it", () => {
    /**
     * A chain that mines what it gets, an account that can pay, and the in-app wallet bound to it, which signs for what
     * `held` holds (anything by default).
     */
    function paying(held: (intent: object) => boolean = () => true) {
      const signer = testSigner();
      const records = memoryRecords();
      const lock = queueLock();
      let signedInAs: string | null = signer.address;
      const clock = { now: () => 1_800_000_000_000, sleep: async () => {} };
      const provider = { request: async () => Promise.reject(new Error("plain request")) };
      const send = createEthereumSender({ ...clock, buildChainId: () => TEST_CHAIN, lock, records, signer: async () => signer, held });
      registerBoundSender(provider, (tx, intent, step, live) => send(signer.address, tx, intent, step, live), () => TEST_CHAIN);
      capability.on = true;
      wallet.account = signer.address;
      wallet.host = { provider: () => provider };
      scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "balanceOf", NAME_PRICE_WEI);
      scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "allowance", 0n);
      scriptCall(chain, landNetwork(TEST_CHAIN).nameRegistrar, registrarAbi, "available", true);
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        const hash = broadcast(raw);
        chain.receipts.set(hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
        chain.minedNonce += 1n;
        chain.pendingNonce += 1;
        return hash;
      };
      return {
        env: { ...clock, chainId: TEST_CHAIN, signedInAs: () => signedInAs, records, lock, turn: pageTurn() },
        /** The site's session changes to `account`, and says so to who listens unless it is `quiet`. */
        switchTo: (account: string | null, quiet = false) => {
          signedInAs = account;
          if (!quiet) clearIdentity();
        },
      };
    }

    it("should review it, send its steps once confirmed, and link the last one", async () => {
      const { env } = paying();
      const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "register"]));
      expect(result.current.tryAgain).toBeNull();
      act(() => void result.current.confirm());
      await waitFor(() => expect(result.current.send?.kind).toBe("complete"));
      expect(chain.sent).toHaveLength(2);
      expect(result.current).toMatchObject({ busy: false, mustStayOpen: false });
      expect(result.current.txUrl).toContain(env.records.read(wallet.account).at(-1)!.hash);
    });

    describe("and the account may sign in again after a press", () => {
      // The sender signs only while the account's wallet is still the one the operation was held to.
      const heldNow = (intent: object) => capability.held.get(intent) === capability.wallet;
      const PRESSED: EthereumWallet = { kind: "thirdweb", session: "one sign-in" };
      const AGAIN: EthereumWallet = { kind: "thirdweb", session: "another sign-in" };

      it.each([
        ["the wallet of the press", true],
        ["a wallet the account had before it signed in again", false],
      ])("should send what it confirms with %s, and nothing otherwise", async (_, current) => {
        const { env } = paying(heldNow);
        capability.wallet = PRESSED;
        const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
        await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "register"]));
        // Signed in again between the press, which read the wallet, and the confirmation.
        if (!current) capability.wallet = AGAIN;
        act(() => void result.current.confirmWith(PRESSED));
        await waitFor(() => expect(result.current.send?.kind).toBe(current ? "complete" : "failed"));
        expect(chain.sent).toHaveLength(current ? 2 : 0);
      });

      it.each([
        ["the wallet of its press", true],
        ["a wallet the account had before it signed in again", false],
      ])("should send the steps left after a new fee confirmed with %s, and nothing more otherwise", async (_, current) => {
        const { env } = paying(heldNow);
        capability.wallet = PRESSED;
        // The fee rises once the first step is mined.
        const mine = chain.broadcast;
        chain.broadcast = (raw) => {
          const hash = mine(raw);
          chain.baseFee = 50_000_000_000n;
          return hash;
        };
        const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
        await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "register"]));
        act(() => void result.current.confirmWith(PRESSED));
        await waitFor(() => expect(result.current.send?.kind).toBe("fee-moved"));
        if (!current) capability.wallet = AGAIN;
        act(() => void result.current.confirmFeeWith(PRESSED));
        await waitFor(() => expect(result.current.send?.kind).toBe(current ? "complete" : "failed"));
        expect(chain.sent).toHaveLength(current ? 2 : 1);
      });
    });

    it.each([
      ["stay on what it sent, in an action's dialog", true],
      ["go back to idle, anywhere else", false],
    ])("should %s, when the capability goes mid-way, and sign nothing more", async (_, action) => {
      const { env } = paying(() => capability.on);
      // Its first step waits for its block until `mine`.
      const mined = chain.broadcast;
      let mine = () => {};
      chain.broadcast = (raw) => {
        const hash = mined(raw);
        const receipt = chain.receipts.get(hash)!;
        chain.receipts.delete(hash);
        mine = () => void chain.receipts.set(hash, receipt);
        return hash;
      };
      const slow = { ...env, sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 5)) };
      const reviewed = { purchase: NAME };
      const useDialog = () => useEthereumAction({ reviewed, account: wallet.account, purpose: "unlist", done: "unlisted", feeTestId: "fee", onClose: () => {}, env: slow }).view;
      const { result, rerender } = renderHook(action ? useDialog : () => useEthereumPurchase(NAME, slow), { wrapper });
      await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "register"]));
      act(() => void result.current.confirm());
      await waitFor(() => expect(chain.sent).toHaveLength(1));
      capability.on = false;
      rerender();
      expect(result.current).toMatchObject(action ? { send: { kind: "sending" }, mustStayOpen: true } : { send: null, mustStayOpen: false });
      mine();
      if (action) await waitFor(() => expect(result.current.send?.kind).toBe("failed"));
      else await new Promise((resolve) => setTimeout(resolve, 50));
      expect(chain.sent).toHaveLength(1);
    });

    it("should forget the in-app wallets of every account but the one signed in, also once the page is left", async () => {
      const { env, switchTo } = paying();
      const { unmount } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      expect(forgetWalletsExcept).toHaveBeenLastCalledWith(wallet.account);
      unmount();
      const other = `0x${"b2".repeat(20)}`;
      switchTo(other);
      expect(forgetWalletsExcept).toHaveBeenLastCalledWith(other);
      switchTo(null);
      expect(forgetWalletsExcept).toHaveBeenLastCalledWith(null);
    });

    const { land, estate } = landNetwork(TEST_CHAIN);
    const order = (contractAddress: string, price: string, fingerprint: Hex | null = null): EthereumPurchase => ({ kind: "legacy", order: { contractAddress, tokenId: "7", price, chainId: TEST_CHAIN }, fingerprint, item: { name: "Token 7", kind: "LAND" } });
    const parcel = (price: string) => order(land, price);
    const listedAt = (price: bigint, nft: string = land) => {
      const seller = `0x${"5e".repeat(20)}` as const;
      scriptCall(chain, LEGACY_MARKETPLACE[TEST_CHAIN]!.address, ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, seller, nft, price, 4_000_000_000n]);
      scriptSeller(chain, nft, seller);
    };

    it("should review the listing it is given when the caller reads again in the same render", async () => {
      const { env } = paying();
      const [first, second] = [parcel("5"), parcel("9")];
      listedAt(5n);
      const useDialog = ({ purchase }: { purchase: EthereumPurchase }) => {
        const view = useEthereumPurchase(purchase, env);
        useLayoutEffect(() => {
          if (purchase === second) view.refresh();
          // Once for the listing it opens on, as the dialog does.
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [purchase]);
        return view;
      };
      const { result, rerender } = renderHook(useDialog, { wrapper, initialProps: { purchase: first } });
      await waitFor(() => expect(result.current.review?.price).toBe(5n));
      listedAt(9n);
      rerender({ purchase: second });
      await waitFor(() => expect(result.current).toMatchObject({ send: null, review: { price: 9n } }));
    });

    it("should tell once the purchase itself was sent, not its authorization, also with the page left", async () => {
      const { env } = paying();
      listedAt(5n);
      const told = vi.fn();
      const { result, unmount } = renderHook(() => useEthereumPurchase(parcel("5"), env, { onBuySent: () => told(chain.sent.length) }), { wrapper });
      await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "buy"]));
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        unmount();
        return broadcast(raw);
      };
      await act(async () => void result.current.confirm());
      await waitFor(() => expect(told).toHaveBeenCalled());
      // Two were out by then: the authorization, which says nothing, and the purchase.
      expect(told.mock.calls[0]).toEqual([2]);
    });

    it("should tell while the purchase is on its way, and never the page of an account that signed in after", async () => {
      const { env: paid, switchTo } = paying();
      listedAt(5n);
      // Once the purchase is out, its watch waits here for the test.
      let look = () => {};
      const env = { ...paid, sleep: () => (chain.sent.length < 2 ? Promise.resolve() : new Promise<void>((resolve) => (look = resolve))) };
      const broadcast = chain.broadcast;
      // The authorization confirms; the purchase stays on its way.
      let bought: Hex | null = null;
      chain.broadcast = (raw) => {
        const hash = broadcast(raw);
        if (chain.sent.length === 2) chain.receipts.delete((bought = hash));
        return hash;
      };
      const [buyer, other] = [vi.fn(), vi.fn()];
      const { result, rerender } = renderHook(({ onBuySent }) => useEthereumPurchase(parcel("5"), env, { onBuySent }), { wrapper, initialProps: { onBuySent: buyer } });
      await waitFor(() => expect(result.current.review?.steps).toEqual(["approve", "buy"]));
      await act(async () => void result.current.confirm());
      await waitFor(() => expect(result.current.send).toMatchObject({ kind: "sending", steps: [{ state: "confirmed" }, { step: "buy", state: "sent" }] }));
      expect(buyer).toHaveBeenCalled();
      // The next account's page is drawn before that store is ended. What it still tells is about the account that bought.
      buyer.mockClear();
      capability.on = false;
      wallet.account = `0x${"b2".repeat(20)}`;
      rerender({ onBuySent: other });
      chain.receipts.set(bought!, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      await act(async () => look());
      await waitFor(() => expect(buyer).toHaveBeenCalled());
      expect(other).not.toHaveBeenCalled();
      act(() => switchTo(wallet.account));
    });

    it("should tell it of a purchase found already sent", async () => {
      const { env } = paying();
      listedAt(5n);
      const sent: SendRecord = { purchase: purchaseKey(parcel("5"), TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"0b".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: 1_800_000_000_000, outcome: "success", block: "1", settledAt: 1_800_000_000_000 };
      env.records.write(wallet.account, [sent]);
      const told = vi.fn();
      renderHook(() => useEthereumPurchase(parcel("5"), env, { onBuySent: told }), { wrapper });
      await waitFor(() => expect(told).toHaveBeenCalled());
    });

    it("should make its next review from the listing as the page holds it now", async () => {
      const { env } = paying();
      listedAt(5n);
      const { result, rerender } = renderHook(({ purchase }) => useEthereumPurchase(purchase, env), { wrapper, initialProps: { purchase: parcel("5") } });
      await waitFor(() => expect(result.current.review?.price).toBe(5n));
      listedAt(9n);
      rerender({ purchase: parcel("9") });
      // The one on screen is what it was made from, until the page asks again.
      expect(result.current.review?.price).toBe(5n);
      act(() => void result.current.refresh());
      await waitFor(() => expect(result.current.review?.price).toBe(9n));
    });

    describe("and it is an Estate whose fingerprint is read after it is given", () => {
      const FINGERPRINT = `0x${"f1".repeat(32)}` as const;
      const before = order(estate, "5");
      const after = order(estate, "5", FINGERPRINT);
      // Too old to be watched: this clock stands still.
      const step: SendRecord = { purchase: purchaseKey(before, TEST_CHAIN), step: "buy", attempt: "a1", hash: `0x${"0b".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: 1_800_000_000_000 - UNCONFIRMED_AFTER_MS };
      const given = (records: SendRecord[]) => {
        const { env } = paying();
        env.records.write(wallet.account, records);
        listedAt(5n, estate);
        scriptCall(chain, estate, parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"]), "verifyFingerprint", true);
        scriptCall(chain, estate, parseAbi(["function getEstateSize(uint256) view returns (uint256)"]), "getEstateSize", 2n);
        return renderHook(({ purchase }) => useEthereumPurchase(purchase, env), { wrapper, initialProps: { purchase: before } });
      };

      it("should show a step the network lost, and review the purchase again once it has the fingerprint", async () => {
        const { result, rerender } = given([step]);
        await waitFor(() => expect(result.current.tryAgain).not.toBeNull());
        rerender({ purchase: after });
        expect(result.current.send).toEqual({ kind: "unconfirmed" });
        act(() => void result.current.tryAgain!());
        await waitFor(() => expect(result.current).toMatchObject({ send: null, review: { price: 5n } }));
      });

      it("should show its price when it was bought and the record has none", async () => {
        const { result } = given([{ ...step, outcome: "success", block: "1", settledAt: 1_800_000_000_000 }]);
        await waitFor(() => expect(result.current.send).toMatchObject({ kind: "complete", price: 5n }));
      });

      it("should know nothing of its funds until it is read again with the fingerprint, when nothing was sent", async () => {
        const { result, rerender } = given([]);
        await waitFor(() => expect(result.current.funds).toEqual({ mana: { needed: 0n, balance: null }, eth: null }));
        rerender({ purchase: after });
        expect(result.current.review).toBeNull();
        act(() => void result.current.refresh());
        await waitFor(() => expect(result.current.review?.price).toBe(5n));
      });
    });

    it.each([
      ["signs out", (switchTo: (account: string | null, quiet?: boolean) => void) => switchTo(null)],
      ["is no longer the one signed in, before anyone is told", (switchTo: (account: string | null, quiet?: boolean) => void) => switchTo(null, true)],
      [
        "changes, even back to this one",
        (switchTo: (account: string | null, quiet?: boolean) => void) => {
          const account = wallet.account;
          switchTo(`0x${"b2".repeat(20)}`);
          switchTo(account, true);
        },
      ],
    ])("should send nothing more once the account %s, with the page left", async (_, leave) => {
      const { env, switchTo } = paying();
      const { result, unmount } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      await waitFor(() => expect(result.current.review).not.toBeNull());
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        leave(switchTo);
        return broadcast(raw);
      };
      act(() => {
        result.current.confirm();
        unmount();
      });
      await waitFor(() => expect(env.records.read(wallet.account)).toHaveLength(1));
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(chain.sent).toHaveLength(1);
    });

    it("should say that it waits for another purchase of the account, and review once that one ended", async () => {
      const { env } = paying();
      const hash = `0x${"02".repeat(32)}`;
      env.records.write(wallet.account, [{ purchase: `${TEST_CHAIN}:name:another`, step: "buy", attempt: "a1", hash: hash as Hex, nonce: 4, maxFee: "1", sentAt: env.now() }]);
      chain.known.add(hash);
      const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      await waitFor(() => expect(result.current.waitsForAnother).toEqual({ txUrl: `https://etherscan.io/tx/${hash}`, earlierTransfer: false }));
      expect(result.current).toMatchObject({ review: null, send: null });
      chain.receipts.set(hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      act(() => void result.current.refresh());
      await waitFor(() => expect(result.current.review).not.toBeNull());
      expect(result.current.waitsForAnother).toBeNull();
    });

    it("should offer a new try over a step the network never got", async () => {
      const { env } = paying();
      env.records.write(wallet.account, [{ purchase: `${TEST_CHAIN}:name:juanito`, step: "buy", attempt: "a1", hash: `0x${"01".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: env.now() - 16 * 60 * 1000 }]);
      const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      await waitFor(() => expect(result.current.send?.kind).toBe("unconfirmed"));
      act(() => void result.current.tryAgain!());
      await waitFor(() => expect(result.current.review).not.toBeNull());
      expect(result.current).toMatchObject({ send: null, tryAgain: null });
    });
  });

  describe("when a token's listing is gone with a step still on its way", () => {
    const NOW = 1_800_000_000_000;
    const { land } = landNetwork(TEST_CHAIN);
    const ITEM = { name: "Parcel", kind: "LAND" };
    const TOKEN = { chainId: TEST_CHAIN, contractAddress: land, tokenId: "7" };
    const ORDER_7: EthereumPurchase = { kind: "legacy", order: { contractAddress: land, tokenId: "7", price: "5", chainId: TEST_CHAIN }, item: ITEM };
    const HASH = `0x${"01".repeat(32)}` as const;
    const step = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: purchaseKey(ORDER_7, TEST_CHAIN), step: "buy", attempt: "a1", hash: HASH, nonce: 4, maxFee: "1", sentAt: NOW - 60_000, ...over });
    const trade = (over: Partial<SendRecord> = {}) => step({ purchase: `${TEST_CHAIN}:trade:0x${"0f".repeat(20)}:0x${"aa".repeat(32)}`, token: `${land.toLowerCase()}:7`, ...over });
    /** A reload: the page finds the purchase in the records, and follows it with nothing listed. */
    const reload = (record: SendRecord) => {
      const at = { ...env, records: memoryRecords(), now: () => NOW };
      at.records.write(wallet.account, [record]);
      chain.known.add(record.hash);
      capability.on = true;
      const kept = keptPurchase(wallet.account, TOKEN, ITEM, at.records)!;
      return renderHook(({ purchase }: { purchase: EthereumPurchase }) => useEthereumPurchase(purchase, at), { wrapper, initialProps: { purchase: kept } as { purchase: EthereumPurchase } }).result;
    };
    const mined = (status: 0 | 1) => chain.receipts.set(HASH, { status, gasUsed: 3n, price: 1n, block: chain.block });

    it.each([
      ["an order", step()],
      ["a trade", trade()],
    ])("should tell that %s went through, at the price its record kept", async (_name, record) => {
      mined(1);
      const result = reload({ ...record, price: "5" });
      await waitFor(() => expect(result.current.send).toEqual({ kind: "complete", item: ITEM, price: 5n, steps: [{ step: "buy", state: "confirmed", fee: 3n }] }));
      expect(result.current).toMatchObject({ review: null, tryAgain: null, busy: false, mustStayOpen: false, txUrl: expect.stringContaining(HASH) });
    });

    it("should show no price when its record has none", async () => {
      mined(1);
      const result = reload(step());
      await waitFor(() => expect(result.current.send?.kind).toBe("complete"));
      expect(result.current.send).not.toHaveProperty("price");
    });

    it.each([
      ["an order", step()],
      ["a trade", trade()],
    ])("should tell that %s was turned down, with what it cost", async (_name, record) => {
      mined(0);
      const result = reload(record);
      await waitFor(() => expect(result.current.send).toEqual({ kind: "failed", reason: "reverted", steps: [{ step: "buy", state: "failed", fee: 3n }] }));
    });

    it("should look for it again when asked, and offer no new try over one the network lost until it is listed again", async () => {
      const at = { ...env, records: memoryRecords(), now: () => NOW };
      at.records.write(wallet.account, [step({ sentAt: NOW - UNCONFIRMED_AFTER_MS })]);
      capability.on = true;
      const kept = keptPurchase(wallet.account, TOKEN, ITEM, at.records)!;
      const { result, rerender } = renderHook(({ purchase }: { purchase: EthereumPurchase }) => useEthereumPurchase(purchase, at), { wrapper, initialProps: { purchase: kept } as { purchase: EthereumPurchase } });
      await waitFor(() => expect(result.current.send?.kind).toBe("unconfirmed"));
      expect(result.current).toMatchObject({ tryAgain: null, lost: true });
      rerender({ purchase: ORDER_7 });
      expect(result.current).toMatchObject({ tryAgain: expect.any(Function), lost: true });
      rerender({ purchase: kept });
      mined(1);
      act(() => void result.current.refresh());
      await waitFor(() => expect(result.current.send?.kind).toBe("complete"));
      expect(result.current.lost).toBe(false);
    });

    it("should not call lost one the network still knows", async () => {
      const result = reload(step({ sentAt: NOW - UNCONFIRMED_AFTER_MS }));
      await waitFor(() => expect(result.current.send?.kind).toBe("unconfirmed"));
      expect(result.current).toMatchObject({ tryAgain: null, lost: false });
    });

    it("should put away one the network lost, and no other record", async () => {
      const at = { ...env, records: memoryRecords(), now: () => NOW };
      const lost = step({ sentAt: NOW - UNCONFIRMED_AFTER_MS });
      const ended = step({ hash: `0x${"03".repeat(32)}`, nonce: 2, outcome: "reverted", settledAt: NOW, block: "1", sentAt: NOW - 2 * UNCONFIRMED_AFTER_MS });
      const another = step({ hash: `0x${"04".repeat(32)}`, nonce: 5, purchase: `${TEST_CHAIN}:name:another`, sentAt: NOW - UNCONFIRMED_AFTER_MS });
      at.records.write(wallet.account, [ended, lost, another]);
      capability.on = true;
      const kept = keptPurchase(wallet.account, TOKEN, ITEM, at.records)!;
      const { result } = renderHook(() => useEthereumPurchase(kept, at), { wrapper });
      await waitFor(() => expect(result.current.dismiss).not.toBeNull());
      await act(() => result.current.dismiss!());
      expect(keptPurchase(wallet.account, TOKEN, ITEM, at.records)).toBeNull();
      expect(at.records.read(wallet.account)).toEqual([ended, { ...lost, dismissed: true }, another]);
    });

    it.each<[string, (at: { records: ReturnType<typeof memoryRecords> }) => object]>([
      ["keep it", ({ records }) => ({ records: { ...records, write: () => { throw new Error("quota"); } } })],
      ["lock its records", () => ({ lock: () => Promise.reject(new Error("no Web Locks")) })],
    ])("should say so when the browser couldn't %s", async (_name, broken) => {
      const at = { ...env, records: memoryRecords(), now: () => NOW };
      at.records.write(wallet.account, [step({ sentAt: NOW - UNCONFIRMED_AFTER_MS })]);
      capability.on = true;
      const kept = keptPurchase(wallet.account, TOKEN, ITEM, at.records)!;
      const failing = { ...at, ...broken(at) };
      const { result } = renderHook(() => useEthereumPurchase(kept, failing), { wrapper });
      await waitFor(() => expect(result.current.dismiss).not.toBeNull());
      await expect(result.current.dismiss!()).rejects.toThrow();
      expect(keptPurchase(wallet.account, TOKEN, ITEM, at.records)).toEqual(kept);
    });

    it("should not put away one the network still knows", async () => {
      const at = { ...env, records: memoryRecords(), now: () => NOW };
      const known = step({ sentAt: NOW - UNCONFIRMED_AFTER_MS });
      at.records.write(wallet.account, [known]);
      chain.known.add(known.hash);
      capability.on = true;
      const store = purchaseStore(keptPurchase(wallet.account, TOKEN, ITEM, at.records)!, wallet.account, { ...at, signedIn: () => true, provider: () => null });
      store.start();
      await waitFor(() => expect(store.snapshot().send?.kind).toBe("unconfirmed"));
      await store.dismiss();
      expect(at.records.read(wallet.account)).toEqual([known]);
      const { result } = renderHook(() => useEthereumPurchase(keptPurchase(wallet.account, TOKEN, ITEM, at.records)!, at), { wrapper });
      expect(result.current.dismiss).toBeNull();
    });

    it("should say it may still go through when its record is gone too", async () => {
      capability.on = true;
      const { result } = renderHook(() => useEthereumPurchase({ kind: "kept", key: purchaseKey(ORDER_7, TEST_CHAIN), item: ITEM }, { ...env, records: memoryRecords() }), { wrapper });
      await waitFor(() => expect(result.current.send).toEqual({ kind: "unconfirmed" }));
      expect(result.current).toMatchObject({ busy: false, tryAgain: null, review: null });
    });
  });

  describe("when there is no purchase", () => {
    it("should stay idle and read nothing", () => {
      capability.on = true;
      const { result } = renderHook(() => useEthereumPurchase(null, env), { wrapper });
      expect(result.current).toMatchObject({ funds: "checking", review: null, send: null, txUrl: null, busy: false, mustStayOpen: false });
      expect(chain.asked).toEqual([]);
    });
  });

  describe("when the page can't pay on Ethereum for the account", () => {
    it("should stay idle and read nothing, even with a purchase", () => {
      const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      result.current.confirm();
      result.current.refresh();
      expect(result.current).toMatchObject({ funds: "checking", review: null, send: null });
      expect(chain.asked).toEqual([]);
    });
  });
});

describe("persistedEthereumSend", () => {
  it("should read this purchase's records from storage alone, leaving out refused ones", () => {
    const account = `0x${"a1".repeat(20)}`;
    const records = memoryRecords();
    const base = { purchase: `${TEST_CHAIN}:name:juanito`, step: "approve" as const, attempt: "a1", nonce: 1, maxFee: "1", sentAt: 1 };
    records.write(account, [
      { ...base, hash: `0x${"01".repeat(32)}` },
      { ...base, hash: `0x${"02".repeat(32)}`, outcome: "refused" },
      { ...base, purchase: `${TEST_CHAIN}:name:other`, hash: `0x${"03".repeat(32)}` },
    ]);
    expect(persistedEthereumSend(account, NAME, TEST_CHAIN, records)?.map((r) => r.hash)).toEqual([`0x${"01".repeat(32)}`]);
    expect(persistedEthereumSend(account, { ...NAME, name: "nobody" }, TEST_CHAIN, records)).toBeNull();
  });
});

describe("keptPurchase", () => {
  const account = `0x${"a1".repeat(20)}`;
  const { land, estate } = landNetwork(TEST_CHAIN);
  const ITEM = { name: "Parcel", kind: "LAND" };
  const TOKEN = { chainId: TEST_CHAIN, contractAddress: land, tokenId: "7" };
  const order: SendRecord = { purchase: `${TEST_CHAIN}:legacy:${land.toLowerCase()}:7`, step: "buy", attempt: "a1", hash: `0x${"01".repeat(32)}`, nonce: 1, maxFee: "1", sentAt: 2 };
  const trade: SendRecord = { ...order, purchase: `${TEST_CHAIN}:trade:0x${"0f".repeat(20)}:0x${"aa".repeat(32)}`, token: `${land.toLowerCase()}:7`, hash: `0x${"02".repeat(32)}`, sentAt: 1 };
  const found = (...kept: SendRecord[]) => {
    const records = memoryRecords();
    records.write(account, kept);
    return keptPurchase(account, TOKEN, ITEM, records);
  };

  it("should find an order by its key and a trade by its token, whatever the page's spelling", () => {
    expect(found(order)).toEqual({ kind: "kept", key: order.purchase, item: ITEM });
    expect(found(trade)).toEqual({ kind: "kept", key: trade.purchase, item: ITEM });
    const records = memoryRecords();
    records.write(account, [trade]);
    expect(keptPurchase(account.toUpperCase().replace("0X", "0x"), { ...TOKEN, contractAddress: land.toUpperCase().replace("0X", "0x"), tokenId: "007" }, ITEM, records)?.key).toBe(trade.purchase);
  });

  it("should answer the last one sent", () => {
    expect(found(order, trade)?.key).toBe(order.purchase);
    expect(found({ ...order, sentAt: 0 }, trade)?.key).toBe(trade.purchase);
  });

  it.each<[string, SendRecord]>([
    ["that ended", { ...order, outcome: "reverted", settledAt: 3, block: "1" }],
    ["that was never sent", { ...order, outcome: "refused" }],
    ["of another token", { ...order, purchase: `${TEST_CHAIN}:legacy:${land.toLowerCase()}:70` }],
    ["of another contract", { ...trade, token: `${estate.toLowerCase()}:7` }],
    ["of another chain, by an order", { ...order, purchase: order.purchase.replace(`${TEST_CHAIN}:`, "11155111:") }],
    ["of another chain, by a trade", { ...trade, purchase: trade.purchase.replace(`${TEST_CHAIN}:`, "11155111:") }],
    ["of a trade with no token", { ...trade, token: undefined }],
  ])("should find no purchase %s", (_name, record) => {
    expect(found(record)).toBeNull();
  });
});
