// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation, useNavigate } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Hex } from "viem";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

// Whether the node sells MANA by card: off unless a test says so, so Buy MANA leads to the wallets by default.
const byCard = vi.hoisted(() => ({ value: "off" as "pending" | "on" | "off" }));
const readEstateAsShown = vi.hoisted(() => vi.fn());
vi.mock("@shop/land/estate", async (original) => ({ ...(await original<object>()), readEstateAsShown }));
vi.mock("../market/components/useTxWatch", async (original) => ({ ...(await original<object>()), lookAtReceipt: vi.fn(async () => "waiting") }));
const capability = vi.hoisted(() => ({ on: false }));
vi.mock("../market/ethereum/capability", () => ({ useEthereumByEmail: () => capability.on, holdWallet: () => {}, ethereumWalletNow: () => null }));
vi.mock("../market/purchase/lookAtPurchase", () => ({ lookAt: vi.fn(async () => "waiting"), lookAtApproval: vi.fn(async () => "waiting"), lookAtClearing: vi.fn(async () => "waiting") }));
vi.mock("../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => byCard.value }));
vi.mock("../market/lib/failureReport", async (original) => ({ ...(await original<object>()), reportShopFailure: vi.fn(async () => {}) }));
// The card dialog itself is tested in its own file; here only what the notice opens it with matters.
vi.mock("../mana/BuyManaModal", () => ({
  default: ({ network, onViewBalance }: { network?: string; onViewBalance?: () => void }) => (
    <div role="dialog" aria-label="Buy MANA" data-network={network}>
      {onViewBalance ? <button onClick={onViewBalance}>View balance</button> : null}
    </div>
  ),
}));

import { erc20Abi, resetUnconfirmedAllowancesForTests } from "@dcl/one-ui/apps/shop/land/evm";
import { shortAddress } from "@shop/model/address";
import { estateResult, NET, OWNER, parcelResult, rentalListing, sampleTiles, saleOrder, TENANT } from "./fixtures";
import { epochMs, manaText, mediumDateText } from "./format";
import { maxPriceOfPeriods } from "@shop/land/rentalTerms";
import { EstateUpgradeWarning } from "./LandSections";
import LandsPage from "./LandsPage";
import RentalTxModal from "./RentalTxModal";
import RentPage from "./RentPage";
import { lookAtReceipt, type TxEnd, type TxLook } from "../market/components/useTxWatch";
import { lookAt, lookAtApproval, lookAtClearing } from "../market/purchase/lookAtPurchase";
import { rentalsAbi } from "./rentals";
import { fakeWallet, rentableReads, stubClient, type Answer } from "./testkit";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { LandPage, ShopHarness, type SessionKind } from "./testkit-react";
import { REPORTED_LINE } from "../detail/reportedToken";
import * as reportedReads from "../market/lib/reported";
import { resetSentRentalsForTests } from "./sentRentals";
import { MapNotReadyError } from "./tiles";
import { reportShopFailure } from "../market/lib/failureReport";
import { dateInputValue } from "../market/pages/tokenActionUi";
import { erc721Abi } from "@dcl/one-ui/apps/shop/land/evm";

const MANA = 10n ** 18n;
const timing = { poll: { retries: 2, delayMs: 0 }, wait: { pollMs: 0, timeoutMs: 50 }, watchMs: 5 };
const tiles = async () => ({ tiles: sampleTiles(), lastModified: null });
/** Why a server's index can't answer, written for whoever runs it: no page shows it. */
const REASON = "LAND and estate ownership reads the land-authz index, which is not published yet (EXAMPLE_SETTING)";
const nfts = (results: unknown[], status = 200): Answer => ({ status, body: status === 200 ? { data: results, total: results.length } : { error: "Service Unavailable", message: REASON, source: "nft-indexer" } });

function readerOf(wallet: ReturnType<typeof fakeWallet>) {
  return { chainId: 1, call: (to: string, data: Hex) => wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<Hex> };
}

/** No Credits anywhere: LAND is paid in MANA only. The MANA notice's "credit or debit card" is a payment card, not the currency. */
function noCredits() {
  expect((document.body.textContent ?? "").replaceAll(/credit or debit card/gi, "")).not.toMatch(/credit/i);
}

/** The tone of the notice that says this. */
const tone = (text: string | RegExp) => screen.getByText(text).closest("[data-tone]")?.getAttribute("data-tone");
/** The notice that tells a session without a web3 wallet what LAND needs (the MANA notice is a note too). */
const walletNote = () => screen.queryAllByRole("note").find((n) => /web3 wallet/.test(n.textContent ?? "")) ?? null;

/** jsdom has no canvas: gives the LAND map a 2D context and returns the count of parcels its last paint marked as on sale or for rent. */
function recordMapMarks() {
  let marks = 0;
  const ctx = {
    fillStyle: "",
    setTransform() {},
    clearRect() {
      marks = 0;
    },
    fillRect() {
      if (this.fillStyle === "--_sale") marks++;
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ctx) as never);
  // The map's colours are custom properties of the canvas; each resolves to its own name here.
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => (el instanceof HTMLCanvasElement ? ({ getPropertyValue: (name: string) => name } as CSSStyleDeclaration) : real(el, pseudo)));
  return () => marks;
}

/** The MANA allowance as the chain reads it: what the last approval `sent` set, else `initial`. */
function allowanceRead(initial: bigint, sent: () => readonly { fn: string; args: readonly unknown[] }[]) {
  return {
    abi: erc20Abi,
    name: "allowance",
    answer: () => {
      const last = [...sent()].reverse().find((t) => t.fn === "approve");
      return last ? (last.args[1] as bigint) : initial;
    },
  };
}

/** Picks a period in the rent dialog, by its days. */
async function pickPeriod(days: string) {
  fireEvent.click(await screen.findByRole("radio", { name: new RegExp(`^${days} · `) }));
}

async function enabledButton(name: string) {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  return screen.getByRole("button", { name });
}

afterEach(() => {
  resetUnconfirmedAllowancesForTests();
  resetSentRentalsForTests();
  vi.restoreAllMocks();
});

