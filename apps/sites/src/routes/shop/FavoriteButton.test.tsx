// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { BOOK } from "@shop/payment/fixtures";
import { StoryShell } from "./market-test-harness";
import { fakeShop } from "@/features/shop/market/testing";
import { shopFavorites } from "@/features/shop/market/store/favorites";
import FavoriteButton from "@/features/shop/market/components/FavoriteButton";
import { setShopClient } from "@shop/api/document-client";

beforeEach(() => { localStorage.clear(); shopFavorites.reloadFor(null); });
afterEach(() => setShopClient(null));

it("saves the actual collection item and rolls a failed signed update back with an error", async () => {
  const key = `${BOOK.collection}-7`;
  let fail = true;
  const shop = fakeShop([
    { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) },
    { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [{ id: key, contractAddress: BOOK.collection, itemId: "7", name: "Jacket", thumbnail: "", rarity: "rare", category: "wearable", chainId: 137, creator: BOOK.creator, isOnSale: false, available: 2 }], total: 1 } }) },
    { method: "POST", path: /^\/v1\/picks\//, reply: () => fail ? ({ status: 503, body: { ok: false } }) : ({ body: { ok: true, data: { pickedByUser: true } } }) },
  ]);
  setShopClient(shop.client);
  render(<MemoryRouter><StoryShell who="web3"><FavoriteButton contractAddress={BOOK.collection} itemId="7" name="Jacket" /></StoryShell></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole("button", { name: "Save Jacket" })).not.toHaveAttribute("aria-busy"));
  fireEvent.click(screen.getByRole("button", { name: "Save Jacket" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't update favorites");
  expect(screen.getByRole("button", { name: "Save Jacket" })).toHaveAttribute("aria-pressed", "false");
  // The failed outline goes on the pill alone, never on the error beside it.
  const wrap = screen.getByRole("alert").parentElement!;
  expect(wrap).toHaveAttribute("data-failed");
  expect(screen.getByRole("button", { name: "Save Jacket" }).closest(".shop-fav__pill")?.parentElement).toBe(wrap);
  expect(screen.getByRole("alert")).not.toHaveClass("shop-fav__pill");
  // The page's own stylesheet, applied: the orange ring lands on the pill and not on the error.
  const sheet = document.head.appendChild(document.createElement("style"));
  sheet.textContent = readFileSync(join(__dirname, "../../features/shop/detail/itemdetail.css"), "utf8");
  try {
    const pill = screen.getByRole("button", { name: "Save Jacket" }).closest(".shop-fav__pill")!;
    expect(getComputedStyle(pill).boxShadow).toBe("0 0 0 1px var(--dcl-brand-orange)");
    expect(getComputedStyle(screen.getByRole("alert")).boxShadow).not.toContain("--dcl-brand-orange");
  } finally {
    sheet.remove();
  }
  expect(shopFavorites.getState().items).toEqual({});
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove Jacket from favorites" })).not.toHaveAttribute("aria-busy"));
  expect(shopFavorites.getState().items[key]).toMatchObject({ key, isOnSale: false, priceCredits: null });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(shop.requests.filter(r => r.method === "POST").every(r => r.signed)).toBe(true);
});

describe("the favorite pill", () => {
  const key = `${BOOK.collection}-7`;

  beforeEach(() => invalidateShopQueries());

  function heart(count: number, pick: () => { status?: number; body: unknown } = () => ({ body: { ok: true, data: { pickedByUser: true } } })) {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) },
      { method: "GET", path: /^\/v1\/picks\/stats$/, reply: () => ({ body: { ok: true, data: [{ itemId: key, count, pickedByUser: false }] } }) },
      { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [{ id: key, contractAddress: BOOK.collection, itemId: "7", name: "Jacket", thumbnail: "", rarity: "rare", category: "wearable", chainId: 137, creator: BOOK.creator, isOnSale: false, available: 2 }], total: 1 } }) },
      { method: "POST", path: /^\/v1\/picks\//, reply: pick },
    ]);
    setShopClient(shop.client);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><StoryShell who="web3"><FavoriteButton contractAddress={BOOK.collection} itemId="7" name="Jacket" /></StoryShell></MemoryRouter>
      </QueryClientProvider>,
    );
    return shop;
  }

  it.each([0, 51])("keeps a count of %i as plain text the heart names, so the pill is one control", async (count) => {
    heart(count);
    const shown = await screen.findByTestId("fav-count");
    expect(shown).toHaveTextContent(String(count));
    expect(shown.closest("button")).toBeNull();
    // The plain count is hidden from assistive technology; the heart names it.
    expect(shown).toHaveAttribute("aria-hidden", "true");
    const pill = shown.closest(".shop-fav__pill")!;
    expect(within(pill as HTMLElement).getAllByRole("button", { hidden: true })).toHaveLength(1);
    expect(within(pill as HTMLElement).getByRole("button").getAttribute("aria-label")).toMatch(/^Save Jacket\. /);
    expect(screen.queryByRole("button", { name: /See who saved/ })).toBeNull();
  });

  it("says a refused save failed, and doesn't count it", async () => {
    heart(51, () => ({ status: 503, body: { ok: false } }));
    const shown = await screen.findByTestId("fav-count");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Save Jacket/ })).not.toHaveAttribute("aria-busy"));
    fireEvent.click(screen.getByRole("button", { name: /^Save Jacket/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't update favorites");
    expect(screen.getByRole("button", { name: /^Save Jacket/ })).toHaveAttribute("aria-pressed", "false");
    expect(shown).toHaveTextContent("51");
  });

  it("saves the item from the pill, counts the save, opens nothing and never reads who saved it", async () => {
    const shop = heart(51);
    const shown = await screen.findByTestId("fav-count");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Save Jacket/ })).not.toHaveAttribute("aria-busy"));
    fireEvent.click(screen.getByRole("button", { name: /^Save Jacket/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Remove Jacket from favorites/ })).toHaveAttribute("aria-pressed", "true"));
    expect(shown).toHaveTextContent("52");
    expect(screen.queryByRole("dialog")).toBeNull();
    const reads = shop.requests.filter((r) => r.method === "GET" && /^\/v1\/picks\/(?!stats$)[^/]+$/.test(r.url.pathname.replace(/^\/shop-api/, "")));
    expect(reads).toEqual([]);
  });
});
