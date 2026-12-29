// from: marketplace@3bf3662f:webapp/src/modules/vendor/decentraland/nft/api.ts (the /v1/nfts browse query an
//       account's Collectibles view sends), webapp/src/modules/routing/types.ts (the Section values)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import type { NftResult } from "@catalyst-api/market/NftResult";
import { type ShopClient } from "../../api/shop";
import { catalogCategoryParams, SUBCAT_MAP } from "../../discovery/lib/categories";
import type { SaleSort } from "../../discovery/api";
import type { Gender } from "../../discovery/lib/catalogItem";
import { toMyAsset, type MyAsset } from "./api";

export type AccountNft = MyAsset & {
  wearableCategory?: string;
  gender: Gender;
  isSmart: boolean;
  parcel?: { x: string; y: string };
  estateSize?: number;
};

export type AssetType = "nft" | "item";

/** Upstream's section for each row under Wearables and Emotes, with the row's key in the catalogue's filters (SUBCAT_MAP). */
const SUB_OF_SECTION = {
  wearables_head: "Head",
  wearables_facial_hair: "Facial Hair",
  wearables_hair: "Hair",
  wearables_eyes: "Eyes",
  wearables_eyebrows: "Eyebrows",
  wearables_mouth: "Mouth",
  wearables_upper_body: "Upper Body",
  wearables_hands: "Handwear",
  wearables_lower_body: "Lower Body",
  wearables_feet: "Feet",
  wearables_accessories: "Accessories",
  wearables_earring: "Earring",
  wearables_eyewear: "Eyewear",
  wearables_hat: "Hat",
  wearables_helmet: "Helmet",
  wearables_mask: "Mask",
  wearables_tiara: "Tiara",
  wearables_top_head: "Top Head",
  wearables_skin: "Skins",
  emotes_dance: "Dance",
  emotes_stunt: "Stunt",
  emotes_greetings: "Greetings",
  emotes_fun: "Fun",
  emotes_poses: "Poses",
  emotes_reactions: "Reactions",
  emotes_horror: "Horror",
  emotes_miscellaneous: "Miscellaneous",
} as const;

export type Section = "all" | "wearables" | "emotes" | "ens" | "land" | "on_rent" | keyof typeof SUB_OF_SECTION;

const SECTIONS = new Set<string>(["all", "wearables", "emotes", "ens", "land", "on_rent", ...Object.keys(SUB_OF_SECTION)]);

export function parseSection(raw: string | null, assetType: AssetType): Section {
  const s = raw === "names" ? "ens" : raw === "parcels" || raw === "estates" ? "land" : raw;
  if (s && SECTIONS.has(s)) {
    if (assetType === "item" && (s === "all" || s === "ens" || s === "land" || s === "on_rent")) return "wearables";
    return s as Section;
  }
  return assetType === "item" ? "wearables" : "all";
}

export const isWearableSection = (s: Section) => s === "wearables" || s.startsWith("wearables_");
export const isEmoteSection = (s: Section) => s === "emotes" || s.startsWith("emotes_");

/** The filters' row a section is, as Head for `wearables_head`; null for a whole category. */
export function subCategoryOf(s: Section): string | null {
  return SUB_OF_SECTION[s as keyof typeof SUB_OF_SECTION] ?? null;
}

/** The section a filters' row opens; null for a key that isn't one. */
export function sectionOfSubCategory(key: string): Section | null {
  return (Object.keys(SUB_OF_SECTION) as (keyof typeof SUB_OF_SECTION)[]).find((s) => SUB_OF_SECTION[s] === key) ?? null;
}

/** The on-chain categories a section holds; undefined for a whole category. */
export function categoriesOf(s: Section): string[] | undefined {
  const sub = subCategoryOf(s);
  return sub === null ? undefined : SUBCAT_MAP[sub];
}

type SortOption = { value: SaleSort; label: string };

export function sortOptions(assetType: AssetType, onlyOnSale: boolean): SortOption[] {
  const base: SortOption[] = [
    { value: "newest", label: "Newest" },
    { value: "name", label: "Name" },
  ];
  if (assetType === "item" || onlyOnSale) {
    return [{ value: "recently_listed", label: "Recently listed" }, { value: "recently_sold", label: "Recently sold" }, { value: "cheapest", label: "Cheapest" }, ...base];
  }
  return base;
}

function genderOf(bodyShapes: string[] | undefined): Gender {
  if (!bodyShapes?.length) return null;
  const male = bodyShapes.some((b) => /BaseMale$/i.test(b));
  const female = bodyShapes.some((b) => /BaseFemale$/i.test(b));
  return male && female ? "unisex" : male ? "male" : female ? "female" : null;
}

function toAccountNft(r: NftResult): AccountNft {
  const data = r.nft.data;
  const base = toMyAsset(r);
  if ("wearable" in data) return { ...base, wearableCategory: data.wearable.category, gender: genderOf(data.wearable.bodyShapes), isSmart: data.wearable.isSmart };
  if ("emote" in data) return { ...base, wearableCategory: data.emote.category, gender: genderOf(data.emote.bodyShapes), isSmart: false };
  if ("parcel" in data) return { ...base, gender: null, isSmart: false, parcel: { x: data.parcel.x, y: data.parcel.y } };
  if ("estate" in data) return { ...base, gender: null, isSmart: false, estateSize: data.estate.size };
  return { ...base, gender: null, isSmart: false };
}

type AccountNftsQuery = {
  section: Section;
  first: number;
  skip: number;
  search?: string;
  sortBy: string;
  /** Only what is listed for sale, or only what isn't; everything without either. */
  onlyOnSale?: boolean;
  onlyNotOnSale?: boolean;
  rarities?: string[];
};

export async function fetchAccountNfts(c: ShopClient, address: string, q: AccountNftsQuery): Promise<{ assets: AccountNft[]; total: number }> {
  const addr = address.toLowerCase();
  const query: Record<string, string | number | string[] | undefined> = {
    first: q.first,
    skip: q.skip,
    sortBy: q.sortBy,
    orderDirection: "desc",
    search: q.search || undefined,
    isOnSale: q.onlyOnSale ? "true" : q.onlyNotOnSale ? "false" : undefined,
    itemRarity: q.rarities?.length ? q.rarities : undefined,
  };
  if (q.section === "on_rent") {
    Object.assign(query, { tenant: addr, isOnRent: "true", isLand: "true", rentalStatus: "executed", isOnSale: undefined });
  } else {
    query.owner = addr;
    if (q.section === "land") query.isLand = "true";
    else if (q.section === "ens") query.category = "ens";
    else if (isWearableSection(q.section) || isEmoteSection(q.section)) {
      query.category = isEmoteSection(q.section) ? "emote" : "wearable";
      // A group (Head, Accessories) is its flag, as the catalog's: /v1/nfts reads one wearableCategory.
      Object.assign(query, catalogCategoryParams(categoriesOf(q.section)));
    }
  }
  const res = await c.market.nfts(query);
  return { assets: res.data.map(toAccountNft), total: res.total };
}
