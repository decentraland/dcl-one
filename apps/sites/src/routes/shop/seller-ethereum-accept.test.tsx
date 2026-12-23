// @vitest-environment jsdom
// The offers page of a token on Ethereum, as an email account opens it: which dialog each press opens. What each dialog does
// is tested beside it (AcceptEthereumOffer.test.tsx, CancelEthereumOffer).
import "@/features/shop/test-setup";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { landNetwork } from "@shop/land/contracts";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";

import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MANA, nftRow, RECEIVED_BIDS } from "@/features/shop/market/fixtures";
import { reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "@/features/shop/market/store/cancelledOffers";
import { fakeWallet, type FakeRoute, type FakeWallet } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("@/features/shop/market/components/AcceptEthereumOffer", () => ({ AcceptEthereumOffer: ({ bid }: { bid: { id: string } }) => <p>accepting {bid.id}</p> }));
vi.mock("@/features/shop/market/components/CancelEthereumOffer", () => ({ CancelEthereumOffer: ({ bid }: { bid: { id: string } }) => <p>cancelling {bid.id}</p> }));
vi.mock("@/features/shop/discovery/pages/Overview", () => ({ default: () => <p>the overview</p> }));

const LAND = landNetwork(CHAIN.ETHEREUM).land;
const ID = "105312";
const PAGE = `/shop/token/${LAND}/${ID}/bids`;
const ON = { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": true };
const OTHER = `0x${"b2".repeat(20)}`;

function mount(owner: (wallet: FakeWallet) => string, bidder: (wallet: FakeWallet) => string, path = PAGE, over: object = {}) {
  const wallet = fakeWallet({ chainId: 1 });
  setThirdwebSession({ token: "example-session-1", address: wallet.address });
  const bid = { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: latestOffChainMarketplace(CHAIN.ETHEREUM).address, bidder: bidder(wallet), seller: owner(wallet), price: MANA(8), contractAddress: LAND, tokenId: ID, chainId: 1, network: "ETHEREUM", expiresAt: Date.now() + 86_400_000, ...over };
  const routes: FakeRoute[] = [
    { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [nftRow({ tokenId: ID, name: "Parcel 12,-4", category: "parcel", contract: LAND, chainId: 1, owner: owner(wallet) })], total: 1 } }) },
    { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [bid], total: 1, page: 0, pages: 1, limit: 100 } } }) },
  ];
  return mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes });
}

describe("when an email account opens the offers of a token on Ethereum", () => {
  beforeEach(() => primeRemoteFlags(ON));
  afterEach(() => {
    primeRemoteFlags(null);
    setThirdwebSession(null);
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
    reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: LAND, tokenId: ID }), offer);
    onTestFinished(resetCancelledOffersForTests);
    mount((wallet) => wallet.address, () => OTHER);
    await screen.findByTestId("shop-token-bid");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    const status = screen.queryAllByRole("button", { name: "View status" });
    expect(status).toHaveLength(buttons);
    if (status[0]) fireEvent.click(status[0]);
    expect(screen.queryAllByText("accepting b-1")).toHaveLength(buttons);
  });

  it("should not open with the email trading switch off", async () => {
    primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false });
    const { router } = mount((wallet) => wallet.address, () => OTHER);
    expect(await screen.findByText("the overview")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/shop/overview");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });
});
