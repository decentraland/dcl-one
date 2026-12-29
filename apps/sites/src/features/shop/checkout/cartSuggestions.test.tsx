// @vitest-environment jsdom
import "../test-setup";
// The row under the cart's lines: what goes with the cart when the server has something personal to say, else items like
// the last one added, else the catalogue's; and nothing at all when there is nothing to show.
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setShopClient } from "@play/shop/api";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { ITEM, storeMint, wearableResale } from "@shop/payment/fixtures";
import { toCatalogItem } from "@shop/discovery/lib/catalogItem";
import { cartInputFor } from "../discovery/components/AssetCard";
import { catalogClient, catalogRow, PRIMARY_WEARABLE, type CatalogAnswers } from "../discovery/fixtures";
import CartPage from "./CartPage";
import { createDemo, DemoShell, type DemoLine } from "./demo";

const HAT: DemoLine = { offer: (s) => storeMint(s), name: "Rainbow Hat" };
const BOOTS: DemoLine = { offer: (s) => storeMint(s, "wearable", 31n), name: "Boots" };
/** A resale saved in the cart before: a copy, which the catalogue has no items like. */
const RESALE: DemoLine = { offer: (s) => wearableResale(s), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket" };

const row = (itemId: string, name: string) => catalogRow({ ...PRIMARY_WEARABLE, itemId, tradeId: `trade-${itemId}`, name });
const LIKE = [row("101", "Like One"), row("102", "Like Two"), row("103", "Like Three")];
const ON_SALE = [row("201", "Catalogue One"), row("202", "Catalogue Two")];
/** What the server answers an account it has nothing personal for: what is trending, which explains nothing. */
const TRENDING = { data: [1, 2, 3, 4, 5].map((n) => ({ ...row(String(300 + n), `Trending ${n}`), reason: { kind: "trending" } })), personalized: false, algorithm: "fixture" };
const NOTHING = { data: [], total: 0 };

function mount(lines: DemoLine[], answers: CatalogAnswers) {
  resetShopQueries();
  primeRemoteFlags({ "dapps-shop-suggested-for-you": true });
  const client = catalogClient("ok", { "/v3/catalog/suggested": () => TRENDING, "/v3/catalog/related": () => NOTHING, "/v3/catalog/unified": () => NOTHING, ...answers });
  setShopClient(client);
  const demo = createDemo({ session: "web3", lines });
  render(
    <DemoShell demo={demo}>
      <CartPage />
    </DemoShell>,
  );
  const reads = (route: string) => client.calls.map((c) => new URL(c.url, "http://shop.test")).filter((u) => u.pathname.endsWith(`/v3/catalog/${route}`));
  return { demo, reads };
}

const cards = (region: HTMLElement) => ["Like One", "Like Two", "Like Three"].filter((name) => within(region).queryByText(name));
const settled = () => act(async () => new Promise((r) => setTimeout(r, 50)));

afterEach(() => {
  cleanup();
  setShopClient(null);
  primeRemoteFlags({});
});

describe("the row under the cart", () => {
  it("shows items like the last one added to an account the server has nothing personal for", async () => {
    const { demo, reads } = mount([HAT, BOOTS, RESALE], { "/v3/catalog/related": () => ({ data: LIKE }) });
    expect(await screen.findByText("Like One")).toBeVisible();
    expect(screen.getByRole("region", { name: "You might also like" })).toBeVisible();
    const last = demo.lines[1]!.asset;
    expect(reads("related").map((u) => [u.searchParams.get("contractAddress"), u.searchParams.get("itemId"), u.searchParams.get("network"), u.searchParams.get("listingType")])).toEqual([
      [last.contract, "31", "MATIC", "primary"],
    ]);
    expect(reads("unified")).toEqual([]);
  });

  it.each([
    ["the cart holds no item, only a copy", [RESALE], 0],
    ["nothing is like the last item", [HAT], 1],
  ])("shows items on sale when %s", async (_, lines, related) => {
    const { reads } = mount(lines, { "/v3/catalog/unified": () => ({ data: ON_SALE, total: 2 }) });
    expect(await screen.findByText("Catalogue One")).toBeVisible();
    expect(reads("related")).toHaveLength(related);
    expect(reads("unified").map((u) => [u.searchParams.get("onSale"), u.searchParams.get("listingType")])).toEqual([["true", "primary"]]);
  });

  it("keeps the rest of the row in place when one of its items goes to the cart, while the suggestions are read again", async () => {
    let suggest: () => unknown = () => TRENDING;
    const { demo, reads } = mount([HAT], { "/v3/catalog/suggested": () => suggest(), "/v3/catalog/related": () => ({ data: LIKE }) });
    await screen.findByText("Like One");
    const rail = screen.getByRole("region", { name: "You might also like" });
    let answer!: (body: unknown) => void;
    suggest = () => new Promise((r) => (answer = r));
    act(() => void demo.cart.add(cartInputFor(toCatalogItem(LIKE[0]!))!));
    await waitFor(() => expect(reads("suggested")).toHaveLength(2));
    expect(rail).toBeInTheDocument();
    expect(cards(rail)).toEqual(["Like Two", "Like Three"]);
    await act(async () => answer(TRENDING));
    await settled();
    expect(rail).toBeInTheDocument();
    expect(cards(rail)).toEqual(["Like Two", "Like Three"]);
    expect(reads("related")).toHaveLength(1);
  });

  const personal = [1, 2, 3, 4].map((n) => ({ ...row(String(400 + n), `Personal ${n}`), reason: { kind: "seed_similar" } }));
  const PERSONAL = { data: personal, personalized: true, algorithm: "fixture" };

  it("keeps the rest of the personal row in place too, down to fewer than it would start with", async () => {
    let suggest: () => unknown = () => PERSONAL;
    const { demo, reads } = mount([HAT], { "/v3/catalog/suggested": () => suggest() });
    await screen.findByText("Personal 1");
    const rail = screen.getByRole("region", { name: "Goes with your cart" });
    const shown = () => [1, 2, 3, 4, 5].filter((n) => within(rail).queryByText(`Personal ${n}`));
    let answer!: (body: unknown) => void;
    suggest = () => new Promise((r) => (answer = r));
    act(() => void demo.cart.add(cartInputFor(toCatalogItem(personal[0]!))!));
    await waitFor(() => expect(reads("suggested")).toHaveLength(2));
    expect(rail).toBeInTheDocument();
    expect(shown()).toEqual([2, 3, 4]);
    expect(within(rail).queryByTestId("skeleton-card")).toBeNull();
    const next = { ...row("405", "Personal 5"), reason: { kind: "seed_similar" } };
    await act(async () => answer({ ...PERSONAL, data: [...personal.slice(1), next] }));
    await waitFor(() => expect(shown()).toEqual([2, 3, 4, 5]));
    expect(rail).toBeInTheDocument();
    expect([...reads("related"), ...reads("unified")]).toEqual([]);
  });

  it("shows items on sale when the items like the last one can't be read", async () => {
    mount([HAT], { "/v3/catalog/related": () => Promise.reject(new Error("offline")), "/v3/catalog/unified": () => ({ data: ON_SALE, total: 2 }) });
    expect(await screen.findByText("Catalogue One")).toBeVisible();
  });

  it("keeps the row's place while it is read", async () => {
    let answer!: (body: unknown) => void;
    mount([HAT], { "/v3/catalog/related": () => new Promise((r) => (answer = r)) });
    const rail = await screen.findByRole("region", { name: "You might also like" });
    expect(within(rail).getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
    await act(async () => answer({ data: LIKE }));
    expect(await screen.findByText("Like Three")).toBeVisible();
    expect(screen.queryByTestId("skeleton-card")).toBeNull();
  });

  it.each<[string, CatalogAnswers]>([
    ["there is nothing to show", {}],
    ["it can't be read", { "/v3/catalog/related": () => Promise.reject(new Error("offline")), "/v3/catalog/unified": () => Promise.reject(new Error("offline")) }],
    ["all of it is in the cart already", { "/v3/catalog/related": () => ({ data: [row(ITEM.toString(), "Rainbow Hat")] }) }],
  ])("is left out, its room included, when %s", async (_, answers) => {
    const { reads } = mount([HAT], answers);
    await waitFor(() => expect(reads("related").length).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelector(".shop-cart__upsell")).toBeNull());
  });

  it("shows what goes with the cart, and reads nothing else, when the server has enough to say", async () => {
    const { reads } = mount([HAT], { "/v3/catalog/suggested": () => PERSONAL });
    expect(await screen.findByText("Personal 1")).toBeVisible();
    await settled();
    expect(screen.getByRole("region", { name: "Goes with your cart" })).toBeVisible();
    expect([...reads("related"), ...reads("unified")]).toEqual([]);
  });
});
