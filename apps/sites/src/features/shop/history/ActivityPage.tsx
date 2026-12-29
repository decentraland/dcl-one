// from: shop@2d3bf62:app/src/pages/Activity.tsx, app/src/pages/Activity.styles.ts,
//       app/src/components/EmptyState/{EmptyState.tsx,EmptyState.styles.ts} (the signed-out and empty panels),
//       app/src/assets/empty/{signin-empty,sales-empty}.svg, app/src/assets/credits-product.svg and
//       app/src/assets/names/name-glyph.svg (vendored in ./assets);
//       marketplace@f3956826:webapp/src/components/ActivityPage/ActivityPage.tsx
//       (the wallet's transactions, FETCH_USER_ACTIVITY_REQUEST). Marketplace UI: Apache-2.0, Copyright 2020
//       Metaverse Holdings Ltd. Supersedes v2 ui3/src/marketplace/pages/MkActivityPage.tsx and sites
//       marketplace.activity.tsx.
import { Alert, Button, EmptyState, ShopCreditsAmount, ShopManaAmount, Tabs, TabsBar } from "@dcl/one-ui";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams, useHref, useLinkClickHandler } from "react-router";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";

import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

import { chainLabel } from "@shop/model/chain";
import { manaWei } from "@shop/model/money";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { ethereumChainId, settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { fetchUserActivity, fetchUserSales } from "@shop/market/activityReads";
import { fetchAssetDisplay, fetchTradeDisplay } from "@shop/checkout/lib/api";
import { formatAmount } from "@shop/checkout/lib/currency";
import { EnsureQueryClient, useShopServices } from "../checkout/services";
import { keepHandoffsOf } from "../credits/returns";
import { AccountName } from "../components/AccountName";
import { creditOrderPill, fetchUserCreditOrders, fetchUserPurchases, resumeCreditOrder, type CreditOrder } from "@shop/credits/credits";
import { buildActivityFeed, completeFeed, filterActivity, type ActivityEntry, type ActivityFilter } from "@shop/market/activity";
import { foldOrderLines, purchaseOrderPill, type OrderLineItem, type PurchaseOrder } from "@shop/credits/purchases";
import signInIllustration from "./assets/signin-empty.svg";
import salesEmptyIllustration from "../components/empty-art/sales-empty.svg";
import creditsProduct from "./assets/credits-product.svg";
import nameGlyph from "./assets/name-glyph.svg";
import "./activitypage.css";

const PAGE = 24;
const FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "purchases", label: "Purchases" },
  { id: "sales", label: "Sales" },
];

const EMPTY_BODY: Record<ActivityFilter, string> = {
  all: "Your purchases and sales will appear here.",
  purchases: "Explore the Shop and find something awesome to make it yours.",
  sales: "When someone buys one of your items it’ll appear here.",
};

const ImportListings = lazy(() => import("../seller/components/ImportListings"));

