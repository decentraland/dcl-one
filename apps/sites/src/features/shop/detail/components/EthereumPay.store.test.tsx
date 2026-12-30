// @vitest-environment jsdom
// A purchase the account made before, found again with the real purchase store: by its records after a reload, or by the
// store this page still holds. The token may have left the account since.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { parseAbi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import type { ManaWei } from "@shop/model/money";
import { resetEthereumPurchasesForTests } from "../../market/ethereum/useEthereumPurchase";
import { createEthereumSender } from "../../market/ethereum/sender";
import { ERC20_READS, fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, scriptSeller, testSigner, TEST_CHAIN, type FakeChain } from "../../market/ethereum/testing";
import { purchaseKey } from "../../market/ethereum/venue";
import { useArrivals } from "../../market/lib/arrivals";
import { boughtHere, resetConfirmedForTests, usePurchases } from "../../market/lib/confirmed-sales";

const signer = testSigner();
const ACCOUNT = signer.address.toLowerCase();
const ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
const shop = vi.hoisted(() => ({ provider: { request: async () => Promise.reject(new Error("plain request")) }, account: "" }));
shop.account = ACCOUNT;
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
  useShopWallet: () => shopWallet(),
}));
vi.mock("@/data/lib/auth/shop-client", async (original) => ({ ...(await original<object>()), sitesShopClient: () => ({ market: { nfts: async () => ({ data: [], total: 0 }) } }) }));

const host = { provider: () => shop.provider };
function shopWallet() {
  return { account: ACCOUNT, session: { kind: "web2", account: ACCOUNT }, host };
}
const { default: EthereumPay } = await import("./EthereumPay");

describe("when a new listing is opened of a token the account bought before", () => {
  let chain: FakeChain;
  let restore: () => void;
  let env: Parameters<typeof EthereumPay>[0]["env"];
  let settledAt: number;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const dialog = () => <EthereumPay open subject="This LAND" item={item} token={token} listing={listing} onClose={() => {}} onBought={() => {}} onMyItems={() => {}} env={env} />;
  const open = async (state = "complete") => {
    render(dialog(), { wrapper });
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
    resetConfirmedForTests();
    vi.useRealTimers();
  });

  const nothingKept = () => {
    expect(page().result.current).toEqual([]);
    expect(said()).toBe(0);
  };

  it("should take nothing for new when its records tell of it, nor from the store this page still holds", async () => {
    await open();
    nothingKept();
    cleanup();
    await open();
    nothingKept();
  });

  it("should take nothing for new when another tab learned how it ended, while this one didn't know", async () => {
    onItsWay();
    record({});
    await open("unconfirmed");
    cleanup();
    record({ outcome: "success", block: "1", settledAt });
    await open();
    nothingKept();
  });

  it("should take nothing for new when it was sent before a reload and goes through now", async () => {
    onItsWay();
    record({ sentAt: Date.now() });
    await open("sending");
    chain.receipts.set(HASH, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
    chain.minedNonce = 4n;
    await after(20_000);
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "complete");
    nothingKept();
  });

  it("should show at once one bought in it", async () => {
    // Nothing was sent before; the listing is on sale, and the account can pay for it.
    env!.records.write(ACCOUNT, []);
    chain.time = BigInt(Math.floor(Date.now() / 1000));
    scriptCall(chain, order.marketplaceAddress, ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, token.contractAddress, 5n, chain.time + 86_400n]);
    scriptSeller(chain, token.contractAddress, SELLER);
    scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "balanceOf", 10n ** 21n);
    scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "allowance", 0n);
    const { records, lock, now, sleep } = env!;
    const send = createEthereumSender({ now, sleep, buildChainId: () => TEST_CHAIN, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(shop.provider, (tx, intent, step, live) => send(ACCOUNT, tx, intent, step, live), () => TEST_CHAIN);
    const broadcast = chain.broadcast;
    chain.broadcast = (raw) => {
      const hash = broadcast(raw) as `0x${string}`;
      chain.receipts.set(hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce += 1n;
      chain.pendingNonce += 1;
      return hash;
    };
    render(dialog(), { wrapper });
    await after(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    await after(20_000);
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "complete");
    expect(boughtHere(page().result.current, token, ACCOUNT)).toMatchObject({ hash: records.read(ACCOUNT).at(-1)!.hash });
    expect(said()).toBe(1);
  });
});
