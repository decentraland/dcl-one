// from: shop@3a322cf9:app/src/pages/MyAssets.tsx (sidebar, toolbar, empty state); marketplace@f3956826:webapp/src/components/AccountPage (the /account sections);
//       catalyrst-v2 ui3/src/marketplace/pages/{MkAccountPage,MkOnSaleOnRentAccountSections,MkMyBids}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { useHref, useLinkClickHandler, useNavigate, useSearchParams } from "react-router";

import { Button, EmptyState, ShopManaNotice, shopManaNoticeActionClass, ShopMyItemsView, type ShopLandTab, ShopBrowseLayout as BrowseLayout, ShopFilterBar as FilterBar, ShopOpenFilters, ShopCategoryFilter as CategoryFilter, ShopFilterSection, ShopFilterSidebar, ShopInventoryFilters, ShopBidList, ShopInventoryBids, ShopInventoryGrid, ShopInventorySkeleton, ShopInventorySearch, ShopCategoryButton, GeneralMarketplace, ShopOffer, ShopCategoryLandsIcon } from "@dcl/one-ui";
import { itemsPageIndex, type SortOption } from "@shop/discovery/lib/itemsGrid";
import { CATEGORIES, SUBCAT_MAP, subCategoryLabel } from "@shop/discovery/lib/categories";
import { t } from "@shop/discovery/intl";
import { RARITIES } from "@shop/discovery/lib/rarity";
import itemsEmptyIllustration from "../../components/empty-art/items-empty.svg?url";
import salesEmptyIllustration from "../../components/empty-art/sales-empty.svg?url";
import { isPolygon } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useMyStoreAccess, useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { fetchImportable } from "../../seller/lib/import";
import { myAssetsKey } from "../../seller/lib/manage-cache";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { bidAssetKey, fetchBidAssets, fetchBidsByAddress, fetchMyAssets, toMyAsset, type Bid, type MyAsset, type MyAssetsCategory } from "@shop/market/lib/api";
import { useUrlFilters } from "../../discovery/navigation";
import { useArchivedBids } from "../store/archivedBids";
import AssetTile from "../components/AssetTile";
import { BoughtNotice } from "../components/BoughtNotice";
import BidRow from "../components/BidRow";
import { OffersApproval } from "../components/OffersApproval";
import { EnsureQueryClient, LoadFailure, Loading } from "../components/kit";
import { usePagedList } from "../components/usePagedList";
import gridPager from "../../discovery/components/GridPager.module.css";
import { tokenKey } from "../store/cancelledOffers";
import { useArrivals, useBought, withBought, type Bought } from "../lib/arrivals";
import { useTypedSearch } from "../components/useTypedSearch";
import { LandSection } from "./myitems/LandSection";
// From shop@2d3bf62:app/src/assets/empty/signin-empty.svg (Apache-2.0, Metaverse Holdings Ltd.).
import signInArt from "./myitems/signin-empty.svg";

export const MY_ITEMS_SECTIONS = ["wearables", "emotes", "names", "land", "bids"] as const;
export type MyItemsSection = (typeof MY_ITEMS_SECTIONS)[number];
/** The sections that are the Marketplace's, shown only with it on (market/access.tsx). */
const MARKETPLACE_SECTIONS: ReadonlySet<MyItemsSection | "creations"> = new Set(["land", "bids"]);

const SECTION_LABEL: Record<MyItemsSection, string> = { wearables: "Wearables", emotes: "Emotes", names: "Names", land: "LAND", bids: "Bids" };
const CATEGORY: Record<OwnedSection, MyAssetsCategory> = { wearables: "wearable", emotes: "emote", names: "ens" };
const SORTS = [
  { key: "newest", label: "filterBar.sortNewest", server: "newest" },
  { key: "name", label: "filterBar.sortName", server: "name" },
  { key: "cheapest", label: "filterBar.sortCheapest", server: "cheapest" },
] as const satisfies readonly SortOption[];
type SortKey = (typeof SORTS)[number]["key"];
/** The sidebar's CategoryFilter keys for the sections it lists (upstream's CATEGORY_OF_SECTION). */
const CATEGORY_OF_SECTION: Partial<Record<MyItemsSection | "creations", string>> = { wearables: "wearable", emotes: "emote", names: "names" };
const SECTION_OF_CATEGORY = Object.fromEntries(Object.entries(CATEGORY_OF_SECTION).map(([section, category]) => [category, section])) as Record<string, MyItemsSection>;

