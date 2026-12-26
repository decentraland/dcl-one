// @vitest-environment jsdom
// The transfer dialog's purchase on the real Ethereum store, over a fake chain: what the page builds reaches a review.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { encodeFunctionResult, parseAbi, toFunctionSelector } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { landNetwork } from "@shop/land/contracts";
import { manaToken } from "@shop/market/lib/contracts";
import { resetEthereumPurchasesForTests, type EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, testSigner, TEST_CHAIN, type FakeChain } from "../ethereum/testing";
import { purchaseKey } from "../ethereum/venue";
import type { TokenRecord } from "./TokenAction";

const FINGERPRINT = `0x${"f0".repeat(32)}` as const;
vi.mock("../ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => true }));
vi.mock("../../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => "off" }));
// The Estate as its page reads it: its fingerprint, after `delay` milliseconds.
const estateRead = vi.hoisted(() => ({ delay: 0 }));
vi.mock("./useOfferedEstate", async (original) => ({
  ...(await original<object>()),
  useOfferedEstate: () => ({
    ready: true,
    empty: null,
    retry: null,
    fingerprint: async () => {
      if (estateRead.delay) await new Promise((r) => setTimeout(r, estateRead.delay));
      return FINGERPRINT;
    },
  }),
}));

const { EthereumTransfer } = await import("./EthereumTransfer");

const ESTATE = landNetwork(TEST_CHAIN).estate.toLowerCase();
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const ANA = `0x${"a7".repeat(20)}`;
const READS = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function getEstateSize(uint256) view returns (uint256)",
  "function verifyFingerprint(uint256,bytes) view returns (bool)",
]);

describe("an email account's transfer of an Estate, on the store", () => {
  let chain: FakeChain;
  let restore: () => void;
  const signer = testSigner();
  const account = signer.address;
  let fingerprinted: string[];

  beforeEach(() => {
    estateRead.delay = 0;
    resetEthereumPurchasesForTests();
    chain = fakeChain();
    fingerprinted = [];
    const answer = (to: string, functionName: string, result: (data: string) => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector(READS.find((f) => f.name === functionName)!)}`, ({ data }) => encodeFunctionResult({ abi: READS, functionName, result: result(data) } as never));
    answer(MANA, "balanceOf", () => 0n);
    answer(MANA, "allowance", () => 0n);
    answer(ESTATE, "allowance", () => 0n);
    answer(ESTATE, "ownerOf", () => account);
    answer(ESTATE, "getEstateSize", () => 2n);
    answer(ESTATE, "verifyFingerprint", (data) => {
      fingerprinted.push(data);
      return data.includes(FINGERPRINT.slice(2));
    });
    chain.code = () => "0x";
    chain.estimate = () => 130_000n;
    restore = installChain(chain);
  });
  afterEach(() => restore());

  it("should reach its review with the fingerprint the page read, and offer to send it", async () => {
    const token = { id: `${ESTATE}-7`, contractAddress: ESTATE, tokenId: "7", itemId: null, name: "Big Estate", category: "estate", image: "", network: "ETHEREUM", chainId: TEST_CHAIN, isOnSale: false, openRentalId: null, owner: account } as TokenRecord;
    const env: EthereumPurchaseEnv = { chainId: TEST_CHAIN, signedInAs: () => account, records: memoryRecords(), lock: queueLock(), turn: pageTurn(), now: Date.now, sleep: async () => {} } as EthereumPurchaseEnv;
    const host: ShopWalletHost = {
      identity: { signer: account, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
      walletKind: "managed",
      provider: () => null as never,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ShopWalletProvider host={host}>
            <EthereumTransfer token={token} to={ANA} onBack={() => {}} onClose={() => {}} env={env} />
          </ShopWalletProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const review = await screen.findByTestId("shop-transfer-confirm");
    await waitFor(() => expect(within(review).getByTestId("shop-transfer-fee")).toHaveTextContent(/^Network fee/));
    expect(within(review).getByRole("button", { name: "Transfer" })).toBeEnabled();
    expect(within(review).queryByTestId("shop-transfer-estate")).toBeNull();
    // The registry was asked about the fingerprint the page read.
    expect(fingerprinted.some((data) => data.includes(FINGERPRINT.slice(2)))).toBe(true);
  });
  it.each([
    ["before what was sent", 0],
    ["as slowly as what was sent", 40],
  ])("should come back to a transfer already on its way after a reload, its fingerprint read %s, and send nothing", async (_, fingerprintDelay) => {
    const token = { id: `${ESTATE}-7`, contractAddress: ESTATE, tokenId: "7", itemId: null, name: "Big Estate", category: "estate", image: "", network: "ETHEREUM", chainId: TEST_CHAIN, isOnSale: false, openRentalId: null, owner: account } as TokenRecord;
    const records = memoryRecords();
    const sent = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: ESTATE, tokenId: "7", to: ANA, item: { name: "Big Estate", kind: "Estate" } } as const;
    const hash = `0x${"ab".repeat(32)}` as const;
    records.write(account, [{ purchase: purchaseKey(sent, TEST_CHAIN), step: "buy", attempt: "a", hash, nonce: 4, maxFee: "1", sentAt: Date.now() }]);
    chain.known.add(hash);
    chain.pendingNonce = 5;
    // A slow node: the page's fingerprint can be there before the store has read what was sent.
    chain.delay = 40;
    estateRead.delay = fingerprintDelay;
    const env: EthereumPurchaseEnv = { chainId: TEST_CHAIN, signedInAs: () => account, records, lock: queueLock(), turn: pageTurn(), now: Date.now, sleep: async () => {} } as EthereumPurchaseEnv;
    const host: ShopWalletHost = {
      identity: { signer: account, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
      walletKind: "managed",
      provider: () => null as never,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ShopWalletProvider host={host}>
            <EthereumTransfer token={token} to={ANA} onBack={() => {}} onClose={() => {}} env={env} />
          </ShopWalletProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("dialog", { name: "Transfer in progress" }, { timeout: 3000 })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByTestId("shop-transfer-confirm")).toBeNull();
    expect(screen.queryByRole("button", { name: "Transfer" })).toBeNull();
    // Nothing was signed or sent again.
    expect(chain.asked).not.toContain("eth_sendRawTransaction");
    expect(records.read(account)).toHaveLength(1);
  });
});
