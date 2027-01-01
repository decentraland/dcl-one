import { hashKey, useQuery, useQueryClient, type QueryKey, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef, type MouseEvent } from "react";
import { useSearchParams } from "react-router";

import { Pager } from "@dcl/one-ui";
import { ITEMS_PAGE_SIZE, itemsPageIndex } from "@shop/discovery/lib/itemsGrid";
import gridPager from "../../discovery/components/GridPager.module.css";
import { pageParams, useScrollTopOnChange } from "../../discovery/navigation";

/** What the keyboard can reach in a card: some lay a second link, out of its reach, over the picture. */
const REACHABLE = 'a[href]:not([tabindex="-1"]), button:not([tabindex="-1"])';

/**
 * "Try again" goes away while the page is read, and keyboard focus with it: whoever pressed it with the keyboard goes on to the
 * first card, or back to it when the page fails again. When the page turns out to be `past` the last one, that is the first card
 * of the one that opens in its place. Under the cards of a page left `short`, it goes on to the last one. For the element that
 * holds them all.
 */
function useFocusAfterRetry(failed: boolean, short: boolean, past: boolean, { isFetching: reading, dataUpdatedAt: read, errorUpdateCount: failures }: Pick<UseQueryResult, "isFetching" | "dataUpdatedAt" | "errorUpdateCount">) {
  const ref = useRef<HTMLDivElement>(null);
  const asked = useRef<"first" | "last" | null>(null);
  useEffect(() => {
    if (reading || past || !asked.current) return;
    const end = asked.current;
    asked.current = null;
    const at = document.activeElement;
    if (at !== null && at !== document.body) return;
    const reachable = ref.current?.querySelectorAll<HTMLElement>(REACHABLE);
    reachable?.[end === "first" ? 0 : reachable.length - 1]?.focus();
  }, [reading, past, read, failures]);
  return {
    ref,
    // A press of the keyboard, or of a screen reader, has no detail.
    onClickCapture: (event: MouseEvent) => {
      asked.current = event.detail !== 0 ? null : failed ? "first" : short ? "last" : null;
    },
  };
}

/**
 * One of the account's lists, a page at a time as the catalogue's: the page is in the address (`?page=2`), and each has a query of
 * its own under `queryKey`. `current` is the page asked for once it is in, `skeletons` how many cards it will have, `failed` that
 * it couldn't be read, `short` that it shows fewer cards than it has because it couldn't be read again, `list` goes on what holds
 * them, and `pager` is the numbers under it. `rowsOf` counts a page's cards, and `leftOf` names those that aren't shown, as what the
 * account sent away: `total` leaves out those of the pages read so far, and a last page with nothing else gives way to the one before.
 */
export function usePagedList<Page extends { total: number }>(queryKey: QueryKey, label: string, read: (page: { first: number; skip: number }) => Promise<Page>, rowsOf: (page: Page) => number, leftOf: (page: Page) => readonly string[]) {
  const [params, setParams] = useSearchParams();
  const page = itemsPageIndex(params);
  const qc = useQueryClient();
  const pageKey = [...queryKey, page];
  const query = useQuery({
    queryKey: pageKey,
    queryFn: () => read({ first: ITEMS_PAGE_SIZE, skip: page * ITEMS_PAGE_SIZE }),
    // While another page of this list is read, the one before says how many items there are. Another list's says nothing here.
    placeholderData: (before, from) => (from && hashKey(from.queryKey.slice(0, -1)) === hashKey(queryKey) ? before : undefined),
  });
  const total = query.data?.total;
  // Pages read with another total are from before or after this one.
  const readPage = (index: number) => {
    const read = qc.getQueryData<Page>([...queryKey, index]);
    return read && read.total === total ? read : undefined;
  };
  let pages = Math.max(1, Math.ceil((total ?? 0) / ITEMS_PAGE_SIZE));
  const away = new Set(Array.from({ length: pages }, (_, index) => readPage(index)).flatMap((read) => (read ? leftOf(read) : [])));
  for (let last = readPage(pages - 1); pages > 1 && last && rowsOf(last) > 0 && leftOf(last).length === rowsOf(last); last = readPage(pages - 1)) pages--;
  const beyond = total !== undefined && page >= pages;
  // The last page can empty while the account is elsewhere (its only item transferred): the one before it opens, once the page
  // itself says so. A count read earlier doesn't: the list may have grown since.
  const past = beyond && query.isSuccess && query.fetchStatus === "idle";
  const pageHash = hashKey(pageKey);
  useEffect(() => {
    if (!past) return;
    // Asked for again, it is read again, however recent this answer is.
    void qc.invalidateQueries({ predicate: (q) => q.queryHash === pageHash, refetchType: "none" });
    setParams(pageParams(params, pages - 1), { replace: true });
  }, [past, pages, params, setParams, qc, pageHash]);
  useScrollTopOnChange(String(page));
  const has = total === undefined || beyond ? undefined : Math.min(total - page * ITEMS_PAGE_SIZE, ITEMS_PAGE_SIZE);
  // A token that left the page (seller/lib/manage-cache.ts) leaves room for the first of the next one, until it is read again.
  const rows = query.data && !query.isPlaceholderData && has !== undefined ? rowsOf(query.data) : undefined;
  const incomplete = rows !== undefined && has !== undefined && rows < has && (query.isError || query.fetchStatus !== "idle");
  // With none of its cards left it is no empty list: it is one that hasn't been read.
  const bare = incomplete && rows === 0;
  // With an answer from before, the error stays while the page is read again: only `isFetching` tells that it is.
  const failed = query.isError && !query.isFetching && (!query.data || beyond || bare);
  const short = query.isError && incomplete && !bare && !query.isFetching;
  return {
    query,
    total: total === undefined ? undefined : total - away.size,
    failed,
    short,
    list: useFocusAfterRetry(failed, short, past, query),
    current: query.isPlaceholderData || beyond || bare ? undefined : query.data,
    skeletons: has,
    pager: past ? null : (
      // A page that couldn't be read has no total: the numbers still lead to the ones before it.
      <Pager variant="catalogue" className={gridPager.pager} page={page} count={Math.max(pages, page + 1)} label={label} onChange={(next) => next !== page && setParams(pageParams(params, next))} />
    ),
  };
}