/** The section a sub-category (or one of its leaves) belongs to: Head is a wearable's, Dance an emote's. */
function sectionOfSub(key: string): MyItemsSection | null {
  for (const top of CATEGORIES)
    for (const sub of top.subs ?? []) if (sub.key === key || sub.subs?.some((leaf) => leaf.key === key)) return SECTION_OF_CATEGORY[top.key] ?? null;
  return null;
}
type Status = "all" | "on_sale" | "not_for_sale";
type Network = "all" | "ethereum" | "polygon";

const STATUS_LABEL: Record<Status, string> = { all: "All", on_sale: "On sale", not_for_sale: "Not for sale" };

function sectionOf(raw: string | null): MyItemsSection {
  switch (raw) {
    case "emotes":
      return "emotes";
    case "ens":
    case "names":
      return "names";
    case "land":
    case "parcels":
    case "estates":
    case "on_rent":
      return "land";
    case "bids":
      return "bids";
    default:
      return "wearables";
  }
}

const LISTINGS_TO_MOVE = "/shop/activity?section=listings";

function ImportNudge({ address }: { address: string }) {
  const { data } = useQuery({ queryKey: ["importable", address], queryFn: () => fetchImportable(address), staleTime: 5 * 60_000, retry: false });
  const href = useHref(LISTINGS_TO_MOVE);
  const open = useLinkClickHandler<HTMLAnchorElement>(LISTINGS_TO_MOVE);
  const count = data?.creations.length ?? 0;
  if (count === 0) return null;
  return (
    <div className="mk-nudge" data-testid="shop-import-nudge">
      <ShopManaNotice
        processing={false}
        lead={`${count === 1 ? "One of your creations is" : `${count} of your creations are`} still listed in MANA only.`}
        rest={`Move ${count === 1 ? "it" : "them"} into the Shop so buyers can pay with Credits too.`}
        action={
          <Button size="md" variant="secondary" className={shopManaNoticeActionClass} href={href} onClick={open}>
            Review listings
          </Button>
        }
      />
    </div>
  );
}

/** The sections whose grid is the account's items: LAND and Bids have panels of their own. */
type OwnedSection = Exclude<MyItemsSection, "bids" | "land">;

/** The filters of the section shown, in the address with its page: Back from an item finds the list it was opened from. */
const FILTERS = { status: "all", rarities: [] as string[], subCategory: null as string | null, search: "", sort: "newest", network: "all", page: null as string | null };
type OwnedFilters = { status: Status; rarities: string[]; subCategory: string | null; search: string; sort: SortKey; network: Network };

/** The sub-category the address asks for, when it is `section`'s. */
const subCategoryOf = (asked: typeof FILTERS, section: MyItemsSection | "creations") => (asked.subCategory && sectionOfSub(asked.subCategory) === section ? asked.subCategory : null);

/** The filters the address asks for, those `section` has: anything else in it filters nothing. */
function filtersOf(asked: typeof FILTERS, section: OwnedSection): OwnedFilters {
  return {
    status: Object.hasOwn(STATUS_LABEL, asked.status) ? (asked.status as Status) : "all",
    rarities: section === "names" ? [] : RARITIES.filter((r) => asked.rarities.includes(r)),
    subCategory: subCategoryOf(asked, section),
    search: asked.search,
    sort: SORTS.find((sort) => sort.key === asked.sort)?.key ?? "newest",
    // Only wearables are on both: every emote is on Polygon and every NAME on Ethereum.
    network: section === "wearables" && (asked.network === "ethereum" || asked.network === "polygon") ? asked.network : "all",
  };
}

function useOwned(address: string, section: OwnedSection, f: OwnedFilters) {
  return usePagedList(myAssetsKey(address, CATEGORY[section], f.status, f.rarities, f.subCategory, f.search, f.sort, f.network), `${SECTION_LABEL[section]} pages`, async (page) => {
    const sub = f.subCategory ? SUBCAT_MAP[f.subCategory] : undefined;
    const res = await fetchMyAssets(shopClient(), address, {
      ...page,
      search: f.search || undefined,
      sortBy: f.sort,
      onlyOnSale: f.status === "on_sale" || undefined,
      onlyNotOnSale: f.status === "not_for_sale" || undefined,
      category: CATEGORY[section],
      rarities: f.rarities.length ? f.rarities : undefined,
      network: f.network === "all" ? undefined : f.network,
      wearableCategories: section === "wearables" ? sub : undefined,
      emoteCategories: section === "emotes" ? sub : undefined,
    });
    return { items: res.assets, total: res.total };
  }, (page) => page.items.length);
}

