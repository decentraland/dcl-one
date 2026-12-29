// from: marketplace@3bf3662f:webapp/src/components/AccountPage (the public /accounts/:address page),
//       webapp/src/components/AssetBrowse/AssetBrowse.tsx, webapp/src/modules/routing/url-parser.ts
//       (getSortByOptionsFromUrl, hasFiltersEnabled)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// What an account holds (Collectibles) and what it made (Originals), under the storefront header the creator's page has.
// The filters, the toolbar and the grid are the catalogue's and My Items'. The address is the state: the list, the
// section, the status, the rarities, the search and the sort are its parameters.

import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import {
  EmptyState,
  ShopBrowseLayout as BrowseLayout,
  ShopCategoryButton,
  ShopCategoryFilter as CategoryFilter,
  ShopCategoryLandsIcon,
  ShopFilterBar as FilterBar,
  ShopFilterSection,
  ShopFilterSidebar,
  ShopInventoryFilters,
  ShopInventorySearch,
  ShopLoadMore as LoadMore,
  ShopSkeletonCards,
  Button,
  Tabs,
  TabsBar,
  type ShopFilterChip as FilterChip,
} from "@dcl/one-ui";
import type { SaleSort } from "@shop/discovery/api";
import { t } from "@shop/discovery/intl";
import { subCategoryLabel } from "@shop/discovery/lib/categories";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import type { FilterStatus } from "@shop/discovery/lib/itemsGrid";
import { RARITIES, rarityLabel } from "@shop/discovery/lib/rarity";
import { parseEvmAddress, sameAddress } from "@shop/model/address";
import {
  categoriesOf,
  fetchAccountNfts,
  isEmoteSection,
  isWearableSection,
  parseSection,
  sectionOfSubCategory,
  sortOptions,
  subCategoryOf,
  type AccountNft,
  type AssetType,
  type Section,
} from "@shop/market/lib/accountInventory";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import AssetCard from "../../discovery/components/AssetCard";
import { useItemsBySale } from "../../discovery/lib/ethereumResales";
import CreatorHero from "../../discovery/pages/creator/CreatorHero";
import { EnsureQueryClient, LoadFailure } from "../components/kit";
import { useTypedSearch } from "../components/useTypedSearch";
import NftCard from "./account/NftCard";
import searchEmptyIllustration from "../../discovery/pages/creator/search-empty.svg?url";
import itemsEmptyIllustration from "../../components/empty-art/items-empty.svg?url";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { shopReads } from "@/data/lib/shop/reads";
import "../../discovery/components/browselayout.css";
import "../../discovery/pages/creator.css";

const PAGE_SIZE = 24;

const LISTS: { value: AssetType; label: string }[] = [
  { value: "nft", label: "Collectibles" },
  { value: "item", label: "Originals" },
];
/** The rows of the filters' categories a section is, or belongs to. */
const categoryOf = (section: Section) => (isWearableSection(section) ? "wearable" : isEmoteSection(section) ? "emote" : section === "ens" ? "names" : "");
const SECTION_OF_CATEGORY: Record<string, Section> = { all: "all", wearable: "wearables", emote: "emotes", names: "ens" };

type Browse = { assetType: AssetType; section: Section; status: FilterStatus; sortBy: SaleSort; search: string; rarities: string[] };

export function readBrowse(params: URLSearchParams): Browse {
  const assetType: AssetType = params.get("assetType") === "item" ? "item" : "nft";
  const section = parseSection(params.get("section"), assetType);
  // LAND on rent is neither on sale nor not: it has no status to choose.
  const status: FilterStatus = section === "on_rent" ? "all" : params.get("onlyOnSale") === "true" ? "on_sale" : params.get("onlyNotOnSale") === "true" ? "not_for_sale" : "all";
  const options = sortOptions(assetType, status === "on_sale");
  const raw = params.get("sortBy");
  const sortBy = options.find((o) => o.value === raw)?.value ?? (assetType === "item" ? "newest" : options[0]!.value);
  const hasRarity = isWearableSection(section) || isEmoteSection(section);
  const rarities = hasRarity ? (params.get("rarities") ?? "").split("_").filter((r) => RARITIES.includes(r)) : [];
  return { assetType, section, status, sortBy, search: params.get("search") ?? "", rarities };
}

type Page = { kind: "nft"; items: AccountNft[]; total: number } | { kind: "item"; items: CatalogItem[]; total: number };

