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
import { PrimaryListModal } from "@/features/shop/seller/components/PrimaryListModal";
import { setShopClient } from "@shop/api/document-client";
import { COLLECTION_V2_ABI, latestOffChainMarketplace, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { SIGNATURES_ABI } from "@shop/market/lib/signatureKeys";
import type { PublishableItem } from "@shop/market/collections";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { StoryShell } from "./market-test-harness";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const HASH = `0x${"e".repeat(64)}`;
const ITEM = { contractAddress: BOOK.collection, itemId: "7", tradeId: "trade-7" };

const RECORD: PublishableItem = {
  id: "i7",
  collectionId: "col-1",
  collectionName: "Neon Nights",
  contractAddress: ITEM.contractAddress,
  blockchainItemId: ITEM.itemId,
  name: "Neon Jacket",
  category: "upper_body",
  rarity: "epic",
  thumbnail: "",
  type: "wearable",
  isPublished: true,
  isApproved: true,
  totalSupply: 990,
  maxSupply: 1000,
  remainingSupply: 10,
  minters: [],
};

const ROW = { source: "native", acquisition: "trade", listingType: "primary", tradeId: ITEM.tradeId, contractAddress: ITEM.contractAddress, itemId: ITEM.itemId, name: "Neon Jacket", network: "MATIC", chainId: 137, category: "wearable", rarity: "epic", creator: BOOK.collection, thumbnail: "", priceCredits: 15, available: 10 };

const Gone = () => <output data-testid="gone">{String(useCancelledHere(ITEM.tradeId))}</output>;

type Relay = { status?: number; body: unknown } | "drops" | "hangs";
const SENT: Relay = { body: { ok: true, txHash: HASH } };

/** The dialog over a listing the account signed at 15 Credits, `over` it as the Shop answers it. `refusesListings`: how many times the Shop turns the new one down. */
async function open(who: "web3" | "web2", opts: { over?: (trade: TradeCreation) => object; relay?: Relay; reads?: number[]; pending?: boolean; minter?: boolean; refusesListings?: number; listingHangs?: boolean; losesAnswer?: "listed" | "nothing"; live?: () => object[]; signer?: false; signedOut?: boolean; cancelled?: () => boolean; now?: () => number; again?: { wallet: ReturnType<typeof fakeWallet>; made: TradeCreation } } = {}) {
  const wallet = opts.again?.wallet ?? fakeWallet();
  const made = opts.again?.made ?? await createPrimaryUsdPeggedListing(
    { provider: wallet, review: reviewAttempt(), item: { contractAddress: ITEM.contractAddress, itemId: ITEM.itemId, chainId: CHAIN.POLYGON }, usdCents: 150, expiresAtMs: Date.now() + 86_400_000, uses: 10 },
    { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
  );
  wallet.signed.length = 0;
  const answer = { ...made, id: ITEM.tradeId, contract: MARKET, ...opts.over?.(made) } as Trade;
  let reads = 0;
  let refusals = opts.refusesListings ?? 0;
  const published: { received: { amount: string }[] }[] = [];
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
      { method: "GET", path: /^\/v3\/catalog\/unified$/, reply: () => ({ body: { data: opts.live?.() ?? [], total: 1 } }) },
      {
        method: "POST",
        path: /^\/v1\/trades$/,
        reply: (request) => {
          if (opts.listingHangs) return new Promise<never>(() => {});
          if (opts.losesAnswer) {
            if (opts.losesAnswer === "listed") published.push(request.body as (typeof published)[number]);
            throw new TypeError("Failed to fetch");
          }
          if (refusals-- > 0) return { status: 400, body: { ok: false, message: "not now" } };
          published.push(request.body as (typeof published)[number]);
          return { status: 201, body: { ok: true, data: { ...(request.body as object), id: "trade-8", contract: MARKET } } };
        },
      },
    ],
    { signer: opts.signedOut ? null : wallet.address },
  );
  setShopClient(shop.client);
  onTestFinished(() => setShopClient(null));
  onTestFinished(fakeChain({ contracts: { [MARKET]: { abi: [...MARKETPLACE_ABI, ...SIGNATURES_ABI], answer: (fn) => (fn === "cancelledSignatures" && opts.cancelled ? opts.cancelled() : 0n) }, [ITEM.contractAddress]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? opts.minter !== false : 0n) } }, pending: opts.pending ? new Set([HASH]) : undefined }));
  const relayed = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!new URL(String(url), "http://x").pathname.endsWith("/transactions")) throw new Error(`unexpected fetch ${url}`);
    relayed(String(init?.body));
    const relay = opts.relay ?? SENT;
    if (relay === "hangs") return new Promise<never>(() => {});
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
        <StoryShell who={who} wallet={wallet} host={{ provider: () => (opts.signer === false ? null : provider) as never }}>
          <PrimaryListModal item={RECORD} edit={{ tradeId: ITEM.tradeId, credits: 15 }} chainId={CHAIN.POLYGON} onUnsure={onUnsure} onClose={onClose} now={opts.now} wait={{ ...noWait, pollMs: 20 }} />
          <Gone />
        </StoryShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { wallet, made, relayed, published, onClose, onUnsure };
}

