// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { reviewAttempt } from "@shop/model/review";
import { decodeFunctionData, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { MANA, nftRow } from "@/features/shop/market/fixtures";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import { createManaListing } from "@/features/shop/market/lib/trades";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";
import { setShopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
let restoreChain: (() => void) | null = null;
const originalFetch = globalThis.fetch;
let relayOk = true;
/** What the relay answers while `relayOk` is off: it sent nothing, unless a test says otherwise. */
let refusal: () => Response | Promise<Response>;
let relayed: Hex[] = [];

beforeEach(() => {
  relayOk = true;
  refusal = () => new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_disabled", not_sent: true }), { status: 503 });
  relayed = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/transactions")) {
      relayed.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1]);
      return relayOk ? new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` })) : refusal();
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  }) as typeof fetch;
  setChain();
});

/** The chain of this file, with `over` for what the network does. */
function setChain(over: Partial<Parameters<typeof fakeChain>[0]> = {}) {
  restoreChain?.();
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? true : 0n) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
    },
    ...over,
  });
}

afterEach(() => {
  restoreChain?.();
  globalThis.fetch = originalFetch;
  act(() => setShopCapabilities(null));
});

const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });

describe("List a token for sale: a resale, MANA only", () => {
  it("signs a MANA public_nft_order for the owner and never sets or shows a credit price", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({
      path: `/shop/token/${BOOK.collection}/105313/sell`,
      who: "web3",
      wallet,
      routes: [
        nfts(nftRow({ tokenId: "105313", itemId: "8", name: "Cyber Boots", owner: wallet.address })),
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } }) },
      ],
    });
    expect(await screen.findByText(/Buyers cannot pay for a resale with Credits/)).toBeInTheDocument();
    // A price with a comma stays as it was typed and can't be listed: it never becomes 725, or 1.0005.
    for (const typed of ["7,25", "1.000,50"]) {
      fireEvent.change(screen.getByPlaceholderText("1000"), { target: { value: typed } });
      expect(screen.getByPlaceholderText("1000")).toHaveValue(typed);
      expect(screen.getByText(/with a point for decimals, such as 2\.5/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "List for sale" })).toBeDisabled();
    }
    fireEvent.change(screen.getByPlaceholderText("1000"), { target: { value: "7.25" } });
    fireEvent.click(screen.getByRole("button", { name: "List for sale" }));
    const proceed = await screen.findByRole("button", { name: "Proceed" });
    expect(proceed).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Confirm the price"), { target: { value: "7,25" } });
    expect(proceed).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Confirm the price"), { target: { value: "7.25" } });
    fireEvent.click(proceed);
    expect(await screen.findByTestId("shop-sell-done")).toHaveTextContent("7.25 MANA");
    expect(posted[0]).toMatchObject({ type: "public_nft_order", sent: [{ assetType: 3, tokenId: "105313" }], received: [{ assetType: 1, amount: MANA("7.25"), beneficiary: wallet.address }] });
  });

  it("repricing takes the old signed listing down first", async () => {
    const wallet = fakeWallet();
    const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: Date.now() + 1000 });
    mountShop({
      path: `/shop/token/${BOOK.collection}/105312/sell`,
      who: "web3",
      wallet,
      routes: [
        nfts(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } })),
        { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: MARKET } } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "list-2", contract: MARKET } } }) },
      ],
    });
    fireEvent.change(await screen.findByPlaceholderText("1000"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    fireEvent.change(await screen.findByLabelText("Confirm the price"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("cancelSignature");
  });

  it("strangers get no form; web2 sessions and a node without resales never reach the page (market/access.tsx)", async () => {
    const wallet = fakeWallet();
    const view = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: BOOK.reseller }))] });
    expect(await screen.findByTestId("shop-not-owner")).toBeInTheDocument();
    view.unmount();
    const web2 = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web2", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    await waitFor(() => expect(web2.router.state.location.pathname).toBe("/shop/overview"));
    web2.unmount();
    setShopCapabilities({ secondarySales: false });
    const off = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    await waitFor(() => expect(off.router.state.location.pathname).toBe("/shop/overview"));
  });
});

describe("Remove from sale", () => {
  const page = (tokenId: string) => `/shop/token/${BOOK.collection}/${tokenId}/cancel`;
  const listing = async (wallet: ReturnType<typeof fakeWallet>) => {
    const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: Date.now() + 1000 });
    return [
      nfts(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } })),
      { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: MARKET } } }) },
    ];
  };
  // The token's page is under the dialog, with alerts and retries of its own.
  const dialog = () => within(screen.getByTestId("shop-remove"));
  const remove = async () => fireEvent.click(within(await screen.findByTestId("shop-remove-confirm")).getByRole("button", { name: "Remove listing" }));

  it("takes a Polygon listing off sale with no network fee, over the token's page", async () => {
    const wallet = fakeWallet();
    const m = mountShop({ path: page("105312"), who: "web3", wallet, routes: await listing(wallet) });
    expect(await screen.findByRole("dialog", { name: /^Remove listing/ })).toBeInTheDocument();
    const confirm = await screen.findByTestId("shop-remove-confirm");
    expect(confirm).toHaveTextContent("Neon Jacket stops being for sale. You can list it again anytime.");
    expect(confirm).not.toHaveTextContent(/network fee/);
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    expect(done).toHaveTextContent("Neon Jacket is no longer for sale.");
    expect(wallet.sent).toHaveLength(0);
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("cancelSignature");
    fireEvent.click(within(done).getByRole("button", { name: "Go to my items" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe("/shop/my-items"));
  });

  it("says that it waits for the wallet, and then that the listing is being removed", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    let sign: (() => void) | null = null;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_signTypedData_v4") await new Promise<void>((done) => (sign = done));
      return ask(request as never);
    };
    let relay: (() => void) | null = null;
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("transactions")) await new Promise<void>((done) => (relay = done));
      return answer(url, init);
    }) as typeof fetch;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(dialog().getByRole("progressbar", { name: "Confirm the cancellation in your wallet…" })).toBeInTheDocument();
    await waitFor(() => expect(sign).not.toBeNull());
    sign!();
    expect(await dialog().findByRole("progressbar", { name: "Removing the listing…" })).toBeInTheDocument();
    await waitFor(() => expect(relay).not.toBeNull());
    relay!();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
  });

  it("asks before paying the network fee when the free cancellation fails, then cancels from that click", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    const failed = await screen.findByTestId("shop-gasless-failed");
    expect(within(failed).getByRole("alert")).toHaveTextContent("The cancellation with no network fee wasn't confirmed.");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.click(within(failed).getByRole("button", { name: "Pay the fee and remove" }));
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data }).functionName).toBe("cancelSignature");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a refusal that reads as the owner's", () => new Response(JSON.stringify({ ok: false, message: "User rejected the request.", error: "relay_unknown" }), { status: 503 })],
    ["a refusal that doesn't say that nothing was sent", () => new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_unknown" }), { status: 503 })],
  ])("after %s from the relay it can't tell whether the cancellation went out: nothing more to press than Close", async (_what, answer) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = answer;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(within(unknown).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("never offers to pay for a cancellation that the network rejected: the listing may be gone already", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    setChain({ reverted: { has: () => true } as unknown as Set<string> });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("The network rejected it. Neon Jacket may have been sold or taken off sale already.");
    expect(dialog().queryByRole("button", { name: /fee/i })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("a wallet that declines leaves the item for sale, and can be asked again", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet. Neon Jacket is still for sale.");
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
  });

  const legacy = (wallet: ReturnType<typeof fakeWallet>) => {
    const token = nftRow({ tokenId: "105313", name: "Cyber Boots", owner: wallet.address, onSale: { price: MANA(1) } });
    token.order!.tradeId = null;
    return token;
  };
  const order = (wallet: ReturnType<typeof fakeWallet>) => ({ id: "o1", contractAddress: BOOK.collection, tokenId: "105313", chainId: CHAIN.POLYGON, owner: wallet.address, marketplaceAddress: `0x${"5e".repeat(20)}`, price: MANA(1) });

  it("a legacy sale says what it costs, and one that is already gone sends nothing and offers no retry", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [], total: 0 } }) }] });
    expect(await screen.findByTestId("shop-remove-confirm")).toHaveTextContent("Your wallet pays the network fee on Polygon.");
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("This listing is already gone.");
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it.each([
    ["is lost", new Error("The message port closed before a response was received.")],
    ["is that it disconnected", Object.assign(new Error("Disconnected"), { code: 4900 })],
  ])("a wallet whose answer %s may have sent it: no retry", async (_what, answer) => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order(wallet)], total: 1 } }) }] });
    wallet.failNext("eth_sendTransaction", answer);
    await remove();
    expect(await screen.findByTestId("shop-remove-unknown")).toHaveTextContent("We couldn't tell whether the cancellation of Cyber Boots went out.");
    expect(dialog().queryByRole("button", { name: /try again|remove/i })).toBeNull();
  });

  it("a token that isn't for sale says so, with nothing to press but Close", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent("x isn't for sale.");
    expect(within(blocked).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
  });

  it("signed out, sell and cancel are not drawn: a visitor without a web3 session goes to the overview", async () => {
    const view = mountShop({ path: `/shop/token/${BOOK.collection}/105313/cancel`, who: "signedOut" });
    await waitFor(() => expect(view.router.state.location.pathname).toBe("/shop/overview"));
    view.unmount();
    const sell = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "signedOut" });
    await waitFor(() => expect(sell.router.state.location.pathname).toBe("/shop/overview"));
  });
});