/** Whether a token just bought is one `f` asks for. A sub-category can't be told from here, so none is. */
function asksFor(f: OwnedFilters, asset: MyAsset): boolean {
  return (
    f.status !== "on_sale" &&
    (f.rarities.length === 0 || (!!asset.rarity && f.rarities.includes(asset.rarity))) &&
    !f.subCategory &&
    asset.name.toLowerCase().includes(f.search.trim().toLowerCase()) &&
    (f.network === "all" || (f.network === "polygon") === isPolygon(asset.chainId))
  );
}

function OwnedGrid({
  section,
  owned,
  bought,
  onSale,
  filtered,
  onClear,
}: {
  section: OwnedSection;
  owned: ReturnType<typeof useOwned>;
  /** Bought here and not in the server's list yet: shown first. */
  bought: readonly MyAsset[];
  onSale: boolean;
  /** A search, status, rarity, network or sub-category narrows the list: an empty grid is then no match, not an empty backpack. */
  filtered: boolean;
  onClear: () => void;
}) {
  const { query, failed, short, current, skeletons } = owned;
  const itemsPath = shopPath("items");
  const itemsHref = useHref(itemsPath);
  const openItems = useLinkClickHandler<HTMLAnchorElement>(itemsPath);
  const what = SECTION_LABEL[section].toLowerCase();
  const failure = failed ? <LoadFailure error={query.error} what={`Your ${what}`} onRetry={() => void query.refetch()} /> : null;
  if (failure && bought.length === 0) return failure;
  if (!current && !failure) return <ShopInventorySkeleton label={`Loading your ${what}…`} count={skeletons} />;
  const cards = withBought(current?.items ?? [], bought, (asset) => asset);
  return (
    <>
      <ShopInventoryGrid
        empty={cards.length === 0}
        emptyArt={onSale ? salesEmptyIllustration : itemsEmptyIllustration}
        names={section === "names"}
        filtered={filtered}
        onClear={onClear}
        itemsHref={itemsHref}
        openItems={openItems}
      >
        {cards.map(({ row, bought: isNew }) => (
          <AssetTile key={tokenKey(row)} asset={row} bought={isNew} />
        ))}
      </ShopInventoryGrid>
      {failure}
      {short ? (
        <div className={gridPager.more}>
          <LoadFailure error={query.error} what={`More of your ${what}`} onRetry={() => void query.refetch()} />
        </div>
      ) : null}
    </>
  );
}

