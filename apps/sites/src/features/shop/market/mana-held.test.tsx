// @vitest-environment jsdom
import "../test-setup";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { settlementChainId } from "@dcl/one-ui/apps/shop/checkout/chain/config";
import { manaBalanceKey } from "@shop/credits/mana-balance-query";
import { ShopServicesProvider } from "../checkout/services";
import { fixtureHost, type SessionKind } from "../discovery/fixtures";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useWeb2ManaHeld } from "./mana-held";

const capability = vi.hoisted(() => ({ on: false }));
vi.mock("./ethereum/capability", () => ({ useEthereumByEmail: () => capability.on }));

function held(session: SessionKind, balance: bigint | undefined, gasless = true): boolean | null {
  const host = fixtureHost(session);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, enabled: false } } });
  const account = host.identity?.signer ?? null;
  if (balance !== undefined) client.setQueryData(manaBalanceKey(account, settlementChainId()), balance);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ShopWalletProvider host={host}>
        <ShopServicesProvider value={{ gasless }}>{children}</ShopServicesProvider>
      </ShopWalletProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current;
}

describe("whether a web2 account holds MANA it can spend (the Marketplace's `mana` audience)", () => {
  it("is true with Polygon MANA above 0 and the relay on, false with none", () => {
    expect(held("web2", 10n ** 18n)).toBe(true);
    expect(held("web2", 0n)).toBe(false);
  });

  it("is unknown (null) while the balance is unread, so the account is not let in on a guess", () => {
    expect(held("web2", undefined)).toBeNull();
  });

  it("is false once the balance read failed, so a gate waiting on it ends instead of holding the page", async () => {
    const host = fixtureHost("web2");
    // The read already failed (its own retries spent): mounting does not try it again here.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
    const key = manaBalanceKey(host.identity?.signer ?? null, settlementChainId());
    await client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error("rpc down")) }).catch(() => undefined);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShopWalletProvider host={host}>
          <ShopServicesProvider value={{ gasless: true }}>{children}</ShopServicesProvider>
        </ShopWalletProvider>
      </QueryClientProvider>
    );
    expect(renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current).toBe(false);
  });

  it("is false with the relay off: a web2 account holds no gas, so it is shown no MANA to spend", () => {
    expect(held("web2", 10n ** 18n, false)).toBe(false);
  });

  it("is read for a web3 kind the host only guessed, which the Marketplace counts as web2, so its gates never wait for good", () => {
    const host = { ...fixtureHost("web3"), web3Usable: false };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, enabled: false } } });
    client.setQueryData(manaBalanceKey(host.identity?.signer ?? null, settlementChainId()), 0n);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShopWalletProvider host={host}>
          <ShopServicesProvider value={{ gasless: true }}>{children}</ShopServicesProvider>
        </ShopWalletProvider>
      </QueryClientProvider>
    );
    expect(renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current).toBe(false);
  });

  it("keeps the balance it read when a later re-read fails, rather than sending a holder away mid-flow", async () => {
    const host = fixtureHost("web2");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
    const key = manaBalanceKey(host.identity?.signer ?? null, settlementChainId());
    client.setQueryData(key, 10n ** 18n);
    await client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error("rpc down")), staleTime: 0 }).catch(() => undefined);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShopWalletProvider host={host}>
          <ShopServicesProvider value={{ gasless: true }}>{children}</ShopServicesProvider>
        </ShopWalletProvider>
      </QueryClientProvider>
    );
    expect(renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current).toBe(true);
  });

  describe("where the account can pay on Ethereum from its own address", () => {
    const ethereum = (mana: { polygon?: bigint; ethereum?: bigint; failed?: boolean }, on = true) => {
      capability.on = on;
      onTestFinished(() => void (capability.on = false));
      const host = fixtureHost("web2");
      const account = host.identity?.signer ?? null;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, enabled: false } } });
      if (mana.polygon !== undefined) client.setQueryData(manaBalanceKey(account, settlementChainId()), mana.polygon);
      if (mana.ethereum !== undefined) client.setQueryData(manaBalanceKey(account, landChainId()), mana.ethereum);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <ShopWalletProvider host={host}>
            <ShopServicesProvider value={{ gasless: true }}>{children}</ShopServicesProvider>
          </ShopWalletProvider>
        </QueryClientProvider>
      );
      const held = renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current;
      return { held, asked: client.getQueryCache().find({ queryKey: manaBalanceKey(account, landChainId()) }) !== undefined };
    };

    it("counts its MANA on Ethereum when it has none on Polygon", () => {
      expect(ethereum({ polygon: 0n, ethereum: 1n }).held).toBe(true);
      expect(ethereum({ polygon: 0n, ethereum: 0n }).held).toBe(false);
    });

    it("is unknown while that MANA is unread", () => {
      expect(ethereum({ polygon: 0n }).held).toBeNull();
    });

    it("doesn't read it for an account that already holds MANA on Polygon, nor for one that can't spend it", () => {
      expect(ethereum({ polygon: 1n })).toEqual({ held: true, asked: false });
      expect(ethereum({ polygon: 0n, ethereum: 1n }, false).held).toBe(false);
    });

    it("is false once both reads failed, so a gate waiting on it ends", async () => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      const host = fixtureHost("web2");
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
      const down = () => Promise.reject(new Error("rpc down"));
      for (const chain of [settlementChainId(), landChainId()]) await client.fetchQuery({ queryKey: manaBalanceKey(host.identity?.signer ?? null, chain), queryFn: down }).catch(() => undefined);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <ShopWalletProvider host={host}>
            <ShopServicesProvider value={{ gasless: true }}>{children}</ShopServicesProvider>
          </ShopWalletProvider>
        </QueryClientProvider>
      );
      expect(renderHook(() => useWeb2ManaHeld(), { wrapper }).result.current).toBe(false);
    });
  });

  it("is not asked of a web3 session or a signed-out visitor", () => {
    expect(held("web3", 10n ** 18n)).toBeNull();
    expect(held("signedOut", 10n ** 18n)).toBeNull();
  });
});
