// @vitest-environment jsdom
// What an email account that rents out its LAND does from its manage page. What is sent is tested over a chain in
// market/ethereum/actions.test.ts: here, what the page hands the store, and what it shows of it.
import "../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import type { RentalListing } from "@shop/land/rentalTerms";
import { estateResult, NET, OWNER, parcelResult, rentalListing, sampleTiles, TENANT } from "./fixtures";
import ManageAsset from "./ManageAsset";
import { stubClient, type Answer } from "./testkit";
import { ShopHarness, type SessionKind } from "./testkit-react";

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

function manage(result: ReturnType<typeof parcelResult>, { session = "web2" as SessionKind, answers = {} as Record<string, Answer> } = {}) {
  const client = stubClient({ "GET /shop-api/v1/nfts": { body: { data: [result], total: 1 } }, ...answers });
  const queries = new QueryClient();
  const page = () => (
    <QueryClientProvider client={queries}>
    <ShopHarness session={session} account={OWNER} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/manage`} route="/shop/token/:contractAddress/:tokenId/manage">
      <ManageAsset client={client} loadTiles={async () => ({ tiles: sampleTiles(), lastModified: null })} timing={{ poll: { retries: 1, delayMs: 0 } }} />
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
    await press("Remove listing");
    const dialog = within(await screen.findByTestId("shop-remove-rental-confirm"));
    expect(dialog.getByTestId("shop-remove-rental-expires")).toHaveTextContent(/the listing ends by itself on .*, at no cost\./);
    expect(handed()).toMatchObject({ action: { name: "withdrawRental", args: { lessor: OWNER.toLowerCase(), index: 4n, until: OVER } } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it.each<[string, "Claim Parcel" | "Remove listing", object, RegExp]>([
    ["the LAND is back already", "Claim Parcel", { lessor: null }, /isn't in a rental of yours/],
    ["somebody else rents it out", "Claim Parcel", { lessor: TENANT }, /isn't in a rental of yours/],
    ["its rental isn't over by the chain's clock", "Claim Parcel", { until: NOW + 60n }, /is rented until/],
    ["its last second isn't over", "Claim Parcel", { until: NOW }, /is rented until/],
    ["somebody rented it since, or it was removed", "Remove listing", { index: 5n }, /isn't open anymore/],
  ])("should send nothing and say why when %s", async (_, button, held, why) => {
    s.held = { lessor: OWNER.toLowerCase(), until: OVER, index: 4n, time: NOW, ...held };
    manage(button === "Remove listing" ? parcelResult({ rental: open() }) : inContract(ended()));
    await press(button);
    expect(await screen.findByTestId(/-blocked$/)).toHaveTextContent(why);
    expect(handed()).toBeUndefined();
  });

  it("should offer to read the contract again when it couldn't", async () => {
    s.held = new Error("no answer");
    manage(inContract(ended()));
    await press("Claim Parcel");
    expect(await screen.findByTestId("shop-claim-blocked")).toHaveTextContent("We couldn't check the rental.");
    s.held = { lessor: OWNER.toLowerCase(), until: OVER, index: 4n, time: NOW };
    await press("Try again");
    expect(await screen.findByTestId("shop-claim-confirm")).toBeInTheDocument();
  });

  it("should show what is sent, then that it is back, and ask the node to read the rental again", async () => {
    const refreshed = vi.fn(() => ({ body: { ok: true, data: ended({ status: "claimed" as never }) } }));
    const { again } = manage(inContract(ended()), { answers: { "PATCH /shop-api/v1/rentals-listings/rental-1": refreshed as never } });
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
  });

  it("should ask for ETH, and confirm nothing, without enough for the fee", async () => {
    show({ funds: { mana: { needed: 0n, balance: 0n }, eth: { ...ETH, balance: 0n } } });
    manage(inContract(ended()));
    await press("Claim Parcel");
    expect((await within(await screen.findByTestId("shop-claim-confirm")).findByRole("button", { name: "Claim back" }))).toBeDisabled();
    expect(screen.queryByTestId("shop-claim-fee")).toBeNull();
  });

  it("should list nothing for rent from here, and say what needs a web3 wallet", async () => {
    manage(parcelResult());
    expect(await screen.findByRole("note")).toHaveTextContent("Listing it for rent or for sale needs a web3 wallet.");
    expect(screen.queryByRole("button", { name: /List for rent|Edit listing/ })).toBeNull();
    expect(screen.getByRole("button", { name: "List for sale" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: "List for sale" })).toBeNull();
  });

  it("should do nothing of it while it can't send on Ethereum", async () => {
    s.on = false;
    manage(inContract(ended()));
    expect(await screen.findByRole("button", { name: "Claim Parcel" })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent("need a web3 wallet");
  });
});
