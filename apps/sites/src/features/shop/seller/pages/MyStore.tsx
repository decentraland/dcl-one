// from: shop@2d3bf62:app/src/pages/MyStore.tsx, app/src/hooks/useStoreStats.ts; marketplace@3bf3662f:webapp/src/components/AccountPage
//       (the store, on-sale and sales sections); catalyrst-v2 ui3/src/marketplace/components/MkMySalesHistory.tsx,
//       ui3/src/marketplace/pages/{MkAccountCollectionsSection,MkOnSaleOnRentAccountSections}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";

import { Alert, Button, Chip, EmptyState, GeneralHistory, ShopManaText, Table } from "@dcl/one-ui";
import { StoreDelta, StoreSalesNotice, StoreUnavailable, StoreUnknown } from "@dcl/one-ui/apps/shop/store";
import { formatMana, parseManaWei, type ManaWei } from "@shop/model/money";
import { t } from "@shop/discovery/intl";
import { shopPath } from "@shop/route-pages";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { EnsureQueryClient, formatDate, LoadFailure, Loading, ManaAmount } from "../../market/components/kit";
import { useMarketplace, useMarketplaceAccess, useMyStoreAccess, useShopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { fetchOpenOrderById } from "@shop/market/lib/api";
import { AccountCell } from "../../components/AccountName";
import CreatorSales from "../components/CreatorSales";
import ImportListings from "../components/ImportListings";
import { IssueModal } from "../components/IssueModal";
import { PrimaryListModal } from "../components/PrimaryListModal";
import { down, periodRange, useStore, useStoreStats, type StorePeriod } from "../hooks";
import { ShopSignInPanel } from "./SellerSignIn";
import StoreDashboard from "./StoreDashboard";
import type { PublishableItem } from "@shop/market/collections";
import { fetchSalesPage, saleNetwork } from "@shop/market/sales";
import { listedUnread, type StoreCollection, type StoreItem, type StoreStats } from "@shop/market/storeStats";

const PERIODS: { key: StorePeriod; label: string }[] = [
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
  { key: "all", label: "All time" },
];
const SALES_PER_PAGE = 5;
const UNAVAILABLE = t("myStore.unavailable");

/** A total adds up both networks and takes Ethereum's mark; an amount on one network takes that one's. */
function mana(wei: bigint, network: "ethereum" | "polygon" = "ethereum", tip?: boolean) {
  return <ManaAmount wei={wei as ManaWei} network={network} tip={tip} />;
}

export function StoreTiles({ stats, trend, period }: { stats: StoreStats; trend: ReturnType<typeof useStoreStats>["trend"]; period: StorePeriod }) {
  const unlisted = stats.collections.some((collection) => listedUnread(collection.items));
  return (
    <div className="mk-stats" aria-label="Store summary">
      <div className="mk-stat" data-testid="store-tile-sold">
        <span className="mk-stat__label">Sold</span>
        <span className="mk-stat__value">
          {stats.sold === null ? <StoreUnknown /> : stats.sold.toLocaleString("en-US")} <StoreDelta delta={trend.sold} period={period} />
        </span>
        <span className="mk-stat__foot">{stats.sold === null ? UNAVAILABLE : stats.sold === 0 ? "No sales in this period" : stats.mints === null || stats.resales === null ? null : `${stats.mints} from your store · ${stats.resales} resales`}</span>
      </div>
      <div className="mk-stat" data-testid="store-tile-earnings">
        <span className="mk-stat__label">Earnings</span>
        <span className="mk-stat__value">
          {stats.earningsWei === null ? <StoreUnknown /> : mana(stats.earningsWei, "ethereum", false)} <StoreDelta delta={trend.earnings} period={period} />
        </span>
        <span className="mk-stat__foot">{stats.earningsWei === null ? UNAVAILABLE : stats.partial ? "Estimate: the period has more sales than were read" : <>Paid to you in <ShopManaText network="ethereum" tip={false} /></>}</span>
      </div>
      <div className="mk-stat" data-testid="store-tile-listed">
        <span className="mk-stat__label">Listed in the Shop</span>
        <span className="mk-stat__value">{unlisted ? <StoreUnknown /> : stats.listed}</span>
        <span className="mk-stat__foot">
          {unlisted ? UNAVAILABLE : `${stats.classic} in MANA only · ${stats.neverListed} not listed · ${stats.soldOut} sold out`}
        </span>
      </div>
      <div className="mk-stat" data-testid="store-tile-collectors">
        <span className="mk-stat__label">Collectors</span>
        <span className="mk-stat__value">{trend.collectors ? trend.collectors.total : <StoreUnknown />}</span>
        <span className="mk-stat__foot">{trend.collectors ? `${trend.collectors.repeat} came back` : UNAVAILABLE}</span>
      </div>
      {stats.royalties ? (
        <div className="mk-stat">
          <span className="mk-stat__label">Resales of your items</span>
          <span className="mk-stat__value">{stats.royalties.resales}</span>
          <span className="mk-stat__foot"><ShopManaText network="ethereum" amount={formatMana(stats.royalties.volumeWei as ManaWei, { group: true })} tip={false} /> traded</span>
        </div>
      ) : (
        <div className="mk-stat" data-testid="store-tile-resales">
          <span className="mk-stat__label">Resales of your items</span>
          <span className="mk-stat__value"><StoreUnknown /></span>
          <span className="mk-stat__foot">{UNAVAILABLE}</span>
        </div>
      )}
    </div>
  );
}

function itemState(item: StoreItem, network: "ethereum" | "polygon") {
  switch (item.state) {
    case "discounted":
      return item.priceCredits !== null ? `On sale for ${t("assetCard.credits", { count: item.priceCredits })}` : "On sale";
    case "classic":
      return item.manaWei ? <>Listed for <ShopManaText network={network} amount={formatMana((parseManaWei(item.manaWei) ?? 0n) as ManaWei, { group: true })} /> only</> : "Listed in MANA only";
    case "unlisted":
      return "Not listed";
    case "soldout":
      return "Sold out";
    case "unknown":
      return "Status unavailable";
  }
}

/** An open collection's items, under its row. */
function CollectionItems({ collection, catalogue }: { collection: StoreCollection; catalogue: PublishableItem[] }) {
  const [action, setAction] = useState<{ kind: "list" | "issue"; key: string } | null>(null);
  const itemFor = (key: string) => catalogue.find((i) => `${i.contractAddress.toLowerCase()}-${i.blockchainItemId}` === key);
  return (
    <ul className="mk-store-items" aria-label={collection.name}>
      {collection.items.map((item) => {
        const publishable = itemFor(item.key);
        const acting = action?.key === item.key ? action.kind : null;
        return (
          <li key={item.key} className="mk-row" data-testid="store-item">
            <div className="mk-row__main">
              <Link className="mk-link" to={shopPath("itemDetail", { contractAddress: collection.contractAddress, itemId: item.itemId })}>
                {item.name}
              </Link>
              <span className="mk-row__sub" data-testid="store-item-state">
                {itemState(item, saleNetwork(collection.network))} · {item.sold === null ? <StoreUnknown /> : item.sold} sold · {item.left.toLocaleString("en-US")} left
              </span>
            </div>
            <div className="mk-row__actions">
              {publishable && item.state === "unlisted" && acting !== "list" ? (
                <Button size="sm" onClick={() => setAction({ kind: "list", key: item.key })}>
                  Put on sale
                </Button>
              ) : null}
              {item.state === "classic" ? (
                <a className="mk-link" href="#store-import">
                  Move into the Shop
                </a>
              ) : null}
              {publishable && item.left > 0 && acting !== "issue" ? (
                <Button size="sm" variant="secondary" onClick={() => setAction({ kind: "issue", key: item.key })}>
                  Issue copies
                </Button>
              ) : null}
            </div>
            {publishable && acting === "list" ? <PrimaryListModal item={publishable} onClose={() => setAction(null)} /> : null}
            {publishable && acting === "issue" ? <IssueModal item={publishable} onClose={() => setAction(null)} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function CollectionsTable({ stats, catalogue }: { stats: StoreStats; catalogue: PublishableItem[] }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (address: string) => setOpen((now) => new Set(now.has(address) ? [...now].filter((a) => a !== address) : [...now, address]));
  if (stats.collections.length === 0)
    return <EmptyState appearance="shop" titleAs="h2" variant="inline" title="No collections yet" subtitle="Publish a collection in the Builder to sell it here." data-testid="shop-empty" />;
  return (
    <Table
      label="Collections"
      minWidth={560}
      columns={[
        {
          id: "name",
          header: "Collection",
          rowHeader: true,
          cell: (c) => (
            <span data-testid="store-collection">
              <Button variant="inline" aria-expanded={open.has(c.contractAddress)} onClick={() => toggle(c.contractAddress)}>
                {c.name}
              </Button>
              {c.exhausted ? <span className="mk-badge"> sold out</span> : null}
            </span>
          ),
        },
        { id: "items", header: "Items", align: "end", cell: (c) => c.items.length },
        { id: "listed", header: "Listed", align: "end", cell: (c) => (listedUnread(c.items) ? <StoreUnknown /> : c.listed) },
        { id: "sold", header: "Sold", align: "end", cell: (c) => (c.sold === null ? <StoreUnknown /> : c.sold) },
        { id: "earned", header: "Earned", align: "end", cell: (c) => (c.earningsWei === null ? <StoreUnknown /> : mana(c.earningsWei, saleNetwork(c.network))) },
        { id: "claimed", header: "Claimed", align: "end", cell: (c) => `${c.claimed.toLocaleString("en-US")} / ${c.runTotal.toLocaleString("en-US")}` },
      ]}
      rows={stats.collections}
      rowKey={(c) => c.contractAddress}
      rowDetail={(c) => (open.has(c.contractAddress) ? <CollectionItems collection={c} catalogue={catalogue} /> : null)}
      empty={null}
    />
  );
}

/** `told`: the page already says that sales could not be read, with a way to try again. */
export function SalesHistory({ address, told = false }: { address: string; told?: boolean }) {
  const [page, setPage] = useState(0);
  const query = useQuery({ queryKey: ["store-sales-page", address, page], queryFn: () => fetchSalesPage({ seller: address }, { first: SALES_PER_PAGE, skip: page * SALES_PER_PAGE }, shopClient()) });
  const pages = query.data ? Math.max(1, Math.ceil(query.data.total / SALES_PER_PAGE)) : 1;
  return (
    <section className="mk-panel" aria-label="Recent sales">
      <h2 className="mk-panel__title">Recent sales</h2>
      <p className="mk-hint">The latest sales across your collections</p>
      {told && down(query) ? (
        <StoreUnavailable icon={<GeneralHistory size={32} />} />
      ) : query.isPending ? (
        <Loading label="Loading sales…" />
      ) : query.isError ? (
        <LoadFailure error={query.error} what="Your sales" onRetry={() => void query.refetch()} />
      ) : query.data.rows.length === 0 ? (
        <EmptyState appearance="shop" titleAs="h2" variant="inline" title="No sales in this period yet." data-testid="shop-empty" />
      ) : (
        <>
          <Table
            label="Recent sales"
            minWidth={440}
            columns={[
              { id: "date", header: "Date", cell: (row) => <span data-testid="store-sale-row">{formatDate(row.timestamp)}</span> },
              { id: "kind", header: "Kind", cell: (row) => (row.type === "mint" ? "New copy" : row.type === "bid" ? "Accepted bid" : "Resale") },
              { id: "buyer", header: "Buyer", cell: (row) => <AccountCell address={row.buyer} /> },
              { id: "price", header: "Price", align: "end", cell: (row) => mana((parseManaWei(row.price) ?? 0n) as bigint, saleNetwork(row.network)) },
            ]}
            rows={query.data.rows}
            rowKey={(row) => row.id}
            empty={null}
          />
          <div className="mk-actions">
            <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <span className="mk-hint">
              Page {page + 1} of {pages}
            </span>
            <Button size="sm" variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>
              Next
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

export function MyStoreView({ address }: { address: string }) {
  const caps = useShopCapabilities();
  const [period, setPeriod] = useState<StorePeriod>("30d");
  const store = useStore(address);
  const range = useMemo(() => periodRange(period), [period]);
  const data = useStoreStats(address, range);
  const names = useMemo(() => Object.fromEntries((data.catalogue ?? []).map((i) => [i.contractAddress.toLowerCase(), i.collectionName])), [data.catalogue]);
  const items = data.catalogue?.length ?? 0;
  // A public store (the account page) is the Marketplace's (market/access.tsx), for anyone to see.
  const marketplace = useMarketplace("everyone");
  return (
    <div className="mk-section">
      <div className="mk-page__head">
        <div>
          <p className="mk-hint">
            {data.stats ? `${data.stats.collections.length} collections · ${items} items` : ""}
            {store.data?.description ? ` · ${store.data.description}` : ""}
          </p>
        </div>
        <div className="mk-actions">
          {marketplace ? (
            <Link className="mk-link" to={shopPath("account", { address })}>
              View your public store
            </Link>
          ) : null}
          <Link className="mk-link" to={shopPath("storeSettings")} state={{ from: shopPath("myStore") }}>
            Edit store
          </Link>
        </div>
      </div>
      <div className="mk-tabs" role="group" aria-label="Period">
        {PERIODS.map((p) => (
          <Chip key={p.key} variant="filter" labelStyle="plain" label={p.label} selected={period === p.key} onClick={() => setPeriod(p.key)} />
        ))}
      </div>
      {data.needsSigner ? (
        <Alert tone="warning">Your sign-in has expired. Sign in again to see your collections.</Alert>
      ) : data.isLoading ? (
        <Loading label="Loading your store…" />
      ) : data.error ? (
        <LoadFailure error={data.error} what="Your store" onRetry={data.refetch} />
      ) : data.stats ? (
        <>
          {data.salesDown ? <StoreSalesNotice down={data.salesDown} retrying={data.salesRetrying} onRetry={data.refetchSales} /> : null}
          <StoreTiles stats={data.stats} trend={data.trend} period={period} />
          {data.stats.unattributed > 0 ? <p className="mk-hint">{data.stats.unattributed} sales are in collections not listed below (resales of other creators' items, or unpublished collections).</p> : null}
          {/* The rows come from the merged catalogue; writes resolve against the Builder's items alone, on its chain. */}
          <CollectionsTable stats={data.stats} catalogue={data.builderCatalogue ?? []} />
        </>
      ) : null}
      {caps.creatorSales ? <CreatorSales address={address} saleable={data.saleable} names={names} /> : null}
      <section className="mk-panel" id="store-import" aria-label="Listings to move">
        <h2 className="mk-panel__title">Bring your listings into the Shop</h2>
        <ImportListings />
      </section>
      <SalesHistory address={address} told={!!data.salesDown && !!data.stats && !data.error && !data.isLoading} />
    </div>
  );
}

function OrderFromLink({ address }: { address: string }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const orderId = params.get("order")?.trim() || null;
  // The link opens a resale listing's cancel page, which is the Marketplace's (market/access.tsx) and a seller's.
  const access = useMarketplaceAccess("web3");
  const [state, setState] = useState<"looking" | "gone" | "failed" | null>(orderId ? "looking" : null);
  useEffect(() => {
    if (!orderId || access !== "on") return;
    const left = new AbortController();
    setState("looking");
    fetchOpenOrderById(shopClient(), address, orderId, { signal: left.signal, sleep: defaultSleep }).then(
      (order) => {
        if (left.signal.aborted) return;
        if (order?.tokenId) navigate(shopPath("tokenCancel", { contractAddress: order.contractAddress.toLowerCase(), tokenId: order.tokenId }), { replace: true });
        else setState("gone");
      },
      () => !left.signal.aborted && setState("failed"),
    );
    return () => left.abort();
  }, [address, orderId, navigate, access]);
  if (!state) return null;
  return (
    <Alert tone={access === "off" || state === "failed" ? "warning" : "info"} data-testid="shop-order-from-link">
      {access === "off"
        ? "Resale listings can't be managed in the Shop right now."
        : state === "looking"
        ? "Opening the listing from your link…"
        : state === "gone"
          ? "The listing from your link is no longer open, so there is nothing to cancel."
          : "We couldn't open the listing from your link. Find it in your items to cancel it."}
    </Alert>
  );
}

/**
 * `?mock=1` on a development build: the invented store, for looking at states no real account shows at once. There is
 * deliberately no way to open another creator's store: the page shows who bought from them and what each spent.
 */
function usePreview(): boolean {
  const [params] = useSearchParams();
  return import.meta.env.DEV && params.get("mock") === "1";
}

export default function MyStore() {
  const { account, resolving } = useShopWallet();
  const preview = usePreview();
  // As upstream's MyStore: only an answer of "off" sends the visitor away; while it is pending the page renders.
  if (useMyStoreAccess(account, resolving) === "off") return <Navigate to={shopPath("overview")} replace />;
  if (preview)
    return (
      <EnsureQueryClient>
        <StoreDashboard address={account} preview />
      </EnsureQueryClient>
    );
  if (!account) return <ShopSignInPanel page="My Store" title="Sign in to view your store" body="See how your collections are selling, what needs attention, and the discounts you have running." />;
  return (
    <EnsureQueryClient>
      <OrderFromLink address={account} />
      {/* Keyed by the account: another wallet's store starts over (pages, open panels, forms), never on the page
          the previous one was left on. */}
      <StoreDashboard key={account.toLowerCase()} address={account} />
    </EnsureQueryClient>
  );
}