function useAccountBrowse(address: string, b: Browse, { split, waiting, fetchItems }: ReturnType<typeof useItemsBySale>) {
  return useInfiniteQuery({
    queryKey: ["account-browse", address.toLowerCase(), b, split],
    enabled: !waiting,
    initialPageParam: 0,
    queryFn: async ({ pageParam }): Promise<Page> => {
      const rarities = b.rarities.length ? b.rarities : undefined;
      if (b.assetType === "item") {
        const res = await fetchItems({
          creator: address.toLowerCase(),
          first: PAGE_SIZE,
          skip: pageParam,
          category: isEmoteSection(b.section) ? "emote" : "wearable",
          wearableCategories: categoriesOf(b.section),
          rarities,
          isOnSale: b.status === "all" ? undefined : b.status === "on_sale",
          search: b.search || undefined,
          sortBy: b.sortBy,
        }, shopReads());
        return { kind: "item", items: res.items, total: res.total };
      }
      const res = await fetchAccountNfts(shopClient(), address, {
        section: b.section,
        first: PAGE_SIZE,
        skip: pageParam,
        search: b.search || undefined,
        sortBy: b.sortBy,
        onlyOnSale: b.status === "on_sale",
        onlyNotOnSale: b.status === "not_for_sale",
        rarities,
      });
      return { kind: "nft", items: res.assets, total: res.total };
    },
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total && last.items.length > 0 ? loaded : undefined;
    },
  });
}

function AccountFilters({ browse: b, onSection, onRarity, onStatus }: { browse: Browse; onSection: (section: Section) => void; onRarity: (rarity: string) => void; onStatus: (status: FilterStatus) => void }) {
  const originals = b.assetType === "item";
  return (
    <ShopFilterSidebar testId="account-sidebar">
      <nav aria-label="Account sections">
        <ShopFilterSection variant="filterSection" divider {...(originals ? { title: "Originals" } : { title: "All assets", onPick: () => onSection("all"), picked: b.section === "all" })}>
          <CategoryFilter
            key={b.assetType}
            category={categoryOf(b.section)}
            subCategory={subCategoryOf(b.section)}
            onCategory={(key) => onSection(SECTION_OF_CATEGORY[key] ?? "all")}
            onSub={(key) => onSection((key && sectionOfSubCategory(key)) || (isEmoteSection(b.section) ? "emotes" : "wearables"))}
            hideNames={originals}
          >
            {originals ? null : (
              <>
                <ShopCategoryButton icon={<ShopCategoryLandsIcon />} label="Lands" selected={b.section === "land"} onClick={() => onSection("land")} />
                <ShopCategoryButton icon={<ShopCategoryLandsIcon />} label="Lands on rent" selected={b.section === "on_rent"} onClick={() => onSection("on_rent")} />
              </>
            )}
          </CategoryFilter>
        </ShopFilterSection>
      </nav>
      {b.section === "on_rent" ? null : (
        <ShopInventoryFilters rarities={b.rarities} showRarity={isWearableSection(b.section) || isEmoteSection(b.section)} onRarity={onRarity} status={b.status} onStatus={onStatus} />
      )}
    </ShopFilterSidebar>
  );
}

