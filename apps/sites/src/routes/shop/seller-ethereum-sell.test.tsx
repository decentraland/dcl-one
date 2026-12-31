// @vitest-environment jsdom
// Putting a token on Ethereum up for sale as an email account: from its page's form to the listing published, over the real
// in-app wallet, signer and check. The permission's own send is tested over a chain in market/ethereum/actions.test.ts.
import "@/features/shop/test-setup";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { landNetwork } from "@shop/land/contracts";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MANA, nftRow, SALES } from "@/features/shop/market/fixtures";
import { tradingAllowed } from "@/features/shop/market/ethereum/defaultSender";
import { walletHeld } from "@/features/shop/market/ethereum/capability";
import { createOfferSigner } from "@/features/shop/market/ethereum/offerSigner";
import { fakeChain, fakeWallet, TEST_KEY, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, testIdentity } from "./market-test-harness";
import { formatDate } from "@/features/shop/market/components/kit";
import { dateInputMs, dateInputValue } from "@/features/shop/market/pages/tokenActionUi";

const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[] }));
vi.mock("@/features/shop/market/ethereum/useEthereumPurchase", async (original) => ({
  ...(await original<object>()),
  useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), purchase ? s.view : { ...s.view, review: null, send: null, done: null, funds: "checking" }),
}));
vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("@/features/shop/discovery/pages/Overview", () => ({ default: () => <p>the overview</p> }));

const { land: LAND, estate: ESTATE, nameRegistrar: NAMES } = landNetwork(CHAIN.ETHEREUM);
const MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const ID = "105312";
const ON = { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": true };
const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
const key = privateKeyToAccount(TEST_KEY);
const SELLER = key.address.toLowerCase();
const confirm = vi.fn(async () => true);
const sign = vi.fn(async (typed: unknown): Promise<string | null> => key.signTypedData(typed as never));
let restoreChain: () => void;
let allowed: boolean;
let owner: string;
let onSale: boolean;
let stolen: boolean;
let older: boolean;
let unread: boolean;
let booked: unknown[];
let gate: Promise<void>;
let posted: { signer: string; checks: { uses: number; expiration: number }; sent: { tokenId: string }[]; received: { amount: string; beneficiary: string }[] }[];
let answer: () => { status?: number; body: unknown };
/** The latest sales of parcels, as the Shop answers them. */
let landSales: () => { status?: number; body: unknown };

const show = (over: Record<string, unknown> = {}) => {
  s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: ["buy"] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, refresh: vi.fn(async () => false), confirm, confirmWith: confirm, confirmFee: vi.fn(), confirmFeeWith: vi.fn(), ...over };
};

/** The latest `times` parcel sales, each at `price` whole MANA. */
const soldAt = (price: number, times = 20, daysAgo = 1) => ({ body: { data: Array.from({ length: times }, () => ({ ...SALES[0]!, price: MANA(price), timestamp: Date.now() - daysAgo * 86_400_000 })), total: times } });

