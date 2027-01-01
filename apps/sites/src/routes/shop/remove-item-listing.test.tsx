// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { managedTypedDataCheck } from "@/data/lib/auth/managed-typed-data";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { resetConfirmedForTests, useCancelledHere } from "@/features/shop/market/lib/confirmed-sales";
import { createPrimaryUsdPeggedListing, type Trade, type TradeCreation } from "@/features/shop/market/lib/trades";
import { fakeChain, fakeShop, fakeWallet, noWait } from "@/features/shop/market/testing";
import { RemoveItemListing } from "@/features/shop/seller/components/RemoveItemListing";
import { setShopClient } from "@shop/api/document-client";
import { latestOffChainMarketplace, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { StoryShell } from "./market-test-harness";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const HASH = `0x${"e".repeat(64)}`;
const ITEM = { contractAddress: BOOK.collection, itemId: "7", tradeId: "trade-7" };

const Gone = () => <output data-testid="gone">{String(useCancelledHere(ITEM.tradeId))}</output>;

type Relay = { status?: number; body: unknown } | "drops";
const SENT: Relay = { body: { ok: true, txHash: HASH } };

/** The dialog over a listing the account signed, `over` it as the Shop answers it. */
async function open(who: "web3" | "web2", opts: { over?: (trade: TradeCreation) => object; relay?: Relay; reads?: number[]; pending?: boolean; again?: { wallet: ReturnType<typeof fakeWallet>; made: TradeCreation } } = {}) {
  const wallet = opts.again?.wallet ?? fakeWallet();
  const made = opts.again?.made ?? await createPrimaryUsdPeggedListing(
    { provider: wallet, review: reviewAttempt(), item: { contractAddress: ITEM.contractAddress, itemId: ITEM.itemId, chainId: CHAIN.POLYGON }, usdCents: 150, expiresAtMs: Date.now() + 86_400_000, uses: 10 },
    { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
  );
  wallet.signed.length = 0;
  const answer = { ...made, id: ITEM.tradeId, contract: MARKET, ...opts.over?.(made) } as Trade;
  let reads = 0;
  const shop = fakeShop(
    [
      {
        method: "GET",
        path: /^\/v1\/trades\/trade-7$/,
        reply: () => {
          const status = opts.reads?.[reads++] ?? 200;
          return status === 200 ? { body: { ok: true, data: answer } } : { status, body: { error: "down" } };
        },
      },
    ],
    { signer: wallet.address },
  );
  setShopClient(shop.client);
  onTestFinished(() => setShopClient(null));
  onTestFinished(fakeChain({ contracts: { [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n } }, pending: opts.pending ? new Set([HASH]) : undefined }));
  const relayed = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!new URL(String(url), "http://x").pathname.endsWith("/transactions")) throw new Error(`unexpected fetch ${url}`);
    relayed(String(init?.body));
    const relay = opts.relay ?? SENT;
    if (relay === "drops") throw new TypeError("network");
    return Response.json(relay.body, { status: relay.status ?? 200 });
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  const provider =
    who === "web3"
      ? wallet
      : managedShopProvider(
          wallet.address,
          async (typed) => (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))] })) as string,
          managedTypedDataCheck(() => async () => `0x${"0".repeat(63)}1`),
        );
  const onClose = vi.fn();
  const onUnsure = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StoryShell who={who} wallet={wallet} host={{ provider: () => provider as never }}>
          <RemoveItemListing item={ITEM} asset={{ category: "wearable", name: "Neon Jacket", image: "", rarity: "epic" }} chainId={CHAIN.POLYGON} onUnsure={onUnsure} onClose={onClose} wait={noWait} />
          <Gone />
        </StoryShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { wallet, made, relayed, onClose, onUnsure };
}

