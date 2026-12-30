// @vitest-environment jsdom
// An account that signed in here and that nothing in this browser signs for: an email account whose in-app signer is gone, or
// a wallet account with no wallet here. It sees its own actions, on the token's page and on the pages opened by address, and
// each one says what to do first. Whatever its sign-in, nothing is asked of a signer or sent.
import "@/features/shop/test-setup";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { soldCollections } from "@shop/market/lib/sendable";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";

import { bid, MANA, nftRow } from "@/features/shop/market/fixtures";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, type Who } from "./market-test-harness";

vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("@/data/lib/creators/chain/collectionFactories", () => ({ isDecentralandCollection: async () => true, trustedRpc: () => async () => "0x" }));
vi.mock("@/features/shop/discovery/pages/Overview", () => ({ default: () => <p>the overview</p> }));

const ID = "105312";
const LAND = landNetwork(CHAIN.ETHEREUM).land;
const OTHER = `0x${"b2".repeat(20)}`;
const SWITCHES = { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": true };
const POLYGON = { name: "a Polygon wearable", contract: BOOK.collection, chainId: CHAIN.POLYGON, category: "wearable" as const };
/** An older collection on Ethereum, one of those an email account sells from there. */
const ETHEREUM = { name: "an Ethereum wearable", contract: soldCollections(CHAIN.ETHEREUM).find((address) => !Object.values(landNetwork(CHAIN.ETHEREUM)).some((land) => String(land).toLowerCase() === address))!, chainId: CHAIN.ETHEREUM, category: "wearable" as const };
const PARCEL = { name: "a parcel", contract: LAND, chainId: CHAIN.ETHEREUM, category: "parcel" as const };
const NAME = { name: "a NAME", contract: landNetwork(CHAIN.ETHEREUM).nameRegistrar, chainId: CHAIN.ETHEREUM, category: "ens" as const };
type Token = typeof POLYGON | typeof ETHEREUM | typeof PARCEL | typeof NAME;

const did = { signIn: vi.fn(), connect: vi.fn(), posts: [] as string[] };
/** How each account comes in: recorded by email or with a wallet, or a sign-in nobody recorded. */
const ACCOUNTS = {
  email: { who: "web2" as Who, host: { provider: null, signerAway: () => "managed" as const } },
  wallet: { who: "web3" as Who, host: { provider: null, web3Usable: false, signerAway: () => "web3" as const } },
  "an unrecorded sign-in": { who: "web2" as Who, host: { provider: null, signerAway: () => null } },
};

let restoreChain: () => void;
function open(who: keyof typeof ACCOUNTS, token: Token, page: "" | "/sell" | "/cancel" | "/bids", onSale = page === "/cancel") {
  const account = ACCOUNTS[who];
  const wallet = fakeWallet({ chainId: token.chainId });
  const market = latestOffChainMarketplace(token.chainId).address;
  const row = nftRow({ tokenId: ID, itemId: token.category === "wearable" ? "7" : null, name: "Neon Jacket", category: token.category, contract: token.contract, chainId: token.chainId, owner: wallet.address, ...(onSale ? { onSale: { price: MANA(9), tradeId: "own-1" } } : {}) });
  const listed = { ...row.order, marketplaceAddress: market, expiresAt: Date.now() + 20 * 86_400_000 };
  const offered = bid({ id: "b1", bidder: OTHER, seller: wallet.address, contractAddress: token.contract, tokenId: ID, chainId: token.chainId, network: token.chainId === CHAIN.POLYGON ? "MATIC" : "ETHEREUM", tradeContractAddress: market, expiresAt: Date.now() + 20 * 86_400_000 });
  const routes: FakeRoute[] = [
    { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) },
    { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: onSale ? [listed] : [], total: onSale ? 1 : 0 } }) },
    { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [offered], total: 1, page: 0, pages: 1, limit: 100 } } }) },
    { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: false } } }) },
    // The page reads the price of what is on sale with a POST: it asks nothing of the account.
    { method: "POST", path: /\/purchase-offers$/, reply: () => ({ status: 500, body: { ok: false } }) },
    { method: "POST", path: /./, reply: ({ url }) => (did.posts.push(url.pathname), { status: 500, body: { ok: false } }) },
  ];
  const mounted = mountShop({ path: `/shop/token/${token.contract}/${ID}${page}`, who: account.who, wallet, host: { ...account.host, onSignIn: did.signIn, onConnectWallet: did.connect }, routes });
  return { ...mounted, wallet };
}

/** The relay, which nothing reaches; other reads fail. */
const fetched = async (url: unknown): Promise<Response> => {
  if (String(url).endsWith("/transactions")) did.posts.push("/transactions");
  throw new Error(`unexpected fetch ${String(url)}`);
};
const originalFetch = globalThis.fetch;
beforeEach(() => {
  resetShopQueries();
  did.signIn.mockClear();
  did.connect.mockClear();
  did.posts = [];
  globalThis.fetch = fetched as typeof fetch;
  const zero = () => 0n;
  const allowed = () => true;
  restoreChain = fakeChain({
    contracts: Object.fromEntries([
      ...[CHAIN.POLYGON, CHAIN.ETHEREUM].flatMap((chain) => [
        [latestOffChainMarketplace(chain).address, { abi: MARKETPLACE_ABI, answer: zero }] as const,
        [manaToken(chain).address, { abi: ERC20_ABI, answer: zero }] as const,
      ]),
      ...[POLYGON, ETHEREUM, PARCEL, NAME].map((token) => [token.contract, { abi: ERC721_ABI, answer: allowed }] as const),
    ]),
  });
  primeRemoteFlags(SWITCHES);
});
afterEach(() => {
  cleanup();
  restoreChain();
  globalThis.fetch = originalFetch;
  primeRemoteFlags(null);
});

