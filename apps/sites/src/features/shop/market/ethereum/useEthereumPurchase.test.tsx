// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeChain, installChain, memoryRecords, queueLock, TEST_CHAIN, type FakeChain } from "./testing";
import type { EthereumPurchase } from "./venue";

const capability = vi.hoisted(() => ({ on: false }));
vi.mock("./capability", () => ({ useEthereumByEmail: () => capability.on, ethereumByEmailNow: () => capability.on }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", () => ({
  useShopWallet: () => ({ session: { kind: "web2", account: `0x${"a1".repeat(20)}` }, host: { provider: () => null } }),
}));

const { persistedEthereumSend, resetEthereumPurchasesForTests, useEthereumPurchase } = await import("./useEthereumPurchase");

const NAME: EthereumPurchase = { kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } };

describe("useEthereumPurchase", () => {
  let chain: FakeChain;
  let restore: () => void;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  const env = { chainId: TEST_CHAIN, records: memoryRecords(), lock: queueLock(), now: () => 0, sleep: async () => {} };

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
  });

  afterEach(() => {
    restore();
    resetEthereumPurchasesForTests();
    capability.on = false;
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
    const base = { purchase: `${TEST_CHAIN}:name:juanito`, step: "approve" as const, nonce: 1, maxFee: "1", sentAt: 1 };
    records.write(account, [
      { ...base, hash: `0x${"01".repeat(32)}` },
      { ...base, hash: `0x${"02".repeat(32)}`, outcome: "refused" },
      { ...base, purchase: `${TEST_CHAIN}:name:other`, hash: `0x${"03".repeat(32)}` },
    ]);
    expect(persistedEthereumSend(account, NAME, TEST_CHAIN, records)?.map((r) => r.hash)).toEqual([`0x${"01".repeat(32)}`]);
    expect(persistedEthereumSend(account, { ...NAME, name: "nobody" }, TEST_CHAIN, records)).toBeNull();
  });
});
