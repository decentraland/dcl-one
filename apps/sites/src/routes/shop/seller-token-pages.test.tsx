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
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? true : 0n) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
    },
  });
});

afterEach(() => {
  restoreChain?.();
  globalThis.fetch = originalFetch;
  act(() => setShopCapabilities(null));
});

const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });

describe("List a token for sale: a resale, MANA only", () => {
  const page = (tokenId: string) => `/shop/token/${BOOK.collection}/${tokenId}/sell`;
  // The token's page is under the dialog, with alerts and retries of its own.
  const dialog = () => within(screen.getByTestId("shop-sell"));
  const price = async (typed: string) => fireEvent.change(await screen.findByRole("textbox", { name: "Price" }), { target: { value: typed } });
  const boots = (wallet: ReturnType<typeof fakeWallet>) => nfts(nftRow({ tokenId: "105313", itemId: "8", name: "Cyber Boots", owner: wallet.address }));
  const publish = (posted: unknown[] = []): FakeRoute => ({ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } }) });

  it("signs a MANA public_nft_order for the owner, over the token's page, and never sets or shows a credit price", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const m = mountShop({ path: page("105313"), who: "web3", wallet, routes: [boots(wallet), publish(posted)] });
    expect(await screen.findByText("Buyers pay a resale in MANA, and it goes to your wallet.")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: /^Sell item/ })).toBeInTheDocument();
    expect(screen.getByTestId("shop-sell")).not.toHaveTextContent(/credits/i);
    // A price with a comma stays as it was typed and can't be listed: it never becomes 725, or 1.0005.
    for (const typed of ["7,25", "1.000,50"]) {
      await price(typed);
      expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue(typed);
      expect(dialog().getByText(/with a point for decimals, such as 2\.5/)).toBeInTheDocument();
      expect(dialog().getByRole("button", { name: "Put up for sale" })).toBeDisabled();
    }
    await price("7.25");
    // The button says what will be signed.
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 7.25 MANA" }));
    const done = await screen.findByTestId("shop-sell-done");
    expect(done).toHaveTextContent("Cyber Boots is now on sale for 7.25 MANA. You can manage it from My items.");
    expect(posted[0]).toMatchObject({ type: "public_nft_order", sent: [{ assetType: 3, tokenId: "105313" }], received: [{ assetType: 1, amount: MANA("7.25"), beneficiary: wallet.address }] });
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/105313`));
  });

  it("spells out over the button an amount too long for it", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [boots(wallet)] });
    await price("1234567.8901");
    expect(dialog().getByTestId("shop-sell-amount")).toHaveTextContent("Price: 1,234,567.8901");
    expect(dialog().getByRole("button", { name: "Put up for sale" })).toBeEnabled();
  });

  it("a date that isn't after today can't be listed", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [boots(wallet)] });
    await price("5");
    fireEvent.change(dialog().getByLabelText("Expiration date"), { target: { value: "2020-01-01" } });
    expect(dialog().getByText("Choose a date after today.")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Sell for 5 MANA" })).toBeDisabled();
  });

  const repriced = async (wallet: ReturnType<typeof fakeWallet>, more: FakeRoute[]) => {
    const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: Date.now() + 1000 });
    return [
      nfts(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } })),
      { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: MARKET } } }) },
      ...more,
    ];
  };

  it("repricing starts from the current price and takes the old signed listing down first", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
    expect(await screen.findByRole("dialog", { name: /^Edit price/ })).toBeInTheDocument();
    expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("1");
    expect(dialog().getByTestId("shop-sell-replaces")).toHaveTextContent("Your wallet takes the current listing down first");
    await price("3");
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 3 MANA" }));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("cancelSignature");
  });

  it("says that the item isn't for sale when it fails after the old listing went down, and doesn't take it down again", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
    await price("3");
    let asked = 0;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      // The cancellation is signed; the listing is declined once.
      if (request.method === "eth_signTypedData_v4" && ++asked === 2) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return ask(request as never);
    };
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 3 MANA" }));
    expect(await dialog().findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet. The earlier listing was taken down, so Neon Jacket isn't for sale now.");
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    expect(dialog().queryByTestId("shop-sell-replaces")).toBeNull();
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 3 MANA" }));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(relayed).toHaveLength(1);
  });

  it("a wallet that declines lists nothing, and can be asked again", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [boots(wallet), publish(posted)] });
    await price("5");
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 5 MANA" }));
    expect(await dialog().findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet. Nothing was listed.");
    expect(posted).toHaveLength(0);
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("5");
  });

  it.each([
    ["the Shop doesn't answer", 503, "shop-sell-unknown"],
    ["the Shop refuses it", 400, "buy-error"],
  ])("a signed listing, when %s, is offered again only if it was refused", async (_when, status, shown) => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [boots(wallet), { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status, body: { error: "no" } }) }] });
    await price("5");
    fireEvent.click(dialog().getByRole("button", { name: "Sell for 5 MANA" }));
    expect(await dialog().findByTestId(shown)).toBeInTheDocument();
    expect(dialog().queryAllByRole("button", { name: "Try again" })).toHaveLength(status === 400 ? 1 : 0);
  });

  it("strangers get no form; web2 sessions and a node without resales never reach the page (market/access.tsx)", async () => {
    const wallet = fakeWallet();
    const view = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: BOOK.reseller }))] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("You don't own x, so you can't sell it.");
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