/** Runs as a report is asked about. */
let whileAsked = () => {};
/** `web3`: a browser wallet's page instead. */
function mount(contract = LAND, web3?: ReturnType<typeof fakeWallet>) {
  const plain = web3 ?? fakeWallet({ chainId: 1 });
  setThirdwebSession({ token: "example-session-1", address: SELLER });
  const refuse = async () => Promise.reject(new Error("never the everyday signer"));
  const wallet = managedShopProvider(SELLER, refuse, refuse, undefined, createOfferSigner({ buildChainId: () => 1, held: (confirmed, account) => tradingAllowed(confirmed) && walletHeld(confirmed, account), sign: async (typed, _account, guard) => (guard(), sign(typed)) }));
  const row = () => {
    const it = nftRow({ tokenId: ID, name: "Parcel 12,-4", category: contract === NAMES ? "ens" : contract === ESTATE ? "estate" : "parcel", contract, chainId: 1, owner, ...(onSale ? { onSale: { price: MANA(5), tradeId: "old-1" } } : {}) });
    if (contract === ESTATE) (it.nft as { data: object }).data = { estate: { size: 2, parcels: [{ x: 1, y: 2 }, { x: 1, y: 3 }], description: null } };
    return older && it.order ? { ...it, order: { ...it.order, tradeId: undefined } } : it;
  };
  const routes: FakeRoute[] = [
    { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row()], total: 1 } }) },
    { method: "GET", path: /^\/v1\/orders$/, reply: async () => (await gate, { body: { data: booked, total: booked.length } }) },
    { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => (whileAsked(), { body: { ok: true, data: { reported: stolen } } }) },
    // The token's own page asks for that token's sales; the dialog, for the latest of every parcel.
    { method: "GET", path: /^\/v1\/sales$/, reply: ({ url }) => (url.searchParams.get("contractAddress") === LAND && !url.searchParams.has("tokenId") ? landSales() : { body: { data: [], total: 0 } }) },
    { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }: { body?: unknown }) => (posted.push(body as never), answer()) } as never,
  ];
  return mountShop({ path: `/shop/token/${contract}/${ID}/sell`, who: web3 ? "web3" : "web2", wallet: plain, host: web3 ? {} : { identity: testIdentity(SELLER, 365 * 86_400_000), provider: () => wallet }, routes });
}
/** The form filled in at `price` and sent. */
async function fill(price = "8") {
  fireEvent.change(await screen.findByLabelText("Price"), { target: { value: price } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}
const press = async () => fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: /Sell for/ }));

beforeEach(() => {
  stolen = false;
  whileAsked = () => {};
  resetShopQueries();
  Object.assign(s, { seen: [] });
  confirm.mockClear();
  sign.mockReset();
  sign.mockImplementation(async (typed) => key.signTypedData(typed as never));
  show();
  [allowed, owner, onSale, older, unread, booked, posted] = [true, SELLER, false, false, false, [], []];
  gate = Promise.resolve();
  landSales = () => soldAt(2_000);
  answer = () => ({ body: { ok: true, data: { ...posted.at(-1), id: "new-1", contract: MARKET } } });
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [ESTATE]: { abi: ERC721_ABI, answer: () => allowed },
      [LAND]: { abi: ERC721_ABI, answer: () => { if (unread) throw new Error("no answer"); return allowed; } },
      [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n },
    },
  });
  primeRemoteFlags(ON);
});
afterEach(() => {
  vi.restoreAllMocks();
  restoreChain();
  primeRemoteFlags(null);
  setThirdwebSession(null);
});

