// @vitest-environment jsdom
import "../test-setup";
import { subscribeWallet } from "@web-core/auth/wallet-events";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import type { AuthIdentity } from "@web-core/auth/identity";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { createCartStore, ShopWalletProvider, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { evmAddress } from "@shop/model/address";
import { itemAsset } from "@shop/model/asset";
import { CHAIN } from "@shop/model/chain";
import { BOOK, SIGNED_OUT } from "@shop/payment/fixtures";
import { readChainId, requestChainSwitch, requireChain, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { shopSession } from "@dcl/one-ui/apps/shop/session";

function fakeProvider(initial: { chainId: number; account: string }) {
  const handlers = new Map<string, Set<(...a: unknown[]) => void>>();
  const state = { ...initial };
  const provider: Eip1193Provider & { emit(event: string, ...args: unknown[]): void; calls: string[] } = {
    calls: [],
    async request({ method, params }) {
      provider.calls.push(method);
      if (method === "eth_chainId") return `0x${state.chainId.toString(16)}`;
      if (method === "eth_accounts") return [state.account];
      if (method === "wallet_switchEthereumChain") {
        state.chainId = Number.parseInt((params![0] as { chainId: string }).chainId, 16);
        return null;
      }
      throw Object.assign(new Error("unsupported"), { code: 4200 });
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    removeListener(event, handler) {
      handlers.get(event)?.delete(handler);
    },
    emit(event, ...args) {
      if (event === "accountsChanged") state.account = (args[0] as string[])[0] ?? "";
      if (event === "chainChanged") state.chainId = Number.parseInt(args[0] as string, 16);
      for (const h of handlers.get(event) ?? []) h(...args);
    },
  };
  return provider;
}

function identity(signer: string, ms = 60_000): AuthIdentity {
  return {
    signer,
    ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` },
    expiration: new Date(Date.now() + ms).toISOString(),
    authChain: [],
  };
}

describe("the session seam", () => {
  it("web3 only when the host says a web3 wallet signed the chain; never from an address or balance", () => {
    const a = BOOK.buyer;
    expect(shopSession({ identity: identity(a), walletKind: "web3" })).toEqual({ kind: "web3", wallet: a });
    expect(shopSession({ identity: identity(a), walletKind: "managed" })).toEqual({ kind: "web2", account: a });
    expect(shopSession({ identity: identity(a), walletKind: null })).toEqual({ kind: "web2", account: a });
    expect(shopSession({ identity: identity(a, -1), walletKind: "web3" })).toEqual(SIGNED_OUT);
    expect(shopSession({ identity: null, walletKind: "web3" })).toEqual(SIGNED_OUT);
  });
});

describe("the network, read and changed only on request", () => {
  it("a provider's disconnect reaches onDisconnect until unsubscribed, and only a subscriber that asks for it listens", () => {
    const provider = fakeProvider({ chainId: CHAIN.POLYGON, account: BOOK.buyer });
    const onDisconnect = vi.fn();
    const off = subscribeWallet(provider, { onDisconnect });
    const onAccountsChanged = vi.fn();
    const offAccounts = subscribeWallet(provider, { onAccountsChanged });
    provider.emit("disconnect", { code: 1011, message: "Disconnected" });
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenLastCalledWith(1011);
    provider.emit("disconnect");
    expect(onDisconnect).toHaveBeenLastCalledWith(null);
    expect(onDisconnect).toHaveBeenCalledTimes(2);
    off();
    provider.emit("disconnect", { code: 1011, message: "Disconnected" });
    expect(onDisconnect).toHaveBeenCalledTimes(2);
    offAccounts();
    expect(onAccountsChanged).not.toHaveBeenCalled();
  });

  describe("when an injected wallet proxy cannot expose its event methods", () => {
    let target: ReturnType<typeof fakeProvider>;
    let provider: Eip1193Provider;
    let onAccountsChanged: ReturnType<typeof vi.fn<(account: string | null) => void>>;
    let warn: MockInstance<typeof console.warn>;

    beforeEach(() => {
      target = fakeProvider({ chainId: CHAIN.POLYGON, account: BOOK.buyer });
      Object.defineProperty(target, "on", { writable: false, configurable: false });
      provider = new Proxy(target, {
        get(target, key, receiver) {
          if (key === "on") return target.on!.bind(target);
          return Reflect.get(target, key, receiver);
        },
      });
      onAccountsChanged = vi.fn<(account: string | null) => void>();
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => warn.mockRestore());

    it("should warn and skip the subscription without throwing", () => {
      expect(() => subscribeWallet(provider, { onAccountsChanged })()).not.toThrow();
      target.emit("accountsChanged", [BOOK.reseller]);
      expect(onAccountsChanged).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("[shop/wallet] provider event methods unreadable; skipping subscription");
    });
  });

  describe("when a wallet's event methods throw once called", () => {
    beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    it("follows nothing when it refuses a listener, and leaves none behind", () => {
      const provider = fakeProvider({ chainId: CHAIN.POLYGON, account: BOOK.buyer });
      const on = provider.on!.bind(provider);
      provider.on = (event, listener) => {
        if (event === "chainChanged") throw new Error("access revoked");
        on(event, listener);
      };
      const onAccountsChanged = vi.fn();
      const off = subscribeWallet(provider, { onAccountsChanged });
      provider.emit("accountsChanged", [BOOK.reseller]);
      expect(onAccountsChanged).not.toHaveBeenCalled();
      expect(off).not.toThrow();
    });

    it("unsubscribes without throwing when it refuses to remove one, and still removes the others", () => {
      const provider = fakeProvider({ chainId: CHAIN.POLYGON, account: BOOK.buyer });
      const remove = provider.removeListener!.bind(provider);
      provider.removeListener = (event, listener) => {
        if (event === "accountsChanged") throw new Error("access revoked");
        remove(event, listener);
      };
      const onChainChanged = vi.fn();
      const off = subscribeWallet(provider, { onChainChanged });
      expect(off).not.toThrow();
      provider.emit("chainChanged", "0x1");
      expect(onChainChanged).not.toHaveBeenCalled();
    });
  });

  it("reads eth_chainId, refuses the wrong chain without prompting, switches only when asked", async () => {
    const provider = fakeProvider({ chainId: CHAIN.ETHEREUM, account: BOOK.buyer });
    expect(await readChainId(provider)).toBe(1);
    await expect(requireChain(provider, CHAIN.POLYGON)).rejects.toBeInstanceOf(WrongNetworkError);
    expect(provider.calls).not.toContain("wallet_switchEthereumChain");
    await requestChainSwitch(provider, CHAIN.POLYGON);
    expect(await readChainId(provider)).toBe(137);
  });

  it("an account switch rescopes the cart; a wallet on another account is an explicit mismatch", async () => {
    const provider = fakeProvider({ chainId: CHAIN.POLYGON, account: BOOK.buyer });
    const cart = createCartStore({ storage: () => null });
    cart.add({ asset: itemAsset(CHAIN.POLYGON, evmAddress(BOOK.collection), 7n), display: { name: "Hat" } });
    let host = { identity: identity(BOOK.buyer), walletKind: "web3" as const, provider: () => provider };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ShopWalletProvider host={host} cart={cart}>
        {children}
      </ShopWalletProvider>
    );
    const { result, rerender } = renderHook(() => useShopWallet(), { wrapper });
    await waitFor(() => expect(result.current.chainId).toBe(137));
    expect(cart.getSnapshot().account).toBe(BOOK.buyer);
    expect(cart.getSnapshot().lines).toHaveLength(1);
    await waitFor(() => expect(result.current.walletAccount).toBe(BOOK.buyer));
    const before = result.current.revision;

    act(() => provider.emit("accountsChanged", [BOOK.reseller]));
    await waitFor(() => expect(result.current.accountMismatch).toBe(true));
    expect(cart.getSnapshot().account, "the signed session still decides the cart").toBe(BOOK.buyer);
    expect(result.current.revision).not.toBe(before);

    host = { ...host, identity: identity(BOOK.reseller) };
    rerender();
    await waitFor(() => expect(cart.getSnapshot().account).toBe(BOOK.reseller));
    expect(cart.getSnapshot().lines).toEqual([]);
    expect(result.current.accountMismatch).toBe(false);

    act(() => provider.emit("chainChanged", "0x1"));
    await waitFor(() => expect(result.current.chainId).toBe(1));
  });
});
