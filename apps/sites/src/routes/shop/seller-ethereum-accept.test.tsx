// @vitest-environment jsdom
// The offers page of a token on Ethereum, as an email account opens it: which dialog each press opens. What each dialog does
// is tested beside it (AcceptEthereumOffer.test.tsx, CancelEthereumOffer).
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { ERC721_ABI, latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";

import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { pageRecords, type SendRecord } from "@/features/shop/market/ethereum/records";
import { MANA, nftRow, RECEIVED_BIDS } from "@/features/shop/market/fixtures";
import { reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "@/features/shop/market/store/cancelledOffers";
import { fakeChain, fakeWallet, type FakeRoute, type FakeWallet } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
// What the records say is what the chain says, unless a test says that it doesn't answer.
const resolved = vi.hoisted(() => ({ fails: false }));
vi.mock("@/features/shop/market/ethereum/resolve", async (original) => ({
  ...(await original<object>()),
  resolveRecords: async (_chain: number, _account: string, records: unknown) => {
    if (resolved.fails) throw new Error("nobody answered");
    return records;
  },
}));
vi.mock("@/features/shop/market/components/AcceptEthereumOffer", () => ({ 
  AcceptEthereumOffer: ({ bid, onClose }: { bid: { id: string }; onClose: () => void }) => (
    <p>
      accepting {bid.id} <button onClick={onClose}>Close it</button>
    </p>
  ),
}));
vi.mock("@/features/shop/market/components/CancelEthereumOffer", () => ({ CancelEthereumOffer: ({ bid }: { bid: { id: string } }) => <p>cancelling {bid.id}</p> }));
vi.mock("@/features/shop/discovery/pages/Overview", () => ({ default: () => <p>the overview</p> }));

const LAND = landNetwork(CHAIN.ETHEREUM).land;
const ID = "105312";
const PAGE = `/shop/token/${LAND}/${ID}/bids`;
const ON = { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": true };
const OTHER = `0x${"b2".repeat(20)}`;

let stolen = false;
/** The offers the node still lists: one that expired leaves them. */
let listed = true;
function mount(owner: (wallet: FakeWallet) => string, bidder: (wallet: FakeWallet) => string, path = PAGE, over: object = {}) {
  const wallet = fakeWallet({ chainId: 1 });
  setThirdwebSession({ token: "example-session-1", address: wallet.address });
  const bid = { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: latestOffChainMarketplace(CHAIN.ETHEREUM).address, bidder: bidder(wallet), seller: owner(wallet), price: MANA(8), contractAddress: LAND, tokenId: ID, chainId: 1, network: "ETHEREUM", expiresAt: Date.now() + 86_400_000, ...over };
  const routes: FakeRoute[] = [
    { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [nftRow({ tokenId: ID, name: "Parcel 12,-4", category: "parcel", contract: LAND, chainId: 1, owner: owner(wallet) })], total: 1 } }) },
    { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: listed ? [bid] : [], total: listed ? 1 : 0, page: 0, pages: 1, limit: 100 } } }) },
    { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: stolen } } }) },
  ];
  return mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes });
}