const update = async (credits = "25") => {
  fireEvent.change(await screen.findByLabelText("Price"), { target: { value: credits } });
  const button = await screen.findByRole("button", { name: "Update price" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
const gone = () => screen.getByTestId("gone").textContent;

const unread = () => {
  throw new Error("rpc down");
};
const UNSURE = /We couldn't confirm that your current listing was taken down/;
const AGAIN = /We couldn't confirm (that your current listing|your last try)/;
const SLOW = "Still working on it. This can take a few minutes — you can keep this open.";
const LISTED = "Neon Jacket · Listed for 25 Credits · 10 available.";
const REFUSED: Relay = { status: 503, body: { ok: false, message: "no", error: "unknown", code: "unknown", not_sent: true } };

describe("a creator edits the price of their item", () => {
  beforeEach(() => act(() => resetConfirmedForTests()));

  it.each(["web3", "web2"] as const)("takes the old listing down, then publishes the new price, with no fee: %s", async (who) => {
    const { wallet, relayed, published } = await open(who);
    const dialog = await screen.findByRole("dialog", { name: "Edit price" });
    expect(dialog).toHaveTextContent("We’ll take down the current listing and publish it again at the new price.");
    expect(await screen.findByLabelText("Price")).toHaveValue("15");
    expect(gone()).toBe("false");
    await update();
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect(screen.getByRole("dialog", { name: "Your price is updated" }).textContent).not.toMatch(/wallet/i);
    expect([wallet.sent.length, relayed.mock.calls.length, published.length]).toEqual([0, 1, 1]);
    expect(BigInt(published[0]!.received[0]!.amount)).toBe(2_500_000_000_000_000_000n);
    expect(gone()).toBe("true");
  });

  it("asks for nothing while the price is the same or not a whole number", async () => {
    const { relayed } = await open("web3");
    const price = await screen.findByLabelText("Price");
    const button = () => screen.getByRole("button", { name: "Update price" });
    for (const value of ["16", "12"]) {
      fireEvent.change(price, { target: { value } });
      await waitFor(() => expect(button()).toBeEnabled());
    }
    for (const value of ["15", "2.5", ""]) {
      fireEvent.change(price, { target: { value } });
      expect(button()).toBeDisabled();
      fireEvent.submit(price.closest("form")!);
    }
    expect(relayed).not.toHaveBeenCalled();
  });

  it("signs nothing when the listing isn't the one on the page any more", async () => {
    const { wallet, relayed } = await open("web3", { over: () => ({ status: "sold" }) });
    expect(await screen.findByTestId("edit-price-blocked")).toHaveTextContent("This listing is already gone.");
    expect(screen.queryByRole("button", { name: "Update price" })).toBeNull();
    expect([wallet.signed.length, relayed.mock.calls.length]).toEqual([0, 0]);
  });

  it("asks before it pays the fee of taking the old listing down, and then publishes", async () => {
    const { wallet, published } = await open("web3", { relay: REFUSED });
    await update();
    expect(await screen.findByTestId("edit-price-pays")).toHaveTextContent("The cancellation with no network fee isn't available right now, and nothing was sent. You can wait, or send it now from your wallet and pay the network fee.");
    expect([wallet.sent.length, published.length]).toEqual([0, 0]);
    await payTheFee();
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([wallet.sent.length, published.length]).toEqual([1, 1]);
  });

  it("offers an email account no fee and no word of a wallet, and publishes nothing", async () => {
    const { wallet, published } = await open("web2", { relay: REFUSED });
    await update();
    expect(await screen.findByRole("alert")).toHaveTextContent("Removing it with no network fee isn't available right now.");
    expect(screen.getByRole("dialog").textContent).not.toMatch(/wallet/i);
    expect([wallet.sent.length, published.length, gone()]).toEqual([0, 0, "false"]);
    expect(screen.getByRole("button", { name: "Update price" })).toBeEnabled();
  });

  it.each<[string, { relay?: Relay; pending?: boolean }]>([
    ["the network hasn't confirmed it", { pending: true }],
    ["the relay never answered", { relay: "drops" }],
  ])("publishes nothing and takes no other try while the old listing may be down: %s", async (_, opts) => {
    const { onUnsure, published } = await open("web3", { ...opts, cancelled: unread });
    await update();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm that your current listing was taken down, so the new price wasn't published. Check before trying again.");
    expect(onUnsure).toHaveBeenCalledOnce();
    expect([published.length, gone()]).toEqual([0, "false"]);
    fireEvent.change(screen.getByLabelText("Price"), { target: { value: "30" } });
    expect(screen.getByRole("button", { name: "Update price" })).toBeDisabled();
  });

  it("warns of an earlier removal that may still go through, and goes on only when asked", async () => {
    const { wallet, made } = await open("web3", { relay: REFUSED, cancelled: unread });
    await update();
    await screen.findByTestId("edit-price-pays");
    wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await payTheFee();
    await screen.findByText(UNSURE);
    cleanup();
    const { relayed, published } = await open("web3", { again: { wallet, made } });
    await update();
    expect(await screen.findByTestId("edit-price-warned")).toHaveTextContent("We couldn't confirm your last try.");
    expect([relayed.mock.calls.length, published.length]).toEqual([0, 0]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
  });

  it("says that the item is off sale when the new price isn't published, and puts it back without another removal", async () => {
    const { relayed, published } = await open("web3", { refusesListings: 1 });
    await update();
    expect(await screen.findByTestId("edit-price-down")).toHaveTextContent("Your current listing was taken down, but the new price couldn't be published yet. Try again to put your item back on sale.");
    expect(screen.getAllByRole("alert").map((box) => box.textContent)).toEqual([screen.getByTestId("edit-price-down").textContent]);
    expect(screen.getByTestId("edit-price-down").textContent).toMatch(/back on sale\.$/);
    expect([published.length, gone()]).toEqual([0, "true"]);
    const again = screen.getByRole("button", { name: "Put on sale" });
    await waitFor(() => expect(again).toBeEnabled());
    fireEvent.click(again);
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([relayed.mock.calls.length, published.length]).toEqual([1, 1]);
  });

  it("adds why the new price wasn't published, in the same box, only when that says what to do", async () => {
    await open("web3", { signedOut: true });
    await update();
    expect(await screen.findByTestId("edit-price-down")).toHaveTextContent(/Try again to put your item back on sale\. Sign in to continue\.$/);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("ends the wait once a read shows the old listing gone, and offers to put the item back on sale", async () => {
    let answer: () => boolean = unread;
    const { published, relayed } = await open("web3", { relay: "drops", cancelled: () => answer() });
    await update();
    await screen.findByText(UNSURE);
    answer = () => true;
    fireEvent.click(await screen.findByRole("button", { name: "Put on sale" }));
    expect(gone()).toBe("true");
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([relayed.mock.calls.length, published.length]).toEqual([1, 1]);
  });

  it.each<[string, { relay?: Relay; pending?: boolean }]>([
    ["with no answer", { relay: "drops" }],
    ["not confirmed", { pending: true }],
  ])("lets another try go while the old listing is still live, once the earlier one had its time: %s", async (_, opts) => {
    let answer: () => boolean = unread;
    let late = 0;
    const { published } = await open("web3", { ...opts, cancelled: () => answer(), now: () => Date.now() + late });
    await update();
    await screen.findByText(UNSURE);
    expect(screen.getByRole("button", { name: "Update price" })).toBeDisabled();
    answer = () => false;
    late = 3 * 60_000;
    await act(() => new Promise((done) => setTimeout(done, 150)));
    expect(screen.getByText(UNSURE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update price" })).toBeDisabled();
    late = 5 * 60_000;
    await waitFor(() => expect(screen.getByRole("button", { name: "Update price" })).toBeEnabled());
    expect(screen.queryByText(UNSURE)).toBeNull();
    expect([published.length, gone()]).toEqual([0, "false"]);
    // The next press never publishes over a listing it didn't see come down.
    fireEvent.click(screen.getByRole("button", { name: "Update price" }));
    expect(await screen.findByText(AGAIN)).toBeInTheDocument();
    expect([published.length, gone()]).toEqual([0, "false"]);
  });

  it.each(["web3", "web2"] as const)("offers to put the item back on sale when an earlier removal lands and makes the next one fail: %s", async (who) => {
    let live = true;
    let late = 0;
    const opts: Parameters<typeof open>[1] = { relay: "drops", cancelled: () => !live, now: () => Date.now() + late };
    const { published, relayed } = await open(who, opts);
    await update();
    await screen.findByText(UNSURE);
    late = 5 * 60_000;
    await waitFor(() => expect(screen.getByRole("button", { name: "Update price" })).toBeEnabled());
    live = false;
    opts!.relay = { status: 400, body: { ok: false, message: "reverted", error: "invalid_transaction", code: "invalid_transaction", not_sent: true } };
    fireEvent.click(screen.getByRole("button", { name: "Update price" }));
    expect(await screen.findByTestId("edit-price-down")).toBeInTheDocument();
    expect([published.length, gone()]).toEqual([0, "true"]);
    const removals = relayed.mock.calls.length;
    const again = screen.getByRole("button", { name: "Put on sale" });
    await waitFor(() => expect(again).toBeEnabled());
    fireEvent.click(again);
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([relayed.mock.calls.length, published.length]).toEqual([removals, 1]);
  });

  it.each(["web3", "web2"] as const)("waits to know whether the new price is out when the Shop's answer is lost, and ends on the one that is: %s", async (who) => {
    let rows: object[] = [ROW];
    const { published, onUnsure } = await open(who, { losesAnswer: "listed", live: () => rows });
    await update();
    expect(await screen.findByTestId("edit-price-unanswered")).toHaveTextContent("we couldn't tell whether the new price was published");
    expect(screen.queryByRole("button", { name: /sale|price/i })).toBeNull();
    expect(screen.queryByTestId("edit-price-down")).toBeNull();
    // The page is told in an effect, which can run after the text is on screen.
    await waitFor(() => expect(onUnsure).toHaveBeenCalled());
    // The Shop can still answer with the listing that was taken down.
    await act(() => new Promise((done) => setTimeout(done, 100)));
    expect(screen.getByTestId("edit-price-unanswered")).toBeInTheDocument();
    rows = [{ ...ROW, tradeId: "trade-8", priceCredits: 25 }];
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect(published).toHaveLength(1);
  });

  it("offers to publish again once an answer was lost and the Shop still has no new listing", async () => {
    let late = 0;
    const opts: Parameters<typeof open>[1] = { losesAnswer: "nothing", live: () => [], now: () => Date.now() + late };
    const { published, relayed } = await open("web3", opts);
    await update();
    await screen.findByTestId("edit-price-unanswered");
    late = 61_000;
    expect(await screen.findByTestId("edit-price-down")).toBeInTheDocument();
    opts!.losesAnswer = undefined;
    fireEvent.click(screen.getByRole("button", { name: "Put on sale" }));
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([relayed.mock.calls.length, published.length]).toEqual([1, 1]);
  });

  it("says that a removal the network rejected left the price as it was", async () => {
    const { published } = await open("web3", { pending: true, cancelled: unread });
    await update();
    await screen.findByText(UNSURE);
    onTestFinished(fakeChain({ contracts: {}, reverted: new Set([HASH]) }));
    expect(await screen.findByText("We couldn't take your current listing down, so the price didn't change. Try again.")).toBeInTheDocument();
    expect([published.length, gone()]).toEqual([0, "false"]);
  });

  it("enables sales for the collection between the two steps when they aren't", async () => {
    const { published, relayed } = await open("web3", { minter: false });
    await update();
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect([relayed.mock.calls.length, published.length]).toEqual([2, 1]);
  });

  it("tells an email account whose signer isn't here to sign in, and never of a wallet", async () => {
    await open("web2", { signer: false });
    expect(await screen.findByTestId("shop-wallet-required")).toHaveTextContent("Sign in again to continue.");
    expect(screen.getByRole("dialog").textContent).not.toMatch(/wallet/i);
  });

  it("tells an account that signed in with a wallet that it needs it", async () => {
    await open("web3", { signer: false });
    expect(await screen.findByTestId("shop-wallet-required")).toHaveTextContent(/^Changing the price needs a web3 wallet to sign for 0x/);
  });

  it("tells the seller which of the two steps they are in, and when the wallet asks for something", async () => {
    const { wallet, published } = await open("web3");
    const real = wallet.request.bind(wallet);
    const asked: { primaryType: string; confirm: () => void }[] = [];
    wallet.request = (async (args: { method: string; params?: unknown[] }) => {
      if (args.method !== "eth_signTypedData_v4") return real(args as never);
      await new Promise<void>((confirm) => asked.push({ primaryType: JSON.parse((args.params as [string, string])[1]).primaryType, confirm }));
      return real(args as never);
    }) as typeof wallet.request;
    await update();
    await waitFor(() => expect(asked).toHaveLength(1));
    const step = screen.getByTestId("edit-price-step");
    expect(step).toHaveTextContent("First, confirm the removal of your current price…");
    expect(step).toHaveTextContent("1/2");
    expect(screen.queryByRole("button")).toBeNull();
    act(() => asked[0]!.confirm());
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(screen.getByTestId("edit-price-step")).toHaveTextContent("Almost done! Confirm your new price…");
    expect(screen.getByTestId("edit-price-step")).toHaveTextContent("2/2");
    expect(published).toHaveLength(0);
    act(() => asked[1]!.confirm());
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent(LISTED);
    expect(asked.map((a) => a.primaryType)).toEqual(["MetaTransaction", "Trade"]);
    // The coin is drawn, not read: the price is heard once.
    expect(screen.getByTestId("shop-primary-listed").querySelector("img")).toHaveAttribute("alt", "");
  });

  it("explains the edit in one info box, which goes once the old listing is down", async () => {
    await open("web3", { refusesListings: 1 });
    expect(await screen.findByRole("note")).toHaveTextContent(/^Set a new price for your item\./);
    await update();
    await screen.findByTestId("edit-price-down");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it.each([
    ["web3", "Removing your current price…", "1/2", { relay: "hangs" }],
    ["web2", "Removing your current price…", "1/2", { relay: "hangs" }],
    ["web3", "Publishing your new price…", "2/2", { listingHangs: true }],
    ["web2", "Publishing your new price…", "2/2", { listingHangs: true }],
  ] as const)("says that a step may take a while after 20 seconds: %s, %s", async (who, text, count, opts) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    await open(who, opts);
    await update();
    await waitFor(() => expect(screen.getByTestId("edit-price-step")).toHaveTextContent(`${text}${count}`));
    // The step's own timer starts once its screen settles.
    await act(async () => {});
    act(() => void vi.advanceTimersByTime(15_000));
    expect(screen.queryByText(SLOW)).toBeNull();
    act(() => void vi.advanceTimersByTime(5_000));
    expect(screen.getByText(SLOW)).toBeInTheDocument();
  });

  it("doesn't say so while the wallet waits for the seller", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const { wallet } = await open("web3");
    const real = wallet.request.bind(wallet);
    wallet.request = (async (args: { method: string }) => (args.method === "eth_signTypedData_v4" ? new Promise<never>(() => {}) : real(args as never))) as typeof wallet.request;
    await update();
    await screen.findByText("First, confirm the removal of your current price…");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.queryByText(SLOW)).toBeNull();
  });
});