function formatDate(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function assetHref(contractAddress: string | null, ids: { tokenId?: string | null; itemId?: string | null }): string | null {
  if (!contractAddress) return null;
  if (ids.tokenId) return `/shop/token/${contractAddress}/${ids.tokenId}`;
  if (ids.itemId) return `/shop/item/${contractAddress}/${ids.itemId}`;
  return null;
}

function Line({ name, thumbnail, thumb, href, meta, children, loading, testId }: { name: string; thumbnail?: string; thumb?: ReactNode; href?: string | null; meta?: ReactNode; children?: ReactNode; loading?: boolean; testId?: string }) {
  const body = (
    <>
      {loading ? (
        <span className="shop-activity__thumb shop-activity__skeleton" aria-hidden="true" />
      ) : (
        thumb ?? (
          <span className="shop-activity__thumb" aria-hidden="true">
            {thumbnail ? <img src={thumbnail} alt="" loading="lazy" /> : null}
          </span>
        )
      )}
      <span className="shop-activity__lineinfo">
        {loading ? <span className="shop-activity__nameph shop-activity__skeleton" aria-label="Loading…" /> : <span className="shop-activity__linename" title={name}>{name}</span>}
        {meta ? <span className="shop-activity__linemeta">{meta}</span> : null}
      </span>
      {children ? <span className="shop-activity__lineprice">{children}</span> : null}
    </>
  );
  return href ? (
    <Link className="shop-activity__line" data-link="true" to={href} data-testid={testId}>
      {body}
    </Link>
  ) : (
    <div className="shop-activity__line" data-testid={testId}>
      {body}
    </div>
  );
}

function OrderLine({ item }: { item: OrderLineItem }) {
  const { client } = useShopServices();
  const resolvable = !!item.tradeId || (!!item.contractAddress && !!item.itemId);
  const { data, isLoading } = useQuery({
    queryKey: ["shop-order-line", item.tradeId, item.contractAddress, item.itemId],
    // Most lines name their item: the trade is read only for one that doesn't.
    queryFn: () => (item.contractAddress && item.itemId ? fetchAssetDisplay(item.contractAddress, { itemId: item.itemId }, client) : fetchTradeDisplay(item.tradeId!, client)),
    enabled: resolvable && !item.registeredName,
    staleTime: 5 * 60_000,
  });
  if (item.registeredName) {
    return (
      <Line
        name={`@${item.registeredName}`}
        meta="Decentraland NAME"
        href={null}
        testId="activity-name-line"
        thumb={
          <span className="shop-activity__thumb" data-kind="name" aria-hidden="true">
            <img src={nameGlyph} alt="" />
          </span>
        }
      >
        <ShopCreditsAmount credits={item.credits} />
      </Line>
    );
  }
  return (
    <Line
      name={data?.name ?? "Item"}
      thumbnail={data?.thumbnail}
      href={assetHref(data?.contractAddress ?? item.contractAddress, { tokenId: data?.tokenId, itemId: data?.itemId ?? item.itemId })}
      meta={item.quantity > 1 ? `×${item.quantity}` : undefined}
      loading={resolvable && isLoading}
    >
      <ShopCreditsAmount credits={item.credits} />
    </Line>
  );
}

const PILL_TEXT = { SETTLED: "Completed", PENDING: "Processing", FAILED: "Failed", UNFINISHED: "Unfinished", REVERSED: "Reversed", PARTLY_REVERSED: "Partly reversed", SOLD: "Sold" } as const;

function Card({ date, label, pill, total, lead, action, children, testId }: { date: number; label: string; pill: keyof typeof PILL_TEXT; total: ReactNode; lead?: ReactNode; action?: ReactNode; children?: ReactNode; testId: string }) {
  return (
    <article className="shop-activity__card" data-testid={testId}>
      <header className="shop-activity__cardhead">
        {lead}
        <span className="shop-activity__headleft">
          <span className="shop-activity__date">{formatDate(date)}</span>
          <span className="shop-activity__label">{label}</span>
        </span>
        <span className="shop-activity__right">
          {action}
          <span className="shop-activity__pill" data-status={pill}>
            {PILL_TEXT[pill]}
          </span>
          <span className="shop-activity__total">{total}</span>
        </span>
      </header>
      {children}
    </article>
  );
}

function OrderCard({ order }: { order: PurchaseOrder }) {
  const lines = foldOrderLines(order.lines);
  const units = lines.reduce((n, l) => n + l.quantity, 0);
  const pill = purchaseOrderPill(order.status);
  return (
    <Card date={order.createdAt} label={`Purchase · ${units} ${units === 1 ? "item" : "items"}`} pill={pill} total={<ShopCreditsAmount credits={order.totalCredits} />} testId="purchase-order">
      {pill === "FAILED" ? <p className="shop-activity__note">This purchase didn't go through. The Credits it reserved are back in your balance.</p> : null}
      <div className="shop-activity__lines">
        {lines.map((l) => (
          <OrderLine key={l.key} item={l} />
        ))}
      </div>
    </Card>
  );
}

function SaleLine({ sale, meta }: { sale: { contractAddress: string; tokenId: string | null; itemId: string | null }; meta: ReactNode }) {
  const { client } = useShopServices();
  const { data, isLoading } = useQuery({
    queryKey: ["shop-asset-display", sale.contractAddress, sale.tokenId, sale.itemId],
    queryFn: () => fetchAssetDisplay(sale.contractAddress, { tokenId: sale.tokenId, itemId: sale.itemId }, client),
    staleTime: 5 * 60_000,
  });
  return <Line name={data?.name ?? "Item"} thumbnail={data?.thumbnail} href={assetHref(sale.contractAddress, sale)} meta={meta} loading={isLoading} />;
}

function Mana({ wei, chainId }: { wei: string; chainId: number | null }) {
  try {
    return <ShopManaAmount wei={manaWei(wei)} chainId={chainId ?? undefined} />;
  } catch {
    return <span>— MANA</span>;
  }
}

const RESUME_TEXT = {
  paid: "Already paid: the Credits are on the way.",
  processing: "Your payment is still being processed: there is no need to pay again.",
  expired: "This checkout expired.",
  failed: "This payment didn't go through.",
  unavailable: "Couldn't reopen it right now.",
};

/** What the Continue pressed last is doing: opening the checkout, or why it couldn't. */
type Continuing = { orderId: string; state: "busy" | "leaving" | keyof typeof RESUME_TEXT };
type ContinueOrder = { continuing: Continuing | null; onContinue: (orderId: string) => void };

/**
 * Continue, for the last press on the page: only its answer may change what a top-up left behind or leave for Stripe.
 * Another press ends the wait, and so do leaving `list` (the account's activity) and coming back through the browser's
 * page cache, which brings the page back as it was left.
 */
function useContinueOrder(list: string | null): ContinueOrder {
  const { client, openExternal } = useShopServices();
  const qc = useQueryClient();
  const presses = useReviewAttempts();
  const [continuing, setContinuing] = useState<Continuing | null>(null);
  // Read again, the list leaves an expired order out, and with it what its card says: it waits until the note goes.
  const owed = useRef(false);
  const reread = useCallback(() => {
    owed.current = false;
    void qc.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.creditOrders] });
  }, [qc]);
  // As the page commits, so no answer lands between another account's page and the end of this one's wait.
  useLayoutEffect(() => {
    const stop = () => {
      presses.end();
      setContinuing(null);
      if (owed.current) reread();
    };
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) stop();
    };
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pageshow", onShow);
      stop();
    };
  }, [list, presses, reread]);

  /**
   * Whether the account's orders still have this one as unpaid, once a read of them under way ends. One that fails, or
   * takes too long, leaves the orders as they were last read.
   */
  async function stillUnpaid(orderId: string): Promise<boolean> {
    const queryKey = [SHOP_QUERY_KEYS.creditOrders, list];
    const reading = () => qc.getQueryCache().find({ queryKey, fetchStatus: "fetching" });
    const readsEnd = async () => {
      for (let read = reading(); read; read = reading()) await read.promise?.catch(() => undefined);
    };
    await bounded(readsEnd(), READ_TIMEOUT_MS).catch(() => undefined);
    const orders = qc.getQueryData<InfiniteData<{ items: CreditOrder[] }>>(queryKey);
    return !!orders?.pages.some((page) => page.items.some((order) => order.id === orderId && order.status === "initiated"));
  }

  async function resume(orderId: string) {
    const press = presses.begin();
    if (owed.current) reread();
    setContinuing({ orderId, state: "busy" });
    const r = await resumeCreditOrder(orderId, client);
    const opens = r.kind === "url" && /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//i.test(r.url);
    const live = press.live();
    // The order's status may have changed, whoever is still waiting for it.
    if (live && r.kind === "expired") owed.current = true;
    else if (!opens) reread();
    if (!live) return;
    if (opens) {
      // The orders may have been read again since the press, with this one paid or gone: its card says so, and nothing opens.
      const unpaid = await stillUnpaid(orderId);
      if (!press.live()) return;
      if (!unpaid) return setContinuing(null);
      // This order finishes nothing another top-up left behind, only what its own did: Buy now's at the price the buyer
      // confirmed, the cart's waiting for a press. Dropped only now: an order that doesn't open takes nobody's way back.
      keepHandoffsOf(orderId);
      setContinuing({ orderId, state: "leaving" });
      openExternal(r.url);
      return;
    }
    setContinuing({ orderId, state: r.kind === "url" ? "unavailable" : r.kind });
  }
  return { continuing, onContinue: (orderId) => void resume(orderId) };
}