export function AccountView({ address }: { address: string }) {
  const { account } = useShopWallet();
  const own = sameAddress(address, account);
  const [params, setParams] = useSearchParams();
  const b = useMemo(() => readBrowse(params), [params]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // What an account made is on sale on Ethereum by its owners' copies. The list of what one holds knows its own.
  const bySale = useItemsBySale(b.assetType === "item" ? b.status : "all", isEmoteSection(b.section) ? "emote" : "wearable");
  const query = useAccountBrowse(address, b, bySale);
  const sorts = sortOptions(b.assetType, b.status === "on_sale").filter(({ value }) => !(bySale.split && b.status === "not_for_sale") || value === "newest");

  const update = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v == null || v === "") p.delete(k);
          else p.set(k, v);
        }
        return p;
      },
      { replace: true, preventScrollReset: true },
    );
  const [search, setSearch] = useTypedSearch(b.search, (v) => update({ search: v }));
  const status = (next: FilterStatus) => ({ onlyOnSale: next === "on_sale" ? "true" : null, onlyNotOnSale: next === "not_for_sale" ? "true" : null, sortBy: null });
  // Another list or section starts without the filters of the one before; its search and status stay. A wearable's or an
  // emote's category is the same section still.
  const show = (assetType: AssetType, section: Section) => {
    const same = assetType === b.assetType && ((isWearableSection(section) && isWearableSection(b.section)) || (isEmoteSection(section) && isEmoteSection(b.section)));
    update({ assetType, section, ...(same ? {} : { rarities: null, sortBy: null }) });
  };
  // A phone's sheet closes on a pick, to show what was picked, as My Items' does.
  const pick = (section: Section) => {
    setFiltersOpen(false);
    show(b.assetType, section);
  };
  const toggleRarity = (r: string) => update({ rarities: (b.rarities.includes(r) ? b.rarities.filter((x) => x !== r) : [...b.rarities, r]).join("_") });
  // The toolbar's Clear all clears what it shows; the empty panel's, the search as well.
  const clearChips = { ...status("all"), rarities: null, ...(subCategoryOf(b.section) ? { section: isEmoteSection(b.section) ? "emotes" : "wearables" } : {}) };
  const clearAll = () => {
    setSearch("");
    update({ ...clearChips, search: null });
  };

  const sub = subCategoryOf(b.section);
  const chips: FilterChip[] = [
    ...(sub ? [{ key: "sub", label: subCategoryLabel(sub), onRemove: () => show(b.assetType, isEmoteSection(b.section) ? "emotes" : "wearables") }] : []),
    ...b.rarities.map((r) => ({ key: `rarity-${r}`, label: rarityLabel(r), onRemove: () => toggleRarity(r) })),
    ...(b.status === "all" ? [] : [{ key: "status", label: t(b.status === "on_sale" ? "filter.onSale" : "filter.notForSale"), onRemove: () => update(status("all")) }]),
  ];

  const pages = query.data?.pages ?? [];
  const nfts = pages.flatMap((p) => (p.kind === "nft" ? p.items : []));
  const items = pages.flatMap((p) => (p.kind === "item" ? p.items : []));
  const filtered = chips.length > 0 || b.search !== "";

  const grid = () => {
    if (query.isError && !query.data) return <LoadFailure error={query.error} what={b.assetType === "item" ? "Their creations" : "Their assets"} onRetry={() => void query.refetch()} />;
    if (!query.isPending && nfts.length + items.length === 0)
      return (
        <EmptyState
          appearance="shop"
          titleAs="h2"
          data-testid="shop-empty"
          icon={<img className="shop-creator__empty-illus" src={filtered ? searchEmptyIllustration : itemsEmptyIllustration} alt="" />}
          title={filtered ? "Nothing matches these filters" : "Nothing here yet"}
          subtitle={filtered ? "Try other filters, or clear them to see everything." : b.assetType === "item" ? "This account hasn't created any items of this kind." : "This account doesn't hold any items of this kind."}
          actions={
            filtered ? (
              <Button variant="secondary" size="md" onClick={clearAll}>
                Clear all
              </Button>
            ) : null
          }
        />
      );
    return (
      <>
        <div className="shop-grid" data-testid="grid" aria-busy={query.isPending || undefined}>
          {nfts.map((a) => (
            <NftCard key={a.id} asset={a} />
          ))}
          {items.map((item, i) => (
            <AssetCard key={item.id} item={item} source="creator" position={i} outdated={query.isRefetchError} />
          ))}
          {query.isPending || query.isFetchingNextPage ? <ShopSkeletonCards count={query.isPending ? 12 : 6} /> : null}
        </div>
        <LoadMore hasNextPage={query.hasNextPage} isFetching={query.isFetchingNextPage} isError={query.isFetchNextPageError} onLoadMore={() => void query.fetchNextPage()} />
      </>
    );
  };

  return (
    <div className="shop-page shop-creatorpage" data-testid="shop-account">
      {own ? <h1 className="u-sr-only">Your account</h1> : <CreatorHero address={address} showAddress />}
      <TabsBar variant="pill" label="Items of this account">
        {LISTS.map(({ value, label }) => (
          <Tabs
            key={value}
            id={`shop-account-${value}`}
            variant="pill"
            label={label}
            selected={b.assetType === value}
            aria-controls="shop-account-items"
            onClick={() => b.assetType !== value && show(value, value === "item" ? "wearables" : "all")}
          />
        ))}
      </TabsBar>
      <div role="tabpanel" id="shop-account-items" aria-labelledby={`shop-account-${b.assetType}`} className="shop-account__items">
        <BrowseLayout
          testId="account-browse"
          sidebarWidth={291}
          open={filtersOpen}
          onClose={() => setFiltersOpen(false)}
          sidebar={<AccountFilters browse={b} onSection={pick} onRarity={toggleRarity} onStatus={(next) => update(status(next))} />}
        >
          <FilterBar
            sort={sorts.some((s) => s.value === b.sortBy) ? b.sortBy : "newest"}
            onSort={(sortBy) => update({ sortBy })}
            sortOptions={sorts.map(({ value, label }) => ({ key: value, label }))}
            // A failed read has no count: "0 Items" would read as an empty account.
            total={query.isError && !query.data ? null : (pages[0]?.total ?? 0)}
            loading={query.isPending}
            query={b.search}
            onOpenFilters={() => setFiltersOpen(true)}
            chips={chips}
            onClearChips={() => update(clearChips)}
            search={<ShopInventorySearch label="Search items" value={search} onChange={setSearch} />}
          />
          {grid()}
        </BrowseLayout>
      </div>
    </div>
  );
}

export default function Account() {
  const { address } = useParams();
  const parsed = parseEvmAddress(address ?? "");
  return (
    <EnsureQueryClient>
      {parsed ? (
        <AccountView address={parsed} />
      ) : (
        <div className="shop-page shop-creatorpage">
          <EmptyState appearance="shop" titleAs="h1" title="This link does not name an account." role="alert" />
        </div>
      )}
    </EnsureQueryClient>
  );
}