export function BidsSection({ address, bidId = null }: { address: string; bidId?: string | null }) {
  const [tab, setTab] = useState<"received" | "made">("received");
  const [showArchived, setShowArchived] = useState(false);
  const archived = useArchivedBids(address);
  const navigate = useNavigate();
  const query = useQuery({ queryKey: ["bids-by-address", address], queryFn: ({ signal }) => fetchBidsByAddress(shopClient(), address, { signal, sleep: defaultSleep }) });
  const listed = tab === "received" ? query.data?.received : query.data?.made;
  const assetKeys = useMemo(() => [...new Set(listed?.map(bidAssetKey))].sort(), [listed]);
  const assets = useQuery({
    queryKey: ["bid-assets", assetKeys],
    queryFn: () => fetchBidAssets(shopClient(), listed ?? []),
    enabled: assetKeys.length > 0,
    staleTime: 5 * 60_000,
    // A bid that leaves the list changes the key: the others keep their names meanwhile.
    placeholderData: keepPreviousData,
  });
  const linked = bidId && query.data ? (query.data.received.find((b) => b.id === bidId) ?? null) : null;
  useEffect(() => {
    if (linked?.tokenId) {
      navigate(`${shopPath("tokenBids", { contractAddress: linked.contractAddress.toLowerCase(), tokenId: linked.tokenId })}?bid=${encodeURIComponent(linked.id)}`, { replace: true });
    }
  }, [linked, navigate]);
  const rows: Bid[] = useMemo(() => {
    const list = listed ?? [];
    if (tab === "made") return list;
    return list.filter((b) => archived.includes(b.id) === showArchived);
  }, [listed, tab, archived, showArchived]);

  return (
    <ShopInventoryBids tab={tab} onTab={setTab} archived={showArchived} onArchived={setShowArchived} missingBid={!!bidId && !!query.data && !linked}>
      <OffersApproval address={address} />
      {query.isPending ? (
        <Loading label="Loading bids…" />
      ) : query.isError ? (
        <LoadFailure error={query.error} what="Your bids" onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState appearance="shop" titleAs="h2" variant="inline" title={tab === "received" ? (showArchived ? "No archived bids" : "No bids on your items yet") : "You have not placed any bids"} data-testid="shop-empty" />
      ) : (
        <ShopBidList label={tab === "received" ? "Bids received" : "Bids made"} accountLabel={tab === "received" ? "From" : "To"}>
          {rows.map((bid) => (
            <BidRow key={`${bid.chainId}:${bid.id}`} bid={bid} asset={assets.data?.[bidAssetKey(bid)] ?? (assets.isPending || assets.isPlaceholderData ? undefined : null)} viewer={address} archived={archived.includes(bid.id)} />
          ))}
        </ShopBidList>
      )}
    </ShopInventoryBids>
  );
}

const CreationsSection = lazy(async () => ({ default: (await import("../../seller/pages/MyStore")).MyStoreView }));

function OwnedMain({
  address,
  bought,
  onAgain,
  section,
  filters,
  onFilters,
  filtersOpen,
  setFiltersOpen,
  renderSidebar,
}: {
  address: string;
  bought: readonly Bought[];
  onAgain: () => void;
  section: OwnedSection;
  filters: OwnedFilters;
  onFilters: (patch: Partial<OwnedFilters>) => void;
  filtersOpen: boolean;
  setFiltersOpen: (v: boolean) => void;
  renderSidebar: (extra: ReactNode) => ReactNode;
}) {
  const { status, rarities, subCategory, search, sort, network } = filters;
  const [typed, setTyped] = useTypedSearch(search, (next) => onFilters({ search: next }));
  const owned = useOwned(address, section, filters);
  const [params] = useSearchParams();
  // One whose kind isn't known yet can be any section's.
  const mine = bought.filter(({ row }) => !row || row.nft.category === CATEGORY[section]);
  const first = itemsPageIndex(params) === 0;
  const listed = new Set(owned.current?.items.map(tokenKey));
  const shown = first ? mine.filter(({ purchase, row }) => purchase.standing === "done" && row && !listed.has(tokenKey(row.nft)) && asksFor(filters, toMyAsset(row))) : [];
  const toggleRarity = (r: string) => onFilters({ rarities: rarities.includes(r) ? rarities.filter((x) => x !== r) : [...rarities, r] });

  // The chip bar's Clear all clears the chips; the search is not one and stays. The empty panel's clears everything.
  const noChips: Partial<OwnedFilters> = { status: "all", rarities: [], subCategory: null, network: "all" };
  const clearAll = () => {
    setTyped("");
    onFilters({ ...noChips, search: "" });
  };
  const filtered = status !== "all" || rarities.length > 0 || !!search || !!subCategory || network !== "all";

  const chips = [
    ...(status !== "all" ? [{ key: "status", label: STATUS_LABEL[status], onRemove: () => onFilters({ status: "all" }) }] : []),
    ...rarities.map((r) => ({ key: `rarity-${r}`, label: r[0]!.toUpperCase() + r.slice(1), onRemove: () => toggleRarity(r) })),
    ...(subCategory ? [{ key: "sub", label: subCategoryLabel(subCategory), onRemove: () => onFilters({ subCategory: null }) }] : []),
    ...(network !== "all" ? [{ key: "network", label: t(`filter.${network}`), onRemove: () => onFilters({ network: "all" }) }] : []),
  ];

  const sidebar = <ShopInventoryFilters rarities={rarities} showRarity={section !== "names"} onRarity={toggleRarity} status={status} onStatus={(next) => onFilters({ status: next })} network={network} onNetwork={section === "wearables" ? (next) => onFilters({ network: next as Network }) : undefined} />;
  return (
    <BrowseLayout sidebar={renderSidebar(sidebar)} sidebarWidth={291} open={filtersOpen} onClose={() => setFiltersOpen(false)} testId="my-items-browse">
      <ImportNudge address={address} />
      <FilterBar
        sort={sort}
        onSort={(k) => onFilters({ sort: k as SortKey })}
        sortOptions={[...SORTS]}
        // A failed read has no count: "0 Items" over an outage would read as an empty backpack.
        // What was just bought counts as it is shown; the pages stay the server's.
        total={owned.query.isError && !owned.query.data ? null : (owned.total ?? 0) + shown.length}
        loading={owned.query.isPending}
        query={search}
        onOpenFilters={() => setFiltersOpen(true)}
        chips={chips}
        onClearChips={() => onFilters(noChips)}
        search={<ShopInventorySearch value={typed} onChange={setTyped} />}
      />
      <BoughtNotice bought={mine} shown={shown} onAgain={onAgain} />
      <div {...owned.list}>
        <OwnedGrid section={section} owned={owned} bought={shown.flatMap(({ row }) => (row ? [toMyAsset(row)] : []))} onSale={status === "on_sale"} filtered={filtered} onClear={clearAll} />
      </div>
      {owned.pager}
    </BrowseLayout>
  );
}

