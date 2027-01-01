// from: shop@94584a5c:app/src/hooks/{useStore,useCreatorSales,useImportable}.ts,
//       shop@053885fd:app/src/hooks/useStoreStats.ts, app/src/pages/MyStore.tsx (useSalesPage, the owners, royalties
//       and rates reads)
// The seller pages' reads, as react-query hooks over the seller libraries. Builder reads are signed with
// the session's own identity (the host's), never another account's.

import type { StoreDown } from "@dcl/one-ui/apps/shop/store";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { type ShopSigner } from "@shop/api/signer";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { CONFIRMED_FOR_MS, FIRST_READ_MS, forgetItemsListed, LAST_READ_MS, useDiscountsEnded, useItemsListed } from "../market/lib/confirmed-sales";
import { fetchFavoriteStats } from "../market/lib/favoriteStats";
import { fetchTrade, type Trade } from "../market/lib/trades";
import { fetchPublishableItems } from "@shop/market/publishableInventory";
import { builderInventoryReads } from "./lib/builder";
import { fetchCollectionSaleState, type CollectionSaleState, type PublishableItem } from "@shop/market/collections";
import { fetchCreatorSales, type CreatorSale } from "./lib/coupons";
import { fetchImportable } from "./lib/import";
import { countSales, fetchSalesPage, fetchSalesSummary, fetchSellerSales, weiOf, type SaleRow } from "@shop/market/sales";
import { fetchManaUsdRates, type RateBook } from "@shop/market/manaUsd";
import { fetchRoyalties, fetchTopOwners, TopOwnersUnavailableError, type TopOwnersSort } from "@shop/market/storeAudience";
import { comparisonRange, resolveRange, type CompareMode, type ResolvedRange } from "@shop/market/storeRange";
import type { ColumnSort } from "@shop/market/tableSort";
import { toSaleableCollections } from "@shop/market/saleableCollections";
import { collectorsOf, daysSinceLastSale, deltaOf, deltaOfWei, topBuyers } from "@shop/market/storeMetrics";
import { buildStoreStats, type StoreStats } from "@shop/market/storeStats";
import { fetchPublicCatalogue, withMissingCollections } from "@shop/market/storeCatalogue";
import { fetchStore } from "./lib/store";
import { identitySigner } from "@web-core/auth/shopRequest";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { isWaited, saleOf, useSaleChanges } from "@/data/lib/shop/sale-changes";

/** The Shop signer for the signed-in account's own identity; null when signed out or expired. */
export function useSellerSigner(): ShopSigner | null {
  const { host } = useShopWallet();
  return useMemo(() => identitySigner(host?.identity ?? null), [host?.identity]);
}

/** The Builder's published items of `address`, sold out ones too: what the put-on-sale and issue dialogs open on. */
export function useCreations(address: string | null) {
  const signer = useSellerSigner();
  return useQuery({
    queryKey: ["store-catalogue", address],
    enabled: !!address && !!signer,
    queryFn: () => fetchPublishableItems(address!, builderInventoryReads({ signer: signer!, includeSoldOut: true })),
  });
}

export function useStore(address?: string | null) {
  return useQuery({ queryKey: ["store", address?.toLowerCase()], enabled: !!address, staleTime: 5 * 60_000, queryFn: () => fetchStore(address!) });
}

