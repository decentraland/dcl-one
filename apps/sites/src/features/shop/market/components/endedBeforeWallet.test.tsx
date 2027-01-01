// @vitest-environment jsdom
// An offer that ended, or a token that left, which the node's index doesn't know yet: the chain is read right before the wallet
// is asked, so nobody pays the network's fee for something already over.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { setShopClient } from "@shop/api/document-client";
import { toMyAsset, type Bid } from "@shop/market/lib/api";
import { ERC721_ABI, LEGACY_BID, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { SIGNATURES_ABI, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { MULTICALL3 } from "@shop/model/multicall";
import { BOOK } from "@shop/payment/fixtures";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { noteHead } from "@web-core/shop-rpc";
import { LEGACY_BID_ROW, MANA, nftRow, RECEIVED_BIDS } from "../fixtures";
import { resetConfirmedForTests } from "../lib/confirmed-sales";
import { createBidTrade, onChainTrade, resetPendingPermissionsForTests, type Trade } from "../lib/trades";
import { isOfferAcceptLocked, isOfferCancelled, offerKey, resetCancelledOffersForTests, tokenKey } from "../store/cancelledOffers";
import { fakeChain, fakeShop, fakeWallet, legacyBidStub, manaStub, noWait, openListings, STALL } from "../testing";
import { AcceptOfferDialog } from "./AcceptOfferDialog";
import { CancelOfferDialog } from "./CancelOfferDialog";
import { TransferDialog } from "./TransferDialog";

type Wallet = ReturnType<typeof fakeWallet>;
const NEXT = `0x${"c3".repeat(20)}`;
const TO = `0x${"d4".repeat(20)}`;

/** What no address decodes as: the read fails. */
const UNREAD = "not an address";

/** What the chain says at each read. `later`: how long after this device's clock its own is, in seconds. `owners`: one answer a read, the last one from then on. `down`: no node answers the check. */
type Chain = { cancelled: boolean; uses: bigint; signerIndex: bigint; later: number; approved: boolean; owners: unknown[]; down: boolean; short: boolean };
let chain: Chain;
let calls: { chainId: ChainId; method: string; params: unknown[] }[];
let trade: Trade | null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  resetConfirmedForTests();
  resetCancelledOffersForTests();
  calls = [];
  trade = null;
});

function listen(chainId: ChainId, owner: string, over: Partial<Chain> = {}, more: Parameters<typeof fakeChain>[0]["contracts"] = {}) {
  chain = { cancelled: false, uses: 0n, signerIndex: 0n, later: 0, approved: true, owners: [owner], down: false, short: false, ...over };
  const token = {
    abi: ERC721_ABI,
    answer: (fn: string) => {
      if (fn === "isApprovedForAll") return chain.approved;
      if (fn !== "ownerOf") throw new Error(`nobody answers ${fn}`);
      return chain.owners.length > 1 ? chain.owners.shift() : chain.owners[0];
    },
  };
  const market = latestOffChainMarketplace(chainId).address;
  onTestFinished(
    fakeChain({
      calls,
      get time() {
        return Math.floor(Date.now() / 1000) + chain.later;
      },
      contracts: {
        [market]: {
          abi: [...MARKETPLACE_ABI, ...SIGNATURES_ABI],
          answer: (fn, args) => {
            if (chain.down && trade) throw new Error("The node didn't answer.");
            // Kept under the newest of its keys alone, as the current contract does.
            const mine = () => args[0] === tradeSignatureKeys(onChainTrade(trade!, trade!.signer) as unknown as OnChainTrade, market, chainId).at(-1);
            if (fn === "cancelledSignatures") return chain.cancelled && mine();
            if (fn === "signatureUses") return mine() ? chain.uses : 0n;
            return fn === "signerSignatureIndex" && trade ? chain.signerIndex : 0n;
          },
        },
        [BOOK.collection]: token,
        [BOOK.registrar.contract]: token,
        [manaToken(chainId).address]: manaStub(() => (chain.short ? 0n : 10n ** 24n)),
        ...more,
      },
    }),
  );
}

