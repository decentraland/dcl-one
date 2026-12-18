import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import {
  Button, CatalogPreview, CatalogPreviewDetail, CatalogPreviewGrid,
  CatalogPreviewSearch, CatalogPreviewStatus, ChromeLink, Dropdown, Pager, ShopCard, ShopCatalogueCreditsAmount,
  ShopCatalogueManaAmount, ShopChrome, ShopNavigation, type ShopCardLinkProps, type ShopNavTab,
} from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { t } from "@shop/discovery/intl";
import { defaultSortFor } from "@shop/discovery/lib/itemsGrid";
import { saleDiscountPct } from "@shop/discovery/lib/sale";
import { parseManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";

import { CatalogPreviewError } from "@/data/lib/shop/catalog-preview-query";
import { orgHref, parseOrgRequest, type OrgRequest, type OrgRow } from "@/data/lib/shop/org-catalog";
import OrgItemPreview from "./detail/components/OrgItemPreview";
import gridPager from "./discovery/components/GridPager.module.css";
import { useOrgCatalog } from "./useOrgCatalog";

type Listing = Extract<OrgRequest, { op: "items" | "lands" }>;
const items = { op: "items", page: 1 } as const;
const lands = { op: "lands", page: 1 } as const;

function CatalogFilters({ request, sales, go }: { request: Listing; sales: boolean; go: (request: Listing) => void }) {
  if (request.op === "lands") {
    return (
      <>
        <Dropdown variant="secondary" label="Type" options={[
          { value: "all", label: "All LAND" }, { value: "parcels", label: "Parcels" }, { value: "estates", label: "Estates" },
        ] as const} value={request.section ?? "all"}
          onChange={(section) => go({ ...request, section: section === "all" ? undefined : section, page: 1 })} />
        <Dropdown variant="secondary" label={t("filterBar.sortBy")} options={[
          { value: "recently_listed", label: "Recently listed" }, { value: "cheapest", label: t("filterBar.sortCheapest") },
          { value: "newest", label: t("filterBar.sortNewest") }, { value: "name", label: t("filterBar.sortName") },
        ] as const} value={request.sortBy ?? "recently_listed"} onChange={(sortBy) => go({ ...request, sortBy, page: 1 })} />
      </>
    );
  }
  const sorts = [
    ...(request.q || request.sort === "relevance" ? [{ value: "relevance", label: t("filterBar.sortRelevance") }] as const : []),
    ...(sales && (request.deals || request.sort === "discount") ? [{ value: "discount", label: t("filterBar.sortBiggestDiscount") }] as const : []),
    { value: "newest", label: t("filterBar.sortNewest") }, { value: "price-asc", label: t("filterBar.sortCheapest") },
    { value: "price-desc", label: t("filterBar.sortMostExpensive") }, { value: "name", label: t("filterBar.sortName") },
  ] as const;
  const activeSort = request.sort ?? defaultSortFor(!!request.q, !!request.deals);
  return (
    <>
      {sales && <Button size="sm" variant={request.deals ? "primary" : "secondary"} aria-pressed={!!request.deals}
        onClick={() => go({ ...request, deals: !request.deals || undefined, page: 1, sort: undefined })}>{t("filter.deals")}</Button>}
      <Dropdown variant="secondary" label="Type" options={[
        { value: "all", label: "All items" }, { value: "wearable", label: "Wearables" }, { value: "emote", label: "Emotes" },
      ] as const} value={request.category ?? "all"}
        onChange={(category) => go({ ...request, category: category === "all" ? undefined : category, page: 1 })} />
      <Dropdown variant="secondary" label={t("filterBar.sortBy")} options={sorts}
        value={sorts.find((option) => option.value === activeSort)?.value ?? null}
        onChange={(sort) => go({ ...request, sort, page: 1 })} />
    </>
  );
}

function ListingLink({ href, ...props }: ShopCardLinkProps) {
  const { pathname, search } = useLocation();
  return <Link {...props} to={href} state={{ catalogFrom: pathname + search }} />;
}

function price(row: OrgRow, detail = false) {
  const size = detail ? "lg" : "md";
  if (row.priceCredits !== undefined) {
    return (
      <>
        {row.compareAtCredits !== undefined && <ShopCatalogueCreditsAmount credits={row.compareAtCredits} full={detail} strike />}
        <ShopCatalogueCreditsAmount credits={row.priceCredits} full={detail} size={size} colour />
      </>
    );
  }
  const wei = parseManaWei(row.manaWei);
  return wei === null ? "Price unavailable" : <ShopCatalogueManaAmount wei={wei} network="ethereum" size={size} wrap />;
}

function subtitle(row: OrgRow) {
  if (row.category === "parcel") return `Parcel · ${row.x}, ${row.y}`;
  if (row.category === "estate") return `Estate · ${row.size} ${row.size === 1 ? "parcel" : "parcels"}`;
  return row.category === "wearable" ? "Wearable" : "Emote";
}

function listingCard(row: OrgRow) {
  const href = row.itemId !== undefined
    ? orgHref({ op: "item", contractAddress: row.contractAddress, itemId: row.itemId })
    : orgHref({ op: "land", contractAddress: row.contractAddress, tokenId: row.tokenId! });
  return (
    <ShopCard key={href} name={row.name} variant="catalogue" headingLevel={2} href={href} linkComponent={ListingLink}
      image={row.image} placeholder="Image unavailable" retryThrottledImage
      subtitle={subtitle(row)} rarity={row.rarity?.toLowerCase()} price={price(row)}
      discount={row.compareAtCredits && row.priceCredits !== undefined
        ? `-${saleDiscountPct(row.compareAtCredits, row.priceCredits)}%` : undefined} />
  );
}

function listingDetail(row: OrgRow) {
  const facts: [string, string | number][] = [];
  if (row.rarity) facts.push(["Rarity", row.rarity]);
  if (row.available !== undefined) facts.push(["Available", row.available]);
  if (row.saleEndsAt && (row.manaWei || row.compareAtCredits)) {
    facts.push([row.manaWei ? "Listing ends" : "Sale ends", new Date(row.saleEndsAt).toLocaleString()]);
  }
  facts.push(["Network", row.itemId !== undefined ? "Polygon" : "Ethereum"], ["Contract", row.contractAddress]);
  if (row.itemId !== undefined) facts.push(["Item ID", row.itemId]);
  if (row.tokenId !== undefined) facts.push(["Token ID", row.tokenId]);
  return (
    <CatalogPreviewDetail name={row.name} subtitle={subtitle(row)} description={row.description} price={price(row, true)} facts={facts}
      media={<OrgItemPreview row={row} />} />
  );
}

export default function OrgCatalogPage({ request, topbar }: { request: OrgRequest; topbar: ReactNode }) {
  const { result, rows, land, landAccess, restricted, creatorSales, hydrated } = useOrgCatalog(request);
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const go = (input: Listing) => void navigate(orgHref(input));
  const { state } = useLocation();
  // A reload can restore browser history state that the server could not read.
  const from = hydrated && typeof state?.catalogFrom === "string" && state.catalogFrom.startsWith("/shop/")
    ? parseOrgRequest(new URL(state.catalogFrom, "https://shop.invalid")) : null;
  const start = land ? lands : items;
  const browse = "page" in request ? request : null;
  const back = from?.op === start.op ? from : start;
  const query = browse?.op === "lands" ? browse.search : browse?.q;
  const tabs: ShopNavTab[] = [{ id: "collectibles", label: t("nav.collectibles"), href: orgHref(items) }];
  if (landAccess === "on" && (land || wallet.session.kind !== "signedOut")) {
    tabs.push({ id: "lands", label: "LAND", href: orgHref(lands) });
  }
  const search = (value: string) => {
    if (land) go({ ...(browse?.op === "lands" ? browse : lands), search: value || undefined, page: 1 });
    else go({ ...(browse?.op === "items" ? browse : items), q: value || undefined, sort: undefined, page: 1 });
  };
  const tools = (
    <ShopNavigation tabs={tabs} active={land ? "lands" : "collectibles"} iap={false} set="shop"
      label="Preview sections" Link={ChromeLink}
      search={<CatalogPreviewSearch className="shop-search" key={orgHref(request)} query={query ?? ""} label={land ? "Search LAND" : "Search collectibles"} onSearch={search} />} />
  );
  const status = result.error instanceof CatalogPreviewError ? result.error.status : 0;
  const unavailable = restricted || status === 403 || status === 404;
  let content: ReactNode;
  if (unavailable) {
    content = <CatalogPreviewStatus message={status === 404 ? "The decentraland.org preview is disabled." : "This catalog preview is unavailable."} />;
  } else if (result.isError) {
    content = <CatalogPreviewStatus message="Couldn't load listings from decentraland.org." retry={() => void result.refetch()} />;
  } else if (result.isPending || (land && landAccess === "pending")) {
    content = <CatalogPreviewGrid />;
  } else if (!rows.length) {
    content = (
      <CatalogPreviewStatus message={browse ? "No matching listings on this page." : "This listing is unavailable on decentraland.org."}
        retry={() => void result.refetch()}>
        {browse && orgHref(browse) !== orgHref(start) && <Button onClick={() => go(start)}>Clear filters</Button>}
      </CatalogPreviewStatus>
    );
  } else {
    content = browse ? <CatalogPreviewGrid>{rows.map(listingCard)}</CatalogPreviewGrid> : listingDetail(rows[0]!);
  }
  return (
    <ShopChrome topbar={topbar} tools={tools}>
      <CatalogPreview localHref={shopPath(start.op)} title={browse ? (land ? "LAND" : "Collectibles") : undefined}
        filters={browse && !unavailable && <CatalogFilters request={browse} sales={creatorSales} go={go} />}
        back={!browse && <Button href={orgHref(back)} variant="text" size="sm">← {land ? "LAND" : "Collectibles"}</Button>}
        partial={!unavailable && !result.isError && result.data?.partial}>
        {content}
        {browse && !unavailable && result.isSuccess && (
          <Pager
            variant="catalogue"
            className={gridPager.pager}
            label={t("overview.carouselPages", { title: land ? "LAND" : t("nav.collectibles") })}
            previousLabel={t("overview.previous")}
            nextLabel={t("overview.next")}
            page={browse.page - 1}
            count={result.data.pageCount}
            onChange={(page) => go({ ...browse, page: page + 1 })}
          />
        )}
      </CatalogPreview>
    </ShopChrome>
  );
}
