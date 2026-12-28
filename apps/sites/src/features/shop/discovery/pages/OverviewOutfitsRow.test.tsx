// @vitest-environment jsdom
import "../../test-setup";

import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { catalogRow, defaultAnswers, PRIMARY_WEARABLE, ShopHarness, type CatalogAnswers, type HarnessProps } from "../fixtures";
import { invalidateShopQueries, keyOf, shopQueryEntry } from "@shop/discovery/queryCache";
import OverviewOutfitsRow, { orderOutfitsByRecency } from "./OverviewOutfitsRow";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  invalidateShopQueries();
});
afterEach(() => vi.unstubAllGlobals());

const look = (id: string, name: string, items: { contractAddress: string; itemId: string; network?: string }[]) => ({
  id,
  name,
  thumbnailHash: "",
  items,
  bodyShape: "unisex",
  gradientFrom: "#112233",
  gradientTo: "#445566",
  published: true,
});

function row(overrides?: CatalogAnswers, primed?: HarnessProps["primed"]) {
  return render(
    <ShopHarness path="/shop/overview" entry="/shop/overview" overrides={overrides} primed={primed}>
      <OverviewOutfitsRow />
    </ShopHarness>,
  );
}

describe("the overview's Buy the Look row", () => {
  it("shows each fully buyable look with its credit total, and leaves out a look that no longer resolves", async () => {
    const hat = { contractAddress: PRIMARY_WEARABLE.contractAddress, itemId: PRIMARY_WEARABLE.itemId! };
    row({
      "/v1/outfits": {
        outfits: [look("o1", "Neon Bloom", [hat]), look("o2", "Gone Look", [{ contractAddress: "0x0000000000000000000000000000000000000001", itemId: "9" }])],
      },
    });
    const section = await screen.findByTestId("outfits-row");
    expect(section).toHaveTextContent("Buy the Look");
    await waitFor(() => expect(within(section).getAllByTestId("outfit-card")).toHaveLength(1));
    const cards = within(section).getAllByTestId("outfit-card");
    expect(cards[0]).toHaveTextContent("Neon Bloom");
    expect(cards[0]).toHaveTextContent("1 item");
    expect(cards[0]).toHaveTextContent("12");
    expect(within(cards[0]!).getByText("12 Credits")).toBeTruthy();
    expect(getComputedStyle(within(cards[0]!).getByText("12 Credits"))).toMatchObject({ position: "absolute", width: "1px", overflow: "hidden" });
    expect(cards[0]!.getAttribute("href")).toBe("/shop/items/outfits/o1");
  });

  it("leaves out a look whose item, saved without its network, has an item on both networks; offers one that names its network", async () => {
    const hat = { contractAddress: PRIMARY_WEARABLE.contractAddress, itemId: PRIMARY_WEARABLE.itemId! };
    const items = defaultAnswers()["/v3/catalog/items"]!(new URL("http://shop.test/v3/catalog/items")) as { data: unknown[] };
    // The catalogue's item 7 on Polygon, and the Ethereum item at the same address and ID.
    const twin = catalogRow({ ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM", name: "Ethereum Twin" });
    row({
      "/v1/outfits": { outfits: [look("o1", "Ambiguous Look", [hat]), look("o2", "Named Look", [{ ...hat, network: "MATIC" }])] },
      "/v3/catalog/items": { data: [...items.data, twin], total: items.data.length + 1 },
    });
    const section = await screen.findByTestId("outfits-row");
    await waitFor(() => expect(within(section).getAllByTestId("outfit-card")).toHaveLength(1));
    expect(within(section).getByTestId("outfit-card")).toHaveTextContent("Named Look");
  });

  it("leaves out a look with an item on Ethereum, which the cart doesn't take", async () => {
    const hat = { contractAddress: PRIMARY_WEARABLE.contractAddress, itemId: PRIMARY_WEARABLE.itemId! };
    const items = defaultAnswers()["/v3/catalog/items"]!(new URL("http://shop.test/v3/catalog/items")) as { data: unknown[] };
    const twin = catalogRow({ ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM", name: "Ethereum Twin" });
    row({
      "/v1/outfits": { outfits: [look("o1", "Ethereum Look", [{ ...hat, network: "ETHEREUM" }]), look("o2", "Polygon Look", [{ ...hat, network: "MATIC" }])] },
      "/v3/catalog/items": { data: [...items.data, twin], total: items.data.length + 1 },
    });
    const section = await screen.findByTestId("outfits-row");
    await waitFor(() => expect(within(section).getAllByTestId("outfit-card")).toHaveLength(1));
    expect(within(section).getByTestId("outfit-card")).toHaveTextContent("Polygon Look");
  });

  describe("when the items can't be read", () => {
    const hat = { contractAddress: PRIMARY_WEARABLE.contractAddress, itemId: PRIMARY_WEARABLE.itemId! };
    const twin = catalogRow({ ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM", name: "Ethereum Twin" });
    const outfits = { outfits: [look("o1", "Ethereum Look", [{ ...hat, network: "ETHEREUM" }]), look("o2", "Polygon Look", [{ ...hat, network: "MATIC" }])] };
    const ITEMS = ["overview-outfit-item-rows", `${hat.contractAddress}-${hat.itemId}`];
    const reads = vi.fn();
    const failing: CatalogAnswers = {
      "/v1/outfits": outfits,
      "/v3/catalog/items": () => {
        reads();
        throw new Error("the catalogue is down");
      },
    };
    beforeEach(() => reads.mockClear());

    it("still leaves the look on Ethereum out on the items kept from an earlier visit", async () => {
      const items = defaultAnswers()["/v3/catalog/items"]!(new URL("http://shop.test/v3/catalog/items")) as { data: unknown[] };
      const first = row({ "/v1/outfits": outfits, "/v3/catalog/items": { data: [...items.data, twin], total: items.data.length + 1 } });
      await waitFor(() => expect(screen.getAllByTestId("outfit-card")).toHaveLength(1));
      const kept = shopQueryEntry(keyOf(ITEMS))!.data;
      first.unmount();

      // Back past the minute they are fresh for, with the catalogue down.
      row(failing, [[ITEMS, kept, Date.now() - 61_000]]);
      const section = await screen.findByTestId("outfits-row");
      await waitFor(() => expect(reads).toHaveBeenCalled());
      await act(async () => {});
      expect(within(section).getAllByTestId("outfit-card")).toHaveLength(1);
      expect(within(section).getByTestId("outfit-card")).toHaveTextContent("Polygon Look");
      expect(within(section).getByTestId("outfit-card-cta")).toBeEnabled();
    });

    it("shows every look with nothing kept, and adds none", async () => {
      row(failing);
      const section = await screen.findByTestId("outfits-row");
      await waitFor(() => expect(reads).toHaveBeenCalled());
      await act(async () => {});
      expect(within(section).getAllByTestId("outfit-card")).toHaveLength(2);
      for (const add of within(section).getAllByTestId("outfit-card-cta")) expect(add).toBeDisabled();
    });
  });
});

describe("orderOutfitsByRecency", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 9, 30);

  it("shuffles, but puts each age bucket (7, 21, 60, 365 days, older) ahead of the next", () => {
    const outfits = [400, 2, 30, 100, 10, 5, 3000, 20].map((days, i) => ({ id: i, createdAt: NOW - days * DAY }));
    const bucket = (createdAt: number) => {
      const i = [7, 21, 60, 365].findIndex((d) => NOW - createdAt < d * DAY);
      return i === -1 ? 4 : i;
    };
    for (let run = 0; run < 20; run++) {
      const order = orderOutfitsByRecency(outfits, NOW).map((o) => bucket(o.createdAt));
      expect(order).toHaveLength(outfits.length);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
  });

  it("leaves the list it is given as it was", () => {
    const outfits = [{ createdAt: NOW - 30 * DAY }, { createdAt: NOW - DAY }];
    const copy = [...outfits];
    orderOutfitsByRecency(outfits, NOW);
    expect(outfits).toEqual(copy);
  });
});