describe("when an email account sells its token on Ethereum", () => {
  it("should sign and publish the listing reviewed, once, with nothing sent to the network", async () => {
    mount();
    await fill();
    const review = within(await screen.findByTestId("shop-sell-confirm"));
    expect(review.getByTestId("shop-sell-price")).toHaveTextContent("8");
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
    await press();
    expect(await screen.findByTestId("shop-sell-done")).toHaveTextContent("is now on sale for");
    expect(sign).toHaveBeenCalledOnce();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ signer: SELLER, checks: { uses: 1 }, sent: [{ tokenId: ID }], received: [{ amount: MANA(8), beneficiary: SELLER }] });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should keep it on sale through the whole day chosen, which can't be today", async () => {
    mount();
    const date = await screen.findByLabelText("Expiration date");
    const chosen = (date as HTMLInputElement).value;
    fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "8" } });
    fireEvent.change(date, { target: { value: dateInputValue(Date.now()) } });
    expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    const last = (date as HTMLInputElement).max;
    fireEvent.change(date, { target: { value: dateInputValue(new Date(`${last}T12:00:00`).getTime() + 86_400_000) } });
    expect(screen.getByText(`Choose a date up to ${formatDate(dateInputMs(last))}.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.change(date, { target: { value: last } });
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    fireEvent.change(date, { target: { value: chosen } });
    await fill();
    await press();
    await screen.findByTestId("shop-sell-done");
    expect(posted[0]!.checks.expiration).toBe(new Date(`${chosen}T23:59:59`).getTime());
  });

  it.each([
    ["the permission is asked for", false, "Authorize", false],
    ["it is reviewed", true, /8/, false],
    ["it is reviewed, drawn again since", true, /8/, true],
  ])("should go back to the form for a later date, with nothing paid or signed, when the day chosen starts while %s", async (_, given, button, drawnAgain) => {
    allowed = given;
    mount();
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    await fill();
    const step = within(await screen.findByTestId(given ? "shop-sell-confirm" : "shop-allow-confirm"));
    vi.spyOn(Date, "now").mockImplementation(() => new Date(`${chosen}T12:00:00`).getTime());
    if (drawnAgain) act(() => primeRemoteFlags({ ...ON }));
    fireEvent.click(step.getByRole("button", { name: button }));
    expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
    expect([confirm.mock.calls.length, sign.mock.calls.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should ask for the missing permission first, with its fee, and review the listing only once it is given", async () => {
    allowed = false;
    mount();
    expect(await screen.findByText(/You first authorize the Marketplace to sell it, which has a network fee\./)).toBeInTheDocument();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    expect(screen.getByText("Step 1 of 2 · Authorize")).toBeInTheDocument();
    // The form before it shows the parcel, so the step doesn't name it.
    expect(screen.getByRole("group", { name: "Authorize the sale" })).toHaveTextContent("when you sell them. Nothing is sold yet: you only pay the network fee.");
    expect(screen.getByRole("group", { name: "Authorize the sale" })).toHaveTextContent("It covers every parcel in your account, now and later. You can't turn it off from the Shop yet.");
    expect(s.seen.filter(Boolean).at(-1)).toMatchObject({ kind: "action", action: { name: "allowSales", args: { owner: SELLER, collection: LAND.toLowerCase(), marketplace: MARKET.toLowerCase() } } });
    confirm.mockImplementationOnce(async () => ((allowed = true), show({ review: null, done: { kind: "allowed", steps: [] } }), true));
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    // The mocked store tells nobody: the page draws again.
    act(() => primeRemoteFlags({ ...ON }));
    const listing = within(await screen.findByTestId("shop-sell-confirm"));
    expect(screen.getByText("Step 2 of 2 · Sign")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Sign your listing" })).toHaveTextContent(/Authorized\. Sign to put .+ on sale for 8 MANA until \w{3} \d{1,2}, \d{4}\.It stays authorized even if you don't sign this listing\. You can't turn it off from the Shop yet\.$/);
    expect(screen.getByRole("group", { name: "Sign your listing" }).querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    expect(listing.getByTestId("shop-sell-price")).toHaveTextContent("8");
    expect(sign).not.toHaveBeenCalled();
    await press();
    await screen.findByTestId("shop-sell-done");
    expect(posted).toHaveLength(1);
  });

  /** On the permission's step, with it pressed after `change`. */
  async function pressAllow(change: () => void) {
    allowed = false;
    mount();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" });
    change();
    fireEvent.click(allow);
  }

  it.each<[string, () => void, string]>([
    ["it was sold meanwhile", () => (owner = `0x${"b2".repeat(20)}`), "This isn't in your account anymore. Nothing was listed."],
    ["it went on sale meanwhile", () => (onSale = true), "This item is already on sale. Nothing was listed."],
    ["it was reported as stolen meanwhile", () => (stolen = true), "This item was reported as stolen, so this can't be completed. Nothing was listed."],
    ["its date passed meanwhile", () => { const later = Date.now() + 40 * 86_400_000; vi.spyOn(Date, "now").mockImplementation(() => later); }, "The expiration date has already passed."],
  ])("should pay for no permission when %s", async (_, change, text) => {
    await pressAllow(change);
    expect(await screen.findByText(new RegExp(text.replace(/[.']/g, ".")))).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should keep a permission given meanwhile when it goes back for a later date", async () => {
    allowed = false;
    mount();
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" });
    allowed = true;
    vi.spyOn(Date, "now").mockImplementation(() => new Date(`${chosen}T12:00:00`).getTime());
    fireEvent.click(allow);
    expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
    expect(screen.queryByText(/You first authorize the Marketplace to sell it/)).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should pay for no permission when the chosen day starts while the report is read", async () => {
    allowed = false;
    mount();
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" });
    whileAsked = () => void vi.spyOn(Date, "now").mockImplementation(() => new Date(`${chosen}T12:00:00`).getTime());
    fireEvent.click(allow);
    expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should hold the permission to its date until it is signed", async () => {
    allowed = false;
    mount();
    const chosen = ((await screen.findByLabelText("Expiration date")) as HTMLInputElement).value;
    await fill();
    fireEvent.click(within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const holds = confirm.mock.calls[0]!.at(-1) as unknown as () => boolean;
    expect(holds()).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(new Date(`${chosen}T12:00:00`).getTime());
    expect(holds()).toBe(false);
  });

  it("should go on to the review, paying for nothing, when the permission was given meanwhile", async () => {
    await pressAllow(() => (allowed = true));
    expect(await screen.findByTestId("shop-sell-confirm")).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 2 · Sign")).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should send the permission once it is read again as still missing, and keep it on screen when the switch goes off", async () => {
    await pressAllow(() => {});
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    show({ review: null, send: { kind: "sending", steps: [{ step: "allow", state: "waiting" }] }, mustStayOpen: true });
    act(() => primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false }));
    expect(await screen.findByRole("dialog", { name: /^Authorizing/ })).toBeInTheDocument();
    expect(screen.queryByTestId("shop-sell-blocked")).toBeNull();
    show();
    act(() => primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false, "example-other": true }));
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("Selling from this account isn't available right now.");
  });

  it.each<[string, () => void, string]>([
    ["it was sold meanwhile", () => (owner = `0x${"b2".repeat(20)}`), "This isn't in your account anymore. Nothing was listed."],
    ["it went on sale meanwhile", () => (onSale = true), "This item is already on sale. Nothing was listed."],
    ["the permission was taken back", () => (allowed = false), "The Marketplace isn't authorized to move this item yet."],
  ])("should sign nothing when %s", async (_, change, text) => {
    mount();
    await fill();
    await screen.findByTestId("shop-sell-confirm");
    change();
    await press();
    expect(await screen.findByText(new RegExp(text.replace(/[.']/g, ".")))).toBeInTheDocument();
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
  });

  it.each<[string, () => void]>([
    ["the switch goes off", () => primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false })],
    ["the sign-in changes", () => setThirdwebSession({ token: "example-session-2", address: SELLER })],
  ])("should publish nothing when %s while it is signed", async (_, change) => {
    sign.mockImplementation(async (typed) => {
      act(change);
      return key.signTypedData(typed as never);
    });
    mount();
    await fill();
    await press();
    await waitFor(() => expect(sign).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Nothing was listed\./)).toBeInTheDocument();
    expect(posted).toEqual([]);
  });

  it("should publish nothing when its date passes while it is signed", async () => {
    const real = Date.now;
    sign.mockImplementation(async (typed) => {
      const signature = await key.signTypedData(typed as never);
      vi.spyOn(Date, "now").mockImplementation(() => real() + 40 * 86_400_000);
      return signature;
    });
    mount();
    await fill();
    await press();
    expect(await screen.findByText("The expiration date has already passed. Nothing was listed.")).toBeInTheDocument();
    expect(sign).toHaveBeenCalledOnce();
    expect(posted).toEqual([]);
  });

  it("should say it may be on sale when the Shop's answer is lost, and offer no second listing", async () => {
    answer = () => ({ status: 502, body: "bad gateway" });
    mount();
    await fill();
    await press();
    expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("we couldn't tell whether it was published");
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: /Try again|Sell/ })).toBeNull();
    expect(posted).toHaveLength(1);
  });

  it.each<[string, string | RegExp]>([
    ["no", "The Shop didn't accept the listing. Nothing was listed."],
    ["the trade must expire within 730 days", /^That date is too far ahead\. Choose an earlier one, or check the date and time on this device\. Nothing was listed\.$/],
  ])("should say the Shop refused it, and let it be tried again: %s", async (message, said) => {
    answer = () => ({ status: 400, body: { ok: false, message } });
    mount();
    await fill();
    await press();
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  describe("and the Shop still sees an older listing of it", () => {
    const ORDER = `0x${"7a".repeat(32)}`;
    const stale = { status: 409, body: { ok: false, code: "legacy_order_open", legacyOrder: { orderId: ORDER, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address } } };
    const sell = async (cancelled: string[]) => {
      const { client } = mount();
      client.setQueryData(["cancelled-listings"], cancelled);
      await fill();
      await screen.findByTestId("shop-sell-confirm");
      // Past the three seconds it waits before the second try.
      vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
      onTestFinished(() => void vi.useRealTimers());
      await press();
      await waitFor(() => expect(posted).toHaveLength(1));
      await act(() => vi.advanceTimersByTimeAsync(4_000));
    };

    it("should publish it on a second try, signed once, when the page just took that one down", async () => {
      answer = () => (posted.length === 1 ? stale : { body: { ok: true, data: { ...posted.at(-1), id: "new-1", contract: MARKET } } });
      await sell([ORDER.toUpperCase().replace("0X", "0x")]);
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([sign.mock.calls.length, posted.length]).toEqual([1, 2]);
    });

    it("should say that the Shop is still updating when it sees it for longer", async () => {
      answer = () => stale;
      await sell([ORDER]);
      expect(await screen.findByText("The earlier listing was removed. The Shop is still updating. Try again in a minute.")).toBeInTheDocument();
      expect(posted).toHaveLength(2);
    });

    it("should not try again over one the page didn't take down", async () => {
      answer = () => stale;
      await sell([`0x${"8b".repeat(32)}`]);
      expect(await screen.findByText("This item still has an on-chain listing. Nothing was listed.")).toBeInTheDocument();
      expect(posted).toHaveLength(1);
    });
  });

  it("should send a token already on sale to its removal first", async () => {
    onSale = true;
    mount();
    // The LAND's own page takes it down; the item page behind it is hidden there.
    expect(await screen.findByTestId("land-remove")).toHaveAttribute("href", `/shop/token/${LAND}/${ID}/cancel`);
    expect(screen.queryByTestId("owner-edit-price")).toBeNull();
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("is already on sale. To give it another price, remove its listing first and then sell it again. In between, nobody can buy it.");
    expect(screen.queryByLabelText("Price")).toBeNull();
  });

  it("should send one on sale with an older listing to its removal too", async () => {
    [onSale, older] = [true, true];
    const { router } = mount();
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("is already on sale. To give it another price, remove its listing first");
    fireEvent.click(within(screen.getByTestId("shop-sell-blocked")).getByRole("button", { name: "Remove listing" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/shop/token/${LAND}/${ID}/cancel`));
  });

  it("should offer to remove a listing the page didn't know of, once it finds it", async () => {
    mount();
    await fill();
    await screen.findByTestId("shop-sell-confirm");
    booked = [{ id: "row-1", tradeId: "old-1", owner: SELLER, price: MANA(5), status: "open", chainId: 1, contractAddress: LAND, tokenId: ID, marketplaceAddress: MARKET, expiresAt: Date.now() + 86_400_000 }];
    await press();
    await screen.findByText(/This item is already on sale\. Nothing was listed\./);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try again" }));
    expect(within(await screen.findByTestId("shop-sell-blocked")).getByRole("button", { name: "Remove listing" })).toBeInTheDocument();
    expect([sign.mock.calls.length, posted.length]).toEqual([0, 0]);
  });

  it("should let it be sold again once the listing it found was removed in another tab", async () => {
    mount();
    await fill();
    await screen.findByTestId("shop-sell-confirm");
    booked = [{ id: "row-1", tradeId: "old-1", owner: SELLER, price: MANA(5), status: "open", chainId: 1, contractAddress: LAND, tokenId: ID, marketplaceAddress: MARKET, expiresAt: Date.now() + 86_400_000 }];
    await press();
    await screen.findByText(/This item is already on sale\. Nothing was listed\./);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("shop-sell-blocked");
    booked = [];
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByLabelText("Price")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-sell-blocked")).toBeNull();
  });

  it("should not keep a listing it found once closed for the next time it is opened", async () => {
    allowed = false;
    const { router, client } = mount();
    await fill();
    const allow = within(await screen.findByTestId("shop-allow-confirm")).getByRole("button", { name: "Authorize" });
    booked = [{ id: "row-1", tradeId: "old-1", owner: SELLER, price: MANA(5), status: "open", chainId: 1, contractAddress: LAND, tokenId: ID, marketplaceAddress: MARKET, expiresAt: Date.now() + 86_400_000 }];
    let open: () => void = () => {};
    gate = new Promise((resolve) => (open = resolve));
    fireEvent.click(allow);
    await act(async () => void (await router.navigate(`/shop/token/${LAND}/${ID}`)));
    await waitFor(() => expect(screen.queryByTestId("shop-allow-confirm")).toBeNull());
    await act(async () => (open(), void (await new Promise((resolve) => setTimeout(resolve, 100)))));
    expect(client.getQueryCache().findAll({ queryKey: ["listing-found"] }).filter((query) => query.state.data)).toEqual([]);
    booked = [];
    await act(async () => void (await router.navigate(`/shop/token/${LAND}/${ID}/sell`)));
    expect(await screen.findByLabelText("Price")).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("should say how many parcels an Estate has, where its price is set and where it is confirmed", async () => {
    mount(ESTATE);
    const dialog = () => within(screen.getByTestId("shop-sell"));
    await screen.findByLabelText("Price");
    await waitFor(() => expect(dialog().getByText("Estate · 2 parcels")).toBeInTheDocument());
    await fill();
    expect(within(await screen.findByTestId("shop-sell-confirm")).getByText("Estate · 2 parcels")).toBeInTheDocument();
  });

  it("should ask for a permission taken back since it was given here, instead of taking the earlier one for it", async () => {
    allowed = false;
    const refresh = vi.fn(async () => (show(), false));
    show({ review: null, done: { kind: "allowed", steps: [] }, refresh });
    mount();
    await fill();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // The mocked store tells nobody: the page draws again.
    act(() => primeRemoteFlags({ ...ON }));
    expect(await screen.findByTestId("shop-allow-confirm")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-sell-confirm")).toBeNull();
  });

  it("should take no price over what it can sign, before anything is paid", async () => {
    mount();
    const price = await screen.findByLabelText("Price");
    await screen.findByText(/Listing is free\./);
    expect(screen.getByRole("note")).toHaveTextContent("Buyers pay in MANA on Ethereum, and it goes to your account. Listing is free. Removing the listing before its date has a network fee.");
    fireEvent.change(price, { target: { value: "1000000000" } });
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    fireEvent.change(price, { target: { value: "1000000000.1" } });
    expect(await screen.findByText("Enter 1,000,000,000 MANA or less.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("should not call listing free while it can't tell whether the permission is needed", async () => {
    unread = true;
    mount();
    expect(await screen.findByText("We couldn't check if the Marketplace is authorized, so it can't be listed yet.")).toBeInTheDocument();
    expect(screen.queryByText(/is free/)).toBeNull();
    expect(screen.getByText(/Removing the listing before its date has a network fee\./)).toBeInTheDocument();
  });

  it("should still sell from the review when the permission can't be read again under it", async () => {
    const view = mount();
    await fill();
    const review = within(await screen.findByTestId("shop-sell-confirm"));
    unread = true;
    await act(() => view.client.refetchQueries({ queryKey: ["resale-approval"] }));
    expect(review.getByRole("button", { name: /Sell for/ })).toBeEnabled();
    unread = false;
    await press();
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
  });

  it("should not take the place of a wallet's sale under way when the account changes to this one", async () => {
    const plain = fakeWallet({ chainId: 1, key: `0x${"7".repeat(64)}` });
    owner = plain.address;
    let asked = false;
    const ask = plain.request.bind(plain);
    plain.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_signTypedData_v4") await new Promise<void>(() => (asked = true));
      return ask(request as never);
    };
    const view = mount(LAND, plain);
    await fill();
    await press();
    await waitFor(() => expect(asked).toBe(true));
    setThirdwebSession({ token: "example-session-1", address: SELLER });
    view.setHost({ identity: testIdentity(SELLER, 365 * 86_400_000), walletKind: "managed" });
    // Still the sale under way, not this account's own empty form, and with nothing of the wallet that sells.
    expect(screen.getByRole("progressbar", { name: "Finishing the last request…" })).toBeInTheDocument();
    expect(screen.getByTestId("shop-sell")).not.toHaveTextContent(/wallet/i);
    expect(screen.queryByLabelText("Price")).toBeNull();
    expect(screen.queryByTestId("shop-sell-blocked")).toBeNull();
  });

  it("should not sell with the email trading switch off, nor a NAME", async () => {
    primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false });
    const off = mount();
    await waitFor(() => expect(screen.queryByLabelText("Price")).toBeNull());
    off.unmount();
    primeRemoteFlags(ON);
    mount(NAMES);
    expect(await screen.findByTestId("shop-sell-blocked")).toBeInTheDocument();
    expect(screen.queryByLabelText("Price")).toBeNull();
    expect(sign).not.toHaveBeenCalled();
  });

  it("should open the page only with the email trading switch on, whatever the Marketplace's own audience", async () => {
    mount();
    expect(await screen.findByLabelText("Price")).toBeInTheDocument();
    cleanup();
    primeRemoteFlags({ ...ON, "dapps-shop-email-trading": false });
    const { router } = mount();
    expect(await screen.findByText("the overview")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/shop/overview");
  });
});

describe("when the price of LAND is far below its recent sales", () => {
  const PLAIN = "Anyone can buy it at this price, so check it before you go on.";
  const LOW = "This price is well below recent sales";
  const PARCEL = "Recent parcel sales are around 2,000 MANA.";
  const warning = async () => within(await screen.findByTestId("shop-sell-confirm")).findByTestId("shop-sell-warning");

  it("should say so on an email account's review, with the figure, before anything is signed", async () => {
    mount();
    await fill("999");
    await waitFor(async () => expect(await warning()).toHaveTextContent(`${LOW}${PARCEL} ${PLAIN}`));
    expect(sign).not.toHaveBeenCalled();
  });

  it("should count an Estate's parcels", async () => {
    mount(ESTATE);
    await fill("1999");
    await waitFor(async () => expect(await warning()).toHaveTextContent(`${LOW}Recent parcel sales are around 2,000 MANA each, so about 4,000 MANA for this Estate's 2 parcels. ${PLAIN}`));
  });

  it("should say so on a browser wallet's review", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    owner = wallet.address;
    mount(LAND, wallet);
    await fill("999");
    await waitFor(async () => expect(await warning()).toHaveTextContent(`${LOW}${PARCEL} ${PLAIN}`));
    expect(wallet.signed).toHaveLength(0);
  });

  it("should say so before the seller pays for the permission, and let the price be changed there", async () => {
    allowed = false;
    mount();
    await fill("200");
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    expect(await allow.findByTestId("shop-allow-price")).toHaveTextContent(`${LOW}${PARCEL} You set 200 MANA. To change it, go back before you pay.`);
    fireEvent.click(allow.getByRole("button", { name: "Back" }));
    expect(await screen.findByLabelText("Price")).toHaveValue("200");
    await fill("2000");
    const usual = within(await screen.findByTestId("shop-allow-confirm"));
    expect(usual.queryByTestId("shop-allow-price")).toBeNull();
    expect(usual.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect([confirm.mock.calls.length, sign.mock.calls.length]).toEqual([0, 0]);
  });

  it("should say so before a fee that went up is confirmed, though the sales came after the permission was asked for", async () => {
    allowed = false;
    let arrive = () => {};
    const late = new Promise<void>((resolve) => (arrive = resolve));
    landSales = (() => late.then(() => soldAt(2_000))) as never;
    mount();
    await fill("200");
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    const fee = { likely: ETH.likelyFee, max: ETH.maxFee };
    confirm.mockImplementationOnce(async () => (show({ review: null, send: { kind: "fee-moved", steps: [{ step: "allow", state: "waiting" }], confirmedMax: 1n, fee, ethBalance: ETH.balance } }), false));
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    act(() => primeRemoteFlags({ ...ON }));
    expect(await screen.findByRole("button", { name: "Confirm the new fee" })).toBeInTheDocument();
    expect(screen.queryByTestId("shop-allow-price")).toBeNull();
    arrive();
    expect(await screen.findByTestId("shop-allow-price")).toHaveTextContent(`${LOW}${PARCEL} You set 200 MANA. To change it, cancel and start again.`);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("should not go back while what Authorize started is being checked", async () => {
    allowed = false;
    mount();
    await fill("200");
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    await allow.findByTestId("shop-allow-price");
    let checked = () => {};
    gate = new Promise((resolve) => (checked = resolve));
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(allow.getByRole("button", { name: "Back" })).toBeDisabled());
    await act(async () => checked());
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(allow.getByRole("button", { name: "Back" })).toBeEnabled();
  });

  it("should say so again on the review, once the permission is given", async () => {
    allowed = false;
    mount();
    await fill("200");
    const allow = within(await screen.findByTestId("shop-allow-confirm"));
    await allow.findByTestId("shop-allow-price");
    confirm.mockImplementationOnce(async () => ((allowed = true), show({ review: null, done: { kind: "allowed", steps: [] } }), true));
    fireEvent.click(allow.getByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    // The mocked store tells nobody: the page draws again.
    act(() => primeRemoteFlags({ ...ON }));
    expect(await warning()).toHaveTextContent(LOW);
  });

  it("should list it at that price all the same", async () => {
    mount();
    await fill("1");
    await waitFor(async () => expect(await warning()).toHaveTextContent(LOW));
    await press();
    await screen.findByTestId("shop-sell-done");
    expect(posted[0]!.received[0]!.amount).toBe(MANA(1));
  });

  it("should follow the price as it is changed", async () => {
    mount();
    await fill("1");
    await waitFor(async () => expect(await warning()).toHaveTextContent(LOW));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await fill("1000");
    expect(await warning()).toHaveTextContent(new RegExp(`^${PLAIN}$`));
  });

  it.each<[string, () => { status?: number; body: unknown }]>([
    ["the sales can't be read", () => ({ status: 503, body: { ok: false } })],
    ["there are too few sales", () => soldAt(2_000, 19)],
    ["the sales are months old", () => soldAt(2_000, 20, 91)],
  ])("should warn of nothing new, and list it, when %s", async (_, answers) => {
    const asked = vi.fn(answers);
    landSales = asked;
    mount();
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await fill("1");
    expect(await warning()).toHaveTextContent(new RegExp(`^${PLAIN}$`));
    await press();
    await screen.findByTestId("shop-sell-done");
    expect(asked).toHaveBeenCalledOnce();
  });
});