function CreditOrderCard({ order, continuing, onContinue }: { order: CreditOrder } & ContinueOrder) {
  const pill = creditOrderPill(order.status);
  const income = pill === "SETTLED" || pill === "PENDING";
  // What Continue said holds until the order settles: from there its own status says it.
  const unsettled = order.status === "initiated" || order.status === "processing";
  const state = unsettled && continuing?.orderId === order.id ? continuing.state : null;
  // Once a checkout opens, no other may: the page is on its way out, and what the others left behind is already dropped.
  const leaving = continuing?.state === "leaving";
  const opening = state === "busy" || state === "leaving";
  // On a payment on its way, only what says so: anything else was about the checkout before it.
  const holds = order.status === "initiated" || state === "paid" || state === "processing";
  const said = opening || !holds ? null : state;
  return (
    <Card
      date={order.createdAt}
      label="Credit purchase"
      pill={pill}
      lead={
        <span className="shop-activity__creditthumb" aria-hidden="true">
          <img src={creditsProduct} alt="" />
        </span>
      }
      action={
        order.status === "initiated" && said !== "expired" ? (
          <Button variant="secondary" size="sm" onClick={() => onContinue(order.id)} disabled={opening || leaving} data-testid="resume-order">
            {opening ? "Opening…" : "Continue"}
          </Button>
        ) : null
      }
      total={
        <span data-kind={income ? "income" : undefined}>
          {income ? "+" : ""}
          {formatAmount(order.credits)}
        </span>
      }
      testId="credit-order"
    >
      {said ? (
        <p className="shop-activity__note" role="status">
          {RESUME_TEXT[said]}
        </p>
      ) : null}
    </Card>
  );
}

