// @vitest-environment jsdom
// Putting a LAND up for rent as an email account, from the LAND's page to the listing published, over the real in-app
// wallet, signer and check. The permission's own send is tested over a chain in market/ethereum/lessor.fork.test.ts.
import "../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[], held: {} as { lessor: string | null; until: bigint; index: bigint; time: bigint }, nonces: ["0", "1", "4"], allowed: true, unread: false, owner: "" }));
const report = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { reported: false, listeners, set: (reported: boolean) => ((state.reported = reported), listeners.forEach((tell) => tell())) };
  return state;
});
vi.mock("../detail/reportedToken", async (original) => {
  const { useSyncExternalStore } = await import("react");
  return { ...(await original<object>()), useReportedToken: () => useSyncExternalStore((l) => (report.listeners.add(l), () => void report.listeners.delete(l)), () => report.reported) };
});
vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("../market/ethereum/useEthereumPurchase", async (original) => ({
  ...(await original<object>()),
  useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), purchase ? s.view : { ...s.view, review: null, send: null, done: null, funds: "checking" }),
}));
vi.mock("../market/ethereum/chain", async (original) => ({ ...(await original<object>()), headBlock: async () => 100n }));
vi.mock("../market/ethereum/venue", async (original) => ({ ...(await original<object>()), rentedAssetAt: async () => s.held }));
vi.mock("./rentals", async (original) => ({ ...(await original<object>()), readRentalNonces: async () => s.nonces }));
vi.mock("../market/lib/trades", async (original) => ({ ...(await original<object>()), hasApproval: async () => { if (s.unread) throw new Error("no answer"); return s.allowed; } }));
vi.mock("../market/lib/rpc", async (original) => ({ ...(await original<object>()), readContract: async () => s.owner }));

