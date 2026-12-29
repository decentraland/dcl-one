import { parseEvmAddress } from "../../model/address";
import { listingTypeFor } from "../../market/access-rule";
import { fetchCatalogItems, fetchEthereumItems, fetchItemsNotForSale, fetchShopItems, type EmoteAttributeFilters, type ResaleSort, type ShopSort } from "../api";
import type { CatalogNetwork } from "./catalogItem";
import { CATEGORIES, SUBCAT_MAP } from "./categories";
import type { FilterParams, FilterStatus } from "./urlFilters";

export type SortOption = { key: string; label: string; server: ShopSort };

export const SORTS: (SortOption & { server: ResaleSort | "name" })[] = [
  { key: "newest", label: "filterBar.sortNewest", server: "newest" },
  { key: "price-asc", label: "filterBar.sortCheapest", server: "cheapest" },
  { key: "price-desc", label: "filterBar.sortMostExpensive", server: "most_expensive" },
  { key: "name", label: "filterBar.sortName", server: "name" },
];

export const RELEVANCE_SORT: SortOption = { key: "relevance", label: "filterBar.sortRelevance", server: "relevance" };

export const DEALS_SORTS: SortOption[] = [{ key: "discount", label: "filterBar.sortBiggestDiscount", server: "discount" }, ...SORTS];

/** What the read of the items on Ethereum with their resales can sort by: neither a name nor a search's relevance. */
export const RESALE_SORTS = SORTS.filter((s): s is SortOption & { server: ResaleSort } => s.server === "newest" || s.server === "cheapest" || s.server === "most_expensive");

/** What nobody sells has no price to sort by, and neither network's list can put the other's names or matches in order. */
export const UNSOLD_SORTS = RESALE_SORTS.filter((s) => s.server === "newest");

export type { FilterStatus } from "./urlFilters";
export const STATUSES: FilterStatus[] = ["all", "on_sale", "not_for_sale"];

export const ITEMS_PAGE_SIZE = 48;

export function itemsPageIndex(params: FilterParams): number {
  const value = params.get("page");
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return 0;
  const index = Number(value) - 1;
  return Number.isSafeInteger(index * ITEMS_PAGE_SIZE) ? index : 0;
}

export function itemsPageRequest(key: readonly unknown[] | null, page: number) {
  const skip = page * ITEMS_PAGE_SIZE;
  return { key: key && skip ? [...key, skip] : key, skip };
}

export type ItemsGridScope = {
  contracts?: string[];
  /** Single items (`<contract>-<itemId>`) the page lists besides its contracts' items; only the listings feed takes them. */
  itemIds?: string[];
  hideNames?: boolean;
  lockStatus?: FilterStatus;
  /** Whether resales may show (market/access.tsx); off, the grid lists primary sales only, as the old shop. */
  marketplace?: boolean;
  /** Whether what owners resell on Ethereum shows, in MANA (the rule of an item's own page there). */
  ethereumResales?: boolean;
};

/** The network filter's URL values, with the name the catalogue routes take. */
const NETWORKS: Record<string, CatalogNetwork> = { ethereum: "ETHEREUM", polygon: "MATIC" };
/** The network a grid reads: every emote is on Polygon, and a page already scoped to its contracts (an event) offers none. */
export const networkFor = (category: string, network: string, contracts?: string[]): string => (!contracts && category !== "emote" && Object.hasOwn(NETWORKS, network) ? network : "all");
export const networkRequestedIn = (searchParams: FilterParams): string => networkFor(searchParams.get("category") ?? "all", searchParams.get("network") ?? "all");

/**
 * Items on Ethereum are sold as MANA resales only: without them (`ethereumResales`) nothing there is on sale, so they start on
 * every status, as a search does.
 */
export const defaultStatusFor = (searching: boolean, network = "all", ethereumResales = false): FilterStatus =>
  searching || (network === "ethereum" && !ethereumResales) ? "all" : "on_sale";
export const defaultSortFor = (searching: boolean, deals: boolean): string => (searching ? "relevance" : deals ? "discount" : "newest");

export function itemsQuery(searchParams: FilterParams): { rawQuery: string; q: string } {
  const rawQuery = (searchParams.get("q") ?? "").trim();
  return { rawQuery, q: rawQuery.toLowerCase() };
}