const confirm = async () => {
  const button = await screen.findByTestId("remove-item-confirm");
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
const gone = () => screen.getByTestId("gone").textContent;

describe("a creator takes their item off sale", () => {
  beforeEach(() => act(() => resetConfirmedForTests()));

  it.each(["web3", "web2"] as const)("asks first, then cancels the listing with no fee and counts it as gone: %s", async (who) => {
    const { wallet, relayed } = await open(who);
    expect(await screen.findByRole("dialog", { name: /^Remove from sale\?/ })).toHaveTextContent("“Neon Jacket” will no longer be available in the Shop. You can put it on sale again anytime.");
    expect(relayed).not.toHaveBeenCalled();
    expect(gone()).toBe("false");
    await confirm();
    expect(await screen.findByTestId("remove-item-done")).toHaveTextContent("Listing removed for Neon Jacket.");
    expect([wallet.signed.length, wallet.sent.length, relayed.mock.calls.length]).toEqual([1, 0, 1]);
    expect(gone()).toBe("true");
  });

  it.each<[string, (trade: TradeCreation) => object, string]>([
    ["another item", (t) => ({ sent: [{ ...t.sent[0], itemId: "8" }] }), "This listing has changed. Open the item again to see how it is now."],
    ["another creator's", () => ({ signer: BOOK.reseller }), "This listing has changed. Open the item again to see how it is now."],
    ["one priced in MANA", (t) => ({ received: [{ ...t.received[0], assetType: 1 }] }), "This listing has changed. Open the item again to see how it is now."],
    ["one on an unknown marketplace", () => ({ contract: BOOK.reseller }), "This listing has changed. Open the item again to see how it is now."],
    ["one that is over", () => ({ status: "sold" }), "This listing is already gone."],
  ])("signs nothing when the listing read is %s", async (_, over, says) => {
    const { wallet, relayed } = await open("web3", { over });
    expect(await screen.findByTestId("remove-item-blocked")).toHaveTextContent(says);
    expect(screen.queryByTestId("remove-item-confirm")).toBeNull();
    expect([wallet.signed.length, relayed.mock.calls.length]).toEqual([0, 0]);
  });

  it("refuses for an email account a listing whose signature isn't its own", async () => {
    const { wallet } = await open("web2", { over: () => ({ signature: `0x${"ab".repeat(65)}` }) });
    expect(await screen.findByTestId("remove-item-blocked")).toHaveTextContent("This listing has changed. Open the item again to see how it is now.");
    expect(wallet.signed).toHaveLength(0);
  });

  it("reads the listing again when it couldn't be read", async () => {
    await open("web3", { reads: [500] });
    expect(await screen.findByTestId("remove-item-blocked")).toHaveTextContent("We couldn't verify your active listings.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await confirm();
    expect(await screen.findByTestId("remove-item-done")).toBeInTheDocument();
  });

  const REFUSED: Relay = { status: 503, body: { ok: false, message: "no", error: "unknown", code: "unknown", not_sent: true } };

  it("asks a browser wallet before it pays the fee, and sends nothing until then", async () => {
    const { wallet } = await open("web3", { relay: REFUSED });
    await confirm();
    expect(await screen.findByTestId("remove-item-pays")).toHaveTextContent("The cancellation with no network fee isn't available right now, and nothing was sent. You can wait, or send it now from your wallet and pay the network fee.");
    expect(wallet.sent).toHaveLength(0);
    await payTheFee();
    expect(await screen.findByTestId("remove-item-done")).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(1);
  });

  it("offers an email account no fee and no word of a wallet, and lets it try again", async () => {
    const { wallet } = await open("web2", { relay: REFUSED });
    await confirm();
    expect(await screen.findByText(/Removing it with no network fee isn't available right now\./)).toBeInTheDocument();
    expect(screen.getByRole("dialog").textContent).not.toMatch(/wallet/i);
    expect(wallet.sent).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("remove-item-confirm")).toBeInTheDocument();
  });

  it.each<[string, { relay?: Relay; pending?: boolean }, string]>([
    ["the network hasn't confirmed it", { pending: true }, "remove-item-pending"],
    ["the relay never answered", { relay: "drops" }, "remove-item-unknown"],
  ])("doesn't say it is gone while %s, and has the page read again", async (_, opts, screenId) => {
    const { onUnsure } = await open("web3", opts);
    await confirm();
    expect(await screen.findByTestId(screenId)).toBeInTheDocument();
    expect(onUnsure).toHaveBeenCalledOnce();
    expect(gone()).toBe("false");
  });

  it("warns of an earlier removal that may still go through, and sends another only when asked", async () => {
    const { wallet, made } = await open("web3", { relay: REFUSED });
    await confirm();
    await screen.findByTestId("remove-item-pays");
    wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await payTheFee();
    expect(await screen.findByTestId("remove-item-unknown")).toHaveTextContent("We couldn't tell whether Neon Jacket was taken off sale. It may still happen, so check before you try again.");
    cleanup();
    const { relayed, onUnsure } = await open("web3", { again: { wallet, made } });
    await confirm();
    expect(await screen.findByTestId("remove-item-warned")).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again.");
    expect(onUnsure).toHaveBeenCalledOnce();
    expect(relayed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("remove-item-done")).toBeInTheDocument();
    expect(relayed).toHaveBeenCalledOnce();
  });
});
