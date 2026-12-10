// @vitest-environment jsdom
import "../test-setup";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { settlementChainId } from "@dcl/one-ui/apps/shop/checkout/chain/config";
import { manaBalanceKey } from "@shop/credits/mana-balance-query";
import { ShopServicesProvider } from "../checkout/services";
import { fixtureHost, type SessionKind } from "../discovery/fixtures";
import { useWeb2ManaHeld } from "./mana-held";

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

  it("is false with the relay off: a web2 account holds no gas, so it is shown no MANA to spend", () => {
    expect(held("web2", 10n ** 18n, false)).toBe(false);
  });

  it("is not asked of a web3 session or a signed-out visitor", () => {
    expect(held("web3", 10n ** 18n)).toBeNull();
    expect(held("signedOut", 10n ** 18n)).toBeNull();
  });
});
