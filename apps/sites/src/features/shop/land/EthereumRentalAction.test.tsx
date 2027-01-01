// @vitest-environment jsdom
// What an email account that rents out its LAND does from the LAND's page. What is sent is tested over a chain in
// market/ethereum/actions.test.ts: here, what the page hands the store, and what it shows of it.
import "../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const s = vi.hoisted(() => ({ on: true, view: {} as Record<string, unknown>, seen: [] as unknown[], held: null as unknown, asked: [] as unknown[] }));
vi.mock("../market/ethereum/capability", () => ({ useEthereumByEmail: () => s.on, holdWallet: () => {}, ethereumWalletNow: () => null }));
vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("../market/ethereum/useEthereumPurchase", async (original) => ({
  ...(await original<object>()),
  useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), purchase ? s.view : { ...s.view, review: null, send: null, done: null, funds: "checking" }),
}));
vi.mock("../market/ethereum/chain", async (original) => ({ ...(await original<object>()), headBlock: async () => 100n }));
vi.mock("../market/ethereum/venue", async (original) => ({
  ...(await original<object>()),
  rentedAssetAt: async (...args: unknown[]) => {
    s.asked.push(args);
    if (s.held instanceof Error) throw s.held;
    return s.held;
  },
}));

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import type { RentalListing } from "@shop/land/rentalTerms";
import { marketplaceOn } from "../market/testing-flags";
import { estateResult, NET, OWNER, parcelResult, rentalListing, saleOrder, sampleTiles, TENANT } from "./fixtures";
import EthereumRentalAction from "./EthereumRentalAction";
import { stubClient, type Answer } from "./testkit";
import { LandPage, ShopHarness, type SessionKind } from "./testkit-react";

const NOW = BigInt(Math.floor(Date.now() / 1000));
const OVER = NOW - 86_400n;
const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
let did: Record<"refresh" | "confirm" | "confirmFee", ReturnType<typeof vi.fn>>;
const show = (over: Record<string, unknown> = {}) => {
  s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: ["take-back"] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, ...did, ...over };
};
const handed = () => s.seen.filter(Boolean).at(-1);

const ended = (over: Partial<RentalListing> = {}) => rentalListing({ status: "executed", tenant: TENANT, startedAt: Date.now() - 8 * 86_400_000, rentedDays: 7, ...over });
const open = (over: Partial<RentalListing> = {}) => rentalListing({ status: "open", nonces: ["0", "0", "4"], ...over });
const inContract = (rental: RentalListing) => parcelResult({ owner: NET.rentals, rental });