describe("when an email account opens the offers of a token on Ethereum", () => {
  beforeEach(() => {
    stolen = false;
    listed = true;
    resolved.fails = false;
    resetShopQueries();
    primeRemoteFlags(ON);
  });
  afterEach(() => {
    primeRemoteFlags(null);
    setThirdwebSession(null);
    vi.restoreAllMocks();
  });

  it("should accept one on its own token from its address", async () => {
    mount((wallet) => wallet.address, () => OTHER);
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    expect(screen.getByText("accepting b-1")).toBeInTheDocument();
  });

  it("should say that one of the older kind can't be accepted from this account, and open nothing for it", async () => {
    mount((wallet) => wallet.address, () => OTHER, `${PAGE}?bid=b-1`, { tradeId: undefined, tradeContractAddress: undefined, bidAddress: `0x${"b9".repeat(20)}` });
    const accept = await screen.findByRole("button", { name: "Accept" });
    expect(accept).toHaveAttribute("aria-disabled", "true");
    expect(accept).toHaveAccessibleDescription("This offer was made with an older version of the Marketplace, so it can't be accepted from this account.");
    expect(screen.queryByText("accepting b-1")).toBeNull();
  });

  it("should open the one its link names", async () => {
    mount((wallet) => wallet.address, () => OTHER, `${PAGE}?bid=b-1`);
    expect(await screen.findByText("accepting b-1")).toBeInTheDocument();
  });

  it("should cancel its own offer on somebody else's token from its address, and accept none", async () => {
    mount(() => OTHER, (wallet) => wallet.address);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.getByText("cancelling b-1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it.each([PAGE, `${PAGE}?bid=b-1`])("should offer to cancel its own offer on its own token, never to accept it (%s)", async (path) => {
    mount((wallet) => wallet.address, (wallet) => wallet.address, path);
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByText("accepting b-1")).toBeNull();
  });

  it.each([
    ["open the offer being accepted again, to see how it ends", "t-1", 1],
    ["offer no other one meanwhile", "t-2", 0],
  ])("should %s", async (_, offer, buttons) => {
    reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), { offer });
    onTestFinished(resetCancelledOffersForTests);
    mount((wallet) => wallet.address, () => OTHER);
    await screen.findByTestId("shop-token-bid");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    const status = screen.queryAllByRole("button", { name: "View status" });
    expect(status).toHaveLength(buttons);
    if (status[0]) fireEvent.click(status[0]);
    expect(screen.queryAllByText("accepting b-1")).toHaveLength(buttons);
  });

  it.each<[string, string, boolean, number]>([
    ["open the one being accepted from its link, to see how it ends", "t-1", false, 1],
    ["open it from its link once its token was reported as stolen too", "t-1", true, 1],
    ["open no other one from its link meanwhile", "t-2", false, 0],
    ["open no other one from its link on a reported token either", "t-2", true, 0],
  ])("should %s", async (_, offer, reported, opened) => {
    stolen = reported;
    reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), { offer });
    onTestFinished(resetCancelledOffersForTests);
    mount((wallet) => wallet.address, () => OTHER, `${PAGE}?bid=b-1`);
    await screen.findByTestId("shop-token-bid");
    if (reported) await screen.findByTestId("token-reported");
    if (opened) await screen.findByText("accepting b-1");
    await act(async () => {});
    expect(screen.queryAllByText("accepting b-1")).toHaveLength(opened);
  });

  it.each<[string, SendRecord["outcome"], number, "Accept" | "View status" | null]>([
    ["let the token go once the acceptance it left failed", "reverted", 0, "Accept"],
    ["let it go once another send took its place", "dropped", 0, "Accept"],
    ["keep it once that acceptance went through", "success", 0, null],
    ["keep it while that acceptance may go through", undefined, 0, "View status"],
    ["keep it when only an earlier try of the same acceptance failed", "reverted", -60_000, "View status"],
  ])("should %s", async (_, outcome, sent, button) => {
    onTestFinished(resetCancelledOffersForTests);
    const purchase = `1:action:acceptOffer:0x${"d1".repeat(20)}:${LAND.toLowerCase()}:${ID}:0x${"ab".repeat(32)}`;
    reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), { offer: "t-1", purchase });
    const record: SendRecord = { purchase, step: "buy", attempt: "a0", hash: `0x${"cd".repeat(32)}`, nonce: 1, maxFee: "1", sentAt: Date.now() + sent, outcome };
    vi.spyOn(pageRecords, "show").mockReturnValue([record]);
    mount((wallet) => wallet.address, () => OTHER);
    await screen.findByTestId("shop-token-bid");
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /^(Accept|View status)$/ }).map((b) => b.textContent)).toEqual(button ? [button] : []));
    await act(async () => {});
    expect(screen.queryAllByRole("button", { name: /^(Accept|View status)$/ }).map((b) => b.textContent)).toEqual(button ? [button] : []);
  });

  it("should open the one being accepted again after it expired, while it is still listed", async () => {
    reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), { offer: "t-1" });
    onTestFinished(resetCancelledOffersForTests);
    mount((wallet) => wallet.address, () => OTHER, PAGE, { expiresAt: Date.now() - 1 });
    fireEvent.click(await screen.findByRole("button", { name: "View status" }));
    expect(screen.getByText("accepting b-1")).toBeInTheDocument();
  });

  describe("and this browser keeps an acceptance of one that no row opens again", () => {
    const HASH = `0x${"cd".repeat(32)}` as const;
    const PURCHASE = `1:action:acceptOffer:0x${"d1".repeat(20)}:${LAND.toLowerCase()}:${ID}:0x${"ab".repeat(32)}`;
    let kept: SendRecord[] = [];
    const keep = (over: Partial<SendRecord> = {}) => {
      kept = [{ purchase: PURCHASE, step: "buy", attempt: "a0", hash: HASH, nonce: 1, maxFee: "1", sentAt: Date.now(), ...over }];
      vi.spyOn(pageRecords, "show").mockImplementation(() => kept);
    };
    const mined = (outcome: "success" | "reverted", over: Partial<SendRecord> = {}): Partial<SendRecord> => ({ outcome, block: "90", settledAt: Date.now(), ...over });
    const ownedBy = (owner: () => string) => onTestFinished(fakeChain({ contracts: { [LAND]: { abi: ERC721_ABI, answer: owner } } }));
    const notice = () => screen.findByTestId("shop-earlier-acceptance");
    const link = (box: HTMLElement) => within(box).getByRole("link", { name: "View transaction (opens in a new tab)" });
    /** Every read of the page has answered. */
    const settle = async () => {
      await screen.findByText(listed ? "8" : "There are no offers yet");
      await act(async () => {});
      await act(async () => {});
    };

    beforeEach(() => {
      listed = false;
    });

    it("should say that it may still go through, with its transaction", async () => {
      keep();
      mount((wallet) => wallet.address, () => OTHER);
      const box = await notice();
      expect(box).toHaveTextContent("You accepted an offer for this item, and it may still go through. Check the transaction to see how it ends.");
      expect(box).toHaveAttribute("data-tone", "warning");
      expect(link(box)).toHaveAttribute("href", expect.stringContaining(HASH));
    });

    it("should say that it went through once the token is somebody else's", async () => {
      keep(mined("success"));
      ownedBy(() => OTHER);
      mount(() => OTHER, () => OTHER);
      const box = await notice();
      expect(box).toHaveTextContent("You accepted an offer for this item, and it went through.");
      expect(box).toHaveAttribute("data-tone", "info");
      expect(link(box)).toHaveAttribute("href", expect.stringContaining(HASH));
    });

    it.each<[string, Partial<SendRecord>]>([
      ["it sold the token, which came back since", mined("success")],
      ["the network turned it down", mined("reverted")],
      ["it was never sent", { outcome: "refused" }],
      ["it was of an offer for another token", { purchase: PURCHASE.replace(`:${ID}:`, ":7:") }],
    ])("should say nothing when %s", async (_, over) => {
      keep(over);
      let wallet = OTHER;
      ownedBy(() => wallet);
      ({ address: wallet } = mount((w) => w.address, () => OTHER).wallet);
      await settle();
      expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull();
    });

    it("should say that it may still go through when the chain doesn't answer, and look again until it ends", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
      onTestFinished(() => void vi.useRealTimers());
      keep();
      ownedBy(() => OTHER);
      resolved.fails = true;
      mount((wallet) => wallet.address, () => OTHER);
      expect(await notice()).toHaveTextContent("it may still go through");
      resolved.fails = false;
      keep(mined("success"));
      await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
      expect(await notice()).toHaveTextContent("it went through");
    });

    it("should not go back to saying that it may still go through once it ended in a dialog", async () => {
      listed = true;
      keep();
      mount((wallet) => wallet.address, () => OTHER);
      await notice();
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      // It ends while the dialog is open, and the chain doesn't answer once it closes.
      keep(mined("success"));
      resolved.fails = true;
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Close it" }));
      expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull();
      await settle();
      expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull();
    });

    it("should stop saying that it may still go through once it ended, though the chain can't say how", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
      onTestFinished(() => void vi.useRealTimers());
      keep();
      ownedBy(() => OTHER);
      mount((wallet) => wallet.address, () => OTHER);
      expect(await notice()).toHaveTextContent("it may still go through");
      keep(mined("success"));
      resolved.fails = true;
      await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
      await waitFor(() => expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull());
      resolved.fails = false;
      await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
      expect(await notice()).toHaveTextContent("it went through");
    });

    it("should leave it to the row that opens it again", async () => {
      listed = true;
      keep();
      reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), { offer: "t-1", purchase: PURCHASE });
      onTestFinished(resetCancelledOffersForTests);
      mount((wallet) => wallet.address, () => OTHER);
      await screen.findByRole("button", { name: "View status" });
      await settle();
      expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull();
    });

    it("should say it beside other offers too, and not over a dialog", async () => {
      listed = true;
      keep();
      mount((wallet) => wallet.address, () => OTHER);
      await notice();
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      expect(screen.getByText("accepting b-1")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-earlier-acceptance")).toBeNull();
    });
  });

  it("should not open with the email trading switch off", async () => {
    primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false });
    const { router } = mount((wallet) => wallet.address, () => OTHER);
    expect(await screen.findByText("the overview")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/shop/overview");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });
});
