// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { parseAbi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC721_ABI, LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { NAME_PRICE_WEI, registrarAbi } from "@shop/names/name";
import { clearIdentity } from "@/data/lib/auth/session";
import { createEthereumSender } from "./sender";
import { ERC20_READS, fakeChain, installChain, memoryRecords, queueLock, scriptCall, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { persistedEthereumSend } from "./persisted";
import type { EthereumPurchase } from "./venue";

const capability = vi.hoisted(() => ({ on: false }));
vi.mock("./capability", () => ({ useEthereumByEmail: () => capability.on, ethereumByEmailNow: () => capability.on }));
const forgetWalletsExcept = vi.hoisted(() => vi.fn());
vi.mock("./thirdweb", async (original) => ({ ...(await original<typeof import("./thirdweb")>()), forgetWalletsExcept }));
const wallet = vi.hoisted(() => ({ account: `0x${"a1".repeat(20)}`, host: { provider: () => null as object | null } }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", () => ({
  useShopWallet: () => ({ session: { kind: "web2", account: wallet.account }, host: wallet.host }),
}));

const { resetEthereumPurchasesForTests, useEthereumPurchase } = await import("./useEthereumPurchase");

const ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
const NAME: EthereumPurchase = { kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } };

describe("useEthereumPurchase", () => {
  let chain: FakeChain;
  let restore: () => void;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  const env = { chainId: TEST_CHAIN, signedInAs: () => wallet.account, records: memoryRecords(), lock: queueLock(), now: () => 0, sleep: async () => {} };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => {
    restore();
    resetEthereumPurchasesForTests();
    forgetWalletsExcept.mockClear();
    capability.on = false;
    wallet.account = `0x${"a1".repeat(20)}`;
    wallet.host = { provider: () => null };
  });

  describe("when there is a purchase and the page can pay for it", () => {
    /** A chain that mines what it gets, an account that can pay, and the in-app wallet bound to it. */
    function paying() {
      const signer = testSigner();
      const records = memoryRecords();
      const lock = queueLock();
      let signedInAs: string | null = signer.address;
      const clock = { now: () => 1_800_000_000_000, sleep: async () => {} };
      const provider = { request: async () => Promise.reject(new Error("plain request")) };
      const send = createEthereumSender({ ...clock, buildChainId: () => TEST_CHAIN, lock, records, signer: async () => signer, capable: () => true });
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
        env: { ...clock, chainId: TEST_CHAIN, signedInAs: () => signedInAs, records, lock },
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
      act(() => result.current.confirm());
      await waitFor(() => expect(result.current.send?.kind).toBe("complete"));
      expect(chain.sent).toHaveLength(2);
      expect(result.current).toMatchObject({ busy: false, mustStayOpen: false });
      expect(result.current.txUrl).toContain(env.records.read(wallet.account).at(-1)!.hash);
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

    it("should make its next review from the listing as the page holds it now", async () => {
      const { env } = paying();
      const parcel = (price: string): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: landNetwork(TEST_CHAIN).land, tokenId: "7", price, chainId: TEST_CHAIN }, item: { name: "Parcel", kind: "LAND" } });
      const listedAt = (price: bigint) => {
        const book = LEGACY_MARKETPLACE[TEST_CHAIN]!.address;
        const seller = `0x${"5e".repeat(20)}` as const;
        scriptCall(chain, book, ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, seller, landNetwork(TEST_CHAIN).land, price, 4_000_000_000n]);
        scriptCall(chain, landNetwork(TEST_CHAIN).land, ERC721_ABI, "ownerOf", seller);
      };
      listedAt(5n);
      const { result, rerender } = renderHook(({ purchase }) => useEthereumPurchase(purchase, env), { wrapper, initialProps: { purchase: parcel("5") } });
      await waitFor(() => expect(result.current.review?.price).toBe(5n));
      listedAt(9n);
      rerender({ purchase: parcel("9") });
      // The one on screen is what it was made from, until the page asks again.
      expect(result.current.review?.price).toBe(5n);
      act(() => result.current.refresh());
      await waitFor(() => expect(result.current.review?.price).toBe(9n));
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

    it("should offer a new try over a step the network never got", async () => {
      const { env } = paying();
      env.records.write(wallet.account, [{ purchase: `${TEST_CHAIN}:name:juanito`, step: "buy", attempt: "a1", hash: `0x${"01".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: env.now() - 16 * 60 * 1000 }]);
      const { result } = renderHook(() => useEthereumPurchase(NAME, env), { wrapper });
      await waitFor(() => expect(result.current.send?.kind).toBe("unconfirmed"));
      act(() => result.current.tryAgain!());
      await waitFor(() => expect(result.current.review).not.toBeNull());
      expect(result.current).toMatchObject({ send: null, tryAgain: null });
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