export function itemsFilterDefaults(q: string, dealsRequested: boolean, network = "all", ethereumResales = false) {
  return {
    category: "all",
    status: defaultStatusFor(!!q, network, ethereumResales) as string,
    subCategory: null as string | null,
    rarities: [] as string[],
    bodyShape: "all",
    network: "all",
    // In Credits; the ones below are in MANA. A link means the same amounts to whoever opens it.
    priceMin: "",
    priceMax: "",
    manaMin: "",
    manaMax: "",
    smart: false,
    deals: false,
    creators: [] as string[],
    collection: "",
    ...EMOTE_FILTER_DEFAULTS,
    sort: defaultSortFor(!!q, dealsRequested),
  };
}

/** The emote attributes in a browse page's URL state (`emotePlayMode`, `emoteSound`, `emoteProps`). */
export const EMOTE_FILTER_DEFAULTS = { emotePlayMode: "all", emoteSound: false, emoteProps: false };
export type EmoteFilterState = typeof EMOTE_FILTER_DEFAULTS;

/** The emote attributes of a filter state, sent only while browsing emotes. */
export function emoteAttributes(category: string, state: EmoteFilterState): EmoteAttributeFilters {
  if (category !== "emote") return {};
  const emotePlayMode = state.emotePlayMode === "simple" || state.emotePlayMode === "loop" ? state.emotePlayMode : undefined;
  return { emotePlayMode, emoteHasSound: state.emoteSound || undefined, emoteHasGeometry: state.emoteProps || undefined };
}

export type ItemsFilterState = ReturnType<typeof itemsFilterDefaults>;

export const dealsRequestedIn = (searchParams: FilterParams, creatorSales: boolean): boolean => creatorSales && searchParams.get("deals") === "true";