export function useCreatorSales(address: string | null | undefined, enabled = true) {
  const ended = useDiscountsEnded();
  // One ended here is over for good, whatever an older answer says; any other end is the server's to tell.
  const select = useCallback(
    (sales: CreatorSale[]) =>
      sales.map((sale) =>
        (sale.status === "active" || sale.status === "scheduled") && ended.some((d) => d.id === sale.id && d.account === sale.signer.toLowerCase()) ? { ...sale, status: "cancelled" as const } : sale,
      ),
    [ended],
  );
  return useQuery({
    queryKey: ["creator-sales", address?.toLowerCase()],
    queryFn: () => fetchCreatorSales(address!),
    select,
    enabled: !!address && enabled,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useImportable(address: string | null | undefined) {
  return useQuery({ queryKey: ["importable", address], queryFn: () => fetchImportable(address!), enabled: !!address, staleTime: 5 * 60_000, retry: false });
}

type SaleStates = Record<string, CollectionSaleState>;
const NO_STATES: SaleStates = {};
/** On sale for Credits. An old listing in MANA that is still read isn't the one made here. */
const inCredits = (state: CollectionSaleState | undefined): boolean => !!state?.isOnSale && !state.manaWei;

/** Whether the Shop says the listing is over: taken down, in any tab, or sold out. One it can't tell of isn't. */
export async function listingOver({ tradeId }: { tradeId: string }): Promise<boolean> {
  const trade: (Trade & { status?: string }) | null = await fetchTrade(tradeId).catch(() => null);
  return trade?.status === "cancelled" || trade?.status === "sold";
}

/**
 * The items' sale state with what `address` put on sale here and the reads don't have yet. Its collections are read again
 * until they do or the listing is over, more and more apart, and then `readAll` once. For what is shown only: nothing may be done on its word.
 */
function useWithListedHere(address: string | null, read: SaleStates | undefined, readAll: () => Promise<unknown>): SaleStates {
  const listed = useItemsListed();
  const states = read ?? NO_STATES;
  const mine = useMemo(() => listed.filter((i) => i.account === address?.toLowerCase()), [listed, address]);
  const waiting = useMemo(() => mine.filter((i) => !inCredits(states[`${i.contractAddress}-${i.itemId}`])), [mine, states]);
  const latest = useRef({ waiting, readAll });
  latest.current = { waiting, readAll };
  useEffect(() => {
    forgetItemsListed(mine.filter((i) => !waiting.includes(i)));
  }, [mine, waiting]);
  const pending = waiting.map((i) => `${i.contractAddress}-${i.itemId}-${i.at}`).join();
  useEffect(() => {
    if (!pending) return;
    let wait = FIRST_READ_MS;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      timer = setTimeout(async () => {
        const asked = latest.current.waiting;
        const old = asked.filter((i) => Date.now() - i.at >= CONFIRMED_FOR_MS);
        if (old.length > 0) return forgetItemsListed(old);
        const has = async (collection: string) => {
          const its = await fetchCollectionSaleState(collection, shopClient()).catch(() => NO_STATES);
          return asked.some((i) => i.contractAddress === collection && inCredits(its[i.itemId]));
        };
        const [found, over] = await Promise.all([Promise.all([...new Set(asked.map((i) => i.contractAddress))].map(has)), Promise.all(asked.map(listingOver))]);
        if (!live) return;
        if (over.includes(true)) return forgetItemsListed(asked.filter((_, i) => over[i]));
        if (found.includes(true)) await latest.current.readAll();
        if (!live) return;
        wait = Math.min(wait * 2, LAST_READ_MS);
        later();
      }, wait);
    };
    later();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [pending]);
  return useMemo(() => {
    if (waiting.length === 0) return states;
    return { ...states, ...Object.fromEntries(waiting.map((i) => [`${i.contractAddress}-${i.itemId}`, { isOnSale: true, priceCredits: i.priceCredits, tradeId: i.tradeId }])) };
  }, [states, waiting]);
}

/**
 * Reads again, while the Shop doesn't have yet what `address` did in Create, the collections it was done in, more and more apart
 * and only with this tab in view, and then `readAll` once. What is shown is still what the Shop answers.
 */
function useAgainAfterCreate(address: string | null, collections: string[], read: { states: SaleStates; unreadable: Set<string> } | undefined, readAll: () => Promise<unknown>): void {
  const changes = useSaleChanges();
  const waiting = changes.flatMap((change) => {
    const contract = change.account === address?.toLowerCase() && collections.find((c) => c.toLowerCase() === change.contractAddress);
    const has = !read || (!read.unreadable.has(change.contractAddress) && saleOf(read.states[`${contract}-${change.itemId}`]) === change.sale);
    return contract && !has ? [{ ...change, contract }] : [];
  });
  useQuery({
    queryKey: ["store-sale-changes", address, waiting.map((c) => `${c.contract}-${c.itemId}-${c.at}`)],
    enabled: waiting.length > 0,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => waiting.some(isWaited) && Math.min(FIRST_READ_MS * 2 ** Math.max(state.dataUpdateCount - 1, 0), LAST_READ_MS),
    queryFn: async () => {
      if (document.hidden || !waiting.some(isWaited)) return false;
      const contracts = [...new Set(waiting.map((c) => c.contract))];
      const states = await Promise.all(contracts.map((contract) => fetchCollectionSaleState(contract, shopClient()).catch(() => null)));
      const found = waiting.some((c) => {
        const its = states[contracts.indexOf(c.contract)];
        return !!its && saleOf(its[c.itemId]) === c.sale;
      });
      if (found) await readAll();
      return found;
    },
  });
}

export type StorePeriod = "7d" | "30d" | "all";
const EMPTY_SAVES = new Map<string, number>();
const PUBLIC_CATALOGUE_TIMEOUT_MS = 6_000;
const EMPTY_ROWS: SaleRow[] = [];

/** A read that failed and has nothing to show, also while it is tried again: it goes back to loading then, and the page must not. */
export const down = (query: { data: unknown; errorUpdateCount: number }): boolean => query.data === undefined && query.errorUpdateCount > 0;

/** The reads the seller's sales figures come from, by the first entry of their keys. */
const SALES_READS = new Set<unknown>(["store-sales", "store-sales-page", "store-sales-compare", "store-summary", "store-summary-previous", "store-mints", "store-royalties"]);

/** A plain period as the range the reads take, pinned to today's day boundaries. */
export function periodRange(period: StorePeriod, now = Date.now()): ResolvedRange {
  return resolveRange({ key: period }, now);
}

/**
 * Upstream `useStoreStats`: the reads the store dashboard runs over a period, composed into one figure set, and
 * the same figures one period earlier so every one of them can say which way it is going.
 */
export function useStoreStats(address: string | null, range: ResolvedRange) {
  const signer = useSellerSigner();
  const queryClient = useQueryClient();
  const { days, from, to: now } = range;
  const period = [from ?? null, now];

  const sales = useQuery({ queryKey: ["store-sales", address, ...period], enabled: !!address, queryFn: ({ signal }) => fetchSellerSales({ seller: address!, from, to: now }, { signal, sleep: defaultSleep }, shopClient()) });
  const summary = useQuery({ queryKey: ["store-summary", address, ...period], enabled: !!address, retry: false, queryFn: () => fetchSalesSummary({ seller: address!, from, to: now }, shopClient()) });
  // Skipped for all time, which has nothing before it to compare against.
  const before = comparisonRange(range, "previous");
  const previous = useQuery({
    queryKey: ["store-summary-previous", address, ...period],
    enabled: !!address && before != null,
    retry: false,
    queryFn: () => fetchSalesSummary({ seller: address!, from: before!.from, to: before!.to }, shopClient()),
  });
  const mints = useQuery({ queryKey: ["store-mints", address, ...period], enabled: !!address, queryFn: () => countSales({ seller: address!, from, to: now, type: "mint" }, shopClient()) });
  const builderCatalogue = useCreations(address);
  // Fail-soft and bounded: the Builder's catalogue is enough to run the page, this only fills the collections it
  // missed, so a slow or failing feed must not hold the page or replace it with an error.
  const publicCatalogue = useQuery({
    queryKey: ["store-public-catalogue", address],
    enabled: !!address && !!signer,
    retry: false,
    // The deadline cancels the read itself, not only the wait for it: a late page must not start the next one.
    queryFn: async ({ signal }) => {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), PUBLIC_CATALOGUE_TIMEOUT_MS);
      const stop = () => deadline.abort();
      signal.addEventListener("abort", stop);
      try {
        return { items: await fetchPublicCatalogue(address!, shopClient(), deadline.signal), failed: false };
      } catch {
        // A failure anywhere cancels what is still in flight before the timer goes.
        deadline.abort();
        return { items: [] as PublishableItem[], failed: true };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
    },
  });
  const catalogue = useMemo(() => {
    if (!builderCatalogue.data || publicCatalogue.isPending) return { data: undefined };
    return { data: withMissingCollections(builderCatalogue.data, publicCatalogue.data?.items ?? []) };
  }, [builderCatalogue.data, publicCatalogue.isPending, publicCatalogue.data]);
  const addresses = useMemo(() => [...new Set((catalogue.data ?? []).map((item) => item.contractAddress))], [catalogue.data]);
  const saleState = useQuery({
    queryKey: ["store-sale-state", address, addresses],
    enabled: addresses.length > 0,
    queryFn: async () => {
      const settled = await Promise.allSettled(addresses.map((ca) => fetchCollectionSaleState(ca, shopClient())));
      const states: Record<string, CollectionSaleState> = {};
      const unreadable = new Set<string>();
      settled.forEach((result, i) => {
        const ca = addresses[i]!;
        if (result.status === "rejected") {
          unreadable.add(ca.toLowerCase());
          return;
        }
        for (const [itemId, state] of Object.entries(result.value)) states[`${ca}-${itemId}`] = state;
      });
      return { states, unreadable };
    },
  });
  const shownState = useWithListedHere(address, saleState.data?.states, saleState.refetch);
  useAgainAfterCreate(address, addresses, saleState.data, saleState.refetch);
  const saves = useQuery({
    queryKey: ["store-saves", addresses, (catalogue.data ?? []).length],
    enabled: (catalogue.data ?? []).length > 0,
    queryFn: async () => {
      const keys = (catalogue.data ?? []).map((item) => `${item.contractAddress.toLowerCase()}-${item.blockchainItemId}`);
      const settled = await Promise.allSettled(keys.map(async (key) => [key, (await fetchFavoriteStats(key)).count] as const));
      const counts = new Map<string, number>();
      for (const outcome of settled) if (outcome.status === "fulfilled") counts.set(outcome.value[0], outcome.value[1]);
      return counts;
    },
  });

  const stats = useMemo<StoreStats | null>(() => {
    if (!catalogue.data) return null;
    return buildStoreStats({
      rows: sales.data?.rows ?? null,
      total: sales.data?.total ?? null,
      truncated: !!sales.data?.truncated,
      mints: mints.data ?? null,
      summary: summary.data ?? null,
      catalogue: catalogue.data,
      saleState: shownState,
      unreadable: saleState.data?.unreadable,
      days,
      now,
    });
  }, [catalogue.data, sales.data, mints.data, summary.data, saleState.data, shownState, days, now]);

  const statusUnread = !!saleState.data?.unreadable.size;
  const collectionsUnread = !!publicCatalogue.data?.failed;
  const salesDown: StoreDown | null = !down(sales) && !down(summary) ? null : statusUnread || collectionsUnread ? "store" : down(sales) && down(summary) ? "sales" : "some-sales";

  // Only the Builder's collections: one it did not return has none of the Builder state a discount needs.
  const saleable = useMemo(() => toSaleableCollections(builderCatalogue.data ?? [], saleState.data?.states), [builderCatalogue.data, saleState.data]);

  const trend = useMemo(() => {
    const rows = sales.data?.rows;
    const against = previous.data;
    return {
      collectors: rows ? collectorsOf(rows) : null,
      buyers: rows ? topBuyers(rows) : null,
      quietDays: rows ? daysSinceLastSale(rows, now) : null,
      sold: against && summary.data ? deltaOf(summary.data.total, against.total) : null,
      earnings: against && summary.data ? deltaOfWei(weiOf(summary.data.earnedWei), weiOf(against.earnedWei)) : null,
      royalties: against && summary.data ? deltaOf(summary.data.royalties.resales, against.royalties.resales) : null,
    };
  }, [sales.data, summary.data, previous.data, now]);

  return {
    stats,
    trend,
    saves: saves.data ?? EMPTY_SAVES,
    /** The period's own sales rows, for the chart: the same read the tables are built from. Null when they could not be read. */
    sales: { rows: sales.data?.rows ?? null, truncated: !!sales.data?.truncated, isFetching: sales.isFetching },
    /** The previous window's earnings in dollars, for the delta when the page is written in dollars. */
    previousEarnedUsd: previous.data?.earnedUsd != null ? Number(previous.data.earnedUsd) : null,
    saleable,
    catalogue: catalogue.data ?? null,
    /** The Builder's own items: the only ones with an established write target (issue, list, reward). */
    builderCatalogue: builderCatalogue.data ?? null,
    saleState: saleState.data?.states ?? {},
    needsSigner: !signer,
    // The summary counts, so the page does not declare itself ready on the row-derived fallback and then rewrite
    // every headline figure a beat later; its error does not, since the rows still make a working page.
    isLoading: builderCatalogue.isLoading || (!!builderCatalogue.data && publicCatalogue.isPending) || (sales.isLoading && !down(sales)) || (summary.isLoading && !down(summary)),
    // Only the catalogue's: without the sales the collections and items still make a page, which says what it lacks.
    error: builderCatalogue.error ?? null,
    /** What could not be read when sales could not: only them, some of them, or the items' status or collections too. Null when no sales are missing. */
    salesDown,
    salesRetrying: sales.isFetching || summary.isFetching || (statusUnread && saleState.isFetching) || (collectionsUnread && publicCatalogue.isFetching),
    /** Reads the sales again, wherever this page shows them, and what else of the Shop's could not be read with them. */
    refetchSales: () => {
      if (statusUnread) void saleState.refetch();
      if (collectionsUnread) void publicCatalogue.refetch();
      void queryClient.refetchQueries({ type: "active", predicate: ({ queryKey }) => SALES_READS.has(queryKey[0]) && queryKey[1] === address });
    },
    refetch: () => {
      void builderCatalogue.refetch();
      void publicCatalogue.refetch();
      void sales.refetch();
      void summary.refetch();
      void saleState.refetch();
    },
  };
}

/**
 * Keeps the previous page on screen while the next one of the same list loads, so a paged table does not blink
 * empty. A list for another account or period starts empty instead: its old rows would sit under the new period.
 * The first `listKeyLength` entries of a query key name the list; the rest only the page.
 */
function samePagedList<T>(listKeyLength: number) {
  return (previous: T | undefined, previousQuery: { queryKey: readonly unknown[] } | undefined, queryKey: readonly unknown[]): T | undefined =>
    previousQuery && previousQuery.queryKey.slice(0, listKeyLength).every((part, i) => part === queryKey[i]) ? previous : undefined;
}

/** One page of the seller's sales over a period, how many pages there are, and whether the read is still out or failed. */
export function useStoreSalesPage(address: string | null, range: ResolvedRange, page: number, perPage: number) {
  const queryKey = ["store-sales-page", address, range.from ?? null, range.to, perPage, page] as const;
  const keep = samePagedList<Awaited<ReturnType<typeof fetchSalesPage>>>(5);
  const query = useQuery({
    queryKey,
    enabled: !!address,
    placeholderData: (previous, previousQuery) => keep(previous, previousQuery, queryKey),
    queryFn: () => fetchSalesPage({ seller: address!, from: range.from, to: range.to }, { first: perPage, skip: page * perPage }, shopClient()),
  });
  const total = query.data?.total ?? 0;
  return {
    rows: query.data?.rows ?? EMPTY_ROWS,
    total,
    pages: Math.ceil(total / perPage),
    isPending: query.isPending,
    isError: query.isError,
    /** It failed with no page to show, also while it is read again. */
    down: down(query),
    refetch: () => void query.refetch(),
  };
}

/** The sales of the window the chart compares the period against; null while there is none. */
export function useStoreComparison(address: string | null, range: ResolvedRange, mode: CompareMode, enabled = true) {
  const against = comparisonRange(range, mode);
  const query = useQuery({
    queryKey: ["store-sales-compare", address, against?.from ?? null, against?.to ?? null],
    enabled: enabled && !!address && !!against,
    queryFn: ({ signal }) => fetchSellerSales({ seller: address!, from: against!.from, to: against!.to }, { signal, sleep: defaultSleep }, shopClient()),
  });
  return query.data ? { rows: query.data.rows, truncated: query.data.truncated, isFetching: query.isFetching } : null;
}

const EMPTY_RATES: RateBook = new Map();

/**
 * The daily closes behind every dollar figure, read only once the creator asks for dollars, and wide enough for the
 * chart's year-over-year line; the server has nothing before the feed started in July 2021.
 */
export function useManaUsdRates(range: ResolvedRange, enabled: boolean) {
  const from = (range.from ?? Date.parse("2021-07-08T00:00:00Z")) - Math.max(400, (range.days ?? 0) + 31) * 86_400_000;
  const query = useQuery({
    queryKey: ["mana-usd-rates", from, range.to],
    enabled,
    staleTime: 60 * 60_000,
    queryFn: () => fetchManaUsdRates(from, range.to, shopClient()),
  });
  return { book: query.data ?? EMPTY_RATES, isFetching: query.isFetching, isError: query.isError };
}

/** Who holds the store's items now, ranked and paged on the server; the list can run to thousands. */
export function useTopOwners(address: string | null, sort: ColumnSort<TopOwnersSort>, page: number, perPage: number, enabled = true) {
  return useQuery({
    queryKey: ["store-top-owners", address, sort.key, sort.dir, page, perPage],
    enabled: enabled && !!address,
    // Holders change slowly.
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    retry: (count, error) => !(error instanceof TopOwnersUnavailableError && error.tooLarge) && count < 1,
    queryFn: () => fetchTopOwners(address!, { sortBy: sort.key, orderDirection: sort.dir, first: perPage, skip: page * perPage }, shopClient()),
  });
}

/** Each resale of the creator's items in the period and the royalty it paid, read only once the list is opened. */
export function useStoreRoyalties(address: string | null, range: ResolvedRange, page: number, perPage: number, enabled: boolean) {
  const queryKey = ["store-royalties", address, range.from ?? null, range.to, perPage, page] as const;
  const keep = samePagedList<Awaited<ReturnType<typeof fetchRoyalties>>>(5);
  return useQuery({
    queryKey,
    enabled: enabled && !!address,
    placeholderData: (previous, previousQuery) => keep(previous, previousQuery, queryKey),
    queryFn: () => fetchRoyalties({ creator: address!, from: range.from, to: range.to, first: perPage, skip: page * perPage }, shopClient()),
  });
}