function mount(wallet: Wallet, dialog: ReactNode) {
  const identity = { signer: wallet.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ShopWalletProvider host={{ identity, walletKind: "web3", provider: () => wallet } as never}>{dialog}</ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** `bidder`'s signed offer, which the node still serves as open whatever the chain says. */
async function offerOf(bidder: Wallet, reader: Wallet, chainId: ChainId): Promise<Bid> {
  const market = latestOffChainMarketplace(chainId).address;
  const made = await createBidTrade({ provider: bidder, review: freshReview(), asset: { contractAddress: BOOK.collection, chainId, tokenId: "105312" }, priceWei: BigInt(MANA(8)), expiresAtMs: Date.now() + 86_400_000 });
  bidder.signed.length = 0;
  trade = { ...made, id: "t-1", contract: market };
  setShopClient(fakeShop([openListings(), { method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => ({ body: { ok: true, data: trade } }) }], { signer: reader.address }).client);
  onTestFinished(() => setShopClient(null));
  return { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: market, bidder: bidder.address, price: MANA(8), contractAddress: BOOK.collection, tokenId: "105312", chainId, expiresAt: Date.now() + 86_400_000, fingerprint: "0x" };
}

/** A relay that takes what it is handed. */
const relays = () => {
  const post = vi.fn(async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` })));
  vi.stubGlobal("fetch", post);
  onTestFinished(() => void vi.unstubAllGlobals());
};

/** The reads of the check: what the marketplace keeps of the signature, all in one request, and the token's owner. */
const checks = () => calls.filter(({ method, params }) => {
  const [call] = params as [{ to?: string; data?: string }];
  return method === "eth_call" && (call.to === MULTICALL3 || !!call.data?.startsWith("0x6352211e"));
});

describe("cancelling an offer the wallet pays the fee for", () => {
  const asset = { name: "Neon Jacket", category: "wearable", image: "", rarity: "epic", issuedId: "12" };
  async function cancel(over: Partial<Chain> = {}, chainId: ChainId = CHAIN.ETHEREUM) {
    const wallet = fakeWallet({ chainId });
    listen(chainId, wallet.address, over);
    const bid = await offerOf(wallet, wallet, chainId);
    mount(wallet, <CancelOfferDialog bid={bid} asset={asset} managed={false} onClose={vi.fn()} wait={noWait} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel offer" }));
    return { wallet, cancelled: () => isOfferCancelled(offerKey(bid)) };
  }

  it("should say that it is cancelled, with nothing asked, when it was before", async () => {
    const { wallet, cancelled } = await cancel({ cancelled: true });
    const done = await screen.findByTestId("shop-cancel-offer-done");
    expect(screen.getByRole("dialog", { name: /^Offer cancelled/ })).toBe(done.closest("dialog"));
    expect(done).toHaveTextContent("Your offer is no longer active. Your MANA stays in your account.");
    expect([wallet.sent.length, cancelled()]).toEqual([0, true]);
  });

  it.each<[string, Partial<Chain>]>([
    ["the owner accepted it", { uses: 1n }],
    ["its bidder cancelled all they had signed", { signerIndex: 1n }],
    ["it ran out by the chain's clock", { later: 2 * 86_400 }],
  ])("should say that nothing is left to cancel, not that it was cancelled, when %s", async (_, over) => {
    const { wallet, cancelled } = await cancel(over);
    expect(await screen.findByRole("alert")).toHaveTextContent("This offer isn't open any more. There's nothing left to cancel.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect([wallet.sent.length, cancelled()]).toEqual([0, false]);
  });

  it.each<[string, Partial<Chain>]>([
    ["it is still open", {}],
    ["the chain can't be read", { cancelled: true, down: true }],
  ])("should ask the wallet when %s", async (_, over) => {
    const { wallet, cancelled } = await cancel(over);
    await screen.findByTestId("shop-cancel-offer-done");
    expect([wallet.sent.length, cancelled()]).toEqual([1, true]);
  });

  it("should read nothing more on Polygon, where the relay sends it", async () => {
    relays();
    const { wallet } = await cancel({ cancelled: true }, CHAIN.POLYGON);
    await screen.findByTestId("shop-cancel-offer-done");
    expect([wallet.sent.length, wallet.signed.length, checks().length]).toEqual([0, 1, 0]);
  });
});

describe("accepting an offer the wallet pays the fee for", () => {
  async function accept(over: Partial<Chain> = {}, chainId: ChainId = CHAIN.ETHEREUM, legacy = false, short = false) {
    const wallet = fakeWallet({ chainId });
    const row: Bid = { ...LEGACY_BID_ROW, chainId, bidAddress: LEGACY_BID[chainId]?.address, tokenId: "105312", seller: wallet.address, expiresAt: Date.now() + 86_400_000, price: MANA(8) };
    listen(chainId, wallet.address, over, legacy ? legacyBidStub(row) : {});
    const signed = await offerOf(fakeWallet({ key: `0x${"7".repeat(64)}`, chainId }), wallet, chainId);
    const token = { ...toMyAsset(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address })), chainId, owner: wallet.address };
    mount(wallet, <AcceptOfferDialog token={token} bid={legacy ? row : signed} onClose={vi.fn()} wait={noWait} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: "8" } });
    const button = screen.getByRole("button", { name: "Accept offer" });
    // Opened while the bidder could still pay: one who can't by then is told apart before the button shows.
    chain.short = short;
    fireEvent.click(button);
    return { wallet, locked: () => isOfferAcceptLocked(tokenKey(token)) };
  }
  const WITHDRAWN = "It expired or was withdrawn before you confirmed. No wallet request was sent.";
  const LEFT = /^Neon Jacket.* isn't in this account anymore\.$/;

  it.each([["already has the permission", true], ["has no permission yet", false]])("should ask nothing for one its bidder withdrew when the marketplace %s", async (_, approved) => {
    const { wallet, locked } = await accept({ cancelled: true, approved });
    expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent(WITHDRAWN);
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  it.each<[string, () => void, () => Promise<void>]>([
    ["its bidder withdrew it", () => void (chain.cancelled = true), async () => void expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("The offer ended before it could be accepted.")],
    ["it was accepted from another device", () => void Object.assign(chain, { uses: 1n, owners: [NEXT], short: true }), async () => void expect(await screen.findByRole("alert")).toHaveTextContent(LEFT)],
    ["the token left", () => void (chain.owners = [NEXT]), async () => void expect(await screen.findByRole("alert")).toHaveTextContent(LEFT)],
  ])("should send no acceptance when %s once the permission was given", async (_, ends, says) => {
    const { wallet } = await accept({ approved: false });
    const ask = wallet.request.bind(wallet);
    wallet.request = (request) => {
      if (request.method === "eth_sendTransaction") chain.approved = true;
      return ask(request);
    };
    fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
    await screen.findByRole("heading", { name: "Accept the offer" });
    ends();
    fireEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await says();
    // The permission alone.
    expect(wallet.sent).toHaveLength(1);
  });

  it.each([["already has the permission", true, false], ["has no permission yet", false, false], ["is the older one", true, true]])("should ask nothing for a token that left the account when the marketplace %s", async (_, approved, legacy) => {
    const { wallet, locked } = await accept({ owners: [NEXT], approved }, CHAIN.ETHEREUM, legacy);
    expect(await screen.findByRole("alert")).toHaveTextContent(LEFT);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  // What the bidder holds went to the owner: that they are short now isn't why.
  it.each([["already has the permission", true, false], ["has no permission yet", false, false], ["already has it, and its bidder is out of MANA", true, true], ["has none yet, and its bidder is out of MANA", false, true]])("should say that the token left, not that the offer was withdrawn, for one accepted from another device when the marketplace %s", async (_, approved, short) => {
    const { wallet, locked } = await accept({ uses: 1n, owners: [NEXT], approved }, CHAIN.ETHEREUM, false, short);
    expect(await screen.findByRole("alert")).toHaveTextContent(LEFT);
    expect([wallet.sent.length, locked()]).toEqual([0, false]);
  });

  it.each<[string, (owner: string) => Partial<Chain>]>([
    ["it is still open", () => ({})],
    ["the chain can't be read", () => ({ cancelled: true, down: true, owners: [UNREAD] })],
    ["a node that lags still names the last owner", (owner) => ({ owners: [NEXT, owner] })],
  ])("should ask the wallet when %s", async (_, over) => {
    const { wallet } = await accept(over(fakeWallet().address));
    await screen.findByTestId("shop-accept-done");
    expect(wallet.sent).toHaveLength(1);
  });

  it("should read nothing more on Polygon, where the relay sends it", async () => {
    relays();
    const { wallet } = await accept({ cancelled: true, owners: [NEXT] }, CHAIN.POLYGON);
    await screen.findByTestId("shop-accept-done");
    expect([wallet.sent.length, wallet.signed.length, checks().length]).toEqual([0, 1, 0]);
  });
});

describe("transferring a token the wallet pays the fee for", () => {
  async function transfer(over: (owner: string) => Partial<Chain> = () => ({}), item = false) {
    const chainId = item ? CHAIN.POLYGON : CHAIN.ETHEREUM;
    const wallet = fakeWallet({ chainId });
    listen(chainId, wallet.address);
    Object.assign(chain, over(wallet.address));
    const token = item ? nftRow({ tokenId: "66", name: "Neon Jacket", owner: wallet.address }) : nftRow({ tokenId: "66", name: "pepin", category: "ens", owner: wallet.address });
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [token], total: 1 } }) }], { signer: wallet.address }).client);
    onTestFinished(() => setShopClient(null));
    mount(wallet, <TransferDialog contractAddress={item ? BOOK.collection : BOOK.registrar.contract} tokenId="66" onClose={vi.fn()} wait={noWait} />);
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: TO } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const go = within(await screen.findByTestId("shop-transfer-confirm")).getByRole("button", { name: "Transfer" });
    await waitFor(() => expect(go).toBeEnabled());
    fireEvent.click(go);
    return wallet;
  }

  it.each([["somebody else's", NEXT], ["with the recipient already", TO]])("should say that it isn't in the account, with nothing asked, when it is %s", async (_, owner) => {
    const wallet = await transfer(() => ({ owners: [owner] }));
    const alert = await screen.findByRole("alert");
    // An earlier transfer may have moved it: it isn't said that it failed.
    expect(alert.textContent).toMatch(/^pepin.* isn't in this account anymore\.$/);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it.each<[string, (owner: string) => Partial<Chain>]>([
    ["it is still the account's", () => ({})],
    ["the chain can't be read", () => ({ owners: [UNREAD] })],
    ["the second read fails", () => ({ owners: [NEXT, UNREAD] })],
    ["a node that lags still names the last owner", (owner) => ({ owners: [NEXT, owner] })],
  ])("should ask the wallet when %s", async (_, over) => {
    const wallet = await transfer(over);
    await screen.findByTestId("shop-transfer-done");
    expect(wallet.sent).toHaveLength(1);
  });

  it.each([
    ["should ask the wallet when every node that answers is before a block the page knows of", 101n, 1],
    ["should ask nothing when the one that answers has reached it", 100n, 0],
  ])("%s", async (_, seen, sent) => {
    const wallet = await transfer(() => {
      noteHead(CHAIN.ETHEREUM, seen);
      return { owners: [NEXT] };
    });
    if (sent) await screen.findByTestId("shop-transfer-done");
    else await screen.findByRole("alert");
    expect(wallet.sent).toHaveLength(sent);
  });

  it("should ask the wallet once a node that never answers has had its time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = await transfer(() => ({ owners: [STALL] }));
    await vi.advanceTimersByTimeAsync(4_500);
    await screen.findByTestId("shop-transfer-done");
    expect(wallet.sent).toHaveLength(1);
  });

  it("should read nothing more on Polygon, where the relay sends it", async () => {
    relays();
    const wallet = await transfer(() => ({ owners: [NEXT] }), true);
    await screen.findByTestId("shop-transfer-done");
    expect([wallet.sent.length, wallet.signed.length, checks().length]).toEqual([0, 1, 0]);
  });
});
