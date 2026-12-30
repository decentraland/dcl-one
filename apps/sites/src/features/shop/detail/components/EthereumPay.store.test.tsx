// @vitest-environment jsdom
// A purchase the account made before, found again with the real purchase store: by its records after a reload, or by the
// store this page still holds. The token may have left the account since.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import type { ManaWei } from "@shop/model/money";
import { resetEthereumPurchasesForTests } from "../../market/ethereum/useEthereumPurchase";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptSeller, TEST_CHAIN, type FakeChain } from "../../market/ethereum/testing";
import { purchaseKey } from "../../market/ethereum/venue";
import { useArrivals } from "../../market/lib/arrivals";
import { boughtHere, usePurchases } from "../../market/lib/confirmed-sales";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const SELLER = `0x${"b2".repeat(20)}`;
const HASH = `0x${"0b".repeat(32)}` as const;
const HALF_HOUR = 30 * 60_000;
const token = { chainId: TEST_CHAIN, contractAddress: landNetwork(TEST_CHAIN).land, tokenId: "42" };
const item = { name: "Parcel 1,2", kind: "LAND" };
const order = { contractAddress: token.contractAddress, tokenId: token.tokenId, price: 5n as ManaWei, chainId: TEST_CHAIN, marketplaceAddress: LEGACY_MARKETPLACE[TEST_CHAIN]!.address };
const listing = { ...order, tradeId: null, quoted: order.price, orderId: "order-b" };

vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => true, ethereumWalletNow: () => null, holdWallet: () => {} }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({
  ...(await original<object>()),
  useShopWallet: () => ({ account: ACCOUNT, session: { kind: "web2", account: ACCOUNT }, host: { provider: () => null } }),
}));
vi.mock("@/data/lib/auth/shop-client", async (original) => ({ ...(await original<object>()), sitesShopClient: () => ({ market: { nfts: async () => ({ data: [], total: 0 }) } }) }));

const { default: EthereumPay } = await import("./EthereumPay");

describe("when a new listing is opened of a token the account bought before", () => {
  let chain: FakeChain;
  let restore: () => void;
  let env: Parameters<typeof EthereumPay>[0]["env"];
  let settledAt: number;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const open = async (state = "complete") => {
    render(<EthereumPay open subject="This LAND" item={item} token={token} listing={listing} onClose={() => {}} onBought={() => {}} onMyItems={() => {}} env={env} />, { wrapper });
    await after(1_000);
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", state);
  };
  /** What the account's records say of it, as this tab or another one leaves them. */
  const record = (over: object) =>
    env!.records.write(ACCOUNT, [{ purchase: purchaseKey({ kind: "legacy", order, item } as never, TEST_CHAIN), step: "buy", attempt: "a", hash: HASH, nonce: 3, maxFee: "1", sentAt: settledAt - 1, ...over } as never]);
  /** The network knows it, and hasn't mined it. */
  const onItsWay = () => {
    chain.receipts.clear();
    chain.known.add(HASH);
    chain.minedNonce = 3n;
  };
  const said = () => screen.queryAllByText(/You can find it in My Items/).length;
  /** What a page that shows the token keeps asking, and what it holds of the purchase. */
  const page = () => renderHook(() => (useArrivals(ACCOUNT, token, async () => false), usePurchases()), { wrapper });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    settledAt = Date.now() - HALF_HOUR;
    chain = fakeChain();
    restore = installChain(chain);
    chain.receipts.set(HASH, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
    const records = memoryRecords({ [ACCOUNT]: [{ purchase: purchaseKey({ kind: "legacy", order, item } as never, TEST_CHAIN), step: "buy", attempt: "a", hash: HASH, nonce: 3, maxFee: "1", sentAt: settledAt - 1, outcome: "success", block: "1", settledAt }] });
    env = { chainId: TEST_CHAIN, signedInAs: () => ACCOUNT, records, lock: queueLock(), turn: pageTurn(), now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
  });
  afterEach(() => {
    cleanup();
    restore();
    resetEthereumPurchasesForTests();
    vi.useRealTimers();
  });

  it("should show nothing of the one its records tell of, before or after the chain names somebody else", async () => {
    await open();
    const { result } = page();
    // Not read yet: whose it is isn't known.
    expect(result.current).toEqual([expect.objectContaining({ hash: HASH, at: settledAt, standing: "unchecked" })]);
    expect(boughtHere(result.current, token, ACCOUNT)).toBeUndefined();
    await after(3_100);
    expect(boughtHere(result.current, token, ACCOUNT)).toBeUndefined();
    scriptSeller(chain, token.contractAddress, SELLER);
    await after(60_000);
    expect(result.current).toEqual([]);
  });

  it("should not bring it back from the store the page still holds", async () => {
    await open();
    scriptSeller(chain, token.contractAddress, SELLER);
    const { result } = page();
    await after(3_100);
    expect(result.current).toEqual([]);
    cleanup();
    await open();
    expect(renderHook(() => usePurchases()).result.current).toEqual([]);
  });

  it("should wait for the chain when another tab learned how it ended, while this one didn't know", async () => {
    onItsWay();
    record({});
    await open("unconfirmed");
    cleanup();
    record({ outcome: "success", block: "1", settledAt });
    await open();
    expect(said()).toBe(0);
    const { result } = page();
    expect(result.current).toEqual([expect.objectContaining({ hash: HASH, at: settledAt, standing: "unchecked" })]);
    await after(3_100);
    expect(boughtHere(result.current, token, ACCOUNT)).toBeUndefined();
    scriptSeller(chain, token.contractAddress, SELLER);
    await after(60_000);
    expect(result.current).toEqual([]);
    expect(said()).toBe(0);
  });

  it("should show at once one that goes through while the dialog follows it", async () => {
    onItsWay();
    record({ sentAt: Date.now() });
    await open("sending");
    expect(said()).toBe(0);
    chain.receipts.set(HASH, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
    chain.minedNonce = 4n;
    await after(20_000);
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "complete");
    expect(boughtHere(page().result.current, token, ACCOUNT)).toMatchObject({ hash: HASH });
    expect(said()).toBe(1);
  });

  it("should show it once the chain says it is still the account's", async () => {
    await open();
    scriptSeller(chain, token.contractAddress, ACCOUNT);
    const { result } = page();
    await after(3_100);
    expect(boughtHere(result.current, token, ACCOUNT)).toMatchObject({ hash: HASH, at: settledAt });
  });
});
