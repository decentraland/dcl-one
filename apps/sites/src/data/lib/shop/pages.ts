// What the /shop routes tell crawlers and the first paint: per page, its title, description,
// whether it may be indexed, and the canonical URL. The page components themselves come from
// src/features/shop (SHOP.md "One implementation"); sites only adds SSR data and the document head.

import { SHOP_ROUTES, type ShopPageId } from "@shop/route-pages";

export type PrimedQuery = [key: readonly unknown[], data: unknown, at: number];

export type ShopSeo = {
  title: string;
  description: string;
  image?: string;
  largeImage?: boolean;
  canonical?: string;
  noindex: boolean;
};

export type ShopPageData = {
  page: ShopPageId;
  seo: ShopSeo;
  queries: PrimedQuery[];
  featureFlags?: Readonly<Record<string, boolean>>;
  featureFlagVariants?: Readonly<Record<string, string>>;
  sid?: string;
};

const DESCRIPTIONS: Partial<Record<ShopPageId, string>> = {
  overview: "Shop Decentraland wearables, emotes, NAMEs and LAND: featured drops, trending items and the latest listings.",
  items: "Browse Decentraland wearables and emotes. Filter by category, rarity and price.",
  event: "The items of the running Decentraland shop event.",
  lands: "Buy, sell and rent Decentraland LAND parcels and estates on the map or in a list.",
  names: "Claim a unique Decentraland NAME, or buy one another player is selling.",
  rankings: "The best-selling wearables, emotes, creators and collectors in Decentraland.",
  credits: "Get Decentraland credits and use them on eligible wearables, emotes and NAMEs.",
};

const PRIVATE: ReadonlySet<ShopPageId> = new Set<ShopPageId>([
  "myItems",
  "myStore",
  "myFavorites",
  "favoriteList",
  "activity",
  "cart",
  "success",
  "settings",
  "storeSettings",
  "outfitStudioManage",
  "outfitStudioNew",
  "outfitStudioEdit",
  "tokenSell",
  "tokenCancel",
  "tokenTransfer",
  "tokenBid",
  "tokenBids",
  "tokenManage",
  "tokenRent",
  "tokenBuyStatus",
  "itemBid",
  "itemBuyStatus",
  "notFound",
]);

export function shopPageTitle(page: ShopPageId): string {
  return SHOP_ROUTES.find((p) => p.id === page)?.title ?? "Shop";
}

export function isPrivateShopPage(page: ShopPageId): boolean {
  return PRIVATE.has(page);
}

/** The Marketplace's public pages: drawn only for a web3 wallet session with its rollout on (src/features/shop/market/access.tsx).
 * The server reads for no one, so it renders nothing for them, reads nothing and keeps them out of the index. */
const MARKETPLACE: ReadonlySet<ShopPageId> = new Set<ShopPageId>(["lands", "account", "rankings"]);

export function isMarketplaceShopPage(page: ShopPageId): boolean {
  return MARKETPLACE.has(page);
}

export function defaultShopSeo(page: ShopPageId, canonical?: string): ShopSeo {
  return {
    title: page === "overview" ? "Shop" : shopPageTitle(page),
    description: DESCRIPTIONS[page] ?? "The Decentraland Shop: wearables, emotes, NAMEs and LAND.",
    canonical: isPrivateShopPage(page) || isMarketplaceShopPage(page) ? undefined : canonical,
    noindex: isPrivateShopPage(page) || isMarketplaceShopPage(page),
  };
}