export function MyItemsView({
  address,
  section,
  onSection,
  landTab = "owned",
  onLandTab,
  storeOn = true,
  bidId = null,
}: {
  address: string;
  section: MyItemsSection | "creations";
  onSection: (s: MyItemsSection | "creations") => void;
  landTab?: ShopLandTab;
  onLandTab: (tab: ShopLandTab) => void;
  storeOn?: boolean;
  bidId?: string | null;
}) {
  // LAND and Bids are the Marketplace's (market/access-rule.ts), for anyone signed in to My items: a bidder's own bids
  // stay reachable (to cancel them) whatever MANA it holds now. Without the rollout they show the wearables instead.
  // While the answer is pending a link to them waits, rather than mounting the wearables (and their reads) first.
  const landAccess = useMarketplaceAccess("everyone");
  const { purchases, again } = useArrivals(address);
  const bought = useBought(address, purchases);
  const bidsAccess = landAccess;
  const access = section === "land" ? landAccess : bidsAccess;
  const shown = (section === "creations" && storeOn) || (access !== "on" && section !== "creations" && MARKETPLACE_SECTIONS.has(section)) ? "wearables" : section;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const waiting = access === "pending" && section !== "creations" && MARKETPLACE_SECTIONS.has(section);
  // The filters are the section's: another one starts without them (MyItems' onSection). A list filtered otherwise starts from
  // its first page.
  const [asked, setAsked] = useUrlFilters(FILTERS);
  const onFilters = (patch: Partial<OwnedFilters>) => setAsked({ ...patch, page: null });
  const pick = (s: MyItemsSection | "creations") => {
    setFiltersOpen(false);
    onSection(s);
  };
  // Only the shown section's group is open (CategoryFilter collapses the others), so a picked sub-category is its.
  const pickSub = (key: string | null) => {
    if (key === null || sectionOfSub(key) === shown) onFilters({ subCategory: key });
  };
  // The design's shop-filters: a section titled My Items (always open, no chevron) with the Collectibles categories
  // (Wearables and Emotes opening to their sub-categories, with no Shop All) and dcl-one's own sections after them
  // (My Creations while the store dashboard is off, whose own way in is the Shop's My Store tab; Lands and Bids with
  // the Marketplace), then Rarity and Status.
  const renderSidebar = (extra: ReactNode) => (
    <ShopFilterSidebar testId="my-items-sidebar">
      <nav aria-label="My items sections">
        <ShopFilterSection variant="filterSection" divider title="My Items" titleStyle="label">
          <CategoryFilter
            category={CATEGORY_OF_SECTION[shown] ?? ""}
            subCategory={subCategoryOf(asked, shown)}
            onCategory={(key) => {
              // My Items has no every-section view: the shown section pressed again (with no sub-category) stays.
              if (key === "all") return;
              const next = SECTION_OF_CATEGORY[key];
              if (!next || next === shown) return;
              // Wearables and Emotes open their sub-categories in place: the mobile drawer stays open to choose one.
              if (CATEGORIES.some((top) => top.key === key && top.subs)) onSection(next);
              else pick(next);
            }}
            onSub={pickSub}
          >
            {storeOn ? null : (
              <ShopCategoryButton icon={<GeneralMarketplace size={20} aria-hidden="true" />} selected={shown === "creations"} label="My Creations" onClick={() => pick("creations")} />
            )}
            {landAccess === "on" ? (
              <ShopCategoryButton icon={<ShopCategoryLandsIcon />} selected={shown === "land"} label="Lands" onClick={() => pick("land")} />
            ) : null}
            {bidsAccess === "on" ? (
              <ShopCategoryButton icon={<ShopOffer size={20} aria-hidden="true" />} selected={shown === "bids"} label={SECTION_LABEL.bids} onClick={() => pick("bids")} />
            ) : null}
          </CategoryFilter>
        </ShopFilterSection>
      </nav>
      {extra}
    </ShopFilterSidebar>
  );

  // Whether this session may open LAND or Bids is still being read: the page's frame with the grid's skeletons.
  if (waiting) {
    return (
      <BrowseLayout sidebar={renderSidebar(null)} sidebarWidth={291} open={filtersOpen} onClose={() => setFiltersOpen(false)} testId="my-items-browse">
        <ShopInventorySkeleton label="Loading your items…" />
      </BrowseLayout>
    );
  }
  if (shown === "land") {
    return (
      <BrowseLayout sidebar={renderSidebar(null)} sidebarWidth={291} open={filtersOpen} onClose={() => setFiltersOpen(false)} testId="my-items-browse">
        <ImportNudge address={address} />
        <LandSection address={address} bought={bought} onAgain={again} tab={landTab} onTab={onLandTab} onOpenFilters={() => setFiltersOpen(true)} />
      </BrowseLayout>
    );
  }
  if (shown === "creations" || shown === "bids") {
    return (
      <BrowseLayout sidebar={renderSidebar(null)} sidebarWidth={291} open={filtersOpen} onClose={() => setFiltersOpen(false)} testId="my-items-browse">
        <ImportNudge address={address} />
        <ShopOpenFilters onOpenFilters={() => setFiltersOpen(true)} />
        {shown === "creations" ? (
          <Suspense fallback={<Loading label="Loading your creations…" />}>
            <CreationsSection address={address} />
          </Suspense>
        ) : (
          <BidsSection address={address} bidId={bidId} />
        )}
      </BrowseLayout>
    );
  }
  return (
    <OwnedMain
      key={shown}
      address={address}
      bought={bought}
      onAgain={again}
      section={shown}
      filters={filtersOf(asked, shown)}
      onFilters={onFilters}
      filtersOpen={filtersOpen}
      setFiltersOpen={setFiltersOpen}
      renderSidebar={renderSidebar}
    />
  );
}