import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { primeRemoteFlags, REMOTE_FLAG, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import type { RentalListing } from "@shop/land/rentalTerms";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { walletHeld } from "../market/ethereum/capability";
import { tradingAllowed } from "../market/ethereum/defaultSender";
import { createOfferSigner } from "../market/ethereum/offerSigner";
import { TEST_KEY } from "../market/testing";
import { marketplaceOn } from "../market/testing-flags";
import { REPORTED_LINE } from "../detail/reportedToken";
import { estateResult, NET, parcelResult, rentalListing, sampleTiles, TENANT } from "./fixtures";
import { stubClient, type Answer } from "./testkit";
import { LandPage, ShopHarness, testIdentity } from "./testkit-react";
import { dateInputValue } from "../market/pages/tokenActionUi";

const key = privateKeyToAccount(TEST_KEY);
const OWNER = key.address.toLowerCase();
const YEAR = 365 * 86_400_000;
const NOW = BigInt(Math.floor(Date.now() / 1000));
const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
const M = 10n ** 18n;
const ON = { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": true };
const confirm = vi.fn(async () => true);
const sign = vi.fn(async (typed: unknown): Promise<string | null> => key.signTypedData(typed as never));
let posted: Record<string, unknown>[];
let answer: () => { status?: number; body: unknown };
let restore: () => void;
/** What the node answers of a report when it is asked before a paid step. */
let stolen = false;
/** Runs as it is asked. */
let whileAsked = () => {};

function manage(result = parcelResult({ owner: OWNER }), answers: Record<string, Answer> = {}) {
  setThirdwebSession({ token: "example-session-1", address: OWNER });
  const refuse = async () => Promise.reject(new Error("never the everyday signer"));
  const wallet = managedShopProvider(OWNER, refuse, refuse, undefined, createOfferSigner({ buildChainId: () => 1, held: (confirmed, account) => tradingAllowed(confirmed) && walletHeld(confirmed, account), sign: async (typed, _account, guard) => (guard(), sign(typed)) }));
  const client = stubClient({
    "GET /shop-api/v1/nfts": { body: { data: [result], total: 1 } },
    "POST /shop-api/v1/rentals-listings": (request) => (posted.push(JSON.parse(String(request.body))), answer()),
    ...answers,
  });
  const queries = new QueryClient();
  render(
    <QueryClientProvider client={queries}>
      <ShopHarness session="web2" account={OWNER} host={{ identity: testIdentity(OWNER, YEAR), provider: () => wallet }} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}`} route="/shop/token/:contractAddress/:tokenId">
        <LandPage client={client} loadTiles={async () => ({ tiles: sampleTiles(), lastModified: null })} />
      </ShopHarness>
    </QueryClientProvider>,
  );
  return queries;
}
async function fill(price = "5", button = "Rent") {
  fireEvent.click(await screen.findByRole("button", { name: button }));
  fireEvent.change(await screen.findByLabelText("Price per day in MANA"), { target: { value: price } });
  // Out of order: they are signed from the shortest.
  fireEvent.click(screen.getByRole("checkbox", { name: "30 days" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}
const emptied = () => {
  const estate = estateResult({ owner: OWNER });
  (estate.nft.data as { estate: object }).estate = { ...(estate.nft.data as { estate: object }).estate, size: 0, parcels: [] };
  return estate;
};
/** What the hooks of the page read of the email trading switch. */
const Switch = () => <output data-testid="switch">{useRemoteFlag(REMOTE_FLAG.emailTrading) ? "on" : "off"}</output>;
const press = async () => fireEvent.click(within(await screen.findByTestId("shop-rent-out-confirm")).getByRole("button", { name: "List for rent" }));

beforeEach(() => {
  confirm.mockClear();
  sign.mockReset();
  sign.mockImplementation(async (typed) => key.signTypedData(typed as never));
  const view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: ["allow-rentals"] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, refresh: vi.fn(async () => false), confirm, confirmWith: confirm, confirmFee: confirm, confirmFeeWith: confirm };
  Object.assign(s, { view, seen: [], held: { lessor: null, until: 0n, index: 4n, time: NOW }, nonces: ["0", "1", "4"], allowed: true, unread: false, owner: OWNER });
  posted = [];
  answer = () => ({ status: 201, body: { ok: true, data: rentalListing({ status: "open" }) } });
  primeRemoteFlags(ON);
  restore = marketplaceOn();
  setShopClient({ market: { sales: async () => ({ data: [], total: 0 }), reportedToken: async () => (whileAsked(), { ok: true, data: { reported: stolen } }) } } as unknown as ShopClient);
});
afterEach(() => {
  report.reported = false;
  stolen = false;
  whileAsked = () => {};
  setShopClient(null);
  vi.restoreAllMocks();
  restore();
  primeRemoteFlags(null);
  setThirdwebSession(null);
});

describe("when an email account puts its LAND up for rent", () => {
  it("should sign nothing once the LAND reads as reported as stolen", async () => {
    manage();
    await fill();
    await screen.findByTestId("shop-rent-out-confirm");
    act(() => report.set(true));
    expect(await screen.findByTestId("shop-rent-out-blocked")).toHaveTextContent(REPORTED_LINE);
    expect(screen.queryByTestId("shop-rent-out-confirm")).toBeNull();
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
  });

  it("should sign and publish the listing reviewed, once, with nothing sent to the network", async () => {
    manage();
    await fill();
    const review = within(await screen.findByTestId("shop-rent-out-confirm"));
    expect(review.getByTestId("shop-rent-out-price")).toHaveTextContent("5");
    expect(review.getByTestId("shop-rent-out-days")).toHaveTextContent("It can be rented for 7 days or 30 days, as the renter chooses.");
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
    await press();
    expect(await screen.findByTestId("shop-rent-out-done")).toHaveTextContent("is listed for rent.");
    expect(sign).toHaveBeenCalledOnce();
    expect(posted).toEqual([expect.objectContaining({ contractAddress: NET.land.toLowerCase(), nonces: ["0", "1", "4"], periods: [{ minDays: 7, maxDays: 7, pricePerDay: String(5n * M) }, { minDays: 30, maxDays: 30, pricePerDay: String(5n * M) }] })]);
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Parcel 12,-4 is listed for rent.")).toBeInTheDocument();
  });

  it.each<["removes" | "claims", string]>([
    ["removes", "Rent"],
    ["claims", "List for rent again"],
  ])("should say no more that it is listed once its owner %s it", async (then, list) => {
    const held = then === "claims" ? { owner: NET.rentals } : { owner: OWNER };
    if (then === "claims") Object.assign(s, { held: { lessor: OWNER, until: NOW - 60n, index: 4n, time: NOW }, owner: NET.rentals });
    const before = parcelResult({ ...held, ...(then === "claims" ? { rental: rentalListing({ status: "executed", lessor: OWNER, tenant: TENANT, startedAt: Date.now() - 8 * 86_400_000, rentedDays: 7 }) } : {}) });
    const listed = parcelResult({ ...held, rental: rentalListing({ lessor: OWNER }) });
    manage(before, { "GET /shop-api/v1/nfts": () => ({ body: { data: [posted.length ? listed : before], total: 1 } }) });
    await fill("5", list);
    await press();
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(await screen.findByText("Parcel 12,-4 is listed for rent.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: then === "claims" ? "Claim Parcel" : "Remove rent listing" }));
    expect(screen.queryByText("Parcel 12,-4 is listed for rent.")).toBeNull();
  });

  it("should keep it listed through the whole day chosen, which can't be today", async () => {
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    const date = await screen.findByLabelText("Expiration date");
    const chosen = (date as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    fireEvent.change(date, { target: { value: dateInputValue(Date.now()) } });
    expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.change(date, { target: { value: chosen } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await press();
    await screen.findByTestId("shop-rent-out-done");
    expect(posted).toEqual([expect.objectContaining({ expiration: new Date(`${chosen}T23:59:59`).getTime() })]);
  });

  it.each([
    ["the permission is asked for", false, "Authorize", false],
    ["it is reviewed", true, "List for rent", false],
    ["it is reviewed, drawn again since", true, "List for rent", true],
  ])("should go back to the form for a later date, with nothing paid or signed, when the day chosen starts while %s", async (_, given, button, drawnAgain) => {
    s.allowed = given;
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const step = within(await screen.findByTestId(given ? "shop-rent-out-confirm" : "shop-allow-confirm"));
    vi.spyOn(Date, "now").mockImplementation(() => new Date(`${chosen}T12:00:00`).getTime());
    if (drawnAgain) act(() => primeRemoteFlags({ ...ON }));
    fireEvent.click(step.getByRole("button", { name: button }));
    expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
    expect([confirm.mock.calls.length, sign.mock.calls.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should ask for the missing permission first, for the Rentals contract, with its fee", async () => {
    s.allowed = false;
    manage();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    expect(screen.getByText("Step 1 of 2 · Authorize")).toBeInTheDocument();
    const step = screen.getByRole("group", { name: "Authorize the rental" });
    expect(step).toHaveTextContent("on Ethereum to transfer your parcels when you rent them out. Nothing is rented yet: you only pay the network fee.");
    expect(step).toHaveTextContent("It covers every parcel in your account, now and later. You can't turn it off from the Shop yet. Any other parcel rental listings you still have can be rented again at their prices.");
    expect(screen.getByRole("link", { name: /^Decentraland Rentals contract/ })).toHaveAttribute("href", expect.stringContaining(NET.rentals.toLowerCase()));
    expect(allow.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(allow.getByTestId("shop-allow-fee")).toHaveTextContent("about 0.0001 ETH");
    expect(s.seen.filter(Boolean).at(-1)).toMatchObject({ kind: "action", action: { name: "allowRentals", args: { owner: OWNER, collection: NET.land.toLowerCase() } } });
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
  });

  it.each<[string, () => void, RegExp]>([
    ["it left the account", () => (s.owner = TENANT), /isn't in your account anymore\. Nothing was listed\./],
    ["it is rented", () => (s.held = { ...s.held, lessor: OWNER, until: NOW + 60n }), /or it's rented\. Nothing was listed\./],
    ["the contract is allowed already", () => (s.allowed = true), /It can be rented for 7 days or 30 days/],
    ["it was reported as stolen", () => (stolen = true), /This item was reported as stolen, so this can't be completed\. Nothing was listed\./],
  ])("should pay for no permission when %s since", async (_, change, text) => {
    s.allowed = false;
    manage();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    change();
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["here", 1],
    ["somewhere else meanwhile", 0],
  ])("should go on to the listing as the second step once the permission is given %s", async (_, paid) => {
    s.allowed = false;
    manage();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    if (paid) confirm.mockImplementationOnce(async () => ((s.allowed = true), (s.view = { ...s.view, review: null, done: { kind: "allowed", steps: [] } }), true));
    else s.allowed = true;
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    if (paid) await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    // The mocked store tells nobody: the page draws again.
    act(() => primeRemoteFlags({ ...ON, extra: true } as never));
    await screen.findByTestId("shop-rent-out-confirm");
    expect(screen.getByText("Step 2 of 2 · Sign")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Sign your listing" })).toHaveTextContent(/Authorized\. Sign to list .+ for rent at [\d,.]+ MANA per day until \w{3} \d{1,2}, \d{4}\.It stays authorized even if you don't sign this listing\. You can't turn it off from the Shop yet\.$/);
    expect(screen.getByRole("group", { name: "Sign your listing" }).querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    // Said by the step's own line, and by the step before.
    expect([screen.queryByTestId("shop-rent-out-price"), screen.queryByTestId("shop-rent-out-older")]).toEqual([null, null]);
    expect(screen.getByTestId("shop-rent-out-warning")).toHaveTextContent("Anyone can rent it at this price.");
    expect([confirm.mock.calls.length, sign.mock.calls.length]).toEqual([paid, 0]);
    await press();
    await waitFor(() => expect(posted).toHaveLength(1));
  });

  it("should go back from the permission to the form as it was filled", async () => {
    s.allowed = false;
    manage();
    await fill();
    fireEvent.click(within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Continue" })).toBeEnabled();
    expect(screen.getByRole("note")).toHaveTextContent("Renters pay for all the days at once, in MANA on Ethereum. You first authorize the Rentals contract to transfer your LAND, which has a network fee. Listing it is free. Removing the listing before its date has a network fee.");
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, number, RegExp | null]>([
    ["never of a LAND that left the account since", () => (s.owner = TENANT), 0, /isn't in your account anymore\. Nothing was listed\./],
    ["never once the listing's own date passed", () => { const later = Date.now() + 40 * 86_400_000; vi.spyOn(Date, "now").mockReturnValue(later); }, 0, /date[^.]*\. Nothing was listed\./],
    ["never once it was given", () => (s.allowed = true), 0, /It can be rented for 7 days or 30 days/],
    ["only when the LAND is still there to rent", () => {}, 1, null],
  ])("should pay a higher fee for the permission %s", async (_, change, paid, text) => {
    s.allowed = false;
    manage();
    await fill();
    await screen.findByTestId("shop-allow-confirm");
    s.view = { ...s.view, review: null, send: { kind: "fee-moved", steps: [{ step: "allow-rentals", state: "waiting" }], confirmedMax: ETH.maxFee, fee: { likely: ETH.maxFee, max: 2n * ETH.maxFee }, ethBalance: ETH.balance } };
    act(() => primeRemoteFlags({ ...ON, extra: true } as never));
    const again = await screen.findByRole("button", { name: "Confirm the new fee" });
    change();
    fireEvent.click(again);
    if (text) expect(await screen.findByText(text)).toBeInTheDocument();
    else await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledTimes(paid);
  });

  it("should pay for no permission when the chosen day starts while the report is read", async () => {
    s.allowed = false;
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const allow = within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" });
    whileAsked = () => void vi.spyOn(Date, "now").mockReturnValue(new Date(`${chosen}T12:00:00`).getTime());
    fireEvent.click(allow);
    expect(await screen.findByLabelText("Expiration date")).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should hold the permission to its date until it is signed", async () => {
    s.allowed = false;
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const holds = confirm.mock.calls[0]!.at(-1) as unknown as () => boolean;
    expect(holds()).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(new Date(`${chosen}T12:00:00`).getTime());
    expect(holds()).toBe(false);
  });

  it("should keep a permission on its way on screen when the switch goes off, and ask for none after it", async () => {
    s.allowed = false;
    manage();
    await fill();
    await screen.findByTestId("shop-allow-confirm");
    const off = { ...ON, "dapps-shop-email-trading": false };
    act(() => primeRemoteFlags(off));
    expect(await screen.findByTestId("shop-rent-out-blocked")).toBeInTheDocument();
    act(() => primeRemoteFlags(ON));
    await screen.findByTestId("shop-allow-confirm");
    s.view = { ...s.view, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "allow-rentals", state: "sending" }] } };
    act(() => primeRemoteFlags({ ...ON, extra: true } as never));
    await waitFor(() => expect(screen.queryByTestId("shop-allow-confirm")).toBeNull());
    render(<Switch />);
    act(() => primeRemoteFlags(off));
    // The page can hear of the switch a tick later.
    await waitFor(() => expect(screen.getByTestId("switch")).toHaveTextContent("off"));
    expect(screen.queryByTestId("shop-rent-out-blocked")).toBeNull();
    expect(screen.queryByTestId("shop-allow-confirm")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("should list again a LAND the contract still holds, with no permission", async () => {
    s.allowed = false;
    s.held = { lessor: OWNER, until: NOW - 60n, index: 4n, time: NOW };
    s.owner = NET.rentals;
    manage(parcelResult({ owner: NET.rentals, rental: rentalListing({ status: "executed", lessor: OWNER, tenant: TENANT, startedAt: Date.now() - 8 * 86_400_000, rentedDays: 7 }) }));
    await fill("5", "List for rent again");
    await press();
    expect(await screen.findByTestId("shop-rent-out-done")).toBeInTheDocument();
  });

  it.each<[string, () => void, RegExp]>([
    ["it left the account", () => (s.owner = TENANT), /isn't in your account anymore/],
    ["somebody else rents it out", () => (s.held = { ...s.held, lessor: TENANT }), /isn't in your account anymore/],
    ["it is rented", () => (s.held = { ...s.held, lessor: OWNER, until: NOW + 60n }), /or it's rented/],
    ["its indexes moved", () => (s.nonces = ["0", "1", "3"]), /just changed/],
    ["the permission was taken back", () => (s.allowed = false), /isn't authorized to move your LAND yet/],
  ])("should sign nothing when %s since", async (_, change, why) => {
    manage();
    await fill();
    await screen.findByTestId("shop-rent-out-confirm");
    change();
    await press();
    expect(await screen.findByText(why)).toHaveTextContent("Nothing was listed.");
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
  });

  it("should publish nothing when the switch goes off, or its date passes, while it is signed", async () => {
    manage();
    await fill();
    sign.mockImplementationOnce(async (typed) => (act(() => primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false })), key.signTypedData(typed as never)));
    await press();
    expect(await screen.findByText(/isn't available right now\. Nothing was listed\./)).toBeInTheDocument();
    act(() => primeRemoteFlags(ON));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    sign.mockImplementationOnce(async (typed) => {
      const at = Date.now() + 40 * 86_400_000;
      vi.spyOn(Date, "now").mockImplementation(() => at);
      return key.signTypedData(typed as never);
    });
    await press();
    expect(await screen.findByText("The expiration date has already passed. Nothing was listed.")).toBeInTheDocument();
    expect(posted).toEqual([]);
  });

  it.each<[string, number, unknown, string | RegExp]>([
    ["the Shop refuses it", 400, { ok: false }, "The Shop didn't accept the listing. Nothing was listed."],
    ["it is listed already", 409, { ok: false }, /already has a rental listing, or it's rented\. Nothing was listed\./],
    ["the answer is lost", 502, "x", /couldn't tell whether it was published/],
  ])("should say how it ended when %s", async (_, status, body, text) => {
    answer = () => ({ status, body });
    manage();
    await fill();
    await press();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(posted).toHaveLength(1);
  });

  it("should refuse a total too large to sign before the permission is paid", async () => {
    s.allowed = false;
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    fireEvent.change(await screen.findByLabelText("Price per day in MANA"), { target: { value: "2739726" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("checkbox", { name: "365 days" }));
    expect(screen.queryByText(/MANA or less/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "2739727" } });
    expect(await screen.findByText("Enter 2,739,726 MANA or less to offer 365 days.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it.each<[string, boolean, () => object[], RegExp]>([
    ["the Estate lost its parcels", false, () => [emptied()], /no parcels, so there is no land to rent\. Nothing was listed\./],
    ["the Estate lost its parcels", true, () => [emptied()], /no parcels, so there is no land to rent\. Nothing was listed\./],
    ["the node doesn't have it", false, () => [], /Nothing was listed\./],
    ["the node doesn't have it", true, () => [], /Nothing was listed\./],
  ])("should pay for nothing and sign nothing when %s since (allowed: %s)", async (_, allowed, rows, text) => {
    s.allowed = allowed;
    let since = false;
    manage(estateResult({ owner: OWNER }), { "GET /shop-api/v1/nfts": () => ({ body: { data: since ? rows() : [estateResult({ owner: OWNER })], total: 1 } }) });
    await fill();
    const dialog = within(await screen.findByTestId(allowed ? "shop-rent-out-confirm" : "shop-allow-confirm"));
    since = true;
    fireEvent.click(dialog.getByRole("button", { name: allowed ? "List for rent" : "Authorize" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect([confirm.mock.calls.length, sign.mock.calls.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should say when it can't tell whether the contract is authorized, and look again", async () => {
    s.unread = true;
    manage();
    fireEvent.click(await screen.findByRole("button", { name: "Rent" }));
    const alert = await screen.findByText("We couldn't check if the Rentals contract is authorized, so it can't be listed yet.");
    expect(alert).toBeInTheDocument();
    // Whether listing is free depends on that: not said until it is known.
    const note = screen.getByText(/^Renters pay for all the days at once/);
    expect(note).toHaveTextContent(/in MANA on Ethereum\. Removing the listing before its date has a network fee\.$/);
    s.unread = false;
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(alert).not.toBeInTheDocument());
    expect(note).toHaveTextContent("on Ethereum. Listing is free. Removing");
    // Read, the form goes on.
    fireEvent.change(screen.getByLabelText("Price per day in MANA"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "7 days" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
  });

  it("should keep the permission it read when reading it again fails on the review", async () => {
    const queries = manage();
    await fill();
    const review = within(await screen.findByTestId("shop-rent-out-confirm"));
    s.unread = true;
    await act(async () => {
      await queries.refetchQueries({ queryKey: ["rentals-approval"] });
      // The page hears of it a tick later.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(queries.getQueryCache().find({ queryKey: ["rentals-approval"], exact: false })?.state.status).toBe("error");
    expect(review.getByRole("button", { name: "List for rent" })).toBeEnabled();
  });

  it("should offer nothing for an Estate with no parcels", async () => {
    manage(emptied());
    expect(await screen.findByText("This Estate has been dissolved.")).toBeInTheDocument();
    expect(screen.getByTestId("land-owner-actions")).toBeEmptyDOMElement();
  });

  it("should offer only its removal while a listing is open, and nothing to list while the switch is off", async () => {
    manage(parcelResult({ owner: OWNER, rental: rentalListing({ status: "open", lessor: OWNER, nonces: ["0", "1", "4"] } as Partial<RentalListing>) }));
    expect(await screen.findByRole("button", { name: "Remove rent listing" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /List for rent|^Rent$|Edit / })).toBeNull();
    expect(screen.getByRole("link", { name: "Sell" })).toHaveAttribute("href", expect.stringMatching(/\/sell$/));
    act(() => primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false }));
    // The page can hear of the switch a tick later.
    await waitFor(() => expect(screen.queryByRole("link", { name: "Sell" })).toBeNull());
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sell" })).toBeNull();
  });
});