function manage(result: ReturnType<typeof parcelResult>, { session = "web2" as SessionKind, answers = {} as Record<string, Answer>, retries = 1, host = {} as Partial<ShopWalletHost> } = {}) {
  const client = stubClient({ "GET /shop-api/v1/nfts": { body: { data: [result], total: 1 } }, ...answers });
  const queries = new QueryClient();
  const page = () => (
    <QueryClientProvider client={queries}>
    <ShopHarness session={session} account={OWNER} host={host} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}`} route="/shop/token/:contractAddress/:tokenId">
      <LandPage client={client} loadTiles={async () => ({ tiles: sampleTiles(), lastModified: null })} timing={{ poll: { retries, delayMs: 0 } }} />
    </ShopHarness>
    </QueryClientProvider>
  );
  const view = render(page());
  return { again: () => view.rerender(page()) };
}
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

beforeEach(() => {
  did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) };
  Object.assign(s, { on: true, seen: [], asked: [], held: { lessor: OWNER.toLowerCase(), until: OVER, index: 4n, time: NOW } });
  show();
});

describe("when an email account manages a LAND it rents out", () => {
  it("should claim it back once its rental is over, at the fee it shows", async () => {
    const result = inContract(ended());
    manage(result);
    await press("Claim Parcel");
    const dialog = within(await screen.findByTestId("shop-claim-confirm"));
    expect(dialog.getByTestId("shop-claim-fee")).toHaveTextContent("Network feeabout 0.0001 ETH · up to 0.0002 ETH");
    expect(s.asked).toEqual([[{ contract: NET.land, tokenId: BigInt(result.nft.tokenId), lessor: OWNER }, 1, 100n, expect.any(Function)]]);
    expect(handed()).toEqual({
      kind: "action",
      chainId: 1,
      action: { name: "takeBack", args: { lessor: OWNER.toLowerCase(), contract: NET.land.toLowerCase(), tokenId: BigInt(result.nft.tokenId), until: OVER } },
      item: { name: "Parcel 12,-4", kind: "LAND", image: undefined },
    });
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Claim back" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should call an Estate one", async () => {
    manage({ ...estateResult({ owner: NET.rentals, rental: ended({ category: "estate", contractAddress: NET.estate }) }) });
    await press("Claim Estate");
    expect(await screen.findByRole("dialog", { name: /Claim Estate back/ })).toBeInTheDocument();
    expect(handed()).toMatchObject({ action: { name: "takeBack", args: { contract: NET.estate.toLowerCase() } }, item: { kind: "Estate" } });
  });

  it("should remove its open listing, by the index it was signed at, and say it can also be left to end", async () => {
    manage(parcelResult({ rental: open() }));
    await press("Remove rent listing");
    const dialog = within(await screen.findByTestId("shop-remove-rental-confirm"));
    expect(dialog.getByTestId("shop-remove-rental-expires")).toHaveTextContent(/the listing ends by itself on .*, at no cost\./);
    expect(handed()).toMatchObject({ action: { name: "withdrawRental", args: { lessor: OWNER.toLowerCase(), index: 4n, until: OVER } } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it.each<[string, "Claim Parcel" | "Remove rent listing", object, RegExp]>([
    ["the LAND is back already", "Claim Parcel", { lessor: null }, /isn't in a rental of yours/],
    ["somebody else rents it out", "Claim Parcel", { lessor: TENANT }, /isn't in a rental of yours/],
    ["its rental isn't over by the chain's clock", "Claim Parcel", { until: NOW + 60n }, /is rented until/],
    ["its last second isn't over", "Claim Parcel", { until: NOW }, /is rented until/],
    ["somebody rented it since, or it was removed", "Remove rent listing", { index: 5n }, /isn't open anymore/],
  ])("should send nothing and say why when %s", async (_, button, held, why) => {
    s.held = { lessor: OWNER.toLowerCase(), until: OVER, index: 4n, time: NOW, ...held };
    manage(button === "Remove rent listing" ? parcelResult({ rental: open() }) : inContract(ended()));
    await press(button);
    expect(await screen.findByTestId(/-blocked$/)).toHaveTextContent(why);
    expect(handed()).toBeUndefined();
  });

  it("should pay for no removal of a listing an earlier owner signed, whose index can be the same", async () => {
    manage(parcelResult({ rental: open({ lessor: TENANT }) }));
    expect(await screen.findByText(/An earlier owner listed it for rent\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove rent listing" })).toBeNull();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ShopHarness session="web2" account={OWNER}>
          <EthereumRentalAction kind="remove" asset={{ chainId: 1, contractAddress: NET.land, tokenId: "1", name: "Parcel 12,-4", image: "", category: "parcel" }} rental={open({ lessor: TENANT })} onEnded={() => {}} onClose={() => {}} />
        </ShopHarness>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId("shop-remove-rental-blocked")).toHaveTextContent("isn't open anymore");
    expect(handed()).toBeUndefined();
  });

  it("should stop asking about a listing somebody rented right before its removal", async () => {
    const asked = vi.fn(() => ({ body: { ok: true, data: ended() } }));
    const read = vi.fn(() => ({ body: { data: [asked.mock.calls.length ? inContract(ended({ startedAt: Date.now() })) : parcelResult({ rental: open() })], total: 1 } }));
    const { again } = manage(parcelResult({ rental: open() }), { retries: 60, answers: { "GET /shop-api/v1/nfts": read as never, "PATCH /shop-api/v1/rentals-listings/rental-1": asked as never } });
    await press("Remove rent listing");
    await screen.findByTestId("shop-remove-rental-confirm");
    s.held = { ...(s.held as object), until: NOW + 7n * 86_400n, index: 5n };
    show({ review: null, done: { kind: "unlisted", steps: [] } });
    again();
    await screen.findByTestId("shop-remove-rental-rented");
    expect(await screen.findByText(/^Rented until/)).toBeInTheDocument();
    expect(asked).toHaveBeenCalledOnce();
  });

  it("should pay for nothing once the listing ended by itself", async () => {
    s.held = { lessor: null, until: 0n, index: 4n, time: NOW + 60n };
    manage(parcelResult({ rental: open({ expiration: Number(NOW) * 1000 + 30_000 }) }));
    await press("Remove rent listing");
    expect(await screen.findByTestId("shop-remove-rental-blocked")).toHaveTextContent("already ended by itself, so there's nothing to remove.");
    expect(handed()).toBeUndefined();
  });

  it("should read the LAND again when it closes on something that changed", async () => {
    const read = vi.fn(() => ({ body: { data: [parcelResult({ rental: read.mock.calls.length > 1 ? null : open() })], total: 1 } }));
    s.held = { lessor: null, until: 0n, index: 5n, time: NOW };
    manage(parcelResult({ rental: open() }), { answers: { "GET /shop-api/v1/nfts": read as never } });
    await press("Remove rent listing");
    fireEvent.click(within(await screen.findByTestId("shop-remove-rental-blocked")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove rent listing" })).toBeNull());
  });

  it.each<[string, object, string, RegExp]>([
    ["removed", { lessor: null, index: 5n }, "shop-remove-rental-done", /nobody can rent it from them/],
    ["rented right before", { until: NOW + 7n * 86_400n, index: 6n }, "shop-remove-rental-rented", /Someone rented Parcel 12,-4 right before its listing was removed\. It's rented until/],
  ])("should say after a removal that it was %s", async (_, after, testId, text) => {
    const { again } = manage(parcelResult({ rental: open() }));
    await press("Remove rent listing");
    await screen.findByTestId("shop-remove-rental-confirm");
    s.held = { ...(s.held as object), ...after };
    show({ review: null, done: { kind: "unlisted", steps: [] } });
    again();
    expect(await screen.findByTestId(testId)).toHaveTextContent(text);
    expect(screen.queryAllByTestId(/^shop-remove-rental-(done|rented)$/)).toHaveLength(1);
  });

  it("should stop checking for a rental, and say so, once there is no account to ask for", async () => {
    const { nft } = parcelResult();
    const dialog = (session: SessionKind) => (
      <QueryClientProvider client={queries}>
        <ShopHarness session={session} account={OWNER}>
          <EthereumRentalAction kind="remove" asset={{ chainId: 1, contractAddress: nft.contractAddress, tokenId: nft.tokenId, name: nft.name, image: "", category: "parcel" }} rental={open()} onEnded={() => {}} onClose={() => {}} />
        </ShopHarness>
      </QueryClientProvider>
    );
    const queries = new QueryClient();
    const { rerender } = render(dialog("web2"));
    await screen.findByTestId("shop-remove-rental-confirm");
    // The contract still answers as before the removal, so it keeps looking.
    show({ review: null, done: { kind: "unlisted", steps: [] } });
    rerender(dialog("web2"));
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Checking the rental…"));
    rerender(dialog("signedOut"));
    expect(await screen.findByTestId("shop-remove-rental-done")).toHaveTextContent("We couldn't check whether someone rented it right before");
  });

  it("should keep what it sends on screen when the page can't read the LAND again", async () => {
    let fails = false;
    const result = parcelResult({ rental: open() });
    const { again } = manage(result, {
      answers: {
        "GET /shop-api/v1/nfts": (() => (fails ? { status: 500, body: {} } : { body: { data: [result], total: 1 } })) as never,
        "PATCH /shop-api/v1/rentals-listings/rental-1": (() => ({ body: { ok: true, data: open({ status: "cancelled" as never }) } })) as never,
      },
    });
    await press("Remove rent listing");
    await screen.findByTestId("shop-remove-rental-confirm");
    fails = true;
    s.held = { lessor: null, until: 0n, index: 5n, time: NOW };
    show({ review: null, done: { kind: "unlisted", steps: [] } });
    again();
    await screen.findByTestId("shop-remove-rental-done");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByTestId("shop-remove-rental-done")).toBeInTheDocument();
  });

  it.each([
    ["on sale", null, "Listed for sale"],
    ["on sale and for rent", open(), "Listed for sale and for rent"],
  ])("should say why it can't transfer a LAND %s", async (_, rental, title) => {
    manage(parcelResult({ order: saleOrder("5000000000000000000"), rental }));
    const state = (await screen.findByText(title)).closest("[data-tone]");
    expect(state).toHaveTextContent(/ To transfer it, remove the sale listing first\.$/);
    expect(screen.queryByRole("link", { name: "Transfer" })).toBeNull();
    expect(screen.getByRole("link", { name: "Remove sale listing" })).toBeInTheDocument();
  });

  it("should offer the removal of an older listing, and no new price for it", async () => {
    manage(parcelResult({ order: { ...saleOrder("5000000000000000000"), tradeId: undefined } as never }));
    expect(await screen.findByRole("link", { name: "Remove sale listing" })).toHaveAttribute("href", expect.stringMatching(/\/cancel$/));
    expect(screen.queryByRole("button", { name: /Edit / })).toBeNull();
  });

  it("should offer to read the contract again when it couldn't", async () => {
    s.held = new Error("no answer");
    manage(inContract(ended()));
    await press("Claim Parcel");
    const blocked = await screen.findByTestId("shop-claim-blocked");
    expect(blocked).toHaveTextContent("We couldn't check the rental.");
    s.held = { lessor: OWNER.toLowerCase(), until: OVER, index: 4n, time: NOW };
    fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-claim-confirm")).toBeInTheDocument();
  });

  it("should show what is sent, then that it is back, and ask the node to read the rental again", async () => {
    const refreshed = vi.fn(() => ({ body: { ok: true, data: ended({ status: "claimed" as never }) } }));
    // The node shows the rental claimed first, and the LAND back only once it is let to.
    let back = false;
    const lands = () => ({ body: { data: [refreshed.mock.calls.length ? parcelResult({ owner: back ? OWNER : NET.rentals }) : inContract(ended())], total: 1 } });
    const { again } = manage(inContract(ended()), { retries: 10_000, answers: { "GET /shop-api/v1/nfts": lands as never, "PATCH /shop-api/v1/rentals-listings/rental-1": refreshed as never } });
    await press("Claim Parcel");
    await screen.findByTestId("shop-claim-confirm");
    show({ review: null, busy: true, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "take-back", state: "waiting" }] } });
    again();
    expect(await screen.findByRole("dialog", { name: "Claiming your LAND back" })).toBeInTheDocument();
    show({ review: null, done: { kind: "taken-back", steps: [] } });
    again();
    expect(await screen.findByTestId("shop-claim-done")).toHaveTextContent("Parcel 12,-4 is back in your account.");
    await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByTestId("shop-claim-done")).toBeNull();
    expect(await screen.findByText("Parcel 12,-4 is back in your account.")).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText(/You are not the owner|still in the Rentals contract/)).toBeNull();
    back = true;
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.getByText("Parcel 12,-4 is back in your account.")).toBeInTheDocument();
  });

  it("should ask for ETH, and confirm nothing, without enough for the fee", async () => {
    show({ funds: { mana: { needed: 0n, balance: 0n }, eth: { ...ETH, balance: 0n } } });
    manage(inContract(ended()));
    await press("Claim Parcel");
    expect((await within(await screen.findByTestId("shop-claim-confirm")).findByRole("button", { name: "Claim back" }))).toBeDisabled();
    expect(screen.queryByTestId("shop-claim-fee")).toBeNull();
  });

  it("should still claim it back once the listing that followed its rental was taken down", async () => {
    manage(inContract(open({ status: "cancelled" as never })));
    expect(await screen.findByText("Your parcel is still in the Rentals contract. Claim it back to sell or transfer it.")).toBeInTheDocument();
    expect(screen.queryByText(/Listed for rent|Rental expiration/)).toBeNull();
    expect(document.body).not.toHaveTextContent(/wallet/i);
    await press("Claim Parcel");
    fireEvent.click(within(await screen.findByTestId("shop-claim-confirm")).getByRole("button", { name: "Claim back" }));
    expect(handed()).toMatchObject({ action: { name: "takeBack" } });
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should show only what it can do from here: nothing to list for rent or for sale, and no box or notice for it", async () => {
    manage(parcelResult());
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByRole("button", { name: /List for rent|^Rent$|Edit / })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Rent" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sell" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sell" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sell" })).toBeNull();
  });

  it("should do nothing of it while it can't send on Ethereum", async () => {
    s.on = false;
    manage(inContract(ended()));
    expect(await screen.findByRole("button", { name: "Claim Parcel" })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent("Managing this parcel isn't available from this account right now.");
  });
});

describe("when an email account's signer isn't here", () => {
  const away = (trading = true) => {
    s.on = false;
    primeRemoteFlags({ "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": trading });
    onTestFinished(() => primeRemoteFlags(null));
    onTestFinished(marketplaceOn());
    const onSignIn = vi.fn();
    return { onSignIn, host: { signerAway: () => "managed" as const, onSignIn } };
  };

  it.each([
    ["claim its LAND back", () => inContract(ended()), "Claim Parcel"],
    ["remove its rental listing", () => parcelResult({ rental: open() }), "Remove rent listing"],
    ["list its LAND for rent", () => parcelResult(), "Rent"],
  ])("should offer to %s, and have it sign in again first, with nothing sent nor a wallet asked for", async (_, land, button) => {
    const { onSignIn, host } = away();
    manage(land(), { host });
    await press(button);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Sign in again to continue.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/wallet|isn't available/i);
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("should offer the action itself once it signed in again", async () => {
    const { host } = away();
    const land = inContract(ended());
    const { again } = manage(land, { host });
    await press("Claim Parcel");
    await screen.findByText("Sign in again to continue.");
    s.on = true;
    host.signerAway = () => null as never;
    again();
    expect(await screen.findByRole("button", { name: "Claim back" })).toBeEnabled();
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should lead to its transfer and its sale too", async () => {
    manage(parcelResult(), { host: away().host });
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sell" })).toBeInTheDocument();
  });

  it("should not offer to list it while the email trading switch is off", async () => {
    manage(parcelResult(), { host: away(false).host });
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    for (const name of ["Rent", "Sell"]) expect(screen.queryByText(name)).toBeNull();
  });
});