function Entry({ entry, continueOrder }: { entry: ActivityEntry; continueOrder: ContinueOrder }) {
  switch (entry.kind) {
    case "purchase":
      return <OrderCard order={entry.order} />;
    case "credit":
      return <CreditOrderCard order={entry.order} {...continueOrder} />;
    case "mana-purchase":
      return (
        <Card date={entry.createdAt} label="Purchase · paid with MANA" pill="SETTLED" total={<Mana wei={entry.sale.manaWei} chainId={entry.sale.chainId} />} testId="activity-mana-purchase">
          <div className="shop-activity__lines">
            <SaleLine sale={entry.sale} meta={<>Bought from <AccountName address={entry.sale.seller} /></>} />
          </div>
        </Card>
      );
    case "sale":
      return (
        <Card date={entry.createdAt} label="Sale" pill="SOLD" total={<span data-kind="income">+<Mana wei={entry.sale.manaWei} chainId={entry.sale.chainId} /></span>} testId="activity-sale">
          <div className="shop-activity__lines">
            <SaleLine sale={entry.sale} meta={<>Sold to <AccountName address={entry.sale.counterparty} /></>} />
          </div>
        </Card>
      );
  }
}

const WALLET_EVENT_TEXT: Record<string, string> = { sale_buyer: "Purchase", sale_seller: "Sale", transfer_sent: "Transfer sent", transfer_received: "Transfer received" };

/** The chain this deployment uses for a network the node names. */
function chainOf(network: string): number | null {
  return network === "MATIC" ? settlementChainId() : network === "ETHEREUM" ? ethereumChainId() : null;
}