export default function MyItems() {
  const { account, host, resolving } = useShopWallet();
  const [params, setParams] = useSearchParams();
  const storeOn = useMyStoreAccess(account, resolving) === "on";
  const section = params.get("section") === "creations" && !storeOn ? "creations" : sectionOf(params.get("section"));
  // `on_rent` is the old Marketplace's section for the LAND an account rents.
  const landTab: ShopLandTab = params.get("section") === "on_rent" || params.get("tab") === "rented" ? "rented" : "owned";
  const onSection = (next: MyItemsSection | "creations") =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set("section", next);
        for (const key of ["tab", ...Object.keys(FILTERS)]) p.delete(key);
        return p;
      },
      { replace: true },
    );
  const onLandTab = (tab: ShopLandTab) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set("section", "land");
        p.delete("page");
        if (tab === "rented") p.set("tab", tab);
        else p.delete("tab");
        return p;
      },
      { replace: true },
    );
  return (
    <EnsureQueryClient>
      {account ? (
        <ShopMyItemsView signedIn>
          <MyItemsView address={account} section={section} onSection={onSection} landTab={landTab} onLandTab={onLandTab} storeOn={storeOn} bidId={params.get("bid")} />
        </ShopMyItemsView>
      ) : (
        <ShopMyItemsView signedIn={false} signInArt={signInArt} onSignIn={host?.onSignIn} />
      )}
    </EnsureQueryClient>
  );
}
