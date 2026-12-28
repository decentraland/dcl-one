// @vitest-environment jsdom
// An acceptance on Ethereum found again after a reload: nothing is left of what the page had read, only what the browser
// keeps of the send (market/ethereum/records.ts), and its offer has expired since, or the node has it no more. Each case opens another offer, so this
// module has read none of them.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, followed: [] as unknown[] }));
vi.mock("../ethereum/capability", () => ({ useEthereumByEmail: () => true, holdWallet: () => {}, ethereumWalletNow: () => null }));
vi.mock("../emailTrading", async (original) => ({ ...(await original<object>()), useTradesOnEthereum: () => true }));
vi.mock("../ethereum/useEthereumPurchase", async (original) => ({ ...(await original<object>()), useEthereumPurchase: (purchase: unknown) => (s.followed.push(purchase), s.view) }));

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { setShopClient } from "@shop/api/document-client";
import { landNetwork } from "@shop/land/contracts";
import { toMyAsset, type Bid } from "@shop/market/lib/api";
import { ERC721_ABI, latestOffChainMarketplace, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { localRecordStore, type SendRecord } from "../ethereum/records";
import { purchaseKey } from "../ethereum/venue";
import { MANA, nftRow, RECEIVED_BIDS } from "../fixtures";
import { createBidTrade } from "../lib/trades";
import { prepareAcceptance } from "../purchase/bids";
import { fakeChain, fakeShop, fakeWallet, openListings } from "../testing";
import { AcceptEthereumOffer } from "./AcceptEthereumOffer";

const LAND = landNetwork(CHAIN.ETHEREUM).land;
const MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const SELLER = `0x${"5e".repeat(20)}`;
const BUYER = `0x${"b0".repeat(20)}`;
const HASH = `0x${"ab".repeat(32)}` as const;
const DAY = 86_400_000;
const token = { ...toMyAsset(nftRow({ tokenId: "7", itemId: null, name: "Parcel 1,2", owner: SELLER })), category: "parcel", contractAddress: LAND, chainId: CHAIN.ETHEREUM, owner: SELLER };
const idle = { funds: { mana: { needed: 0n, balance: 0n }, eth: null }, review: null, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, refresh: async () => false };

let opened = 0;
/** An offer this page never read, open for a day, and the key its acceptance is kept under. `gone`: the node has it no more. */
async function offer(gone = false): Promise<{ bid: Bid; key: string }> {
  let served = true;
  const id = `t-${++opened}`;
  const bidder = fakeWallet({ key: `0x${"7".repeat(64)}`, chainId: CHAIN.ETHEREUM } as never);
  const restore = fakeChain({ contracts: { [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
  const expiresAt = Date.now() + DAY;
  const trade = await createBidTrade({ provider: bidder, review: reviewAttempt(), asset: { contractAddress: LAND, chainId: CHAIN.ETHEREUM, tokenId: "7" }, priceWei: BigInt(MANA(8)), expiresAtMs: expiresAt });
  restore();
  setShopClient(fakeShop([openListings(() => []), { method: "GET", path: new RegExp(`^/v1/trades/${id}$`), reply: () => (served ? { body: { ok: true, data: { ...trade, id, contract: MARKET } } } : { status: 404, body: { ok: false } }) }], { signer: SELLER }).client);
  const bid = { ...RECEIVED_BIDS[0]!, id, tradeId: id, tradeContractAddress: MARKET, bidder: bidder.address, seller: SELLER, price: MANA(8), contractAddress: LAND, tokenId: "7", chainId: CHAIN.ETHEREUM, expiresAt, fingerprint: "0x" } as Bid;
  const { accept } = await prepareAcceptance(bid, token, SELLER);
  served = !gone;
  return { bid, key: purchaseKey({ kind: "action", chainId: CHAIN.ETHEREUM, action: accept, item: { name: "Parcel 1,2", kind: "Parcel" } }, CHAIN.ETHEREUM) };
}

/** What the browser keeps, read by a page that has seen none of it. */
const stored = () => localRecordStore(() => Date.now());
const keep = (purchase: string, over: Partial<SendRecord> = {}) =>
  stored().write(SELLER, [{ purchase, step: "buy", attempt: "a-1", hash: HASH, nonce: 3, maxFee: "1", sentAt: Date.now(), ...over }]);

/** Two days later, on a page that has just loaded. `owner`: whose token the page says it is. */
function reopen(bid: Bid, owner = SELLER) {
  vi.setSystemTime(Date.now() + 2 * DAY);
  const hostOf = (signer: string) => ({
    identity: { signer, ephemeral: { address: `0x${"00".repeat(19)}01`, privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: "managed",
    provider: () => null,
  }) as unknown as ShopWalletHost;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const env = { records: stored() } as never;
  const page = (signer: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={hostOf(signer)}>
          <AcceptEthereumOffer token={{ ...token, owner } as never} bid={bid} onClose={() => {}} env={env} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(page(SELLER));
  return { signInAs: (signer: string) => rerender(page(signer)) };
}

beforeEach(() => {
  Object.assign(s, { view: idle, followed: [] });
});
afterEach(() => {
  localStorage.clear();
});

describe("when the page is reloaded after an acceptance was sent and its offer expired", () => {
  it("should follow the acceptance while it may still go through", async () => {
    const { bid, key } = await offer();
    keep(key);
    s.view = { ...idle, send: { kind: "unconfirmed" } };
    reopen(bid);
    expect(await screen.findByRole("dialog", { name: "Not confirmed yet" })).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
    expect(purchaseKey(s.followed.at(-1) as never, CHAIN.ETHEREUM)).toBe(key);
  });

  it("should say that the offer was accepted once the acceptance went through", async () => {
    const { bid, key } = await offer();
    keep(key, { outcome: "success", block: "100", settledAt: Date.now() });
    s.view = { ...idle, done: { kind: "sold", steps: [] } };
    reopen(bid, BUYER);
    expect(await screen.findByRole("dialog", { name: /^Offer accepted!/ })).toBeInTheDocument();
  });

  it("should say that nothing was sent when no acceptance was", async () => {
    const { bid } = await offer();
    reopen(bid);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("This offer is no longer available. Nothing was sent.");
    expect(s.followed).toEqual([]);
  });

  it.each([
    ["the network turned down", "reverted", "This offer is no longer available."],
    ["the wallet never sent", "refused", "This offer is no longer available. Nothing was sent."],
  ] as const)("should refuse the offer, not follow an acceptance %s", async (_, outcome, says) => {
    const { bid, key } = await offer();
    keep(key, { outcome, settledAt: Date.now() });
    reopen(bid);
    expect((await screen.findByTestId("shop-accept-blocked")).textContent).toContain(`${says}Close`);
    expect(s.followed).toEqual([]);
  });
});

describe("when the page is reloaded after an acceptance was sent and the node has its offer no more", () => {
  const blocked = () => screen.findByTestId("shop-accept-blocked");
  const tone = () => screen.getByText(/accepted an offer for this item/).closest("[data-tone]")?.getAttribute("data-tone");
  /** The chain two days later: whose token it is, and the acceptance's receipt unless it is still on its way. */
  const chain = (owner: string, over: Parameters<typeof fakeChain>[0] = {}) =>
    onTestFinished(fakeChain({ contracts: { [LAND]: { abi: ERC721_ABI, answer: () => owner } }, minedIn: 90, mined: () => 3, ...over }));

  it("should say that it may still go through, with its transaction", async () => {
    const { bid, key } = await offer(true);
    keep(key);
    chain(SELLER, { pending: new Set([HASH]) });
    reopen(bid);
    expect(await blocked()).toHaveTextContent("You accepted an offer for this item, and it may still go through. Check the transaction to see how it ends.");
    expect(tone()).toBe("warning");
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(HASH));
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2);
    expect(s.followed).toEqual([]);
  });

  it.each([
    ["this browser knew it already", { outcome: "success", block: "90" }],
    ["only the chain knows it", {}],
  ])("should say that it went through, though the token is somebody else's now: %s", async (_, over) => {
    const { bid, key } = await offer(true);
    keep(key, "outcome" in over ? ({ ...over, settledAt: Date.now() } as Partial<SendRecord>) : {});
    chain(BUYER);
    reopen(bid, BUYER);
    expect(await blocked()).toHaveTextContent("You already accepted an offer for this item, and it went through.");
    expect(tone()).toBe("info");
    expect(screen.queryByText(/Nothing was sent|This account isn't/)).toBeNull();
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(HASH));
  });

  it.each([
    ["it sold the token, which came back since", { outcome: "success", block: "90" }],
    ["it failed", { outcome: "reverted", block: "90" }],
    ["the network lost it", { outcome: "dropped" }],
  ])("should say only that the offer is gone when %s", async (_, over) => {
    const { bid, key } = await offer(true);
    keep(key, { ...over, settledAt: Date.now() } as Partial<SendRecord>);
    chain(SELLER);
    reopen(bid);
    expect(await blocked()).toHaveTextContent("This offer is no longer available.");
    expect(screen.queryByText(/Nothing was sent|went through/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View transaction" })).toBeNull();
  });

  it.each([
    ["the page still says that the token is theirs", SELLER],
    ["the page knows its new owner already", BUYER],
  ])("should ask to try again while the chain can't say how it ended, when %s", async (_, owner) => {
    const { bid, key } = await offer(true);
    keep(key);
    onTestFinished(fakeChain({}));
    reopen(bid, owner);
    expect(await blocked()).toHaveTextContent("We couldn't check this offer. Try again in a moment.");
    chain(BUYER);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/it went through/)).toBeInTheDocument();
  });

  it("should not call the token sold from a node that hasn't seen the account buy it back", async () => {
    const { bid, key } = await offer(true);
    keep(key, { outcome: "success", block: "90", settledAt: Date.now() });
    // Bought back at block 110, and the first node to answer is still at 105, where it was the buyer's.
    const back: SendRecord = { purchase: `1:legacy:${LAND.toLowerCase()}:7`, step: "buy", attempt: "a-2", hash: `0x${"cd".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), outcome: "success", block: "110", settledAt: Date.now() };
    stored().write(SELLER, [...stored().show(SELLER), back]);
    let head = 105;
    onTestFinished(fakeChain({ head: () => (head += 5) - 5, contracts: { [LAND]: { abi: ERC721_ABI, answer: (_fn, _args, block) => (block! >= 110 ? SELLER : BUYER) } } }));
    reopen(bid);
    expect(await blocked()).toHaveTextContent("This offer is no longer available.");
    expect(screen.queryByText(/went through/)).toBeNull();
  });

  it("should say nothing of it to another account that signs in meanwhile", async () => {
    const { bid, key } = await offer(true);
    keep(key);
    chain(SELLER, { pending: new Set([HASH]) });
    const { signInAs } = reopen(bid);
    await screen.findByText(/it may still go through/);
    signInAs(BUYER);
    expect(await screen.findByText(/^This account isn't the one that was accepting the offer/)).toBeInTheDocument();
    expect(screen.queryByText(/may still go through/)).toBeNull();
  });

  it("should not take the acceptance of another token's offer for it", async () => {
    const { bid, key } = await offer(true);
    keep(key.replace(":7:0x", ":8:0x"));
    reopen(bid);
    expect(await blocked()).toHaveTextContent("This offer is no longer available. Nothing was sent.");
  });
});