function Transactions({ address }: { address: string }) {
  const { client } = useShopServices();
  // A managed wallet sees no network and no explorer, as on the page after a purchase.
  const selfCustody = showsWalletConfirmations(useShopWallet().host?.walletKind ?? null);
  const { data, isError } = useQuery({ queryKey: [SHOP_QUERY_KEYS.activity, "wallet", address], queryFn: () => fetchUserActivity({}, client), staleTime: 30_000, retry: false });
  const items = data?.items ?? [];
  const onChain = items.flatMap((t) => (t.txHash ? [{ ...t, txHash: t.txHash, chainId: selfCustody ? chainOf(t.network) : null }] : []));
  if (isError || onChain.length === 0) return null;
  return (
    <section className="shop-activity__txs" aria-labelledby="shop-activity-txs">
      <h2 id="shop-activity-txs">Wallet transactions</h2>
      <ul>
        {onChain.slice(0, 10).map((t) => {
          const url = t.chainId ? explorerTxUrl(t.chainId, t.txHash) : null;
          return (
            <li key={t.id}>
              <span>{WALLET_EVENT_TEXT[t.type] ?? "Transaction"}</span>
              <span>{t.chainId ? chainLabel(t.chainId) : ""}</span>
              <span className="shop-activity__pill" data-status="SETTLED">
                {PILL_TEXT.SETTLED}
              </span>
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer">
                  View
                </a>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ImportSection() {
  return (
    <Suspense fallback={<div className="shop-activity__panelfallback" aria-busy="true" />}>
      <ImportListings />
    </Suspense>
  );
}

type ActivityPageRead = { items: { createdAt: number }[]; total: number; returned?: number };

/** Where a list's next page starts; undefined once it was read to its end. */
function nextSkip(last: ActivityPageRead, pages: ActivityPageRead[]): number | undefined {
  const rows = (page: ActivityPageRead) => page.returned ?? page.items.length;
  const loaded = pages.reduce((n, page) => n + rows(page), 0);
  return rows(last) > 0 && loaded < last.total ? loaded : undefined;
}

/** The date of the last row read. */
function lastDate(pages: ActivityPageRead[] | undefined): number {
  return Math.min(...(pages ?? []).flatMap((page) => page.items.map((row) => row.createdAt)));
}

/** The account's sales on one side, a page at a time: what it sold, or what it bought with MANA. */
function useSales(account: string | null, role: "seller" | "buyer", enabled: boolean) {
  const { client } = useShopServices();
  return useInfiniteQuery({
    queryKey: ["shop-sales", account, role],
    enabled: !!account && enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchUserSales(account!, { role, first: PAGE, skip: pageParam }, client),
    getNextPageParam: nextSkip,
  });
}

function ActivityScreen() {
  const { client } = useShopServices();
  const wallet = useShopWallet();
  const account = wallet.account;
  const [params, setParams] = useSearchParams();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const listings = params.get("section") === "listings" || params.get("view") === "migrate";
  const itemsHref = useHref("/shop/items");
  const openItems = useLinkClickHandler<HTMLAnchorElement>("/shop/items");
  const continueOrder = useContinueOrder(listings ? null : account);

  const purchases = useInfiniteQuery({
    queryKey: [SHOP_QUERY_KEYS.purchases, account],
    enabled: !!account && !listings && filter !== "sales",
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchUserPurchases(account!, { all: true, first: PAGE, skip: pageParam }, client),
    getNextPageParam: nextSkip,
  });
  const creditOrders = useInfiniteQuery({
    queryKey: [SHOP_QUERY_KEYS.creditOrders, account],
    enabled: !!account && !listings && filter !== "sales",
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchUserCreditOrders(account!, { first: 50, skip: pageParam }, client),
    getNextPageParam: nextSkip,
  });
  const sales = useSales(account, "seller", !listings && filter !== "purchases");
  const manaPurchases = useSales(account, "buyer", !listings && filter !== "sales");
  // Each tab answers for what it reads: the purchases' reads where they are shown, the sales' where those are.
  const reads = [...(filter === "sales" ? [] : [purchases, manaPurchases, creditOrders]), ...(filter === "purchases" ? [] : [sales])];
  const unread = reads.filter((read) => read.isError);
  const more = reads.filter((read) => read.hasNextPage);

  const feed = useMemo(
    () =>
      completeFeed(
        filterActivity(
          buildActivityFeed({
            purchases: purchases.data?.pages.flatMap((p) => p.items) ?? [],
            sales: sales.data?.pages.flatMap((p) => p.items) ?? [],
            creditOrders: creditOrders.data?.pages.flatMap((p) => p.items) ?? [],
            manaPurchases: manaPurchases.data?.pages.flatMap((p) => p.items) ?? [],
          }),
          filter,
        ),
        {
          ...(filter !== "sales" && purchases.hasNextPage ? { purchase: lastDate(purchases.data?.pages) } : {}),
          ...(filter !== "sales" && creditOrders.hasNextPage ? { credit: lastDate(creditOrders.data?.pages) } : {}),
          ...(filter !== "sales" && manaPurchases.hasNextPage ? { "mana-purchase": lastDate(manaPurchases.data?.pages) } : {}),
          ...(filter !== "purchases" && sales.hasNextPage ? { sale: lastDate(sales.data?.pages) } : {}),
        },
      ),
    [purchases.data, purchases.hasNextPage, sales.data, sales.hasNextPage, creditOrders.data, creditOrders.hasNextPage, manaPurchases.data, manaPurchases.hasNextPage, filter],
  );

  const loadMore = () => Promise.all(more.map((read) => read.fetchNextPage()));
  // A page can add nothing: only purchases the feed leaves out (checkouts opened and closed), or lines of one order. The
  // first pages read on until there is something to show, and Load more until there is something new.
  const list = `${account}:${filter}`;
  const [asked, setAsked] = useState({ list, shown: 0 });
  const askMore = () => void loadMore().then(() => setAsked({ list, shown: feed.length }));
  const readOn = !!account && !listings && feed.length <= (asked.list === list ? asked.shown : 0) && more.length > 0 && !reads.some((read) => read.isFetching || read.isError);
  useEffect(() => {
    if (readOn) void loadMore();
  });

  if (!account) {
    const onSignIn = wallet.host?.onSignIn;
    return (
      <main className="shop-activity shop-activity--signedout" aria-label="Activity">
        <EmptyState
          appearance="shop"
          variant="screen"
          titleAs="h1"
          data-testid="activity-signed-out"
          icon={<img src={signInIllustration} alt="" width={138} height={138} />}
          title="Sign in to see your activity"
          subtitle="Your purchases and sales show up here once you sign in."
          actions={
            onSignIn ? (
              <Button size="md" onClick={() => onSignIn?.()}>
                Sign in
              </Button>
            ) : null
          }
        />
      </main>
    );
  }

  function selectFilter(next: ActivityFilter) {
    setFilter(next);
    if (!listings) return;
    const q = new URLSearchParams(params);
    q.delete("section");
    q.delete("view");
    setParams(q, { replace: true });
  }

  const loading = reads.some((read) => read.isLoading) || (more.length > 0 && unread.length === 0);
  const nextPageFailed = reads.filter((read) => read.isFetchNextPageError);
  // With rows on screen, the ones read before stay true when reading them again fails: only a first read or a next page
  // leaves some missing. With none, any failed read may be why.
  const failed = feed.length === 0 ? unread : unread.filter((read) => read.isLoadingError || nextPageFailed.some((page) => page === read));
  const retrying = failed.some((read) => read.isFetching);
  const retry = () => {
    for (const read of failed) void (nextPageFailed.find((page) => page === read)?.fetchNextPage() ?? read.refetch());
  };
  const loadingMore = more.some((read) => read.isFetchingNextPage);
  return (
    <main className="shop-activity" aria-labelledby="shop-activity-title">
      <div className="shop-activity__column">
        <h1 id="shop-activity-title" className="shop-activity__title">
          {listings ? "Import listings" : "Activity"}
        </h1>
        <TabsBar className="shop-activity__filters" variant="pill" label="Activity">
          {FILTERS.map((f, i) => (
            <Tabs
              key={f.id}
              variant="pill"
              label={f.label}
              selected={!listings && filter === f.id}
              // With the listings open no filter is chosen: the first one keeps the tabs within the keyboard's reach.
              tabIndex={listings && i === 0 ? 0 : undefined}
              data-testid={`activity-filter-${f.id}`}
              onClick={() => selectFilter(f.id)}
            />
          ))}
        </TabsBar>
        {listings ? (
          <ImportSection />
        ) : loading && feed.length === 0 ? (
          <div className="shop-activity__feed" role="status" aria-label="Loading activity">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="shop-activity__cardskeleton shop-activity__skeleton" />
            ))}
          </div>
        ) : failed.length > 0 && feed.length === 0 ? (
          <EmptyState
            appearance="shop"
            titleAs="h2"
            data-testid="activity-error"
            icon={<img src={salesEmptyIllustration} alt="" width={138} height={138} />}
            title="We couldn't load your activity"
            subtitle="Try again in a moment."
            actions={
              <Button variant="secondary" size="md" onClick={retry} aria-disabled={retrying || undefined}>
                Try again
              </Button>
            }
          />
        ) : feed.length === 0 ? (
          <EmptyState
            appearance="shop"
            titleAs="h2"
            data-testid={`activity-empty-${filter}`}
            icon={<img src={salesEmptyIllustration} alt="" width={138} height={138} />}
            title="Nothing here... yet!"
            subtitle={EMPTY_BODY[filter]}
            actions={
              <Button variant="secondary" size="md" href={itemsHref} onClick={openItems}>
                Explore Shop
              </Button>
            }
          />
        ) : (
          <>
            {failed.length > 0 ? (
              <Alert
                className="shop-activity__partial"
                tone="warning"
                data-testid="activity-partial"
                control={
                  <Button variant="secondary" size="sm" onClick={retry} aria-disabled={retrying || undefined}>
                    Try again
                  </Button>
                }
              >
                We couldn&apos;t load all of your activity, so some of it may be missing here.
              </Alert>
            ) : null}
            <div className="shop-activity__feed">
              {feed.map((e) => (
                <Entry key={e.id} entry={e} continueOrder={continueOrder} />
              ))}
              {loadingMore ? <div className="shop-activity__cardskeleton shop-activity__skeleton" /> : null}
            </div>
            {more.length > 0 && nextPageFailed.length === 0 ? (
              <div className="shop-activity__more">
                <Button variant="secondary" size="md" onClick={askMore} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
        {listings ? null : <Transactions address={account} />}
      </div>
    </main>
  );
}

export default function ActivityPage() {
  return (
    <EnsureQueryClient>
      <ActivityScreen />
    </EnsureQueryClient>
  );
}
