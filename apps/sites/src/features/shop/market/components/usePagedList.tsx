import { hashKey, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";
import { useSearchParams } from "react-router";

import { Pager } from "@dcl/one-ui";
import { ITEMS_PAGE_SIZE, itemsPageIndex } from "@shop/discovery/lib/itemsGrid";
import gridPager from "../../discovery/components/GridPager.module.css";
import { pageParams, useScrollTopOnChange } from "../../discovery/navigation";

/**
 * One of the account's lists, a page at a time as the catalogue's: the page is in the address (`?page=2`), and each has a query of
 * its own under `queryKey`. `current` is the page asked for once it is in, `skeletons` how many cards it will have, `failed` that
 * it couldn't be read, `pager` the numbers that go under them.
 */
export function usePagedList<Page extends { total: number }>(queryKey: QueryKey, label: string, read: (page: { first: number; skip: number }) => Promise<Page>) {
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
  const pages = Math.max(1, Math.ceil((total ?? 0) / ITEMS_PAGE_SIZE));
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
  return {
    query,
    total,
    failed: query.isError && (!query.data || beyond),
    current: query.isPlaceholderData || beyond ? undefined : query.data,
    skeletons: total === undefined || beyond ? undefined : Math.min(total - page * ITEMS_PAGE_SIZE, ITEMS_PAGE_SIZE),
    pager: past ? null : (
      // A page that couldn't be read has no total: the numbers still lead to the ones before it.
      <Pager variant="catalogue" className={gridPager.pager} page={page} count={Math.max(pages, page + 1)} label={label} onChange={(next) => next !== page && setParams(pageParams(params, next))} />
    ),
  };
}
