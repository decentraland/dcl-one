// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { landChainId } from "@/data/lib/shop/land-chain";
import { landNetwork } from "@shop/land/contracts";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { ManaWei } from "@shop/model/money";
import type { EthereumPayListing, EthereumPayProps } from "../components/EthereumPay";
import type { SendRecord } from "../../market/ethereum/records";
import { purchaseKey, type EthereumPurchase } from "../../market/ethereum/venue";

const MANA_TOKEN = `0x${"0f".repeat(20)}`;
// Its own for each test: what a page has seen of an account stays known to it.
const wallet = vi.hoisted(() => ({ account: "" }));
let accounts = 0;
const CHAIN = landChainId() as EthereumChainId;
const capability = vi.hoisted(() => ({ on: true }));
vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => capability.on }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: wallet.account }) }));
const fetchTrade = vi.hoisted(() => vi.fn());
vi.mock("../../market/lib/trades", async (original) => ({ ...(await original<object>()), fetchTrade }));
const dialog = vi.hoisted(() => ({ props: null as EthereumPayProps | null }));
vi.mock("../components/EthereumPay", () => ({
  default: (props: EthereumPayProps) => {
    dialog.props = props;
    return props.open ? <button onClick={props.onClose}>close the purchase</button> : <span>following</span>;
  },
}));

const { useEthereumPay } = await import("./useEthereumPay");

const ITEM = { name: "Parcel 1,2", kind: "LAND" };
const legacy: EthereumPayListing = { tradeId: null, chainId: CHAIN, contractAddress: landNetwork(CHAIN).land, tokenId: "42", price: 5n as ManaWei, quoted: 5n as ManaWei, orderId: "order-1", marketplaceAddress: LEGACY_MARKETPLACE[CHAIN]!.address };

function Page({ listing, onRead }: { listing: EthereumPayListing | null; onRead(): void }) {
  const pay = useEthereumPay({ listing, item: ITEM, subject: "This LAND", onRead });
  return (
    <>
      <button onClick={pay.open}>{pay.offered ? (pay.underWay ? "view" : "buy") : "nothing"}</button>
      {pay.dialog}
    </>
  );
}

function show(listing: EthereumPayListing | null) {
  const onRead = vi.fn();
  const client = new QueryClient();
  const tree = (now: EthereumPayListing | null) => (
    <QueryClientProvider client={client}>
      <Page listing={now} onRead={onRead} />
    </QueryClientProvider>
  );
  const view = render(tree(listing));
  return { onRead, again: (now: EthereumPayListing | null) => view.rerender(tree(now)) };
}

/** What this browser keeps of `purchase`. At the real time: the page's store reads that clock, not the tests' fixed one. */
function keep(purchase: EthereumPurchase, outcome?: SendRecord["outcome"], onItsWay?: EthereumPurchase) {
  const now = vi.getRealSystemTime();
  const record = (of: EthereumPurchase, nonce: number, ended?: SendRecord["outcome"]) => ({
    purchase: purchaseKey(of, CHAIN),
    step: "buy",
    attempt: "a",
    hash: `0x${String(nonce).repeat(64)}`,
    nonce,
    maxFee: "1",
    sentAt: now,
    ...(ended ? { outcome: ended, settledAt: now, block: "1" } : {}),
  });
  localStorage.setItem(`dcl:shop:eth-sends:v1:${wallet.account}`, JSON.stringify([record(purchase, 1, outcome), ...(onItsWay ? [record(onItsWay, 2)] : [])]));
}
const order = (tokenId = "42"): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: legacy.contractAddress, tokenId, price: "5", chainId: CHAIN }, item: ITEM });