const nothingAsked = (wallet: ReturnType<typeof fakeWallet>) => expect([wallet.signed.length, wallet.sent.length, did.posts]).toEqual([0, 0, []]);
const signInDialog = async () => {
  expect(await screen.findByText("Sign in again to continue.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(did.signIn).toHaveBeenCalledTimes(1);
};
const walletDialog = async (what: string) => {
  expect(await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === `${what} needs a web3 wallet in this browser.`)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
  expect(did.connect).toHaveBeenCalledTimes(1);
};
const says = (who: keyof typeof ACCOUNTS, what: string) => (who === "email" ? signInDialog() : walletDialog(what));

/** The page of what it owns, once it is read: a transfer at most. */
const sellsNothing = async () => {
  const manage = await screen.findByTestId("manage-actions");
  await waitFor(() => expect(manage).toHaveTextContent(/You own this|Transfer/));
  expect(within(manage).queryByTestId("owner-resell")).toBeNull();
};

/** The page's actions, opened from the token's own page, and what a wallet's dialog calls each. */
const FROM_THE_PAGE: [string, string, Token, boolean, string, string][] = [
  ["Sell", POLYGON.name, POLYGON, false, "owner-resell", "Listing an item"],
  ["Sell", ETHEREUM.name, ETHEREUM, false, "owner-resell", "Listing an item"],
  ["Change price", POLYGON.name, POLYGON, true, "owner-edit-price", "Listing an item"],
  ["Remove listing", POLYGON.name, POLYGON, true, "owner-remove", "Removing this listing"],
  ["Remove listing", ETHEREUM.name, ETHEREUM, true, "owner-remove", "Removing this listing"],
  ["Transfer", POLYGON.name, POLYGON, false, "owner-transfer", "Transferring Neon Jacket"],
  ["Transfer", ETHEREUM.name, ETHEREUM, false, "owner-transfer", "Transferring Neon Jacket"],
];

describe.each(["email", "wallet"] as const)("when nothing here signs for an account that came in by %s", (who) => {
  it.each(FROM_THE_PAGE)("%s on %s should say what to do first", async (_action, _name, token, onSale, testId, what) => {
    const { wallet } = open(who, token, "", onSale);
    fireEvent.click(await within(await screen.findByTestId("manage-actions")).findByTestId(testId));
    await says(who, what);
    nothingAsked(wallet);
  });

  it.each([POLYGON, ETHEREUM, PARCEL])("the offers page of $name should offer Accept and say what to do first", async (token) => {
    const { wallet } = open(who, token, "/bids");
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await says(who, "Accepting an offer");
    nothingAsked(wallet);
  });

  it.each([
    ["sell", POLYGON.name, POLYGON, "Listing an item"],
    ["sell", ETHEREUM.name, ETHEREUM, "Listing an item"],
    ["cancel", POLYGON.name, POLYGON, "Removing this listing"],
    ["cancel", ETHEREUM.name, ETHEREUM, "Removing this listing"],
  ] as const)("the %s page of %s should open by its address and say what to do first", async (page, _name, token, what) => {
    const { wallet, router } = open(who, token, `/${page}`);
    await says(who, what);
    expect(router.state.location.pathname).toBe(`/shop/token/${token.contract}/${ID}/${page}`);
    nothingAsked(wallet);
  });
});

describe("when an email account's signer is gone and it holds a NAME", () => {
  it.each([
    ["Transfer", false, "owner-transfer"],
    ["Remove listing", true, "owner-remove"],
  ])("%s should ask to sign in again, and the page should offer no sale", async (_action, onSale, testId) => {
    const { wallet } = open("email", NAME, "", onSale);
    const manage = await screen.findByTestId("manage-actions");
    const action = await within(manage).findByTestId(testId);
    expect(within(manage).getAllByRole("link").map((link) => link.textContent)).toEqual([onSale ? "Remove from sale" : "Transfer", "Manage in Creator Hub"]);
    fireEvent.click(action);
    await signInDialog();
    nothingAsked(wallet);
  });
});

describe("when nobody recorded how the account signed in", () => {
  it.each([POLYGON, ETHEREUM])("should offer no sale on $name", async (token) => {
    open("an unrecorded sign-in", token, "");
    await sellsNothing();
  });

  it.each(["sell", "cancel", "bids"] as const)("should send it from the %s page to the overview", async (page) => {
    open("an unrecorded sign-in", POLYGON, `/${page}`);
    expect(await screen.findByText("the overview")).toBeInTheDocument();
  });
});

describe("when an email account's signer is gone and it would not trade with it either", () => {
  it.each([
    ["the trading switch off", POLYGON.name, { "dapps-shop-ethereum-by-email": true }, POLYGON],
    ["the trading switch off", ETHEREUM.name, { "dapps-shop-ethereum-by-email": true }, ETHEREUM],
    ["the Ethereum switch off", ETHEREUM.name, { "dapps-shop-email-trading": true }, ETHEREUM],
  ])("should offer no sale with %s on %s", async (_, _name, flags, token) => {
    primeRemoteFlags(flags);
    open("email", token, "");
    await sellsNothing();
  });
});