describe("/shop/lands", () => {
  const nftReads = (client: { requests: { url: string }[] }) => client.requests.map((r) => new URL(r.url)).filter((u) => u.pathname === "/shop-api/v1/nfts").map((u) => u.searchParams);
  const renderLands = (session: SessionKind, path: string, routes: Record<string, Answer>, loadTiles = tiles) => {
    const client = stubClient(routes);
    render(
      <ShopHarness session={session} path={path} route="/shop/lands">
        <LandsPage client={client} loadTiles={loadTiles} />
      </ShopHarness>,
    );
    return client;
  };

  it("lists LAND on sale with MANA prices and rent per day, never a credit price", async () => {
    const onSale = parcelResult({ order: saleOrder((4000n * MANA).toString()) });
    const forRent = estateResult({ rental: rentalListing({ contractAddress: NET.estate }) });
    const client = renderLands("web3", "/shop/lands?onlyOnSale=true", { "GET /shop-api/v1/nfts": nfts([onSale, forRent]) });
    expect(await screen.findByRole("link", { name: /Parcel 12,-4/ })).toHaveAttribute("href", `/shop/token/${NET.land}/${onSale.nft.tokenId}`);
    expect(screen.getByText("4K")).toBeInTheDocument();
    expect(screen.getByText("/day")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Corner Estate, 3 parcels/ })).toBeInTheDocument();
    expect(nftReads(client)).toHaveLength(1);
    const browse = nftReads(client)[0]!;
    expect([browse.get("isLand"), browse.get("isOnSale"), browse.get("sortBy"), browse.get("owner")]).toEqual(["true", "true", "recently_listed", null]);
    noCredits();
  });

  it("opens on all LAND, newest first, as the card grid (upstream's /lands default)", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const browse = nftReads(client)[0]!;
    expect([browse.get("isLand"), browse.get("isOnSale"), browse.get("isOnRent"), browse.get("sortBy")]).toEqual(["true", null, null, "newest"]);
    expect(screen.getByRole("radio", { name: "All" })).toBeChecked();
  });

  it("clears the LAND search field and restores the committed search on history navigation", async () => {
    function HistoryControls() {
      const navigate = useNavigate();
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Current query">{search}</output>
          <button onClick={() => navigate(-1)}>Back</button>
          <button onClick={() => navigate(1)}>Forward</button>
        </>
      );
    }
    const user = userEvent.setup();
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([]) });
    render(
      <ShopHarness session="web3" path="/shop/lands?search=missing" route="/shop/lands">
        <LandsPage client={client} loadTiles={tiles} />
        <HistoryControls />
      </ShopHarness>,
    );
    const input = screen.getByRole("searchbox", { name: "Search LAND" });
    expect(input).toHaveValue("missing");
    const clear = await screen.findByRole("button", { name: "Clear filters" });
    clear.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("Current query")).toBeEmptyDOMElement();
    expect(input).toHaveValue("");

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(input).toHaveValue("missing");
    await user.click(screen.getByRole("button", { name: "Forward" }));
    expect(input).toHaveValue("");
    await user.type(input, "{Enter}");
    expect(screen.getByLabelText("Current query")).not.toHaveTextContent("missing");
  });

  it("keeps an unsubmitted search while editing other filters and discards it on Clear filters", async () => {
    const user = userEvent.setup();
    renderLands("web3", "/shop/lands?section=estates", { "GET /shop-api/v1/nfts": nfts([]) });
    const input = screen.getByRole("searchbox", { name: "Search LAND" });
    await user.type(input, "unfinished");
    await user.click(screen.getByRole("checkbox", { name: "Parcels" }));
    expect(input).toHaveValue("unfinished");
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(input).toHaveValue("");
  });

  it("filters for rent through the URL and asks the index for rentals", async () => {
    const client = renderLands("web3", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": nfts([]) });
    const browse = () => nftReads(client).filter((q) => !q.has("owner"));
    await screen.findByText("No LAND matches these filters");
    fireEvent.click(screen.getByRole("radio", { name: "For Rent" }));
    await waitFor(() => expect(browse().length).toBe(2));
    const q = browse()[1]!;
    expect([q.get("isOnRent"), q.get("sortBy"), q.get("isOnSale")]).toEqual(["true", "rental_listing_date", null]);
    fireEvent.click(await screen.findByRole("checkbox", { name: "30 days" }));
    await waitFor(() => expect(browse().at(-1)!.getAll("rentalDays")).toEqual(["30"]));
  });

  it("leaves dissolved (0 LAND) estates out like upstream, unless a size filter is set", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    expect(nftReads(client)[0]!.get("minEstateSize")).toBe("1");
    fireEvent.click(screen.getByRole("checkbox", { name: "Parcels" }));
    await waitFor(() => expect(nftReads(client).length).toBe(2));
    expect(nftReads(client)[1]!.get("minEstateSize")).toBeNull();
  });

  it("filters by price in MANA: a typed bound on Enter, over a 0 to 4,000,000 MANA slider", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    expect(screen.getByRole("slider", { name: "Minimum price" })).toHaveAttribute("aria-valuetext", "0 MANA");
    expect(screen.getByRole("slider", { name: "Maximum price" })).toHaveAttribute("aria-valuetext", "4,000,000 MANA");
    const min = screen.getByRole("textbox", { name: "Min price in MANA" });
    fireEvent.change(min, { target: { value: "2500" } });
    fireEvent.keyDown(min, { key: "Enter" });
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBe("2500"));
    noCredits();
  });

  it.each([
    ["from 0", "/shop/lands", "1"],
    ["from 100 MANA", "/shop/lands?minPrice=100", "120"],
  ])("moves the minimum price one step %s with the keyboard and asks the index for it", async (_from, path, expected) => {
    const client = renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: String(Number(slider.value) + 1) } });
    fireEvent.keyUp(slider, { key: "ArrowRight" });
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBe(expected));
  });

  it("keeps a typed maximum price when the minimum handle moves, and a link's lone plaza maximum when its handle moves", async () => {
    const client = renderLands("web3", "/shop/lands?maxPrice=5000000&maxDistanceToPlaza=5", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const low = screen.getByRole("slider", { name: "Minimum price" }) as HTMLInputElement;
    fireEvent.change(low, { target: { value: String(Number(low.value) + 3) } });
    fireEvent.pointerUp(low);
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBe("3"));
    expect(nftReads(client).at(-1)!.get("maxPrice")).toBe("5000000");
    const far = screen.getByRole("slider", { name: "Maximum distance from a plaza" });
    fireEvent.change(far, { target: { value: "7" } });
    fireEvent.pointerUp(far);
    await waitFor(() => expect(nftReads(client).at(-1)!.get("maxDistanceToPlaza")).toBe("7"));
    expect(nftReads(client).at(-1)!.get("minDistanceToPlaza")).toBeNull();
  });

  it.each([
    ["the minimum onto a typed 2,400 maximum", "/shop/lands?maxPrice=2400", "Minimum price", "Maximum price", ["2400", "2400"]],
    ["the maximum onto a typed 2,600 minimum", "/shop/lands?minPrice=2600", "Maximum price", "Minimum price", ["2600", "2600"]],
    ["the minimum onto an 18-decimal maximum", "/shop/lands?maxPrice=2400.999999999999999999", "Minimum price", "Maximum price", ["2400.999999999999999999", "2400.999999999999999999"]],
    ["the maximum onto a long decimal minimum", "/shop/lands?minPrice=2600.0000000000001", "Maximum price", "Minimum price", ["2600.0000000000001", "2600.0000000000001"]],
  ])("sends the other bound's exact amount when dragging %s, never an empty range", async (_case, path, moved, still, expected) => {
    const client = renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const handle = screen.getByRole("slider", { name: moved }) as HTMLInputElement;
    const other = screen.getByRole("slider", { name: still }) as HTMLInputElement;
    const reads = nftReads(client).length;
    fireEvent.change(handle, { target: { value: other.value } });
    fireEvent.pointerUp(handle);
    await waitFor(() => expect(nftReads(client).length).toBeGreaterThan(reads));
    const q = nftReads(client).at(-1)!;
    expect([q.get("minPrice"), q.get("maxPrice")]).toEqual(expected);
  });

  it.each([
    ["a negative amount on Enter", "/shop/lands", "-1", (el: HTMLElement) => fireEvent.keyDown(el, { key: "Enter" }), ""],
    ["a negative amount on leaving the field", "/shop/lands", "-1", (el: HTMLElement) => fireEvent.blur(el), ""],
    ["a malformed amount on leaving the field", "/shop/lands", "1.2.3", (el: HTMLElement) => fireEvent.blur(el), ""],
    ["a malformed amount on Enter", "/shop/lands", "1e", (el: HTMLElement) => fireEvent.keyDown(el, { key: "Enter" }), ""],
  ])("refuses %s and shows the committed minimum again", async (_case, path, typed, leave, committed) => {
    const client = renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const reads = nftReads(client).length;
    const min = screen.getByRole("textbox", { name: "Min price in MANA" });
    fireEvent.change(min, { target: { value: typed } });
    leave(min);
    await waitFor(() => expect(min).toHaveValue(committed));
    expect(nftReads(client)).toHaveLength(reads);
  });

  it("drops the price bounds on Not for Sale, so picking On Sale again does not bring them back unseen", async () => {
    const client = renderLands("web3", "/shop/lands?minPrice=100&maxPrice=900", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.get("isOnSale")).toBe("false"));
    fireEvent.click(screen.getByRole("radio", { name: "On Sale" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.get("isOnSale")).toBe("true"));
    const q = nftReads(client).at(-1)!;
    expect([q.get("minPrice"), q.get("maxPrice")]).toEqual([null, null]);
    expect(screen.queryByRole("button", { name: /Remove .*MANA filter/ })).toBeNull();
  });

  it("removes one rental period chip and keeps the others", async () => {
    const client = renderLands("web3", "/shop/lands?onlyOnRent=true&rentalDays=7&rentalDays=30", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    fireEvent.click(screen.getByRole("button", { name: "Remove 30 days filter" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.getAll("rentalDays")).toEqual(["7"]));
    expect(nftReads(client).at(-1)!.get("isOnRent")).toBe("true");
  });

  it("keeps a slider release and a filter changed right after it", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.pointerUp(slider);
    fireEvent.click(screen.getByRole("switch", { name: "Adjacent to road" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.get("adjacentToRoad")).toBe("true"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const q = nftReads(client).at(-1)!;
    expect([q.get("minPrice"), q.get("adjacentToRoad")]).toEqual(["1", "true"]);
  });

  it("lets a minimum typed after a slider release win over it", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.pointerUp(slider);
    const min = screen.getByRole("textbox", { name: "Min price in MANA" });
    fireEvent.change(min, { target: { value: "50" } });
    fireEvent.keyDown(min, { key: "Enter" });
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBe("50"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(nftReads(client).at(-1)!.get("minPrice")).toBe("50");
  });

  it.each([
    ["price", "/shop/lands", "Minimum price", ["1", "3"], "minPrice", "3"],
    ["plaza", "/shop/lands?minDistanceToPlaza=1&maxDistanceToPlaza=10", "Maximum distance from a plaza", ["8", "6"], "maxDistanceToPlaza", "6"],
  ])("sends the latest release when a %s handle moves again", async (_kind, path, name, [first, second], param, expected) => {
    const client = renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name });
    fireEvent.change(slider, { target: { value: first } });
    fireEvent.pointerUp(slider);
    fireEvent.change(slider, { target: { value: second } });
    await new Promise((resolve) => setTimeout(resolve, 520));
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(nftReads(client).at(-1)!.get(param)).toBe(expected));
  });

  it.each([
    ["Clear all", () => fireEvent.click(screen.getByRole("button", { name: "Clear all" }))],
    ["its chip", () => fireEvent.click(screen.getByRole("button", { name: "Remove From 3 MANA filter" }))],
  ])("keeps a price removed with %s right after a slider release removed", async (_how, removeIt) => {
    const client = renderLands("web3", "/shop/lands?minPrice=1", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(slider, { target: { value: "3" } });
    fireEvent.pointerUp(slider);
    removeIt();
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(nftReads(client).at(-1)!.get("minPrice")).toBeNull();
  });

  it("keeps a run of slider releases in one history entry, and Back leaves it for good", async () => {
    function QueryAndBack() {
      const navigate = useNavigate();
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Current query">{search}</output>
          <button onClick={() => navigate(-1)}>Back</button>
        </>
      );
    }
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([]) });
    render(
      <ShopHarness session="web3" path="/shop/lands?minPrice=1" route="/shop/lands">
        <LandsPage client={client} loadTiles={tiles} />
        <QueryAndBack />
      </ShopHarness>,
    );
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    for (const step of ["2", "3", "4"]) {
      fireEvent.change(slider, { target: { value: step } });
      fireEvent.keyUp(slider, { key: "ArrowRight" });
    }
    expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=4");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=1"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=1");
    expect(nftReads(client).at(-1)!.get("minPrice")).toBe("1");
  });

  it("starts a new slider run after Back, even on an entry with the same query", async () => {
    function QueryAndBack() {
      const navigate = useNavigate();
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Current query">{search}</output>
          <button onClick={() => navigate(-1)}>Back</button>
        </>
      );
    }
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([]) });
    render(
      <ShopHarness session="web3" path="/shop/lands?minPrice=1" route="/shop/lands">
        <LandsPage client={client} loadTiles={tiles} />
        <QueryAndBack />
      </ShopHarness>,
    );
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    const release = (value: string) => {
      fireEvent.change(slider, { target: { value } });
      fireEvent.pointerUp(slider);
    };
    release("2");
    release("1");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=1"));
    release("3");
    expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=3");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=1"));
  });

  it("starts a new slider run after Forward onto the run's own entry", async () => {
    function QueryBackForward() {
      const navigate = useNavigate();
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Current query">{search}</output>
          <button onClick={() => navigate(-1)}>Back</button>
          <button onClick={() => navigate(1)}>Forward</button>
        </>
      );
    }
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([]) });
    render(
      <ShopHarness session="web3" path="/shop/lands?minPrice=1" route="/shop/lands">
        <LandsPage client={client} loadTiles={tiles} />
        <QueryBackForward />
      </ShopHarness>,
    );
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    const release = (value: string) => {
      fireEvent.change(slider, { target: { value } });
      fireEvent.pointerUp(slider);
    };
    release("2");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=1"));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=2"));
    release("3");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=2"));
  });

  it("checks a typed maximum against a minimum just set by the slider, and clears that minimum when below it", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(slider, { target: { value: "3" } });
    fireEvent.pointerUp(slider);
    const max = screen.getByRole("textbox", { name: "Max price in MANA" });
    fireEvent.change(max, { target: { value: "2" } });
    fireEvent.keyDown(max, { key: "Enter" });
    await waitFor(() => expect(nftReads(client).at(-1)!.get("maxPrice")).toBe("2"));
    expect(nftReads(client).at(-1)!.get("minPrice")).toBeNull();
  });

  it.each([
    ["a minimum over the maximum, typed first on the way to a higher range", "/shop/lands?minPrice=100&maxPrice=200", "Min price in MANA", "500", ["500", null]],
    ["a maximum under the minimum", "/shop/lands?minPrice=100&maxPrice=200", "Max price in MANA", "50", [null, "50"]],
    ["a minimum a hair over an 18-decimal maximum", "/shop/lands?maxPrice=2400.999999999999999999", "Min price in MANA", "2401", ["2401", null]],
  ])("sends %s and clears the other bound, so the range never inverts", async (_case, path, field, typed, [minPrice, maxPrice]) => {
    const client = renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const input = screen.getByRole("textbox", { name: field });
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.blur(input);
    await waitFor(() => expect(nftReads(client).at(-1)!.get(field.startsWith("Min") ? "minPrice" : "maxPrice")).toBe(typed));
    const q = nftReads(client).at(-1)!;
    expect([q.get("minPrice"), q.get("maxPrice")]).toEqual([minPrice, maxPrice]);
  });

  it("keeps the price and plaza sliders in separate history entries", async () => {
    function QueryAndBack() {
      const navigate = useNavigate();
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Current query">{search}</output>
          <button onClick={() => navigate(-1)}>Back</button>
        </>
      );
    }
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([]) });
    render(
      <ShopHarness session="web3" path="/shop/lands?minDistanceToPlaza=1&maxDistanceToPlaza=10" route="/shop/lands">
        <LandsPage client={client} loadTiles={tiles} />
        <QueryAndBack />
      </ShopHarness>,
    );
    await screen.findByText("No LAND matches these filters");
    const price = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(price, { target: { value: "3" } });
    fireEvent.pointerUp(price);
    const plaza = screen.getByRole("slider", { name: "Maximum distance from a plaza" });
    fireEvent.change(plaza, { target: { value: "5" } });
    fireEvent.pointerUp(plaza);
    expect(screen.getByLabelText("Current query")).toHaveTextContent("maxDistanceToPlaza=5");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Current query")).toHaveTextContent("maxDistanceToPlaza=10"));
    expect(screen.getByLabelText("Current query")).toHaveTextContent("minPrice=3");
  });

  it("keeps a maximum being typed when the slider commits the minimum", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const max = screen.getByRole("textbox", { name: "Max price in MANA" });
    fireEvent.change(max, { target: { value: "20" } });
    const slider = screen.getByRole("slider", { name: "Minimum price" });
    fireEvent.change(slider, { target: { value: "3" } });
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(nftReads(client).at(-1)!.get("minPrice")).toBe("3"));
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect(max).toHaveValue("20");
    fireEvent.keyDown(max, { key: "Enter" });
    await waitFor(() => expect(nftReads(client).at(-1)!.get("maxPrice")).toBe("20"));
    expect(nftReads(client).at(-1)!.get("minPrice")).toBe("3");
  });

  it("clears only the chips' filters on Clear all, keeping the search, the sort and the owner scope", async () => {
    const client = renderLands("web3", "/shop/lands?search=plaza&owned=true&section=estates&sortBy=name", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    const reads = nftReads(client).length;
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(nftReads(client).length).toBeGreaterThan(reads));
    const q = nftReads(client).at(-1)!;
    expect([q.get("search"), q.get("sortBy"), q.get("isLand"), q.get("category")]).toEqual(["plaza", "name", "true", null]);
    expect(q.get("owner")).not.toBeNull();
  });

  it("asks again for the account's own LAND on the map when the server was too busy for it", async () => {
    let asked = 0;
    const client = renderLands("web3", "/shop/lands?isMap=true", { "GET /shop-api/v1/nfts": () => (++asked === 1 ? { status: 503, body: { error: "busy" } } : { body: { data: [], total: 0 } }) });
    await waitFor(() => expect(asked).toBe(2), { timeout: 3000 });
    expect(nftReads(client).map((q) => [q.get("isLand"), q.get("skip")])).toEqual([["true", "0"], ["true", "0"]]);
  });

  it("offers Not for Sale, which asks the index for LAND with no open order and has no price filter", async () => {
    const client = renderLands("web3", "/shop/lands?minPrice=100", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.get("isOnSale")).toBe("false"));
    const q = nftReads(client).at(-1)!;
    expect([q.get("minPrice"), q.get("sortBy")]).toEqual([null, "newest"]);
    expect(screen.queryByRole("slider", { name: "Minimum price" })).toBeNull();
  });

  it("filters for LAND near a plaza with a 1 to 10 parcel distance slider", async () => {
    const client = renderLands("web3", "/shop/lands", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    fireEvent.click(screen.getByRole("switch", { name: "Near a plaza" }));
    await waitFor(() => expect(nftReads(client).at(-1)!.get("maxDistanceToPlaza")).toBe("10"));
    expect(nftReads(client).at(-1)!.get("minDistanceToPlaza")).toBe("1");
    expect(screen.getByRole("slider", { name: "Maximum distance from a plaza" })).toHaveAttribute("aria-valuetext", "10 parcels");
  });

  it("loads the next page as the grid scrolls instead of paging, with skeletons below", async () => {
    let observed: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
          observed = cb;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const page = (n: number) => Array.from({ length: 24 }, (_, i) => parcelResult({ x: n * 100 + i, y: 0 }));
    const client = renderLands("web3", "/shop/lands", {
      "GET /shop-api/v1/nfts": (_req, url) => ({ body: { data: page(url.searchParams.get("skip") === "0" ? 0 : 1), total: 60 } }),
    });
    await waitFor(() => expect(screen.getAllByTestId("land-card").length).toBe(24));
    expect(screen.queryByRole("navigation", { name: "Pages" })).toBeNull();
    expect(screen.getAllByTestId("land-skeleton").length).toBe(4);
    await waitFor(() => expect(observed).toBeTypeOf("function"));
    act(() => observed!([{ isIntersecting: true }]));
    await waitFor(() => expect(screen.getAllByTestId("land-card").length).toBe(48));
    expect(nftReads(client).at(-1)!.get("skip")).toBe("24");
    vi.unstubAllGlobals();
  });

  it("says the index is catching up instead of showing an empty market", async () => {
    renderLands("web3", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": nfts([], 503) });
    expect(await screen.findByText("LAND listings cannot be shown right now. This is a delay in our index, not an empty market.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/land-authz|EXAMPLE_SETTING|nft-indexer/);
    expect(tone(/not an empty market/)).toBe("warning");
    expect(screen.queryByText("No LAND matches these filters")).toBeNull();
  });

  it("shows a load failure with a retry", async () => {
    renderLands("web3", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": { status: 500, body: { error: "boom" } } });
    expect(await screen.findByText("The LAND listings could not be loaded.")).toBeInTheDocument();
    expect(tone("The LAND listings could not be loaded.")).toBe("error");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("draws the map from the atlas tiles, and an unmirrored grid is an outage with a way to the list", async () => {
    // The map paints only the marked parcels, each as one rectangle in the colour of the mark.
    const marks = recordMapMarks();
    renderLands("web3", "/shop/lands?isMap=true", {});
    const map = await screen.findByRole("region", { name: /LAND map: drag/ });
    await waitFor(() => expect(marks()).toBe(1));
    // The atlas image stays the base of the map after the tiles load.
    expect(map.querySelectorAll("img").length).toBe(1);
    fireEvent.click(screen.getByRole("checkbox", { name: "Available to rent" }));
    await waitFor(() => expect(marks()).toBe(2));
    fireEvent.click(screen.getByRole("checkbox", { name: "Available to buy" }));
    await waitFor(() => expect(marks()).toBe(1));
  });

  it("shows the map's age in its corner, and in the filter bar that covers that corner on phones, from one read", async () => {
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        reads.push(url);
        return Response.json({ checkedAt: Date.now() - 12 * 60_000 });
      }),
    );
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ShopHarness session="web3" path="/shop/lands?isMap=true" route="/shop/lands">
            <LandsPage client={stubClient({})} loadTiles={tiles} />
          </ShopHarness>
        </QueryClientProvider>,
      );
      const map = await screen.findByRole("region", { name: /LAND map: drag/ });
      await waitFor(() => expect(map.querySelector(".shop-landmap__status")).toHaveTextContent("Updated 12 min ago"));
      // lands.css shows the bar's copy, and hides the corner's, at 768px and below.
      expect(document.querySelector(".shop-lb-maptop .shop-lb-maptop__age")).toHaveTextContent("Updated 12 min ago");
      expect(reads.filter((url) => url.endsWith("/v2/tiles/info"))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows no age over the map's load error, in the bar or elsewhere", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ checkedAt: Date.now() - 12 * 60_000 })),
    );
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ShopHarness session="web3" path="/shop/lands?isMap=true" route="/shop/lands">
            <LandsPage client={stubClient({})} loadTiles={async () => { throw new Error("boom"); }} />
          </ShopHarness>
        </QueryClientProvider>,
      );
      expect(await screen.findByText("The LAND map could not be loaded.")).toBeInTheDocument();
      expect(tone("The LAND map could not be loaded.")).toBe("error");
      expect(document.querySelector(".shop-lb-maptop__age")).toBeNull();
      expect(screen.queryByText(/Updated/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the focus on the view switch through its arrows, and leaves it alone when the view changes otherwise", async () => {
    const user = userEvent.setup();
    let navigate!: ReturnType<typeof useNavigate>;
    const Probe = () => ((navigate = useNavigate()), null);
    render(
      <ShopHarness session="web3" path="/shop/lands" route="/shop/lands">
        <button>Elsewhere</button>
        <Probe />
        <LandsPage client={stubClient({ "GET /shop-api/v1/nfts": nfts([]) })} loadTiles={() => new Promise(() => {})} />
      </ShopHarness>,
    );
    const shown = async (name: string) => {
      await waitFor(() => expect(screen.getByRole("radio", { name })).toBeChecked());
      expect(within(screen.getByRole("radiogroup", { name: "View" })).getAllByRole("radio").filter((r) => r.tabIndex === 0)).toEqual([screen.getByRole("radio", { name })]);
      return screen.getByRole("radio", { name });
    };
    // The page opens without taking the focus.
    const grid = await shown("Grid");
    expect(document.body).toHaveFocus();
    act(() => grid.focus());
    await user.keyboard("{ArrowRight}");
    expect(await shown("Map")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(await shown("Grid")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(await shown("Map")).toHaveFocus();

    // Back changes the view with nothing focused, and then with the focus elsewhere: the switch doesn't take it.
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => void navigate(-1));
    await shown("Grid");
    expect(document.body).toHaveFocus();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    act(() => void navigate(1));
    await shown("Map");
    expect(elsewhere).toHaveFocus();
  });

  it("shows the atlas image while the map waits for its tiles", async () => {
    renderLands("web3", "/shop/lands?isMap=true", {}, () => new Promise(() => {}));
    const map = await screen.findByRole("region", { name: /LAND map: drag/ });
    expect(screen.getByText("Loading the map…")).toBeInTheDocument();
    expect(map.querySelectorAll("img").length).toBe(1);
    expect(map.querySelector("canvas")).toBeNull();
  });

  it("says that the next page couldn't be loaded, and loads it on a press", async () => {
    let observed: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
          observed = cb;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    let down = true;
    const page = (n: number) => Array.from({ length: 24 }, (_, i) => parcelResult({ x: n * 100 + i, y: 0 }));
    renderLands("web3", "/shop/lands", {
      "GET /shop-api/v1/nfts": (_req, url) => (url.searchParams.get("skip") === "0" ? { body: { data: page(0), total: 48 } } : down ? { status: 500, body: {} } : { body: { data: page(1), total: 48 } }),
    });
    await waitFor(() => expect(observed).toBeTypeOf("function"));
    act(() => observed!([{ isIntersecting: true }]));
    expect(await screen.findByText("More LAND could not be loaded.")).toBeInTheDocument();
    expect(tone("More LAND could not be loaded.")).toBe("error");
    expect(screen.getAllByTestId("land-card")).toHaveLength(24);
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("More LAND could not be loaded.")).toBeNull());
    act(() => observed!([{ isIntersecting: true }]));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(48));
  });

  it("reports a map that is not ready", async () => {
    renderLands("web3", "/shop/lands?isMap=true", {}, async () => {
      throw new MapNotReadyError();
    });
    expect(await screen.findByText("The LAND map is catching up and cannot be shown yet.")).toBeInTheDocument();
    expect(tone(/The LAND map is catching up/)).toBe("warning");
    expect(screen.getByRole("alert")).toHaveTextContent("The LAND map is catching up");
    fireEvent.click(screen.getByRole("button", { name: "Show the list instead" }));
    await screen.findByRole("region", { name: "LAND results" });
  });

  it.each([
    ["an email account", "web2", "/shop/lands?isMap=false"],
    ["an email account looking at rentals", "web2", "/shop/lands?isMap=false&onlyOnRent=true"],
    ["an email account on the map", "web2", "/shop/lands?isMap=true"],
    ["a visitor", "signedOut", "/shop/lands?isMap=false"],
  ] as const)("shows %s no notice asking for a web3 wallet", async (_who, session, path) => {
    renderLands(session, path, { "GET /shop-api/v1/nfts": nfts([]) }, () => new Promise(() => {}));
    await screen.findByText("LAND purchases require MANA.");
    expect(walletNote()).toBeNull();
    noCredits();
  });

  it.each([
    ["the list", "/shop/lands?isMap=false"],
    ["the map", "/shop/lands?isMap=true"],
  ])("tells every visitor on %s that LAND is bought with MANA and leads Buy MANA to the account's wallets", async (_view, path) => {
    renderLands("web3", path, { "GET /shop-api/v1/nfts": nfts([]) }, () => new Promise(() => {}));
    const lead = await screen.findByText("LAND purchases require MANA.");
    expect(lead.closest("p")).toHaveTextContent("LAND purchases require MANA. Don't have any? You can buy MANA with a credit or debit card.");
    fireEvent.click(screen.getByRole("button", { name: "Buy MANA" }));
    expect(await screen.findByTestId("elsewhere")).toBeInTheDocument();
  });

  it("opens the card dialog on Ethereum MANA from Buy MANA while the node sells MANA by card, leads its View balance to the wallets, and leads a signed-out visitor there", async () => {
    byCard.value = "on";
    try {
      renderLands("web3", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": nfts([]) }, () => new Promise(() => {}));
      fireEvent.click(await screen.findByRole("button", { name: "Buy MANA" }));
      expect(await screen.findByRole("dialog", { name: "Buy MANA" })).toHaveAttribute("data-network", "ethereum");
      expect(screen.queryByTestId("elsewhere")).toBeNull();
      // View balance leaves the LAND page for the account's wallets, where the balance shows.
      fireEvent.click(screen.getByRole("button", { name: "View balance" }));
      expect(await screen.findByTestId("elsewhere")).toBeInTheDocument();
      cleanup();
      renderLands("signedOut", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": nfts([]) }, () => new Promise(() => {}));
      fireEvent.click(await screen.findByRole("button", { name: "Buy MANA" }));
      expect(await screen.findByTestId("elsewhere")).toBeInTheDocument();
    } finally {
      byCard.value = "off";
    }
  });

  it("shows no wallet notice to a web3 session", async () => {
    renderLands("web3", "/shop/lands?isMap=false", { "GET /shop-api/v1/nfts": nfts([]) });
    await screen.findByText("No LAND matches these filters");
    expect(walletNote()).toBeNull();
  });
});

// Spied on by the test of a report the page has not read yet.
vi.mock("../market/lib/reported", { spy: true });
const report = vi.hoisted(() => ({ reported: false, listeners: new Set<() => void>() }));
vi.mock("../detail/reportedToken", async (original) => {
  const { useSyncExternalStore } = await import("react");
  return { ...(await original<typeof import("../detail/reportedToken")>()), useReportedToken: () => useSyncExternalStore((l) => (report.listeners.add(l), () => void report.listeners.delete(l)), () => report.reported) };
});
const setReported = (reported: boolean) => {
  report.reported = reported;
  for (const tell of report.listeners) tell();
};
afterEach(() => void (report.reported = false));

/** As the node answers a LAND to claim back: nothing of it is open, and its last rental is over. */
const endedRental = () => rentalListing({ status: "executed", tenant: TENANT, startedAt: Date.now() - 8 * 86_400_000, rentedDays: 7 });

describe("the page of a LAND, for its owner", () => {
  const route = "/shop/token/:contractAddress/:tokenId";
  const renderManage = (session: SessionKind, result: ReturnType<typeof parcelResult> | null, extra: Record<string, Answer> = {}, wallet?: ReturnType<typeof fakeWallet>, account = OWNER, waits: typeof timing & { rereadMs?: number } = timing) => {
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts(result ? [result] : []), ...extra });
    const contract = result?.nft.contractAddress ?? NET.land;
    const token = result?.nft.tokenId ?? "1";
    render(
      <ShopHarness session={session} account={account} provider={wallet ?? null} path={`/shop/token/${contract}/${token}`} route={route}>
        <LandPage client={client} loadTiles={tiles} timing={waits} />
      </ShopHarness>,
    );
    return client;
  };

  it("gives the owner what they can do with it, and says that it is on sale", async () => {
    const result = parcelResult({ order: saleOrder((4000n * MANA).toString()) });
    renderManage("web3", result, {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect((await screen.findByText("Listed for sale")).closest("[data-tone]")).toHaveTextContent(new RegExp(`Anyone can buy it for 4,000 MANA until ${mediumDateText(epochMs(result.order!.expiresAt))}\\.$`));
    const actions = within(screen.getByTestId("land-owner-actions"));
    expect([...actions.getAllByRole("link"), ...actions.getAllByRole("button")].map((el) => [el.textContent, el.dataset.variant])).toEqual([["Transfer", "dark"], ["Edit sale listing", "secondaryLight"], ["Rent", "text"]]);
    expect(actions.getByRole("link", { name: "Edit sale listing" })).toHaveAttribute("href", `/shop/token/${NET.land}/${result.nft.tokenId}/sell`);
    expect(actions.getByRole("link", { name: "Transfer" })).toHaveAttribute("href", `/shop/token/${NET.land}/${result.nft.tokenId}/transfer`);
    expect(actions.getByRole("button", { name: "Rent" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Manage in Creator Hub" })).toHaveAttribute("href", "/download/creator-hub");
    // What a buyer is offered isn't for its owner.
    for (const id of ["make-offer", "land-buy", "land-price", "land-not-for-sale"]) expect(screen.queryByTestId(id)).toBeNull();
    noCredits();
  });

  it("says on which terms it is listed for rent, and for sale too", async () => {
    const rental = rentalListing();
    const rent = new RegExp(`rent it for ${manaText(maxPriceOfPeriods(rental))} MANA a day until ${mediumDateText(rental.expiration)}\\. It can be rented for .+ days?\\.$`);
    renderManage("web3", parcelResult({ rental }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect((await screen.findByText("Listed for rent")).closest("[data-tone]")).toHaveTextContent(rent);
    cleanup();
    renderManage("web3", parcelResult({ rental, order: saleOrder((4000n * MANA).toString()) }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    const both = (await screen.findByText("Listed for sale and for rent")).closest("[data-tone]");
    expect(both).toHaveTextContent(/Anyone can buy it for 4,000 MANA until .+, or rent it for/);
    expect(both).toHaveTextContent(rent);
  });

  it("leaves the Creator Hub out while the LAND is rented, and says why", async () => {
    const rental = rentalListing({ status: "executed", tenant: TENANT, startedAt: Date.now() - 86_400_000, rentedDays: 7 });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    const state = (await screen.findByText(/^Rented until /)).closest("[data-tone]");
    expect(state).toHaveTextContent(`Rented until ${mediumDateText(rental.startedAt! + 7 * 86_400_000)}${shortAddress(TENANT)} rents it for`);
    expect(state).toHaveTextContent(/You can't transfer it, sell it or build on it until the rent has finished and you've claimed it back\.$/);
    for (const name of ["Transfer", "Sell"]) expect(screen.getByRole("button", { name })).toBeDisabled();
    expect(screen.queryByRole("link", { name: "Manage in Creator Hub" })).toBeNull();
  });

  it("opens the removal confirmation from the outlined rental action without sending a transaction", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }] });
    renderManage("web3", parcelResult({ rental: rentalListing() }), {}, wallet);
    const opener = await enabledButton("Edit rent listing");
    fireEvent.click(opener);
    const editor = await screen.findByRole("dialog", { name: /^Edit listing/ });
    const remove = await within(editor).findByRole("button", { name: "Remove listing" });
    fireEvent.click(remove);
    const confirmation = await screen.findByRole("dialog", { name: /^Remove listing/ });
    expect(confirmation.matches("dialog[open]")).toBe(true);
    expect(within(confirmation).getByRole("note")).toHaveTextContent("Nobody will be able to rent it from this listing anymore. It has a network fee.");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.keyDown(confirmation, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("lets the owner of a LAND reported as stolen take its listings down, claim or transfer it, but not list it", async () => {
    setReported(true);
    const wallet = fakeWallet({ account: OWNER, chainId: 1 });
    const result = parcelResult({ order: saleOrder((4000n * MANA).toString()), rental: rentalListing() });
    renderManage("web3", result, {}, wallet);
    expect(await screen.findByTestId("token-reported")).toHaveTextContent(REPORTED_LINE);
    expect(screen.queryByRole("link", { name: "Edit sale listing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit rent listing" })).toBeNull();
    expect(screen.getByRole("link", { name: "Remove sale listing" })).toHaveAttribute("href", `/shop/token/${NET.land}/${result.nft.tokenId}/cancel`);
    expect(screen.getByRole("link", { name: "Transfer" })).toBeInTheDocument();
    fireEvent.click(await enabledButton("Remove rent listing"));
    expect(await screen.findByRole("dialog", { name: /^Remove listing/ })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("offers a reported LAND with nothing listed neither a sale nor a rental, and still claims it back", async () => {
    setReported(true);
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    await screen.findByTestId("token-reported");
    expect(await enabledButton("Claim Parcel")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /List for rent|^Rent$/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sell" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sell" })).toBeNull();
  });

  it("asks nothing of the wallet from a rental dialog opened before the report was read", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => false }] });
    renderManage("web3", parcelResult(), {}, wallet);
    fireEvent.click(await enabledButton("Rent"));
    const dialog = await screen.findByRole("dialog", { name: /^List for rent/ });
    const authorize = await within(dialog).findByRole("button", { name: "Authorize" });
    act(() => setReported(true));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(REPORTED_LINE);
    expect(authorize).toBeDisabled();
    await act(async () => fireEvent.click(authorize));
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("asks for no permission to rent out a LAND reported since its page read it", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => false }] });
    renderManage("web3", parcelResult(), {}, wallet);
    fireEvent.click(await enabledButton("Rent"));
    const dialog = await screen.findByRole("dialog", { name: /^List for rent/ });
    const authorize = await within(dialog).findByRole("button", { name: "Authorize" });
    const read = vi.spyOn(reportedReads, "refuseReported").mockRejectedValue(new reportedReads.ReportedTokenError());
    onTestFinished(() => read.mockRestore());
    await act(async () => fireEvent.click(authorize));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This item was reported as stolen, so this can't be completed.");
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("holds the removal dialog open while the wallet request is pending", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1 });
    const request = wallet.request.bind(wallet);
    let rejectTransaction!: (error: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectTransaction = reject; });
    vi.spyOn(wallet, "request").mockImplementation((args) => args.method === "eth_sendTransaction" ? pending : request(args));

    const rental = rentalListing();
    const asset = { chainId: 1, contractAddress: NET.land, tokenId: rental.tokenId, openRentalId: rental.id, category: "parcel" as const, name: "Parcel 12,-4", image: "" };
    const onClose = vi.fn();
    render(<RentalTxModal kind="remove" account={OWNER} provider={wallet}
      asset={asset} rental={rental} onDone={vi.fn()} onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: /^Remove listing/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove listing" }));
    await waitFor(() => expect(within(dialog).getByRole("status")).toHaveTextContent("Confirm the transaction in your wallet"));
    expect(within(dialog).queryByRole("button")).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    vi.mocked(reportShopFailure).mockClear();
    const declined = Object.assign(new Error("User rejected the request."), { code: 4001 });
    rejectTransaction(declined);
    expect(await within(dialog).findByRole("button", { name: "Try again" })).toBeEnabled();
    // With no Shop session around the dialog, the account kind is unknown.
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "remove_land_rental", error: declined, chainId: 1, account: "unknown" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(wallet.sent).toHaveLength(0);
  });

  it("gives nothing of its owner's to anyone else", async () => {
    renderManage("web3", parcelResult({ rental: rentalListing() }), {}, fakeWallet({ account: TENANT, chainId: 1 }), TENANT);
    expect(await screen.findByTestId("land-rent")).toBeInTheDocument();
    expect(screen.queryByTestId("land-owner-actions")).toBeNull();
    expect(screen.queryByText("Listed for rent")).toBeNull();
  });

  it("asks whoever comes to manage it to sign in, and nobody else", async () => {
    const onSignIn = vi.fn();
    const visit = (hash: string) =>
      render(
        <ShopHarness session="signedOut" path={`/shop/token/${NET.land}/1${hash}`} route={route} host={{ onSignIn }}>
          <LandPage client={stubClient({ "GET /shop-api/v1/nfts": nfts([parcelResult()]) })} loadTiles={tiles} />
        </ShopHarness>,
      );
    visit("");
    await screen.findByTestId("land-sale-box");
    expect(screen.queryByTestId("land-owner-sign-in")).toBeNull();
    cleanup();
    visit("#manage");
    const ask = await screen.findByTestId("land-owner-sign-in");
    expect(ask).toHaveTextContent("Sign in to manage Parcel 12,-4.");
    fireEvent.click(within(ask).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("says that the LAND couldn't be loaded, and loads it on a press", async () => {
    let down = true;
    const client = stubClient({ "GET /shop-api/v1/nfts": () => (down ? { status: 500, body: {} } : { body: { data: [parcelResult()], total: 1 } }) });
    render(
      <ShopHarness session="web3" account={OWNER} path={`/shop/token/${NET.land}/1`} route={route}>
        <LandPage client={client} loadTiles={tiles} />
      </ShopHarness>,
    );
    expect(await screen.findByText("This LAND could not be loaded.")).toBeInTheDocument();
    expect(tone("This LAND could not be loaded.")).toBe("error");
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Rent" })).toBeInTheDocument();
  });

  it("explains the index outage", async () => {
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([], 503) });
    render(
      <ShopHarness session="web3" account={OWNER} path={`/shop/token/${NET.land}/1`} route={route}>
        <LandPage client={client} loadTiles={tiles} />
      </ShopHarness>,
    );
    expect(await screen.findByText("This LAND cannot be shown right now. This is a delay in our index.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/land-authz|EXAMPLE_SETTING|nft-indexer/);
    expect(tone(/cannot be shown right now/)).toBe("warning");
  });

  it("tells a web2 owner that managing LAND isn't available to it, with nothing of a wallet, and offers none of it", async () => {
    renderManage("web2", parcelResult());
    expect(await screen.findByRole("note")).toHaveTextContent("Managing this parcel isn't available from this account right now.");
    expect(screen.getByRole("note")).toHaveAttribute("data-tone", "info");
    expect(within(screen.getByRole("note")).queryByRole("button")).toBeNull();
    for (const heading of ["Rent", "Sell"]) expect(screen.queryByRole("heading", { name: heading })).toBeNull();
    expect(screen.queryByRole("link", { name: "Transfer" })).toBeNull();
  });

  it("asks one nobody knows how it signed in to sign in again while the wallet here isn't its own, with nothing of a wallet", async () => {
    const signIn = vi.fn();
    render(
      <ShopHarness session="web3" account={OWNER} provider={fakeWallet({ account: TENANT, chainId: 137 })} host={{ web3Usable: false, onSignIn: signIn }} path={`/shop/token/${NET.land}/${parcelResult().nft.tokenId}`} route={route}>
        <LandPage client={stubClient({ "GET /shop-api/v1/nfts": nfts([parcelResult()]) })} loadTiles={tiles} timing={timing} />
      </ShopHarness>,
    );
    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent(/^Sign in again to continue\.Sign in$/);
    expect(document.body).not.toHaveTextContent(/wallet/i);
    expect(screen.queryByTestId("land-owner-actions")).toBeNull();
    fireEvent.click(within(note).getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it.each(["hasn't said its account", "is on the same account"])("asks one nobody knows how it signed in to sign in again while the wallet here %s, with nothing of a wallet", async (state) => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1 });
    const silent = {
      ...wallet,
      request: ((asked: { method: string }) => (asked.method === "eth_accounts" ? new Promise(() => {}) : wallet.request(asked as never))) as typeof wallet.request,
    };
    render(
      <ShopHarness session="web3" account={OWNER} provider={state === "is on the same account" ? wallet : silent} host={{ web3Usable: false, onSignIn: () => {} }} path={`/shop/token/${NET.land}/${parcelResult().nft.tokenId}`} route={route}>
        <LandPage client={stubClient({ "GET /shop-api/v1/nfts": nfts([parcelResult()]) })} loadTiles={tiles} timing={timing} />
      </ShopHarness>,
    );
    expect(await screen.findByRole("note")).toHaveTextContent(/^Sign in again to continue\.Sign in$/);
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    expect(screen.getByRole("note")).toHaveTextContent(/^Sign in again to continue\.Sign in$/);
    expect(document.body).not.toHaveTextContent(/wallet/i);
    expect(screen.queryByTestId("land-owner-actions")).toBeNull();
  });

  it("lists the LAND for rent: approval check, form, confirmation, signed post", async () => {
    const wallet = fakeWallet({
      account: OWNER,
      chainId: 1,
      reads: [
        { abi: erc721Abi, name: "isApprovedForAll", answer: () => true },
        { abi: rentalsAbi, name: "getContractIndex", answer: () => 0n },
        { abi: rentalsAbi, name: "getSignerIndex", answer: () => 0n },
        { abi: rentalsAbi, name: "getAssetIndex", answer: () => 0n },
      ],
    });
    const client = renderManage("web3", parcelResult(), { "POST /shop-api/v1/rentals-listings": { body: { ok: true, data: rentalListing() } } }, wallet);
    fireEvent.click(await enabledButton("Rent"));
    const dialog = await screen.findByRole("dialog", { name: /^List for rent/ });
    await within(dialog).findByLabelText(/Price per day/);
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "30 days" }));
    const until = (within(dialog).getByLabelText("Expiration date") as HTMLInputElement).value;
    // A price with a comma stays as it was typed and lists nothing: it never becomes 15, or 1.0005.
    for (const typed of ["1,5", "1.000,50"]) {
      fireEvent.change(within(dialog).getByLabelText(/Price per day/), { target: { value: typed } });
      expect(within(dialog).getByLabelText(/Price per day/)).toHaveValue(typed);
      expect(within(dialog).getByText(/with a point for decimals, such as 2\.5/)).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    }
    // Pasted as a person does, so a limit on the field's length would cut it: neither one may lose its end.
    const user = userEvent.setup();
    const paste = async (text: string) => {
      const field = within(dialog).getByLabelText(/Price per day/);
      await user.clear(field);
      await user.click(field);
      await user.paste(text);
      expect(field).toHaveValue(text);
    };
    await paste("1.000000000000000000,50");
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    await paste(`1${"0".repeat(58)}`);
    expect(within(dialog).getByText("This amount is too large.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    await paste("12.123456789123456789");
    expect(within(dialog).queryByText(/with a point for decimals/)).toBeNull();
    // The listing lasts through the day chosen, which can't be today.
    fireEvent.change(within(dialog).getByLabelText("Expiration date"), { target: { value: dateInputValue(Date.now()) } });
    expect(within(dialog).getByText("Choose a date after today.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Expiration date"), { target: { value: until } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    const confirmation = await screen.findByRole("dialog", { name: /^Confirm listing/ });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Parcel 12,-4 is listed for rent.")).toBeInTheDocument();
    const post = client.requests.find((r) => r.method === "POST")!;
    expect(JSON.parse(post.body!).periods).toEqual([{ minDays: 30, maxDays: 30, pricePerDay: "12123456789123456789" }]);
    expect(JSON.parse(post.body!).expiration).toBe(new Date(`${until}T23:59:59`).getTime());
    expect(wallet.signed).toHaveLength(1);
    expect(JSON.stringify(wallet.signed[0])).toContain('"pricePerDay":["12123456789123456789"]');
  });

  it("reports a listing step the owner declined in the wallet as a failed listing", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => false }], writes: [erc721Abi] });
    wallet.reject.add("eth_sendTransaction");
    renderManage("web3", parcelResult(), {}, wallet);
    fireEvent.click(await enabledButton("Rent"));
    vi.mocked(reportShopFailure).mockClear();
    const allow = await screen.findByRole("button", { name: "Authorize" });
    // What it lets the contract do and what a rental's end asks for are said in one box.
    expect(within(screen.getByRole("dialog")).getByRole("note")).toHaveTextContent(
      "First authorize the Rentals contract to move your parcel. It has a network fee, and it's needed only once. When a rental ends, you can claim your parcel back, with a network fee, or list it for rent again for free.",
    );
    fireEvent.click(allow);
    expect(await screen.findByText("You declined the request in your wallet. Nothing was sent.")).toBeInTheDocument();
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "list_land_rental", chainId: 1, account: "web3" }));
  });

  it("reports taking the earlier listing down, on the way to an edited one, as a failed removal", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }], writes: [rentalsAbi] });
    wallet.reject.add("eth_sendTransaction");
    renderManage("web3", parcelResult({ rental: rentalListing() }), {}, wallet);
    fireEvent.click(await enabledButton("Edit rent listing"));
    const editor = await screen.findByRole("dialog", { name: /^Edit listing/ });
    fireEvent.change(await within(editor).findByLabelText(/Price per day/), { target: { value: "13" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Update listing" }));
    vi.mocked(reportShopFailure).mockClear();
    const takeDown = await within(editor).findByRole("button", { name: "Confirm transaction" });
    expect(within(editor).getByRole("note")).toHaveTextContent("To change it, you first remove the previous listing and then sign the new one.");
    fireEvent.click(takeDown);
    expect(await within(editor).findByText("You declined the request in your wallet. Nothing was sent.")).toBeInTheDocument();
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "remove_land_rental", chainId: 1, account: "web3" }));
  });

  it.each<[string, { rented?: boolean; autoMine?: boolean }, RegExp]>([
    ["somebody rented it first", { rented: true }, /Someone rented this LAND right before/],
    ["the index is behind", {}, /The transaction confirmed; the listing will update shortly/],
    ["it is still confirming", { autoMine: false }, /still confirming/],
  ])("asks for one removal on the way to an edited listing, and for no new one, when %s", async (_, { rented, autoMine = true }, text) => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }], writes: [rentalsAbi], autoMine });
    const reads = vi.fn(() => ({ body: { data: [parcelResult({ rental: rentalListing() })], total: 1 } }));
    renderManage("web3", parcelResult({ rental: rentalListing() }), { "GET /shop-api/v1/nfts": reads, "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing(rented ? { status: "executed" } : {}) } } }, wallet);
    fireEvent.click(await enabledButton("Edit rent listing"));
    const editor = await screen.findByRole("dialog", { name: /^Edit listing/ });
    fireEvent.change(await within(editor).findByLabelText(/Price per day/), { target: { value: "13" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Update listing" }));
    fireEvent.click(await within(editor).findByRole("button", { name: "Confirm transaction" }));
    expect(await within(editor).findByText(text)).toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: /Confirm transaction|Sign message|Back/ })).toBeNull();
    expect(within(editor).getByRole("link", { name: "View transaction" })).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(1);
    const before = reads.mock.calls.length;
    fireEvent.click(within(editor).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
  });

  it("signs the edited listing once the previous one is removed, with one action at a time", async () => {
    const zero = (name: string) => ({ abi: rentalsAbi, name, answer: () => 0n });
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }, zero("getContractIndex"), zero("getSignerIndex"), zero("getAssetIndex")], writes: [rentalsAbi] });
    renderManage("web3", parcelResult({ rental: rentalListing() }), { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "cancelled" }) } }, "POST /shop-api/v1/rentals-listings": { body: { ok: true, data: rentalListing() } } }, wallet);
    fireEvent.click(await enabledButton("Edit rent listing"));
    const editor = await screen.findByRole("dialog", { name: /^Edit listing/ });
    fireEvent.change(await within(editor).findByLabelText(/Price per day/), { target: { value: "13" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Update listing" }));
    expect(within(editor).queryByRole("button", { name: "Sign message" })).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Confirm transaction" }));
    const sign = await within(editor).findByRole("button", { name: "Sign message" });
    expect(within(editor).getAllByRole("button")).toEqual([sign]);
    fireEvent.click(sign);
    expect(await screen.findByText("Parcel 12,-4 is listed for rent.")).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(1);
    expect(wallet.signed).toHaveLength(1);
  });

  const openEdit = async (wallet: ReturnType<typeof fakeWallet>, routes: Parameters<typeof renderManage>[2] = {}, waits = timing) => {
    renderManage("web3", parcelResult({ rental: rentalListing() }), routes, wallet, OWNER, waits);
    fireEvent.click(await enabledButton("Edit rent listing"));
    const editor = await screen.findByRole("dialog", { name: /^Edit listing/ });
    fireEvent.change(await within(editor).findByLabelText("Price per day in MANA"), { target: { value: "13" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Update listing" }));
    fireEvent.click(within(editor).getByRole("button", { name: "Confirm transaction" }));
    return editor;
  };
  const approved = { abi: erc721Abi, name: "isApprovedForAll", answer: () => true };

  it("pays for no removal of the earlier listing when the LAND was reported since, as the edited one would be refused", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi] });
    const read = vi.spyOn(reportedReads, "refuseReported").mockRejectedValue(new reportedReads.ReportedTokenError());
    onTestFinished(() => read.mockRestore());
    const editor = await openEdit(wallet);
    expect(await within(editor).findByRole("alert")).toHaveTextContent("This item was reported as stolen, so this can't be completed.");
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
    act(() => setReported(true));
    expect(within(editor).getByRole("button", { name: "Confirm transaction" })).toBeDisabled();
  });

  it("pays for no removal when the report reaches the page once it was read again, and says so once", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi] });
    let answer!: () => void;
    const read = vi.spyOn(reportedReads, "refuseReported").mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    onTestFinished(() => read.mockRestore());
    const editor = await openEdit(wallet);
    await waitFor(() => expect(read).toHaveBeenCalled());
    act(() => setReported(true));
    await act(async () => answer());
    expect(await within(editor).findByRole("button", { name: "Confirm transaction" })).toBeDisabled();
    expect(within(editor).getAllByRole("alert").map((alert) => alert.textContent)).toEqual([REPORTED_LINE]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("says how a removal already sent ended when the LAND is reported meanwhile", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi], autoMine: false });
    const editor = await openEdit(wallet);
    await waitFor(() => expect(wallet.sent).toHaveLength(1));
    act(() => setReported(true));
    expect(await within(editor).findByText(/still confirming/)).toBeInTheDocument();
    expect(within(editor).getByText(REPORTED_LINE)).toBeInTheDocument();
    expect(within(editor).getByRole("link", { name: "View transaction" })).toBeInTheDocument();
    expect(wallet.signed).toHaveLength(0);
  });

  it("can be closed once the earlier listing is down and the LAND was reported, with nothing signed", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi] });
    const editor = await openEdit(wallet, { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "cancelled" }) } } });
    await within(editor).findByRole("button", { name: "Sign message" });
    act(() => setReported(true));
    expect(within(editor).getByText(REPORTED_LINE)).toBeInTheDocument();
    fireEvent.click(within(editor).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Edit listing/ })).toBeNull());
    expect([wallet.sent.length, wallet.signed.length]).toEqual([1, 0]);
  });

  it("offers a removal the network reverted again, on the way to an edited listing", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi], autoMine: false });
    const editor = await openEdit(wallet, {}, { ...timing, wait: { pollMs: 5, timeoutMs: 20_000 } });
    // The link is there while it confirms.
    expect(await within(editor).findByRole("link", { name: "View transaction" })).toBeInTheDocument();
    expect(within(editor).queryByRole("button")).toBeNull();
    for (const hash of wallet.receipts.keys()) wallet.receipts.set(hash, 0);
    expect(await within(editor).findByText(/The network reverted the transaction/)).toBeInTheDocument();
    fireEvent.click(within(editor).getByRole("button", { name: "Confirm transaction" }));
    await waitFor(() => expect(wallet.sent).toHaveLength(2));
  });

  it("lets the owner leave an edit once the new listing wasn't signed", async () => {
    const zero = (name: string) => ({ abi: rentalsAbi, name, answer: () => 0n });
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved, zero("getContractIndex"), zero("getSignerIndex"), zero("getAssetIndex")], writes: [rentalsAbi] });
    wallet.reject.add("eth_signTypedData_v4");
    const editor = await openEdit(wallet, { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "cancelled" }) } } });
    fireEvent.click(await within(editor).findByRole("button", { name: "Sign message" }));
    expect(await within(editor).findByText(/You declined the request/)).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: "Sign message" })).toBeEnabled();
    fireEvent.click(within(editor).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  /** What the network says of what was sent, asked by the page that holds it. */
  const network = (look: TxEnd) => {
    vi.mocked(lookAtReceipt).mockImplementation(async () => look);
    onTestFinished(() => void vi.mocked(lookAtReceipt).mockImplementation(async () => "waiting"));
  };
  const claimLeft = async (wallet: ReturnType<typeof fakeWallet>, routes: Parameters<typeof renderManage>[2] = {}) => {
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), routes, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    await within(dialog).findByText(/still confirming/);
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(tone(/Your claim was sent, and this page doesn't show it yet/)).toBe("info");
    // One notice at a time: what was sent stands in for what the LAND still says.
    expect(screen.queryByText("The rental is over")).toBeNull();
  };

  it("holds a listing whose removal is still confirming, and lets it go once the network reverts it", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi], autoMine: false });
    const editor = await openEdit(wallet);
    await within(editor).findByText(/still confirming/);
    fireEvent.click(within(editor).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(await screen.findByText(/listing's removal was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View transaction" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit rent listing" })).toBeDisabled();
    vi.mocked(reportShopFailure).mockClear();
    network("reverted");
    expect(await screen.findByText(/The network reverted the transaction/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit rent listing" })).toBeEnabled();
    expect(wallet.sent).toHaveLength(1);
    expect(reportShopFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flow: "remove_land_rental", error: expect.objectContaining({ name: "TxRevertedError" }) }));
  });

  it("says what the last tenant keeps before a LAND the Rentals contract still holds is listed again", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }] });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet);
    fireEvent.click(await enabledButton("List for rent again"));
    const dialog = await screen.findByRole("dialog", { name: /^List for rent again/ });
    expect(await within(dialog).findByRole("note")).toHaveTextContent(
      "List this parcel for rent again, for free. The last tenant keeps deciding what is on it until it is rented again. To stop that, claim it back, with a network fee.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByLabelText(/Price per day/)).toBeInTheDocument();
  });

  it("offers a claim the network reverted again, in its dialog", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet, OWNER, { ...timing, wait: { pollMs: 5, timeoutMs: 20_000 } });
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    expect(within(dialog).getByRole("note")).toHaveTextContent("Your parcel goes back to your wallet, and its rental listing ends. It has a network fee.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    expect(await within(dialog).findByRole("link", { name: "View transaction" })).toBeInTheDocument();
    for (const hash of wallet.receipts.keys()) wallet.receipts.set(hash, 0);
    expect(await within(dialog).findByText(/The network reverted the transaction/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("link", { name: "View transaction" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(wallet.sent).toHaveLength(2));
  });

  it("holds a claim still confirming", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    await within(dialog).findByText(/still confirming/);
    expect(within(dialog).queryByRole("button", { name: /Try again|Claim Parcel|Cancel/ })).toBeNull();
    expect(within(dialog).getByRole("link", { name: "View transaction" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeDisabled();
  });

  it("lets a claim go once it confirms and the LAND shows back in its account, though the page was left meanwhile", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    cleanup();
    let back = false;
    const held = parcelResult({ owner: NET.rentals, rental: endedRental() });
    renderManage(
      "web3",
      held,
      {
        "GET /shop-api/v1/nfts": () => ({ body: { data: [back ? parcelResult() : held], total: 1 } }),
        "PATCH /shop-api/v1/rentals-listings/rental-1": () => ({ body: { ok: true, data: { ...endedRental(), status: "claimed" } } }),
      },
      wallet,
    );
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    back = true;
    network("confirmed");
    expect(await screen.findByRole("button", { name: "Rent" })).toBeEnabled();
    expect(screen.queryByText(/Your claim was sent/)).toBeNull();
  });

  it("still holds a claim after leaving the page and coming back", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    cleanup();
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet);
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeDisabled();
  });

  it("keeps showing the LAND opened again while the page that was left gives up following its claim", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    cleanup();
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet);
    await screen.findByText(/Your claim was sent, and this page doesn't show it yet/);
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeInTheDocument();
  });

  it("holds a claim whose wallet changed account and came back", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet, OWNER, { ...timing, wait: { pollMs: 5, timeoutMs: 20_000 } });
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    await within(dialog).findByRole("link", { name: "View transaction" });
    act(() => wallet.emit("accountsChanged", [TENANT]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => wallet.emit("accountsChanged", [OWNER]));
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeDisabled();
    expect(wallet.sent).toHaveLength(1);
  });

  it.each([
    { what: "claim", flow: "claim_land", button: "Claim Parcel" },
    { what: "listing's removal", flow: "remove_land_rental", button: "Edit rent listing" },
  ])("tells once that a $what reverted after its wallet changed account and came back, and offers it again", async ({ what, flow, button }) => {
    const waits = { ...timing, watchMs: 60, wait: { pollMs: 5, timeoutMs: 20_000 } };
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [approved], writes: [rentalsAbi], autoMine: false });
    const request = vi.spyOn(wallet, "request");
    if (flow === "claim_land") {
      renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet, OWNER, waits);
      fireEvent.click(await enabledButton(button));
      fireEvent.click(within(await screen.findByRole("dialog", { name: /^Claim Parcel/ })).getByRole("button", { name: button }));
    } else await openEdit(wallet, {}, waits);
    await within(screen.getByRole("dialog")).findByRole("link", { name: "View transaction" });
    vi.mocked(reportShopFailure).mockClear();
    act(() => wallet.emit("accountsChanged", [TENANT]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => wallet.emit("accountsChanged", [OWNER]));
    await screen.findByText(new RegExp(`Your ${what} was sent, and this page doesn't show it yet`));
    // The dialog that was left stops asking the wallet: only the page watches it now.
    const looks = () => request.mock.calls.filter(([{ method }]) => method === "eth_getTransactionReceipt").length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = looks();
    for (const hash of wallet.receipts.keys()) wallet.receipts.set(hash, 0);
    network("reverted");
    expect(await screen.findByText(/The network reverted the transaction/)).toBeInTheDocument();
    expect(looks()).toBe(before);
    expect(screen.getByRole("button", { name: button })).toBeEnabled();
    expect(reportShopFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flow, error: expect.objectContaining({ name: "TxRevertedError" }) }));
  });

  it("offers a claim again once the page that holds it sees it reverted", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    vi.mocked(reportShopFailure).mockClear();
    network("reverted");
    expect(await screen.findByText(/The network reverted the transaction/)).toBeInTheDocument();
    expect(screen.queryByText(/Your claim was sent/)).toBeNull();
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeEnabled();
    expect(reportShopFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flow: "claim_land" }));
  });

  /** A claim whose wallet prompt is still open after its page was left and opened again; `approve` confirms it there. */
  const claimPrompted = async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    const request = wallet.request.bind(wallet);
    let approve!: () => void;
    const approved = new Promise<void>((resolve) => (approve = resolve));
    const asked = vi.fn();
    wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_sendTransaction") {
        asked();
        await approved;
      }
      return request(args);
    }) as typeof wallet.request;
    const held = parcelResult({ owner: NET.rentals, rental: endedRental() });
    renderManage("web3", held, {}, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    fireEvent.click(within(await screen.findByRole("dialog", { name: /^Claim Parcel/ })).getByRole("button", { name: "Claim Parcel" }));
    await waitFor(() => expect(asked).toHaveBeenCalledOnce());
    cleanup();
    renderManage("web3", held, {}, wallet);
    return { approve, open: () => enabledButton("Claim Parcel") };
  };

  it("holds a claim its wallet approved after the page was left and opened again", async () => {
    const { approve, open } = await claimPrompted();
    await open();
    approve();
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claim Parcel" })).toBeDisabled();
  });

  it("closes a claim's dialog when the wallet sends that claim from the page that was left", async () => {
    const { approve, open } = await claimPrompted();
    fireEvent.click(await open());
    expect(await screen.findByRole("dialog", { name: /^Claim Parcel/ })).toBeInTheDocument();
    approve();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
  });

  it("reads the LAND again while it holds a claim, for one the wallet sent with another fee", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    cleanup();
    let back = false;
    const held = parcelResult({ owner: NET.rentals, rental: endedRental() });
    renderManage(
      "web3",
      held,
      {
        "GET /shop-api/v1/nfts": () => ({ body: { data: [back ? parcelResult() : held], total: 1 } }),
        "PATCH /shop-api/v1/rentals-listings/rental-1": () => ({ body: { ok: true, data: endedRental() } }),
      },
      wallet,
      OWNER,
      { ...timing, rereadMs: 10 },
    );
    expect(await screen.findByText(/Your claim was sent, and this page doesn't show it yet/)).toBeInTheDocument();
    back = true;
    // Its first hash never gets a receipt: nothing but the LAND says it is done.
    expect(await screen.findByRole("button", { name: "Rent" })).toBeEnabled();
    expect(screen.queryByText(/Your claim was sent/)).toBeNull();
  });

  it("claims again a LAND claimed before, whose listing stayed open and was rented since", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await claimLeft(wallet);
    cleanup();
    renderManage("web3", parcelResult({ rental: rentalListing() }), {}, wallet);
    await enabledButton("Edit rent listing");
    cleanup();
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, wallet);
    expect(await enabledButton("Claim Parcel")).toBeEnabled();
    expect(screen.queryByText(/Your claim was sent/)).toBeNull();
  });

  it("shows a LAND back in its account as free, though its rental doesn't show as claimed yet", async () => {
    renderManage("web3", parcelResult({ rental: endedRental() }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByRole("button", { name: "Rent" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.queryByText(/locked until the rent has finished/)).toBeNull();
  });

  it("reports nothing for a listing's approval still confirming, which nothing here watches", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => false }], writes: [erc721Abi], autoMine: false });
    renderManage("web3", parcelResult(), {}, wallet);
    fireEvent.click(await enabledButton("Rent"));
    vi.mocked(reportShopFailure).mockClear();
    fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
    expect(await screen.findByText(/still confirming/)).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(1);
    expect(reportShopFailure).not.toHaveBeenCalled();
  });

  it("asks for the Rentals operator approval before the listing form", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => false }], writes: [erc721Abi] });
    renderManage("web3", parcelResult(), {}, wallet);
    fireEvent.click(await enabledButton("Rent"));
    fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
    await waitFor(() => expect(wallet.sent[0]).toMatchObject({ fn: "setApprovalForAll", to: NET.land, args: [NET.rentals, true] }));
  });

  // A day taken 25 hours ago, and extended by two more days an hour later: the listing knows only the last ones.
  const extended = () => {
    const taken = Math.floor(Date.now() / 1000) - 25 * 3600;
    const rental = rentalListing({ status: "executed", tenant: TENANT, startedAt: (taken + 3600) * 1000, rentedDays: 1 });
    const whole = { id: "0x01:1", contractAddress: rental.contractAddress, tokenId: rental.tokenId, lessor: OWNER, tenant: TENANT, operator: null, startedAt: taken, endsAt: taken + 2 * 86_400 };
    return { rental, whole, result: parcelResult({ owner: NET.rentals, rental }) };
  };

  it("keeps an extended LAND rented until its last day", async () => {
    const { result, whole } = extended();
    const reads: URL[] = [];
    renderManage(
      "web3",
      result,
      {
        [`GET /shop-api/v1/rentals/${OWNER.toLowerCase()}`]: (_req, url) => {
          reads.push(url);
          // Another LAND of the same owner has its own end.
          return { body: { ok: true, data: { lessorRentals: [{ ...whole, tokenId: "1", endsAt: whole.endsAt + 9 * 86_400 }, whole], tenantRentals: [] } } };
        },
      },
      fakeWallet({ account: OWNER, chainId: 1 }),
    );
    expect(await screen.findByText(`Rented until ${mediumDateText(whole.endsAt * 1000)}`)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Claim Parcel|List for rent again/ })).toBeNull();
    expect(reads[0]!.searchParams.get("chainId")).toBe("1");
  });

  it("names the tenant whose days it shows when another one rented the LAND since the listing was read", async () => {
    const { result, whole } = extended();
    const next = `0x${"9b".repeat(20)}`;
    renderManage(
      "web3",
      result,
      { [`GET /shop-api/v1/rentals/${OWNER.toLowerCase()}`]: { body: { ok: true, data: { lessorRentals: [{ ...whole, tenant: next }], tenantRentals: [] } } } },
      fakeWallet({ account: OWNER, chainId: 1 }),
    );
    expect((await screen.findByText(`Rented until ${mediumDateText(whole.endsAt * 1000)}`)).closest("[data-tone]")).toHaveTextContent(`${shortAddress(next)} rents it for`);
  });

  it("goes by the listing's own days when the whole rental can't be read", async () => {
    const { rental } = extended();
    const over = { ...rental, startedAt: rental.startedAt! - 86_400_000 };
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: over }), { [`GET /shop-api/v1/rentals/${OWNER.toLowerCase()}`]: { status: 503, body: { ok: false, message: "The rentals index is not ready" } } }, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await enabledButton("Claim Parcel")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "List for rent again" })).toBeInTheDocument();
  });

  it("asks for no whole rental of a LAND that nobody rents", async () => {
    const client = renderManage("web3", parcelResult({ rental: rentalListing() }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await enabledButton("Edit rent listing")).toBeInTheDocument();
    expect(client.requests.some((req) => req.url.includes("/v1/rentals/"))).toBe(false);
  });

  it("claims a LAND whose rental ended while the Rentals contract holds it", async () => {
    const rental = endedRental();
    const result = parcelResult({ owner: NET.rentals, rental });
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi] });
    // The rental shows as claimed one read before the LAND shows back in its account.
    let claimed = 0;
    renderManage(
      "web3",
      result,
      {
        "GET /shop-api/v1/nfts": () => ({ body: { data: [!claimed ? result : parcelResult({ owner: claimed++ > 1 ? OWNER : NET.rentals })], total: 1 } }),
        "PATCH /shop-api/v1/rentals-listings/rental-1": () => ((claimed = 1), { body: { ok: true, data: { ...rental, status: "claimed" } } }),
      },
      wallet,
    );
    expect((await screen.findByText("The rental is over")).closest("[data-tone]")).toHaveTextContent(`You can claim your parcel back from ${shortAddress(TENANT)}.`);
    expect(tone(/The rental is over/)).toBe("info");
    expect(screen.getByRole("button", { name: "Transfer" })).toBeDisabled();
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    expect(await screen.findByText("Parcel 12,-4 is back in your wallet.")).toBeInTheDocument();
    expect(tone("Parcel 12,-4 is back in your wallet.")).toBe("info");
    expect(wallet.sent[0]).toMatchObject({ fn: "claim" });
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.queryByText(/You are not the owner|still in the Rentals contract/)).toBeNull();
    expect(reportShopFailure).not.toHaveBeenCalledWith(expect.objectContaining({ flow: "claim_land" }));
  });

  it("says a LAND is still in the Rentals contract, not whose it isn't, until the node shows it back", async () => {
    let owner: string = NET.rentals;
    renderManage("web3", parcelResult(), { "GET /shop-api/v1/nfts": () => ({ body: { data: [parcelResult({ owner })], total: 1 } }) }, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByText(/is still in the Rentals contract\. If you just claimed it back/)).toBeInTheDocument();
    expect(tone(/is still in the Rentals contract/)).toBe("info");
    expect(screen.queryByText(/You are not the owner/)).toBeNull();
    owner = OWNER;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("button", { name: "Rent" })).toBeInTheDocument();
  });

  it("asks the owner to switch the wallet to the LAND's network", async () => {
    renderManage("web3", parcelResult(), {}, fakeWallet({ account: OWNER, chainId: 137 }));
    expect(await screen.findByText(/Your wallet is on Polygon\. Managing this parcel runs on Ethereum\./)).toBeInTheDocument();
    expect(tone(/Your wallet is on Polygon/)).toBe("warning");
    expect(screen.getByRole("button", { name: "Switch to Ethereum" })).toBeEnabled();
  });

  it.each([
    ["listing it for rent", "Rent", /^List for rent/, "Listing LAND for rent", () => parcelResult()],
    ["changing its rent listing", "Edit rent listing", /^Edit listing/, "Listing LAND for rent", () => parcelResult({ rental: rentalListing() })],
    ["claiming it back", "Claim Parcel", /^Claim Parcel/, "Claiming LAND back", () => parcelResult({ owner: NET.rentals, rental: endedRental() })],
  ])("says what the wallet needs as the owner starts %s on another network, and goes on once it is there", async (_what, button, title, what, result) => {
    const wallet = fakeWallet({ account: OWNER, chainId: 137 });
    renderManage("web3", result(), {}, wallet);
    fireEvent.click(await enabledButton(button));
    const dialog = await screen.findByRole("dialog", { name: title });
    expect(dialog).toHaveTextContent(`Your wallet is on Polygon. ${what} runs on Ethereum.`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch to Ethereum" }));
    await waitFor(() => expect(screen.queryByTestId("shop-land-wallet")).toBeNull());
    expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument();
    expect(wallet.sent).toEqual([]);
  });

  it("keeps the owner's dialog open while everything the Shop read is read again", async () => {
    renderManage("web3", parcelResult({ rental: rentalListing() }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    fireEvent.click(await enabledButton("Edit rent listing"));
    const dialog = await screen.findByRole("dialog", { name: /^Edit listing/ });
    // A purchase left pending elsewhere confirms.
    await act(async () => invalidateShopQueries());
    expect(dialog).toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(dialog).toBeInTheDocument();
  });

  it("opens the dialog of a button pressed the moment it shows", async () => {
    // As it is drawn, before anything the page does once it is.
    const pressed = new Promise<void>((resolve) => {
      const watch = new MutationObserver(() => {
        const button = screen.queryByRole<HTMLButtonElement>("button", { name: "Claim Parcel" });
        if (!button || button.disabled) return;
        watch.disconnect();
        button.click();
        resolve();
      });
      watch.observe(document.body, { childList: true, subtree: true, attributes: true });
    });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), {}, fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false }));
    await pressed;
    expect(await screen.findByRole("dialog", { name: /^Claim Parcel/ })).toBeInTheDocument();
  });

  it("opens nothing for another account that signs in while a dialog waited for the first one's wallet", async () => {
    const result = parcelResult({ owner: NET.rentals, rental: endedRental() });
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([result]) });
    // The wallet is on the other account all along.
    const wallet = fakeWallet({ account: TENANT, chainId: 1 });
    const tree = (account: string) => (
      <ShopHarness session="web3" account={account} provider={wallet} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}`} route={route}>
        <LandPage client={client} loadTiles={tiles} timing={timing} />
      </ShopHarness>
    );
    const view = render(tree(OWNER));
    fireEvent.click(await enabledButton("Claim Parcel"));
    await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    view.rerender(tree(TENANT));
    await waitFor(() => expect(screen.queryByTestId("land-owner-actions")).toBeNull());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps every action of an owner whose wallet isn't here, says so with a short address, and in each dialog", async () => {
    renderManage("web3", parcelResult());
    expect(await screen.findByText(`Managing this parcel needs your wallet ${shortAddress(OWNER)} in this browser, with some ETH for the network fees.`)).toBeInTheDocument();
    // Its owner is named by who is looking.
    expect(screen.getByTestId("land-attributes")).toHaveTextContent(/^OwnerYou/);
    for (const name of ["Transfer", "Sell"]) expect(screen.getByRole("link", { name })).toBeInTheDocument();
    fireEvent.click(await enabledButton("Rent"));
    const dialog = await screen.findByRole("dialog", { name: /^List for rent/ });
    expect(dialog).toHaveTextContent("Listing LAND for rent needs a web3 wallet.");
    fireEvent.click(within(within(dialog).getByTestId("shop-land-wallet-blocked")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("still claims back a LAND listed for rent again after its rental, once that listing was taken down", async () => {
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi] });
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: rentalListing({ status: "cancelled" }) }), {}, wallet);
    expect(await screen.findByText("Your parcel is still in the Rentals contract. Claim it back to sell or transfer it.")).toBeInTheDocument();
    expect(screen.queryByText(/Listed for rent|Rental expiration/)).toBeNull();
    expect(screen.getByRole("button", { name: "List for rent again" })).toBeEnabled();
    fireEvent.click(await enabledButton("Claim Parcel"));
    fireEvent.click(within(await screen.findByRole("dialog", { name: /^Claim Parcel/ })).getByRole("button", { name: "Claim Parcel" }));
    await waitFor(() => expect(wallet.sent[0]).toMatchObject({ fn: "claim" }));
  });

  it("shows nothing of a listing taken down once the LAND is back, nor to anybody else while it isn't", async () => {
    const rental = rentalListing({ status: "cancelled" });
    renderManage("web3", parcelResult({ rental }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByRole("button", { name: "Rent" })).toBeInTheDocument();
    expect(screen.queryByText(/Listed for rent|Rental expiration|Rentals contract/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Claim|again|rent listing/ })).toBeNull();
    cleanup();
    renderManage("web3", parcelResult({ owner: NET.rentals, rental }), {}, fakeWallet({ account: TENANT, chainId: 1 }), TENANT);
    expect(await screen.findByText("In the Rentals contract")).toBeInTheDocument();
    expect(screen.queryByTestId("land-owner-actions")).toBeNull();
    expect(screen.queryByText(/Listed for rent|Claim/)).toBeNull();
  });

  it("says that a LAND with an open listing is still to be claimed back", async () => {
    renderManage("web3", parcelResult({ owner: NET.rentals, rental: rentalListing() }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByText(/The parcel is still unclaimed\. Claim it back to sell or transfer it\./)).toBeInTheDocument();
    expect(tone(/is still unclaimed/)).toBe("info");
    // It is listed already: only the claim is offered.
    expect(await enabledButton("Claim Parcel")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "List for rent again" })).toBeNull();
  });

  it("says that an Estate has been dissolved, and offers nothing that can only fail", async () => {
    renderManage("web3", estateResult({ parcels: [] }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByText("This Estate has been dissolved.")).toBeInTheDocument();
    expect(tone("This Estate has been dissolved.")).toBe("warning");
    expect(screen.getByTestId("land-owner-actions")).toBeEmptyDOMElement();
  });

  it("still takes down what a dissolved Estate was listed with", async () => {
    renderManage("web3", estateResult({ parcels: [], order: saleOrder((4000n * MANA).toString()), rental: rentalListing({ category: "estate", contractAddress: NET.estate }) }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByRole("link", { name: "Remove sale listing" })).toHaveAttribute("href", expect.stringMatching(/\/cancel$/));
    expect(await enabledButton("Remove rent listing")).toBeInTheDocument();
    expect(within(screen.getByTestId("land-owner-actions")).queryByText(/Transfer|Sell|Edit/)).toBeNull();
  });

  it.each([
    ["its owner", true, "This listing is no longer available. You need to recreate it."],
    ["anyone else", false, "This listing is no longer available. The seller needs to recreate it."],
  ])("tells %s that the listing of a large Estate has to be made again", (_, isOwnListing, text) => {
    const parcels = Array.from({ length: 20 }, (_, i) => ({ x: i, y: 10 }));
    render(<EstateUpgradeWarning result={estateResult({ parcels })} listingCreatedAt={1_700_000_000} isOwnListing={isOwnListing} />);
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "warning");
  });

  it("says the page may be old when it can't be read again, and reads it on a press", async () => {
    let fails = false;
    const wallet = fakeWallet({ account: OWNER, chainId: 1, reads: [{ abi: erc721Abi, name: "isApprovedForAll", answer: () => true }] });
    renderManage("web3", parcelResult(), { "GET /shop-api/v1/nfts": () => (fails ? { status: 500, body: {} } : { body: { data: [parcelResult()], total: 1 } }) }, wallet);
    const list = await enabledButton("Rent");
    const old = () => screen.queryByText("We couldn't update this page, so it may show old details.")?.closest<HTMLElement>("[data-tone]") ?? null;
    expect(old()).toBeNull();
    fails = true;
    fireEvent.click(list);
    fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(old()).toHaveAttribute("data-tone", "warning"));
    expect(old()).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Rent" })).toBeInTheDocument();
    fails = false;
    fireEvent.click(within(old()!).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(old()).toBeNull());
  });

  it("offers to edit or remove no listing an earlier owner signed", async () => {
    renderManage("web3", parcelResult({ rental: rentalListing({ lessor: TENANT }) }), {}, fakeWallet({ account: OWNER, chainId: 1 }));
    expect(await screen.findByText(/An earlier owner listed it for rent\..* You can list it for rent after that\.$/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /rent listing|^Rent$|List for rent/ })).toBeNull();
  });

  it("reports nothing for a claim that confirmed while the rentals index hadn't caught up", async () => {
    const rental = endedRental();
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi] });
    // The index keeps answering the listing as it was.
    renderManage("web3", parcelResult({ owner: NET.rentals, rental }), { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rental } } }, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    vi.mocked(reportShopFailure).mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    expect(await within(dialog).findByText(/The transaction confirmed; the listing will update shortly\./)).toBeInTheDocument();
    expect(wallet.sent[0]).toMatchObject({ fn: "claim" });
    expect(reportShopFailure).not.toHaveBeenCalled();
  });

  it("reports nothing for a claim still confirming, which nothing here watches", async () => {
    const rental = endedRental();
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi], autoMine: false });
    let mined = false;
    renderManage("web3", parcelResult({ owner: NET.rentals, rental }), { "GET /shop-api/v1/nfts": () => ({ body: { data: [mined ? parcelResult() : parcelResult({ owner: NET.rentals, rental })], total: 1 } }) }, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    vi.mocked(reportShopFailure).mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    expect(await within(dialog).findByText(/still confirming/)).toBeInTheDocument();
    expect(reportShopFailure).not.toHaveBeenCalled();
    // Closed, the page reads again: it may be back by now, and shouldn't be claimed twice.
    mined = true;
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(await screen.findByRole("link", { name: "Transfer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Claim Parcel" })).toBeNull();
  });

  it("reports a claim the owner declined in the wallet as a failed claim", async () => {
    const rental = endedRental();
    const wallet = fakeWallet({ account: OWNER, chainId: 1, writes: [rentalsAbi] });
    wallet.reject.add("eth_sendTransaction");
    renderManage("web3", parcelResult({ owner: NET.rentals, rental }), {}, wallet);
    fireEvent.click(await enabledButton("Claim Parcel"));
    const dialog = await screen.findByRole("dialog", { name: /^Claim Parcel/ });
    vi.mocked(reportShopFailure).mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "Claim Parcel" }));
    expect(await within(dialog).findByText("You declined the request in your wallet. Nothing was sent.")).toBeInTheDocument();
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "claim_land", chainId: 1, account: "web3" }));
  });
});

describe("/shop/token/:contract/:tokenId/rent", () => {
  /** What the LAND's page is told of the rentals made here. */
  const rentedKept = () => JSON.parse(sessionStorage.getItem("dcl-shop-rented:v1") ?? "null");
  const route = "/shop/token/:contractAddress/:tokenId/rent";
  const renting = () => parcelResult({ rental: rentalListing() });
  const renderRent = (session: SessionKind, result: ReturnType<typeof parcelResult>, opts: { wallet?: ReturnType<typeof fakeWallet>; extra?: Record<string, Answer>; account?: string; host?: Record<string, unknown>; reader?: ReturnType<typeof readerOf> } = {}) => {
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([result]), ...opts.extra });
    const reader = opts.reader ?? (opts.wallet ? readerOf(opts.wallet) : undefined);
    render(
      <ShopHarness session={session} account={opts.account ?? TENANT} provider={opts.wallet ?? null} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent`} route={route} host={opts.host}>
        <RentPage client={client} loadTiles={tiles} reader={reader} timing={timing} />
      </ShopHarness>,
    );
    return client;
  };
  /** Through the dialog up to Confirm's Continue: picks the period of `days`, passes Review and types `total`. */
  /** Confirm's field, with nothing typed and its Continue off. */
  const emptyTotal = (total: string) => {
    const field = screen.getByLabelText(`Enter ${total} to confirm`);
    expect(field).toHaveValue("");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    return field;
  };
  /** From Review into Confirm, or on Confirm again: the total starts empty, and is typed before its Continue. */
  const typedAgain = async (total: string) => {
    if (!screen.queryByLabelText(`Enter ${total} to confirm`)) fireEvent.click(await enabledButton("Continue"));
    fireEvent.change(emptyTotal(total), { target: { value: total } });
    fireEvent.click(await enabledButton("Continue"));
  };
  const throughConfirm = async (days: string, total: string) => {
    await pickPeriod(days);
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.change(screen.getByLabelText(`Enter ${total} to confirm`), { target: { value: total } });
    fireEvent.click(await enabledButton("Continue"));
  };

  it("lets a signed-out visitor pick a period and sign in, to come back to this rent with that period", async () => {
    const onSignIn = vi.fn();
    const result = parcelResult({ rental: rentalListing() });
    renderRent("signedOut", result, { host: { onSignIn } });
    await pickPeriod("30 days");
    fireEvent.click(await enabledButton("Continue"));
    expect(onSignIn).toHaveBeenCalledWith({ returnTo: `/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent?period=1` });
    expect(screen.queryByTestId("rent-details")).toBeNull();
  });

  it("opens with the period picked before signing in", async () => {
    const result = parcelResult({ rental: rentalListing() });
    const client = stubClient({ "GET /shop-api/v1/nfts": nfts([result]) });
    render(
      <ShopHarness session="web3" account={TENANT} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent?period=1`} route={route}>
        <RentPage client={client} loadTiles={tiles} timing={timing} />
      </ShopHarness>,
    );
    expect(await screen.findByRole("radio", { name: /^30 days · / })).toBeChecked();
  });

  it("rents for a chosen period in MANA: exact total, price re-entry, allowance, acceptListing, confirmation", async () => {
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [
        { abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA },
        allowanceRead(0n, () => wallet.sent),
        ...rentableReads(rentalListing()),
      ],
      writes: [rentalsAbi],
    });
    const result = renting();
    renderRent("web3", result, { wallet, extra: { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "executed", startedAt: Date.now(), rentedDays: 30, tenant: TENANT }) } } } });
    await pickPeriod("30 days");
    fireEvent.click(await enabledButton("Continue"));
    expect(screen.getByTestId("rent-details")).toHaveTextContent(/Period30 days · until .*Total30.*OperatorYou · /);
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.change(screen.getByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
    fireEvent.click(await enabledButton("Continue"));
    // The approval it sent confirmed: Rent is the tenant's to press.
    expect(await screen.findByText("Continue to pay the rent.")).toBeInTheDocument();
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.click(await enabledButton("Rent"));
    expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toBeInTheDocument();
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve", "acceptListing"]);
    expect(screen.getByRole("link", { name: "Go to My LAND" })).toHaveAttribute("href", "/shop/my-items?section=land&tab=rented");
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/0x${"2".padStart(64, "0")}`);
    noCredits();
  });

  it("rents to the operator Review's Change names, and shows it before the rent", async () => {
    const OPERATOR = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())],
      writes: [rentalsAbi],
    });
    renderRent("web3", renting(), { wallet, extra: { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "executed", tenant: TENANT }) } } } });
    await pickPeriod("7 days");
    fireEvent.click(await enabledButton("Continue"));
    expect(screen.getByTestId("rent-details")).toHaveTextContent(`OperatorYou · ${shortAddress(TENANT)}`);
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "I will be the operator of this LAND" }));
    fireEvent.change(screen.getByLabelText("Operator address"), { target: { value: OPERATOR } });
    fireEvent.click(await enabledButton("Continue"));
    expect(await screen.findByTestId("rent-details")).toHaveTextContent(`Operator${OPERATOR} Change`);
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.change(screen.getByLabelText("Enter 14 to confirm"), { target: { value: "14" } });
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.click(await enabledButton("Rent"));
    await screen.findByRole("dialog", { name: "LAND rented!" });
    expect((wallet.sent[0]!.args as unknown[])[1]).toBe(OPERATOR);
  });

  it("keeps Confirm's Continue disabled until the re-entered price matches", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }] });
    renderRent("web3", renting(), { wallet });
    await pickPeriod("7 days");
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.click(await enabledButton("Continue"));
    const field = screen.getByLabelText("Enter 14 to confirm");
    for (const other of ["13", "14.000000000000000001", "14,0", "0x0e"]) {
      fireEvent.change(field, { target: { value: other } });
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    }
    expect(field).toHaveValue("0x0e");
    expect(screen.getByText(/with a point for decimals, such as 2\.5/)).toBeInTheDocument();
    for (const same of ["14.", "14"]) {
      fireEvent.change(field, { target: { value: same } });
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    }
  });

  it("shows a listing whose total no contract can take, and doesn't offer to rent it", async () => {
    // A balance no price it can name is over: what holds the button is the total, not the MANA.
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 2n ** 256n - 1n }] });
    const result = renting();
    const periods = [{ minDays: 7, maxDays: 7, pricePerDay: MANA.toString() }, { minDays: 30, maxDays: 30, pricePerDay: (10n ** 76n).toString() }];
    renderRent("web3", { ...result, rental: { ...result.rental!, periods } }, { wallet });
    await pickPeriod("7 days");
    await enabledButton("Continue");
    await pickPeriod("30 days");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(screen.getByText("This LAND can't be rented: its price is too large.")).toBeInTheDocument();
    expect(screen.queryByText(/Try again in a moment/)).toBeNull();
  });

  it("says a web3 wallet does not hold enough MANA", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 5n * MANA }] });
    renderRent("web3", renting(), { wallet });
    await pickPeriod("30 days");
    expect(await screen.findByText("You don't have enough MANA to rent this LAND for that period.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    noCredits();
  });

  it("asks a wallet on the wrong network to switch, from a click", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 137, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }] });
    renderRent("web3", renting(), { wallet });
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Ethereum" }));
    await waitFor(() => expect(wallet.chainId).toBe(1));
  });

  // The route doesn't let it in (its gate asks for a web3 session, or one that sends on Ethereum by email), so the page has
  // nothing of its own to say to it. A signed-out visitor is let in, and signs in from the periods (above).
  it("offers no rental to an email account that can't send on Ethereum", async () => {
    renderRent("web2", renting());
    expect(await screen.findByRole("heading", { name: /^Rent / })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    noCredits();
  });

  it("does not offer a parcel of an estate, an unlisted LAND or the owner's own", async () => {
    renderRent("web3", parcelResult({ rental: rentalListing(), estate: { name: "Big", tokenId: "9" } }), { wallet: fakeWallet({ account: TENANT, chainId: 1 }) });
    expect(await screen.findByText(/not possible to rent a parcel that belongs to an Estate/)).toBeInTheDocument();
  });

  it("says when the LAND is not listed for rent", async () => {
    renderRent("web3", parcelResult(), { wallet: fakeWallet({ account: TENANT, chainId: 1 }) });
    expect(await screen.findByText(/not listed for rent right now/)).toBeInTheDocument();
  });

  it("doesn't call a LAND whose rental is over rented", async () => {
    renderRent("web3", parcelResult({ owner: NET.rentals, rental: endedRental() }), { wallet: fakeWallet({ account: TENANT, chainId: 1 }) });
    expect(await screen.findByText(/This LAND is not listed for rent right now/)).toBeInTheDocument();
    expect(screen.queryByText(/Rented until/)).toBeNull();
  });

  it("holds a rental that confirmed before the index had it, and says the LAND is rented once it does", async () => {
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())],
      writes: [rentalsAbi],
    });
    const startedAt = Date.now();
    let read = renting();
    renderRent("web3", read, { wallet, extra: { "GET /shop-api/v1/nfts": () => ({ body: { data: [read], total: 1 } }), "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing() } } } });
    await throughConfirm("7 days", "14");
    fireEvent.click(await enabledButton("Rent"));
    expect(await screen.findByText(/The transaction confirmed; the listing will update shortly\./)).toBeInTheDocument();
    // It was paid: there is nothing to go back to, nor to send again.
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rent" })).toBeDisabled();
    read = parcelResult({ rental: rentalListing({ status: "executed", tenant: TENANT, startedAt, rentedDays: 7 }) });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toHaveTextContent(`until ${mediumDateText(startedAt + 7 * 86_400_000)}.`);
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/0x${"1".padStart(64, "0")}`);
    expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]);
  });

  it("tells the LAND's page of a rental once the network confirmed it, while the server doesn't have it yet", async () => {
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())],
      writes: [rentalsAbi],
    });
    renderRent("web3", renting(), { wallet, extra: { "PATCH /shop-api/v1/rentals-listings/rental-1": "pending" } });
    await throughConfirm("7 days", "14");
    fireEvent.click(await enabledButton("Rent"));
    await waitFor(() => expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]));
    // The server never answers.
    expect(await screen.findByRole("dialog")).not.toHaveTextContent("rented!");
    await waitFor(() => expect(rentedKept()).toEqual([expect.objectContaining({ account: TENANT.toLowerCase(), contractAddress: NET.land.toLowerCase(), tokenId: rentalListing().tokenId, chainId: 1, listing: "rental-1", days: 7 })]));
  });

  it("recognizes the owner", async () => {
    renderRent("web3", renting(), { wallet: fakeWallet({ account: OWNER, chainId: 1 }), account: OWNER });
    expect(await screen.findByRole("link", { name: "Manage its rental listing" })).toBeInTheDocument();
  });

  it("refuses to sign when the wallet moved to another account, and says whose LAND it would be", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }] });
    renderRent("web3", renting(), { wallet });
    await pickPeriod("30 days");
    await act(async () => wallet.emit("accountsChanged", ["0x00000000000000000000000000000000000000cc"]));
    expect(await screen.findByText(/Your wallet switched to 0x00000000000000000000000000000000000000cc/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it.each([
    ["rents an Estate with the fingerprint of the parcels it shows", true],
    ["says that an Estate's parcels changed, and asks the wallet for nothing", false],
  ])("%s", async (_what, asShown) => {
    const fp = `0x${"cd".repeat(32)}`;
    readEstateAsShown.mockReset().mockResolvedValue({ fingerprint: fp, asShown });
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [
        { abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA },
        { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA },
        ...rentableReads(rentalListing({ contractAddress: NET.estate, tokenId: "4213" })),
      ],
      writes: [rentalsAbi],
    });
    const result = estateResult({ rental: rentalListing({ contractAddress: NET.estate, tokenId: "4213" }) });
    renderRent("web3", result, { wallet, extra: { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "executed" }) } } } });
    expect(await screen.findByRole("dialog", { name: "Rent Estate" })).toBeInTheDocument();
    await throughConfirm("7 days", "14");
    if (!asShown) {
      expect(await screen.findByText(/This Estate's parcels changed, so it isn't the one this page shows/)).toBeInTheDocument();
      expect(wallet.sent).toEqual([]);
      return;
    }
    fireEvent.click(await enabledButton("Rent"));
    await screen.findByRole("dialog", { name: "Estate rented!" });
    expect((wallet.sent[0]!.args as unknown[])[4]).toBe(fp);
    expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), NET.estate, "4213", [{ x: 10, y: 10 }, { x: 11, y: 10 }, { x: 10, y: 11 }]);
  });

  it("shows a declined wallet request as an answer, with a way back", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())], writes: [rentalsAbi] });
    wallet.reject.add("eth_sendTransaction");
    renderRent("web3", renting(), { wallet });
    // The allowance covers it: Confirm's Continue sends nothing, and Rent asks for the rental.
    await throughConfirm("7 days", "14");
    vi.mocked(reportShopFailure).mockClear();
    fireEvent.click(await enabledButton("Rent"));
    expect(await screen.findByText("You declined the request in your wallet. Nothing was sent.")).toBeInTheDocument();
    // Rent itself is the retry.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(await enabledButton("Rent")).toBeInTheDocument();
    // Reported once, as the rent of a LAND on its chain, by the account that signs.
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "rent_land", chainId: 1, account: "web3" }));
  });

  it.each([
    ["its owner didn't let the Rentals contract move it", renting(), { every: false }, "The Rentals contract can't take this LAND from its owner, so it can't be rented right now."],
    ["it is an Estate with no parcels", estateResult({ parcels: [], rental: rentalListing({ contractAddress: NET.estate, tokenId: "4213" }) }), {}, "This Estate has no parcels, so there is no land to rent."],
  ])("offers no period and no payment when %s", async (_why, result, held, says) => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, ...rentableReads(result.rental!, held)] });
    renderRent("web3", result, { wallet });
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: "Rent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  describe("while something it sent is still confirming, keeps checking and moves on by itself", () => {
    /** Presses Confirm with a wallet whose transactions after the `mined` ones wait for a receipt. */
    const confirm = async (allowance: bigint, mined: number) => {
      const wallet = fakeWallet({
        account: TENANT,
        chainId: 1,
        reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => allowance }, ...rentableReads(rentalListing())],
        writes: [rentalsAbi],
      });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction" && wallet.sent.length > mined) wallet.receipts.delete(answer as string);
        return answer;
      };
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      // With the allowance short, Confirm's Continue sent the approval; with it covering, Rent sends the rental.
      if (allowance >= 14n * MANA) fireEvent.click(await enabledButton("Rent"));
      return wallet;
    };
    const looks = (look: TxEnd) => {
      let looked = 0;
      const answer = async () => (looked++ === 0 ? "waiting" : look);
      vi.mocked(lookAtReceipt).mockImplementation(answer);
      vi.mocked(lookAtApproval).mockImplementation(answer);
      vi.mocked(lookAtClearing).mockImplementation(answer);
      vi.mocked(lookAt).mockImplementation(answer);
    };

    it("a rental that confirms is a LAND rented", async () => {
      looks("confirmed");
      vi.mocked(reportShopFailure).mockClear();
      const wallet = await confirm(100n * MANA, 0);
      expect(await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet\. We'll keep checking here/)).toBeInTheDocument();
      expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toBeInTheDocument();
      expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]);
      // Slow is not failed.
      expect(reportShopFailure).not.toHaveBeenCalled();
      expect(rentedKept()).toEqual([expect.objectContaining({ tokenId: rentalListing().tokenId, days: 7 })]);
    });

    it.each([
      ["reverted", "TxRevertedError"],
      ["dropped", "TxPendingError"],
    ] as const)("a rental the watch sees %s is reported then, once, and not while it confirms", async (end, name) => {
      let reported = false;
      let looked = 0;
      vi.mocked(lookAt).mockImplementation(async () => (looked++ === 0 ? (reported = vi.mocked(reportShopFailure).mock.calls.length > 0, "waiting") : end));
      vi.mocked(reportShopFailure).mockClear();
      await confirm(100n * MANA, 0);
      await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
      expect(rentedKept()).toBeNull();
      expect(reported).toBe(false);
      expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "rent_land", chainId: 1, account: "web3", error: expect.objectContaining({ name, txHash: `0x${"1".padStart(64, "0")}` }) }));
    });

    it.each([
      ["a rental", 100n * MANA],
      ["an approval", 0n],
    ])("holds the rent while %s confirms: another one would send a second rental behind it", async (what, allowance) => {
      vi.mocked(lookAt).mockResolvedValue("waiting");
      vi.mocked(lookAtApproval).mockResolvedValue("waiting");
      const wallet = await confirm(allowance, 0);
      expect(screen.queryAllByRole("radio")).toEqual([]);
      if (what === "a rental") {
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
        expect(screen.getByRole("button", { name: "Rent" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
        return;
      }
      await screen.findByText(/Once it does, you can finish your rental here\./);
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      // Nor going back, which would lose sight of it.
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it("an approval that confirms moves on to the rental, which is the tenant's to press", async () => {
      looks("confirmed");
      const wallet = await confirm(0n, 0);
      expect(await screen.findByText(/Once it does, you can finish your rental here\./)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/0x${"1".padStart(64, "0")}`);
      expect(await screen.findByText("Continue to pay the rent.")).toBeInTheDocument();
      fireEvent.click(await enabledButton("Continue"));
      expect(await enabledButton("Rent")).toBeInTheDocument();
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
      expect(rentedKept()).toBeNull();
      // By what it allows too, as the wallet may have sent it again under another hash.
      expect(lookAtApproval).toHaveBeenCalledWith(1, `0x${"1".padStart(64, "0")}`, expect.stringMatching(new RegExp(TENANT, "i")), NET.rentals, 14n * MANA);
    });

    it("an earlier approval for less than the rental takes goes back to Confirm, which asks for the total again", async () => {
      vi.mocked(lookAtApproval).mockResolvedValue("waiting");
      const wallet = await confirm(0n, 0);
      await screen.findByText(/Once it does, you can finish your rental here\./);
      // The page is left while the approval of 14 confirms, and opened again for the 30 of another period.
      cleanup();
      looks("confirmed");
      renderRent("web3", renting(), { wallet });
      await throughConfirm("30 days", "30");
      expect(await screen.findByText(/^Your MANA approval no longer covers this rental, so it wasn't sent\./)).toBeInTheDocument();
      expect(screen.getByLabelText("Enter 30 to confirm")).toHaveValue("");
      expect(screen.queryByText("Continue to pay the rent.")).toBeNull();
      expect(wallet.sent.map((t) => [t.fn, t.args[1]])).toEqual([["approve", 14n * MANA]]);
    });

    describe("when another account signs in meanwhile", () => {
      const OTHER = "0x0000000000000000000000000000000000000a0a";
      const walletOf = (account: string, allowance: bigint, balance: (args: readonly unknown[]) => bigint = () => 100n * MANA) =>
        fakeWallet({
          account,
          chainId: 1,
          reads: [{ abi: erc20Abi, name: "balanceOf", answer: balance }, { abi: erc20Abi, name: "allowance", answer: () => allowance }, ...rentableReads(rentalListing())],
          writes: [rentalsAbi],
        });
      /**
       * Confirm, as above, on a page another account can sign in to and the tenant back: `by` "wallet" signs the other one in
       * with a wallet of its own, where the page shows a wallet's notes; "email" by email. `balance` answers the MANA balance
       * of each account, `result` the LAND each time the page reads it, and `now` is the page's clock.
       */
      const confirmAs = async (allowance: bigint, opts: { balance?: (args: readonly unknown[]) => bigint; result?: () => ReturnType<typeof renting>; now?: () => number } = {}) => {
        const wallet = walletOf(TENANT, allowance, opts.balance);
        const other = walletOf(OTHER, 100n * MANA);
        const request = wallet.request.bind(wallet);
        wallet.request = async (args) => {
          const answer = await request(args);
          if (args.method === "eth_sendTransaction") wallet.receipts.delete(answer as string);
          return answer;
        };
        const result = renting();
        const client = stubClient({ "GET /shop-api/v1/nfts": opts.result ? () => ({ body: { data: [opts.result!()], total: 1 } }) : nfts([result]) });
        const reader = readerOf(wallet);
        const tree = (account: string, by: "wallet" | "email" = "wallet") => (
          <ShopHarness session={account === TENANT || by === "wallet" ? "web3" : "web2"} account={account} provider={account === TENANT ? wallet : by === "wallet" ? other : null} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent`} route={route}>
            <RentPage client={client} loadTiles={tiles} reader={reader} timing={timing} now={opts.now} />
          </ShopHarness>
        );
        const view = render(tree(TENANT));
        await throughConfirm("7 days", "14");
        if (allowance >= 14n * MANA) fireEvent.click(await enabledButton("Rent"));
        return (account: string, by: "wallet" | "email" = "wallet") => view.rerender(tree(account, by));
      };
      /** Each look answers `end.now`; `end.seen` once the watch has read an end other than waiting. */
      const ends = () => {
        const end = { now: "waiting" as TxLook, seen: false };
        const answer = async () => ((end.seen ||= end.now !== "waiting"), end.now);
        vi.mocked(lookAt).mockImplementation(answer);
        vi.mocked(lookAtApproval).mockImplementation(answer);
        return end;
      };
      const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

      it("shows a rental still confirming only to the account that sent it, and keeps following it", async () => {
        ends();
        const signIn = await confirmAs(100n * MANA);
        expect(await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeInTheDocument();
        signIn(OTHER);
        await screen.findByRole("dialog", { name: "Rent LAND" });
        await waitFor(() => expect(screen.queryByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeNull());
        expect(screen.queryByRole("link", { name: "View transaction" })).toBeNull();
        // The periods are its own to choose.
        for (const period of screen.getAllByRole("radio")) expect(period).toBeEnabled();
        // Nor by email.
        signIn(OTHER, "email");
        expect(screen.queryByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeNull();
        signIn(TENANT);
        expect(await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeInTheDocument();
      });

      it("shows how the rental ended only to the account that sent it", async () => {
        const end = ends();
        const signIn = await confirmAs(100n * MANA);
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
        signIn(OTHER);
        end.now = "reverted";
        await waitFor(() => expect(end.seen).toBe(true));
        await settle();
        expect(screen.queryByText(/The network reverted the transaction/)).toBeNull();
        expect(screen.queryByRole("link", { name: "View transaction" })).toBeNull();
        signIn(TENANT);
        expect(await screen.findByText(/The network reverted the transaction/)).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/0x${"1".padStart(64, "0")}`);
      });

      it("tells only the account that sent it that its MANA approval confirmed", async () => {
        const end = ends();
        const signIn = await confirmAs(0n);
        await screen.findByText(/Once it does, you can finish your rental here\./);
        signIn(OTHER);
        end.now = "confirmed";
        await waitFor(() => expect(end.seen).toBe(true));
        await settle();
        expect(screen.queryByText("Continue to pay the rent.")).toBeNull();
        signIn(TENANT);
        expect(await screen.findByText("Continue to pay the rent.")).toBeInTheDocument();
      });

      it("shows the other account only a balance read for it, and none when it can't be read", async () => {
        ends();
        const signIn = await confirmAs(100n * MANA, {
          balance: ([holder]) => {
            if (holder === OTHER) throw new Error("unreadable");
            return 100n * MANA;
          },
        });
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
        expect(screen.getByText(/^MANA balance:/)).toBeInTheDocument();
        signIn(OTHER);
        await screen.findByRole("radio", { name: /^7 days · / });
        await settle();
        // The period stays chosen; the first account's balance doesn't stand in for this one's.
        expect(screen.getByRole("radio", { name: /^7 days · / })).toBeChecked();
        expect(screen.queryByText(/^MANA balance:/)).toBeNull();
      });

      it("keeps the rental on its way, with its link, for the account that sent it once the listing is no longer open", async () => {
        ends();
        let cancelled = false;
        const signIn = await confirmAs(100n * MANA, { result: () => (cancelled ? parcelResult({ rental: rentalListing({ status: "cancelled" }) }) : renting()) });
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
        cancelled = true;
        signIn(OTHER);
        expect(await screen.findByText(/This LAND is not listed for rent right now/)).toBeInTheDocument();
        expect(screen.queryByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeNull();
        signIn(TENANT);
        expect(await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/)).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/0x${"1".padStart(64, "0")}`);
        expect(screen.getByText(/This LAND is not listed for rent right now/)).toBeInTheDocument();
      });

      it("reports a rental that reverted as the kind of account that sent it, whichever is signed in then", async () => {
        const end = ends();
        vi.mocked(reportShopFailure).mockClear();
        const signIn = await confirmAs(100n * MANA);
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
        signIn(OTHER, "email");
        end.now = "reverted";
        await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
        expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "rent_land", account: "web3" }));
      });
    });

    describe("when it ends on LAND rented", () => {
      const DAY = 86_400_000;
      const confirmAt = async (now: () => number, result?: () => ReturnType<typeof renting>) => {
        const wallet = fakeWallet({
          account: TENANT,
          chainId: 1,
          reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())],
          writes: [rentalsAbi],
        });
        const request = wallet.request.bind(wallet);
        wallet.request = async (args) => {
          const answer = await request(args);
          if (args.method === "eth_sendTransaction") wallet.receipts.delete(answer as string);
          return answer;
        };
        const client = stubClient({ "GET /shop-api/v1/nfts": result ? () => ({ body: { data: [result()], total: 1 } }) : nfts([renting()]) });
        render(
          <ShopHarness session="web3" account={TENANT} provider={wallet} path={`/shop/token/${NET.land}/${renting().nft.tokenId}/rent`} route={route}>
            <RentPage client={client} loadTiles={tiles} reader={readerOf(wallet)} timing={timing} now={now} />
          </ShopHarness>,
        );
        await throughConfirm("7 days", "14");
        fireEvent.click(await enabledButton("Rent"));
        await screen.findByText(/Your rental was sent, and the network hasn't confirmed it yet/);
      };
      const confirmsNext = () => {
        const end = { now: "waiting" as TxLook };
        vi.mocked(lookAt).mockImplementation(async () => end.now);
        return end;
      };

      it("counts its days from when it was sent, not from when it confirmed, until the index has the rental", async () => {
        const end = confirmsNext();
        // Sent just before midnight, confirmed just after.
        const sent = new Date(2027, 0, 1, 23, 50).getTime();
        const clock = { now: sent };
        await confirmAt(() => clock.now);
        clock.now = sent + 40 * 60_000;
        end.now = "confirmed";
        expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toBeInTheDocument();
        expect(screen.getByText(new RegExp(`until ${mediumDateText(sent + 7 * DAY)}\\.$`))).toBeInTheDocument();
      });

      it("ends it when the rental it read since ends", async () => {
        const end = confirmsNext();
        const startedAt = Date.now() + 3 * DAY;
        let executed = false;
        await confirmAt(Date.now, () => (executed ? parcelResult({ rental: rentalListing({ status: "executed", tenant: TENANT, startedAt, rentedDays: 7 }) }) : renting()));
        executed = true;
        end.now = "confirmed";
        await screen.findByRole("dialog", { name: "LAND rented!" });
        expect(await screen.findByText(new RegExp(`until ${mediumDateText(startedAt + 7 * DAY)}\\.$`))).toBeInTheDocument();
      });
    });

    it("a clearing that confirms goes back to Confirm, and says that the approval is still to come", async () => {
      looks("confirmed");
      vi.mocked(lookAtApproval).mockClear();
      const wallet = await confirm(3n, 0);
      // Still on its way: it is named as what it is, with nothing said of an approval for this rental.
      expect(await screen.findByText(/^Your earlier MANA approval is still being cleared\./)).toBeInTheDocument();
      expect(screen.queryByText(/Your MANA approval is still confirming/)).toBeNull();
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      expect(await screen.findByText(/^Your earlier MANA approval was cleared\. Continue to finish your rental/)).toBeInTheDocument();
      fireEvent.change(emptyTotal("14"), { target: { value: "14" } });
      expect(await enabledButton("Continue")).toBeInTheDocument();
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
      expect(lookAtClearing).toHaveBeenCalledWith(1, `0x${"1".padStart(64, "0")}`, expect.stringMatching(new RegExp(TENANT, "i")), NET.rentals);
      expect(lookAtApproval).not.toHaveBeenCalled();
    });

    it.each([
      ["a rental", 100n * MANA, "Your rental was cancelled or replaced in your wallet. Nothing was rented."],
      ["an approval", 0n, "Your MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one."],
      ["a clearing", 3n, "The transaction that clears your earlier MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one."],
    ])("%s cancelled in the wallet ends, says that nothing was rented and can be tried again", async (_what, allowance, says) => {
      looks("dropped");
      await confirm(allowance, 0);
      expect(await screen.findByText(says)).toBeInTheDocument();
      // The step that sent it retries it: Rent for the rental, Confirm's Continue for the approval.
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      const rents = allowance >= 14n * MANA;
      if (!rents) fireEvent.change(emptyTotal("14"), { target: { value: "14" } });
      expect(await enabledButton(rents ? "Rent" : "Continue")).toBeInTheDocument();
    });

    it("says to reload if it was cancelled, when nobody told its nonce", async () => {
      vi.mocked(lookAt).mockResolvedValue("waiting");
      await confirm(100n * MANA, 0);
      expect(await screen.findByText(/it goes on either way\. If you cancelled it in your wallet, reload the page to try again\.$/)).toBeInTheDocument();
    });

    it("a rental that reverts says so", async () => {
      looks("reverted");
      await confirm(100n * MANA, 0);
      expect(await screen.findByText(/The network reverted the transaction/)).toBeInTheDocument();
    });
  });

  it("says that the MANA approval stays when the owner takes the permission back while it confirms", async () => {
    let every = true;
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(rentalListing(), { every: () => every })],
      writes: [rentalsAbi],
    });
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      if (args.method === "eth_sendTransaction") every = false;
      return request(args);
    };
    renderRent("web3", renting(), { wallet });
    await throughConfirm("7 days", "14");
    expect(await screen.findByRole("dialog", { name: "This LAND can’t be rented" })).toHaveTextContent(/The rental wasn't sent, and your MANA approval stays\./);
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
  });

  describe("rents only what was confirmed", () => {
    const executed = { "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: rentalListing({ status: "executed", tenant: TENANT }) } } };
    /** A tenant with 100 MANA, whose allowance is what `allowance` says, or what its last approval set. */
    const tenantWallet = (allowance?: () => bigint, held: Parameters<typeof rentableReads>[1] = {}) => {
      const wallet: ReturnType<typeof fakeWallet> = fakeWallet({
        account: TENANT,
        chainId: 1,
        reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, allowance ? { abi: erc20Abi, name: "allowance", answer: allowance } : allowanceRead(0n, () => wallet.sent), ...rentableReads(rentalListing(), held)],
        writes: [erc20Abi, rentalsAbi],
      });
      return wallet;
    };
    const period = (days: number, perDay: bigint) => ({ minDays: days, maxDays: days, pricePerDay: perDay.toString() });
    const sentFns = (wallet: ReturnType<typeof fakeWallet>) => wallet.sent.map((t) => t.fn);

    it.each([
      ["for a higher total", period(7, 3n * MANA), "7 days", "21"],
      ["for other days at the same total", period(14, MANA), "14 days", "14"],
    ])("reviews and types again a listing replaced %s, once the wallet left the network and came back", async (_what, replaced, days, total) => {
      for (const approves of [false, true]) {
        const wallet = tenantWallet(approves ? undefined : () => 100n * MANA);
        let listed = [period(7, 2n * MANA)];
        renderRent("web3", renting(), { wallet, extra: { ...executed, "GET /shop-api/v1/nfts": () => nfts([parcelResult({ rental: rentalListing({ periods: listed }) })]) as never } });
        await throughConfirm("7 days", "14");
        if (approves) await screen.findByText("Continue to pay the rent.");
        else await enabledButton("Rent");
        const before = sentFns(wallet);
        listed = [replaced];
        await act(async () => void ((wallet.chainId = 137), wallet.emit("chainChanged", "0x89")));
        await act(async () => void ((wallet.chainId = 1), wallet.emit("chainChanged", "0x1")));
        expect(await screen.findByText(/Your wallet or the listing changed after you confirmed this rental, so it wasn't sent\. Review it again before renting\./)).toHaveTextContent(approves ? /Your MANA approval stays\.$/ : /renting\.$/);
        expect(screen.queryByRole("button", { name: "Rent" })).toBeNull();
        await pickPeriod(days);
        fireEvent.click(await enabledButton("Continue"));
        expect(screen.getByTestId("rent-details")).toHaveTextContent(new RegExp(`^Period${days} .*Total${total}`));
        fireEvent.click(await enabledButton("Continue"));
        expect(screen.getByLabelText(`Enter ${total} to confirm`)).toHaveValue("");
        expect(sentFns(wallet)).toEqual(before);
        cleanup();
        resetUnconfirmedAllowancesForTests();
      }
    });

    it("keeps the rent confirmed when the wallet leaves the network and comes back to the same listing", async () => {
      const wallet = tenantWallet(() => 100n * MANA);
      renderRent("web3", renting(), { wallet, extra: executed });
      await throughConfirm("7 days", "14");
      await enabledButton("Rent");
      await act(async () => void ((wallet.chainId = 137), wallet.emit("chainChanged", "0x89")));
      await act(async () => void ((wallet.chainId = 1), wallet.emit("chainChanged", "0x1")));
      fireEvent.click(await enabledButton("Rent"));
      await screen.findByRole("dialog", { name: "LAND rented!" });
      expect(sentFns(wallet)).toEqual(["acceptListing"]);
    });

    it.each([
      ["none", 0n],
      ["short", 3n * MANA],
    ])("asks for no approval from Rent when the allowance is %s by then: it goes back to Confirm, to authorize again", async (_what, left) => {
      let allowance = 100n * MANA;
      const wallet = tenantWallet(() => allowance);
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      await enabledButton("Rent");
      allowance = left;
      fireEvent.click(await enabledButton("Rent"));
      expect(await screen.findByText("Your MANA approval no longer covers this rental, so it wasn't sent. Type the total to approve it again.")).toBeInTheDocument();
      expect(screen.getByLabelText("Enter 14 to confirm")).toHaveValue("");
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      expect(wallet.sent).toEqual([]);
    });

    it("says the MANA approval stays when the rental after it is declined, then again after Back", async () => {
      const wallet = tenantWallet();
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      await screen.findByText("Continue to pay the rent.");
      fireEvent.click(await enabledButton("Continue"));
      wallet.reject.add("eth_sendTransaction");
      const declined = "You declined the request in your wallet. The rental wasn't sent, and your MANA approval stays.";
      fireEvent.click(await enabledButton("Rent"));
      expect(await screen.findByText(declined)).toBeInTheDocument();
      fireEvent.click(await enabledButton("Back"));
      await typedAgain("14");
      fireEvent.click(await enabledButton("Rent"));
      expect(await screen.findByText(declined)).toBeInTheDocument();
      expect(sentFns(wallet)).toEqual(["approve"]);
      // Rent again from there reads everything again, then asks the wallet for the rental alone.
      wallet.reject.clear();
      wallet.calls.length = 0;
      fireEvent.click(await enabledButton("Rent"));
      await waitFor(() => expect(sentFns(wallet)).toEqual(["approve", "acceptListing"]));
      expect(wallet.calls.indexOf("eth_call")).toBeGreaterThanOrEqual(0);
      expect(wallet.calls.indexOf("eth_call")).toBeLessThan(wallet.calls.indexOf("eth_sendTransaction"));
    });

    it("still says the approval stays when the rental is declined after an approval the page stopped waiting for", async () => {
      const wallet = tenantWallet();
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction" && wallet.sent.length === 1) wallet.receipts.delete(answer as string);
        return answer;
      };
      let mined = false;
      vi.mocked(lookAtApproval).mockImplementation(async () => (mined ? "confirmed" : "waiting"));
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      await screen.findByText(/^Your MANA approval is still confirming\./);
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      mined = true;
      await screen.findByText("Continue to pay the rent.");
      fireEvent.click(await enabledButton("Back"));
      await typedAgain("14");
      wallet.reject.add("eth_sendTransaction");
      fireEvent.click(await enabledButton("Rent"));
      expect(await screen.findByText("You declined the request in your wallet. The rental wasn't sent, and your MANA approval stays.")).toBeInTheDocument();
      expect(sentFns(wallet)).toEqual(["approve"]);
    });

    it("says the approval went through when a read after it fails", async () => {
      const wallet = tenantWallet();
      const reader = readerOf(wallet);
      const call = reader.call.bind(reader);
      // Every read answers until the approval confirmed, then the node goes away, then it comes back.
      let away = true;
      const flaky = { ...reader, call: (async (...args: Parameters<typeof call>) => {
        if (away && wallet.sent.length > 0) throw new Error("The node didn't answer");
        return call(...args);
      }) as typeof call };
      renderRent("web3", renting(), { wallet, reader: flaky });
      await throughConfirm("7 days", "14");
      expect(await screen.findByText("The node didn't answer. The rental wasn't sent, and your MANA approval stays.")).toBeInTheDocument();
      expect(sentFns(wallet)).toEqual(["approve"]);
      away = false;
      await typedAgain("14");
      await enabledButton("Rent");
      expect(sentFns(wallet)).toEqual(["approve"]);
    });

    it("never says the approval stays when only the clearing of an earlier one went through", async () => {
      const wallet: ReturnType<typeof fakeWallet> = tenantWallet(() => (wallet.sent.length ? 0n : 3n));
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") wallet.reject.add("eth_sendTransaction");
        return answer;
      };
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      expect(await screen.findByText(/^Your earlier MANA authorization was cleared, and the new one didn't go through\./)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(/approval stays/);
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
    });

    it("sends nothing from a declined Rent once the listing was replaced: it goes back to the periods", async () => {
      const wallet = tenantWallet();
      let listed = [period(7, 2n * MANA)];
      renderRent("web3", renting(), { wallet, extra: { ...executed, "GET /shop-api/v1/nfts": () => nfts([parcelResult({ rental: rentalListing({ periods: listed }) })]) as never } });
      await throughConfirm("7 days", "14");
      await screen.findByText("Continue to pay the rent.");
      fireEvent.click(await enabledButton("Continue"));
      wallet.reject.add("eth_sendTransaction");
      fireEvent.click(await enabledButton("Rent"));
      await screen.findByText(/^You declined the request in your wallet\./);
      wallet.reject.clear();
      listed = [period(7, 3n * MANA)];
      await act(async () => void ((wallet.chainId = 137), wallet.emit("chainChanged", "0x89")));
      await act(async () => void ((wallet.chainId = 1), wallet.emit("chainChanged", "0x1")));
      fireEvent.click(await enabledButton("Rent"));
      expect(await screen.findByText(/^Your wallet or the listing changed after you confirmed this rental/)).toBeInTheDocument();
      expect(sentFns(wallet)).toEqual(["approve"]);
    });

    it("says what was approved, and why it can't be rented, when the owner took the permission back before the approval confirmed", async () => {
      let every = true;
      const wallet = tenantWallet(() => 0n, { every: () => every });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") wallet.receipts.delete(answer as string);
        return answer;
      };
      let end: TxLook = "waiting";
      vi.mocked(lookAtApproval).mockImplementation(async () => end);
      renderRent("web3", renting(), { wallet });
      await throughConfirm("7 days", "14");
      await screen.findByText(/Once it does, you can finish your rental here\./);
      every = false;
      end = "confirmed";
      expect(await screen.findByRole("dialog", { name: "This LAND can’t be rented" })).toHaveTextContent(
        "The Rentals contract can't take this LAND from its owner, so it can't be rented right now. The rental wasn't sent, and your MANA approval stays.",
      );
    });

    it("takes the total as it is shown, with its thousands comma, and no other comma", async () => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 9_999n * MANA }] });
      renderRent("web3", parcelResult({ rental: rentalListing({ periods: [period(1, 12345n * 10n ** 17n)] }) }), { wallet });
      await pickPeriod("1 day");
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.click(await enabledButton("Continue"));
      const field = screen.getByLabelText("Enter 1,234.5 to confirm");
      for (const other of ["12,34.5", "1,2345", "1.234,5"]) {
        fireEvent.change(field, { target: { value: other } });
        expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      }
      for (const same of ["1234.5", "1,234.5"]) {
        fireEvent.change(field, { target: { value: same } });
        expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      }
    });

    it("asks for the total again after Back, and after an approval that was declined", async () => {
      const wallet = tenantWallet();
      renderRent("web3", renting(), { wallet });
      await pickPeriod("7 days");
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.change(screen.getByLabelText("Enter 14 to confirm"), { target: { value: "14" } });
      fireEvent.click(await enabledButton("Back"));
      fireEvent.click(await enabledButton("Continue"));
      wallet.reject.add("eth_sendTransaction");
      await typedAgain("14");
      await waitFor(() => expect(wallet.calls).toContain("eth_sendTransaction"));
      await enabledButton("Back");
      wallet.reject.clear();
      await typedAgain("14");
      await waitFor(() => expect(sentFns(wallet)).toEqual(["approve"]));
    });

    it("asks for the total again once another operator is named, and shows its whole address until the rent", async () => {
      const OPERATOR = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
      const wallet = tenantWallet(() => 100n * MANA);
      renderRent("web3", renting(), { wallet });
      await pickPeriod("7 days");
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.change(screen.getByLabelText("Enter 14 to confirm"), { target: { value: "14" } });
      fireEvent.click(await enabledButton("Back"));
      fireEvent.click(await enabledButton("Change"));
      fireEvent.click(await screen.findByRole("checkbox", { name: "I will be the operator of this LAND" }));
      fireEvent.change(screen.getByLabelText("Operator address"), { target: { value: OPERATOR } });
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.click(await enabledButton("Continue"));
      const field = screen.getByLabelText("Enter 14 to confirm");
      expect(field).toHaveValue("");
      expect(screen.getByTestId("rent-details")).toHaveTextContent(`Operator${OPERATOR}`);
      fireEvent.change(field, { target: { value: "14" } });
      fireEvent.click(await enabledButton("Continue"));
      await enabledButton("Rent");
      expect(screen.getByTestId("rent-details")).toHaveTextContent(`Operator${OPERATOR}`);
    });

    describe("with another account signed in meanwhile", () => {
      const OTHER = "0x0000000000000000000000000000000000000a0a";
      /** The tenant's page, on which another wallet's account can sign in, and the tenant again. */
      const twoAccounts = (wallet: ReturnType<typeof fakeWallet>) => {
        const other = fakeWallet({ account: OTHER, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA }, ...rentableReads(rentalListing())], writes: [erc20Abi, rentalsAbi] });
        const result = renting();
        const client = stubClient({ "GET /shop-api/v1/nfts": nfts([result]) });
        const reader = readerOf(wallet);
        const tree = (account: string) => (
          <ShopHarness session="web3" account={account} provider={account === TENANT ? wallet : other} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent`} route={route}>
            <RentPage client={client} loadTiles={tiles} reader={reader} timing={timing} />
          </ShopHarness>
        );
        const view = render(tree(TENANT));
        return { other, signIn: (account: string) => view.rerender(tree(account)) };
      };

      it("never asks the first one's wallet for what it was still checking", async () => {
        const wallet = tenantWallet();
        // The node's answer to the allowance, held until the other account has signed in.
        let answerNow = () => {};
        const held = new Promise<void>((resolve) => (answerNow = resolve));
        let hold = false;
        const request = wallet.request.bind(wallet);
        wallet.request = async (args) => {
          if (hold && args.method === "eth_chainId") await held;
          return request(args);
        };
        const { signIn } = twoAccounts(wallet);
        await pickPeriod("7 days");
        fireEvent.click(await enabledButton("Continue"));
        fireEvent.click(await enabledButton("Continue"));
        fireEvent.change(screen.getByLabelText("Enter 14 to confirm"), { target: { value: "14" } });
        hold = true;
        fireEvent.click(await enabledButton("Continue"));
        await screen.findByText("Checking your MANA allowance…");
        signIn(OTHER);
        await screen.findByRole("radio", { name: /^7 days · / });
        hold = false;
        await act(async () => (answerNow(), new Promise((resolve) => setTimeout(resolve, 30))));
        expect(wallet.sent).toEqual([]);
        expect(wallet.calls).not.toContain("eth_sendTransaction");
        // The first one finds the periods again, and why; the other one was told nothing of it.
        const told = /Your wallet or the listing changed after you confirmed this rental, so it wasn't sent\. Review it again before renting\./;
        expect(screen.queryByText(told)).toBeNull();
        signIn(TENANT);
        expect(await screen.findByRole("radio", { name: /^7 days · / })).toBeInTheDocument();
        expect(await screen.findByText(told)).toBeInTheDocument();
      });

      it("lets each go on with its own rent while the first one's approval confirms", async () => {
        const wallet = tenantWallet();
        const request = wallet.request.bind(wallet);
        wallet.request = async (args) => {
          const answer = await request(args);
          if (args.method === "eth_sendTransaction") wallet.receipts.delete(answer as string);
          return answer;
        };
        let end: TxLook = "waiting";
        vi.mocked(lookAtApproval).mockImplementation(async () => end);
        const { other, signIn } = twoAccounts(wallet);
        await throughConfirm("7 days", "14");
        await screen.findByText(/Once it does, you can finish your rental here\./);
        signIn(OTHER);
        await pickPeriod("30 days");
        fireEvent.click(await enabledButton("Continue"));
        fireEvent.click(await enabledButton("Continue"));
        fireEvent.change(screen.getByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
        end = "confirmed";
        await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
        // The other's Confirm is as it left it, and nothing of its own was approved.
        expect(screen.getByLabelText("Enter 30 to confirm")).toHaveValue("30");
        expect(screen.queryByText("Continue to pay the rent.")).toBeNull();
        expect(other.sent).toEqual([]);
        // The first one's approval confirmed for the days it chose, whatever the other picked since.
        signIn(TENANT);
        expect(await screen.findByText("Continue to pay the rent.")).toBeInTheDocument();
        fireEvent.click(await enabledButton("Continue"));
        expect(await screen.findByTestId("rent-details")).toHaveTextContent(/^Period7 days .*Total14/);
        expect(sentFns(wallet)).toEqual(["approve"]);
      });
    });
  });

  it("doesn't hold a new listing to what the one before it answered", async () => {
    let listed = "rental-1";
    let silent = false;
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, ...rentableReads(rentalListing(), { every: false })] });
    const request = wallet.request.bind(wallet);
    // The new listing's permission is still being read.
    wallet.request = (args) => (silent && args.method === "eth_call" ? new Promise(() => {}) : request(args));
    renderRent("web3", renting(), { wallet, extra: { "GET /shop-api/v1/nfts": () => nfts([parcelResult({ rental: rentalListing({ id: listed }) })]) as never } });
    await screen.findByText(/The Rentals contract can't take this LAND/);
    listed = "rental-2";
    silent = true;
    await act(async () => wallet.emit("accountsChanged", ["0x00000000000000000000000000000000000000cc"]));
    expect(await screen.findByRole("radio", { name: /^7 days · / })).toBeInTheDocument();
  });

  it("goes back to the periods after a rental that couldn't go as the page showed it", async () => {
    readEstateAsShown.mockReset().mockResolvedValue({ fingerprint: `0x${"cd".repeat(32)}`, asShown: false });
    const estate = rentalListing({ contractAddress: NET.estate, tokenId: "4213" });
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, ...rentableReads(estate)], writes: [rentalsAbi] });
    renderRent("web3", estateResult({ rental: estate }), { wallet });
    await throughConfirm("7 days", "14");
    fireEvent.click(await screen.findByRole("button", { name: "Back to the periods" }));
    expect(await screen.findByRole("radio", { name: /^7 days · / })).toBeChecked();
    expect(await enabledButton("Continue")).toBeInTheDocument();
    expect(screen.queryByText(/This Estate's parcels changed/)).toBeNull();
  });

  it("offers the LAND no more once a rental finds that its owner took the permission back", async () => {
    let every = true;
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [
        { abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA },
        { abi: erc20Abi, name: "allowance", answer: () => 100n * MANA },
        ...rentableReads(rentalListing(), { every: () => every }),
      ],
      writes: [rentalsAbi],
    });
    renderRent("web3", renting(), { wallet });
    await pickPeriod("7 days");
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.click(await enabledButton("Continue"));
    fireEvent.change(screen.getByLabelText("Enter 14 to confirm"), { target: { value: "14" } });
    every = false;
    fireEvent.click(await enabledButton("Continue"));
    expect(await screen.findByRole("dialog", { name: "This LAND can’t be rented" })).toHaveTextContent(/The Rentals contract can't take this LAND from its owner/);
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(wallet.sent).toEqual([]);
  });

  it("still says the MANA approval stays once the page reads the expired listing again", async () => {
    const real = Date.now;
    const rental = rentalListing({ expiration: real() + 60_000 });
    let listed = true;
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [
        { abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA },
        { abi: erc20Abi, name: "allowance", answer: () => (listed ? 0n : 14n * MANA) },
        ...rentableReads(rental),
      ],
      writes: [erc20Abi, rentalsAbi],
    });
    const clock = vi.spyOn(Date, "now");
    onTestFinished(() => clock.mockRestore());
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      const answer = await request(args);
      // The approval goes through after the listing expired, and the index then has it no more.
      if (args.method === "eth_sendTransaction") {
        listed = false;
        clock.mockImplementation(() => real() + 120_000);
      }
      return answer;
    };
    renderRent("web3", parcelResult({ rental }), { wallet, extra: { "GET /shop-api/v1/nfts": () => nfts([listed ? parcelResult({ rental }) : parcelResult()]) as never } });
    await throughConfirm("7 days", "14");
    expect(await screen.findByText(/This LAND is not listed for rent right now/)).toBeInTheDocument();
    expect(screen.getByText("This listing expired, so it can't be rented any more. The rental wasn't sent, and your MANA approval stays.")).toBeInTheDocument();
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
  });

  it("opens again when the permission can't be read after the wallet changed, whatever the read before it said", async () => {
    let down = false;
    const every = () => {
      if (down) throw new Error("the node is down");
      return false;
    };
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }, ...rentableReads(rentalListing(), { every })] });
    renderRent("web3", renting(), { wallet });
    await screen.findByText(/The Rentals contract can't take this LAND/);
    down = true;
    await act(async () => wallet.emit("accountsChanged", ["0x00000000000000000000000000000000000000cc"]));
    expect(await screen.findByRole("radio", { name: /^7 days · / })).toBeInTheDocument();
  });

  it("stays open when the permission can't be read: renting reads it again", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "balanceOf", answer: () => 100n * MANA }], writes: [rentalsAbi] });
    renderRent("web3", renting(), { wallet });
    await throughConfirm("7 days", "14");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(wallet.sent).toEqual([]);
  });
});
