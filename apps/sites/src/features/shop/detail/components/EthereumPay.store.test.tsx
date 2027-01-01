// @vitest-environment jsdom
// What a token's page shows of an email account's purchase, with the real purchase store, its records and the chain: bought
// just now, found again after a reload or a sleep, failed, or left behind by another account.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { parseAbi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCartStore } from "@shop/cart/store";
import { landNetwork } from "@shop/land/contracts";
import { LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import type { ManaWei } from "@shop/model/money";
import { ShopServicesProvider } from "../../checkout/services";
import type { SendRecord } from "../../market/ethereum/records";
import { createEthereumSender } from "../../market/ethereum/sender";
import { ERC20_READS, fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, scriptSeller, testSigner, TEST_CHAIN, type FakeChain } from "../../market/ethereum/testing";
import { resetEthereumPurchasesForTests } from "../../market/ethereum/useEthereumPurchase";
import { purchaseKey } from "../../market/ethereum/venue";
import { useArrivals } from "../../market/lib/arrivals";
import { boughtHere, purchasesChangeHands, resetConfirmedForTests, usePurchases } from "../../market/lib/confirmed-sales";

const signer = testSigner();
const ACCOUNT = signer.address.toLowerCase();
const SELLER = `0x${"b2".repeat(20)}`;
const NEXT = `0x${"c3".repeat(20)}`;
const HASH = `0x${"0b".repeat(32)}` as const;
const ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
const net = landNetwork(TEST_CHAIN);

const shop = vi.hoisted(() => ({ provider: { request: async () => Promise.reject(new Error("plain request")) }, account: "", served: [] as object[] }));
const host = vi.hoisted(() => ({ provider: () => shop.provider }));
vi.mock("../../market/ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => true, ethereumWalletNow: () => null, holdWallet: () => {} }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: shop.account, session: { kind: "web2", account: shop.account }, host }) }));
vi.mock("@/data/lib/auth/shop-client", async (original) => ({ ...(await original<object>()), sitesShopClient: () => ({ market: { nfts: async () => ({ data: shop.served, total: shop.served.length }) } }) }));
vi.mock("../lib/useNameRecord", () => ({ useNameRecord: () => ({ record: "taken", checking: false, check: () => {}, took: () => {} }) }));
const { default: EthereumPay } = await import("./EthereumPay");

describe.each([
  { what: "LAND", contractAddress: net.land, yours: /It shows in My Items/ },
  { what: "NAME", contractAddress: net.nameRegistrar, yours: /is yours/ },
])("an email account's purchase of a $what, on its page", ({ what, contractAddress, yours }) => {
  const token = { chainId: TEST_CHAIN, contractAddress, tokenId: "42" };
  const item = { name: "The one", kind: what };
  const order = { contractAddress, tokenId: "42", price: 5n as ManaWei, chainId: TEST_CHAIN, marketplaceAddress: LEGACY_MARKETPLACE[TEST_CHAIN]!.address };
  const listing = { ...order, tradeId: null, quoted: order.price, orderId: "order-b" };
  const key = purchaseKey({ kind: "legacy", order, item } as never, TEST_CHAIN);
  let chain: FakeChain;
  let restore: () => void;
  let env: NonNullable<Parameters<typeof EthereumPay>[0]["env"]>;
  /** Every time the page showed it as bought. */
  let shown: number;

  const after = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const ownedBy = (owner: string) => scriptCall(chain, contractAddress, parseAbi(["function ownerOf(uint256) view returns (address)"]), "ownerOf", owner);
  const mined = (hash: string, status: 0 | 1 = 1) => {
    chain.receipts.set(hash, { status, gasUsed: 1n, price: 1n, block: chain.block });
    chain.minedNonce += 1n;
  };
  const sent = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: key, step: "buy", attempt: "a", hash: HASH, nonce: Number(chain.minedNonce), maxFee: "1", sentAt: Date.now(), ...over });

  function Page({ open, kept }: { open: boolean; kept: boolean }) {
    useArrivals(shop.account, token, async () => true);
    const bought = !!boughtHere(usePurchases(), token, shop.account);
    if (bought) shown += 1;
    return (
      <>
        {bought ? <p>You bought this</p> : null}
        <EthereumPay open={open} subject={`This ${what}`} item={item} token={token} listing={kept ? null : listing} kept={kept ? { kind: "kept", key, item } : null} onClose={() => {}} onBought={() => {}} onMyItems={() => {}} env={env} />
      </>
    );
  }
  const visit = async ({ open = true, kept = false } = {}) => {
    const client = new QueryClient();
    const cart = createCartStore({ storage: () => null });
    render(
      <QueryClientProvider client={client}>
        <ShopServicesProvider value={{ cart }}>
          <Page open={open} kept={kept} />
        </ShopServicesProvider>
      </QueryClientProvider>,
    );
    await after(2_000);
  };
  const state = () => screen.queryByTestId("ethereum-send")?.getAttribute("data-state");
  /** Buys it from the dialog. `hash()`: the purchase's transaction, which the network hasn't mined. */
  const press = async () => {
    let last = "";
    const broadcast = chain.broadcast;
    chain.broadcast = (raw) => {
      last = broadcast(raw);
      chain.pendingNonce += 1;
      if (chain.sent.length === 1) mined(last);
      return last as `0x${string}`;
    };
    await visit();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    await after(8_000);
    expect(chain.sent).toHaveLength(2);
    expect(state()).toBe("sending");
    return last;
  };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sessionStorage.clear();
    shop.account = ACCOUNT;
    shop.served = [];
    shown = 0;
    chain = fakeChain();
    chain.time = BigInt(Math.floor(Date.now() / 1000));
    restore = installChain(chain);
    scriptCall(chain, order.marketplaceAddress, ORDER, "orderByAssetId", [`0x${"01".repeat(32)}`, SELLER, contractAddress, 5n, chain.time + 86_400n]);
    scriptSeller(chain, contractAddress, SELLER);
    scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "balanceOf", 10n ** 21n);
    scriptCall(chain, manaToken(TEST_CHAIN).address, ERC20_READS, "allowance", 0n);
    env = { chainId: TEST_CHAIN, signedInAs: () => shop.account, records: memoryRecords(), lock: queueLock(), turn: pageTurn(), now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
    const { records, lock, now, sleep } = env;
    shop.provider = { request: async () => Promise.reject(new Error("plain request")) };
    const send = createEthereumSender({ now, sleep, buildChainId: () => TEST_CHAIN, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(shop.provider, (tx, intent, step, live) => send(ACCOUNT, tx, intent, step, live), () => TEST_CHAIN);
  });
  afterEach(() => {
    cleanup();
    restore();
    resetEthereumPurchasesForTests();
    resetConfirmedForTests();
    vi.useRealTimers();
  });

  it("should show it bought as soon as it goes through, and only then", async () => {
    const hash = await press();
    await after(60_000);
    expect(shown).toBe(0);
    mined(hash);
    ownedBy(ACCOUNT);
    await after(5_000);
    expect(state()).toBe("complete");
    expect(screen.getByText("You bought this")).toBeInTheDocument();
    expect(screen.getByText(yours)).toBeInTheDocument();
  });

  it("should wait for a node that still names the seller, and then show it", async () => {
    mined(await press());
    await after(5_000);
    expect(state()).toBe("complete");
    expect(shown).toBe(0);
    ownedBy(ACCOUNT);
    await after(7_000);
    expect(screen.getByText("You bought this")).toBeInTheDocument();
  });

  it("should show one that was confirming before a reload only once the token is the account's", async () => {
    chain.known.add(HASH);
    env.records.write(ACCOUNT, [sent()]);
    await visit({ open: false, kept: true });
    await after(30_000);
    expect(shown).toBe(0);
    mined(HASH);
    ownedBy(ACCOUNT);
    await after(5_000);
    expect(screen.getByText("You bought this")).toBeInTheDocument();
  });

  it("should never show one another tab saw go through, whose token moved on before this page looked", async () => {
    chain.known.add(HASH);
    env.records.write(ACCOUNT, [sent()]);
    await visit({ kept: true });
    expect(state()).toBe("sending");
    vi.setSystemTime(Date.now() + 120_000);
    mined(HASH);
    ownedBy(NEXT);
    env.records.write(ACCOUNT, [{ ...env.records.read(ACCOUNT)[0]!, outcome: "success", block: "100", settledAt: Date.now() - 110_000 }]);
    await after(180_000);
    expect(state()).toBe("complete");
    expect(shown).toBe(0);
    expect(screen.queryByText(/My Items/)).toBeNull();
  });

  it("should never show one pressed here whose first receipt came after a long sleep, with the token moved on", async () => {
    const hash = await press();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    mined(hash);
    ownedBy(NEXT);
    await after(180_000);
    expect(state()).toBe("complete");
    expect(shown).toBe(0);
    expect(screen.queryByText(/My Items/)).toBeNull();
  });

  it("should keep nothing of one that failed", async () => {
    mined(await press(), 0);
    await after(5_000);
    expect(state()).toBe("failed");
    // Somebody else's sale to this account later isn't this purchase.
    ownedBy(ACCOUNT);
    await after(60_000);
    expect(shown).toBe(0);
  });

  it("should keep nothing of one the network dropped for another transaction", async () => {
    await press();
    env.records.write(ACCOUNT, env.records.read(ACCOUNT).map((r) => (r.step === "buy" ? { ...r, outcome: "dropped" as const, settledAt: Date.now() } : r)));
    await after(5_000);
    expect(state()).toBe("failed");
    ownedBy(ACCOUNT);
    await after(60_000);
    expect(shown).toBe(0);
  });

  it("should keep nothing once another account signs in, nor when it goes through after", async () => {
    const hash = await press();
    act(() => purchasesChangeHands(NEXT, ACCOUNT));
    mined(hash);
    ownedBy(ACCOUNT);
    await after(60_000);
    expect(shown).toBe(0);
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("should stop saying it is the account's once the chain names another owner", async () => {
    const hash = await press();
    mined(hash);
    ownedBy(ACCOUNT);
    await after(5_000);
    expect(screen.getByText(yours)).toBeInTheDocument();
    ownedBy(NEXT);
    await after(180_000);
    expect(screen.queryByText("You bought this")).toBeNull();
    expect(screen.queryByText(yours)).toBeNull();
    expect(screen.queryByRole("button", { name: "My items" })).toBeNull();
    expect(screen.getByText("Your purchase was successful!")).toBeInTheDocument();
  });

  it("should not start over when the server has it before the dialog sees it go through", async () => {
    const hash = await press();
    ownedBy(ACCOUNT);
    shop.served = [{ nft: { ...token, owner: ACCOUNT, name: "The one", category: what === "LAND" ? "parcel" : "ens" }, order: null, rental: null }];
    await after(40_000);
    const before = shown;
    expect(before).toBeGreaterThan(0);
    expect(screen.queryByText("You bought this")).toBeNull();
    mined(hash);
    await after(4_000);
    expect(state()).toBe("complete");
    expect(screen.getByText(yours)).toBeInTheDocument();
    expect(shown).toBe(before);
  });

  it("should go on saying so once the server has it", async () => {
    const hash = await press();
    mined(hash);
    ownedBy(ACCOUNT);
    await after(5_000);
    shop.served = [{ nft: { ...token, owner: ACCOUNT, name: "The one", category: what === "LAND" ? "parcel" : "ens" }, order: null, rental: null }];
    await after(60_000);
    expect(screen.queryByText("You bought this")).toBeNull();
    expect(screen.getByText(yours)).toBeInTheDocument();
  });
});
