// @vitest-environment jsdom
import "../../../test-setup";
import { describe, expect, it } from "vitest";

import { fakeShop } from "../../testing";
import { CATEGORIES } from "@shop/discovery/lib/categories";
import { fetchAccountNfts, sectionOfSubCategory, subCategoryOf, type Section } from "@shop/market/lib/accountInventory";

const OWNER = "0x0000000000000000000000000000000000000b0b";

describe("an account's NFTs by section", () => {
  it("asks for a wearable group by its flag, and for a single category by its name", async () => {
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [], total: 0 } }) }]);
    const asked = (section: Section) =>
      fetchAccountNfts(shop.client, OWNER, { section, first: 24, skip: 0, sortBy: "newest", onlyOnSale: false }).then(() => shop.requests.at(-1)!.url.searchParams);
    const head = await asked("wearables_head");
    expect(head.get("isWearableHead")).toBe("true");
    expect(head.getAll("wearableCategory")).toEqual([]);
    const accessories = await asked("wearables_accessories");
    expect(accessories.get("isWearableAccessory")).toBe("true");
    expect(accessories.getAll("wearableCategory")).toEqual([]);
    const upper = await asked("wearables_upper_body");
    expect(upper.getAll("wearableCategory")).toEqual(["upper_body"]);
    const hat = await asked("wearables_hat");
    expect([hat.get("category"), ...hat.getAll("wearableCategory")]).toEqual(["wearable", "hat"]);
    const dance = await asked("emotes_dance");
    expect([dance.get("category"), dance.get("emoteCategory")]).toEqual(["emote", "dance"]);
  });

  it("asks for what is for sale, what isn't, or both", async () => {
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [], total: 0 } }) }]);
    const asked = (sale: { onlyOnSale?: boolean; onlyNotOnSale?: boolean }) =>
      fetchAccountNfts(shop.client, OWNER, { section: "all", first: 24, skip: 0, sortBy: "newest", ...sale }).then(() => shop.requests.at(-1)!.url.searchParams.get("isOnSale"));
    expect([await asked({}), await asked({ onlyOnSale: true }), await asked({ onlyNotOnSale: true })]).toEqual([null, "true", "false"]);
  });

  it("names each filter row's section, and back", () => {
    expect([subCategoryOf("wearables_hands"), subCategoryOf("emotes_horror"), subCategoryOf("wearables")]).toEqual(["Handwear", "Horror", null]);
    expect([sectionOfSubCategory("Handwear"), sectionOfSubCategory("Horror"), sectionOfSubCategory("nothing")]).toEqual(["wearables_hands", "emotes_horror", null]);
    // Every row of the catalogue's filters has one.
    const rows = CATEGORIES.flatMap((top) => (top.subs ?? []).flatMap((sub) => [sub.key, ...(sub.subs ?? []).map((leaf) => leaf.key)]));
    expect(rows.filter((row) => sectionOfSubCategory(row) === null)).toEqual([]);
  });
});