describe("useEthereumPay", () => {
  beforeEach(() => {
    localStorage.clear();
    wallet.account = `0x${(++accounts).toString(16).padStart(40, "0")}`;
    capability.on = true;
    dialog.props = null;
    fetchTrade.mockReset();
  });

  it("should offer the purchase only where the page can send it", () => {
    show(legacy);
    expect(screen.getByText("buy")).toBeInTheDocument();
  });

  it.each([
    ["the account can't send on Ethereum", false, legacy],
    ["the listing is on another chain", true, { ...legacy, chainId: 137 }],
    ["nothing is on sale", true, null],
  ])("should offer nothing and load nothing when %s", (_when, on, listing) => {
    capability.on = on;
    keep(order());
    show(listing);
    expect(screen.getByText("nothing")).toBeInTheDocument();
    expect(screen.queryByText("following")).not.toBeInTheDocument();
    expect(fetchTrade).not.toHaveBeenCalled();
  });

  it("should load the dialog only once it opens, and read the page again only after it bought", async () => {
    const { onRead } = show(legacy);
    expect(dialog.props).toBeNull();
    fireEvent.click(screen.getByText("buy"));
    fireEvent.click(await screen.findByText("close the purchase"));
    expect(onRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("buy"));
    await screen.findByText("close the purchase");
    act(() => dialog.props!.onBought());
    expect(onRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("close the purchase"));
    expect(onRead).toHaveBeenCalledOnce();
  });

  it.each([
    ["the page loses its listing", () => null],
    [
      "the switch goes off",
      () => {
        capability.on = false;
        return legacy;
      },
    ],
  ])("should keep an open dialog on its listing when %s", async (_when, change) => {
    const { again } = show(legacy);
    fireEvent.click(screen.getByText("buy"));
    await screen.findByText("close the purchase");
    const listing = change();
    again(listing);
    expect(screen.getByText("close the purchase")).toBeInTheDocument();
    expect(dialog.props).toMatchObject({ listing: legacy, gone: listing === null });
    fireEvent.click(screen.getByText("close the purchase"));
    expect(screen.queryByText("close the purchase")).not.toBeInTheDocument();
  });

  it("should show a purchase on its way, and read the page at once when it ends with the dialog closed", async () => {
    keep(order());
    const { onRead } = show(legacy);
    expect(screen.getByText("view")).toBeInTheDocument();
    await screen.findByText("following");
    expect(dialog.props).toMatchObject({ open: false, underWay: true });
    act(() => dialog.props!.onBought());
    expect(onRead).toHaveBeenCalledOnce();
  });

  it.each([
    ["it ended", () => keep(order(), "success")],
    ["it is another token's", () => keep(order("43"))],
  ])("should offer a new purchase when what this browser keeps isn't on its way: %s", (_when, given) => {
    given();
    show(legacy);
    expect(screen.getByText("buy")).toBeInTheDocument();
  });

  it("should offer a new purchase of a token whose last one ended while another token's is on its way", () => {
    keep(order(), "success", order("43"));
    show(legacy);
    expect(screen.getByText("buy")).toBeInTheDocument();
  });

  describe("when the listing is a trade", () => {
    const listing: EthereumPayListing = { ...legacy, tradeId: "trade-1", marketplaceAddress: null };
    const trade = {
      id: "trade-1",
      chainId: CHAIN,
      contract: `0x${"c".repeat(40)}`,
      signature: `0x${"5".repeat(130)}`,
      sent: [{ assetType: 3, contractAddress: legacy.contractAddress, tokenId: "42", extra: "" }],
      received: [{ assetType: 1, contractAddress: MANA_TOKEN, amount: "5", extra: "", beneficiary: MANA_TOKEN }],
    };
    const bought = { kind: "trade", trade, item: ITEM } as unknown as EthereumPurchase;

    it("should not read it while this browser keeps nothing on its way", () => {
      keep(order("43"), "success");
      show(listing);
      expect(screen.getByText("buy")).toBeInTheDocument();
      expect(fetchTrade).not.toHaveBeenCalled();
    });

    it("should read it to know its purchase when something is on its way", async () => {
      keep(bought);
      fetchTrade.mockResolvedValue(trade);
      show(listing);
      await waitFor(() => expect(screen.getByText("view")).toBeInTheDocument());
      expect(fetchTrade).toHaveBeenCalledExactlyOnceWith("trade-1");
    });

    it("should not take another token's trade for it", async () => {
      keep(bought);
      fetchTrade.mockResolvedValue({ ...trade, sent: [{ ...trade.sent[0], tokenId: "43" }] });
      show(listing);
      await waitFor(() => expect(fetchTrade).toHaveBeenCalled());
      // Once its answer is in.
      await act(async () => {});
      await act(async () => {});
      expect(screen.getByText("buy")).toBeInTheDocument();
    });
  });
});