export function itemsGrid(filterState: ItemsFilterState, q: string, creatorSales: boolean, { contracts, itemIds, hideNames = false, lockStatus, marketplace = false, ethereumResales = false }: ItemsGridScope = {}) {
  const { subCategory, rarities, sort } = filterState;
  const network = networkFor(filterState.category, filterState.network, contracts);
  const defaultStatus = defaultStatusFor(!!q, network, ethereumResales);
  const bodyShape = ["male", "female", "unisex"].includes(filterState.bodyShape) ? filterState.bodyShape : "all";
  const deals = creatorSales && filterState.deals;
  const offered = CATEGORIES.map((c) => c.key).filter((key) => !(hideNames && key === "names"));
  const category = offered.includes(filterState.category) ? filterState.category : "all";
  const status: FilterStatus = lockStatus ?? (STATUSES.includes(filterState.status as FilterStatus) ? (filterState.status as FilterStatus) : defaultStatus);
  const selectsNothing = contracts !== undefined && contracts.length === 0 && !itemIds?.length;
  // A deal is a discount on a listing, so every deal is on sale: Deals reads the listings feed whatever Status says,
  // which matters while searching, where Status defaults to All (upstream's shop#575). The full catalogue cannot
  // filter by discount, so routing there dropped the filter. Deals with Not for Sale selects nothing.
  const dealsNotForSale = deals && status === "not_for_sale";
  // Ethereum's items are read with their owners' copies, which say what is on sale there and for how much.
  const resold = ethereumResales && network === "ethereum" && !deals;
  // With them, what is not for sale on every network leaves out an item whose copies are on sale there. No emote is there.
  const unsold = ethereumResales && network === "all" && category !== "emote" && status === "not_for_sale" && !deals;
  const isUnified = !resold && (status === "on_sale" || deals);
  // Ethereum's resales are priced in MANA and every other grid in Credits: each reads the range in its own.
  const priceKeys = resold ? (["manaMin", "manaMax"] as const) : (["priceMin", "priceMax"] as const);
  const [priceMin, priceMax] = priceKeys.map((bound) => filterState[bound]) as [string, string];
  const min = priceMin && !Number.isNaN(Number(priceMin)) ? Number(priceMin) : undefined;
  const max = priceMax && !Number.isNaN(Number(priceMax)) ? Number(priceMax) : undefined;
  const wearableCategories = subCategory ? SUBCAT_MAP[subCategory] : undefined;
  // Only a wearable is smart.
  const smart = category !== "emote" && filterState.smart;
  const wearableGenders = category !== "emote" && bodyShape !== "all" ? [bodyShape] : undefined;
  const resaleSorts = status === "not_for_sale" ? UNSOLD_SORTS : RESALE_SORTS;
  const sortOptions = unsold || resold ? resaleSorts : [...(q ? [RELEVANCE_SORT] : []), ...(deals ? DEALS_SORTS : SORTS)];
  const sortOption = sortOptions.find((s) => s.key === sort) ?? sortOptions[0]!;
  const emote = emoteAttributes(category, filterState);
  // The creators and collection pickers; a page already scoped to its contracts (an event) offers neither.
  const creators = contracts ? [] : [...new Set(filterState.creators.map(parseEvmAddress).filter((a): a is NonNullable<typeof a> => !!a))];
  const collection = contracts ? null : parseEvmAddress(filterState.collection);
  const selectedContracts = contracts ?? (collection ? [collection] : undefined);

  const unifiedFilters = {
    category,
    rarities: rarities.length ? rarities : undefined,
    wearableCategories,
    wearableGenders,
    minPriceCredits: min,
    maxPriceCredits: max,
    search: q || undefined,
    sortBy: sortOption.server,
    isSmart: smart || undefined,
    onSale: true,
    discounted: deals || undefined,
    listingType: listingTypeFor(marketplace),
    contractAddresses: selectedContracts?.length ? selectedContracts : undefined,
    // The feed unions them with the contracts' items.
    itemIds: itemIds?.length ? itemIds : undefined,
    creators: creators.length ? creators : undefined,
    network: NETWORKS[network],
    ...emote,
  };
  const catalogFilters = {
    category,
    rarities: rarities.length ? rarities : undefined,
    wearableCategories,
    wearableGenders,
    search: q || undefined,
    sortBy: sortOption.server,
    isWearableSmart: smart || undefined,
    isOnSale: status === "not_for_sale" ? false : undefined,
    // Nothing not for sale has a price, so the range applies to the other statuses only.
    minPriceCredits: status === "not_for_sale" ? undefined : min,
    maxPriceCredits: status === "not_for_sale" ? undefined : max,
    contractAddresses: selectedContracts?.length ? selectedContracts : undefined,
    creators: creators.length ? creators : undefined,
    network: NETWORKS[network],
    ...emote,
  };
  const resoldFilters = {
    category,
    rarities: rarities.length ? rarities : undefined,
    wearableCategories,
    wearableGenders,
    search: q || undefined,
    sortBy: (resaleSorts.find((s) => s.key === sort) ?? resaleSorts[0]!).server,
    isWearableSmart: smart || undefined,
    isOnSale: status === "all" ? undefined : status === "on_sale",
    minPriceMana: status === "not_for_sale" ? undefined : min,
    maxPriceMana: status === "not_for_sale" ? undefined : max,
    contractAddresses: selectedContracts?.length ? selectedContracts : undefined,
    creators: creators.length ? creators : undefined,
    ...emote,
  };
  // The rollout is part of each page's identity: a page read with creator sales off has its sales stripped (and a
  // catalogue page no overlay), so it must not be the answer once they are on, nor the other way round.
  const key = category === "names" || selectsNothing || dealsNotForSale ? null : resold ? ["ethereum-items", resoldFilters] : unsold ? ["items-not-for-sale", catalogFilters] : isUnified ? ["shop-items", { ...unifiedFilters, creatorSales }] : ["catalog-items", { ...catalogFilters, creatorSales }];
  const fetchPage = (skip: number, opts: Parameters<typeof fetchShopItems>[1]) =>
    resold
      ? fetchEthereumItems({ ...resoldFilters, first: ITEMS_PAGE_SIZE, skip }, opts)
      : unsold
        ? fetchItemsNotForSale({ ...catalogFilters, first: ITEMS_PAGE_SIZE, skip }, opts)
        : isUnified
          ? fetchShopItems({ ...unifiedFilters, first: ITEMS_PAGE_SIZE, skip }, opts)
          : fetchCatalogItems({ ...catalogFilters, first: ITEMS_PAGE_SIZE, skip }, opts);
  return { defaultStatus, deals, category, status, isUnified, resold, unsold, smart, priceKeys, priceMin, priceMax, min, max, bodyShape, network, wearableGenders, emote, creators, collection, sortOptions, sortOption, key, fetchPage };
}
