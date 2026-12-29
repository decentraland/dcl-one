// from: marketplace@3bf3662f:webapp/src/components/ListPage/ListPage.tsx, ListPage.module.css (header: name,
//       private tag, share and edit/delete; sub-header: description, owner, last updated; the not-found,
//       could-not-load and empty panels, their SVGs vendored from webapp/src/images) and
//       webapp/src/modules/translation/locales/en.json (list_page.*)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { infiniteQueryOptions, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useHref, useLinkClickHandler, useNavigate, useParams } from "react-router";

import {
  Alert,
  Button,
  GeneralDelete,
  GeneralEdit,
  GeneralLeftArrow,
  GeneralLink,
  ShopFavoriteListHead,
  ShopFavoriteListPage,
  ShopFavoriteListState,
  ShopFavoritesGrid,
  ShopLoadMore,
} from "@dcl/one-ui";
import { useCreatorName } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useSeo } from "../../discovery/catalogue-document";
import { shopPath } from "@shop/route-pages";
import { MarketSignIn } from "../../seller/pages/SellerSignIn";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useRefreshFailed } from "@/core/lib/query/useRefreshFailed";
import { fetchCatalogByIds, type FavoriteItem } from "@shop/market/lib/catalog";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { bulkPick, canEditList, fetchListPicks, getList, ListNotAvailableError, listPath, type FavoriteList as List } from "@shop/market/lib/favorites";
import ItemCard from "../components/ItemCard";
import { DeleteList, ListEditor } from "../components/ListEditor";
import { EnsureQueryClient, shortAddr, writeFailureText } from "../components/kit";
import couldNotLoad from "./could-not-load-list.svg?url";
import emptyList from "./empty-list.svg?url";
import notFound from "./list-not-found.svg?url";
import "../../discovery/components/browselayout.css";

const MY_LISTS = `${shopPath("myFavorites")}?tab=lists`;

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  const steps: [number, string][] = [
    [60, "second"],
    [60, "minute"],
    [24, "hour"],
    [30, "day"],
    [12, "month"],
    [Infinity, "year"],
  ];
  let n = s;
  for (const [size, unit] of steps) {
    if (n < size) return n <= 1 && unit === "second" ? "less than a minute ago" : `${n} ${unit}${n === 1 ? "" : "s"} ago`;
    n = Math.floor(n / size);
  }
  return "";
}

/**
 * A read the node refused (the list turned private, was deleted, or the session ended), kept as the query's data rather
 * than its error: a later failed read keeps it, so nothing read before the refusal comes back until a read succeeds.
 */
const REFUSED = { refused: true } as const;
type Refused = typeof REFUSED;
// By shape, not identity: React Query's structural sharing hands back a copy of the stored object.
const refusedRead = (data: unknown): data is Refused =>
  typeof data === "object" && data !== null && "refused" in data && (data as { refused: unknown }).refused === true;

const ITEMS_PER_READ = 100;

/** One read of a list: the items the catalogue knows, how many picks it took (where the next one starts) and the list's size. */
type ItemsPage = { items: FavoriteItem[]; picks: number; total: number };

/** A list's items, newest first. The key names the viewer: who may read a list depends on it. */
export const listItemsQuery = (list: List, viewer: string | null) =>
  infiniteQueryOptions({
    queryKey: ["favorite-list-items", list.id, viewer] as const,
    initialPageParam: 0,
    queryFn: async ({ pageParam }): Promise<ItemsPage | Refused> => {
      let picks: Awaited<ReturnType<typeof fetchListPicks>>;
      try {
        picks = await fetchListPicks(shopClient(), list, viewer, { first: ITEMS_PER_READ, skip: pageParam });
      } catch (error) {
        if (error instanceof ListNotAvailableError) return REFUSED;
        throw error;
      }
      return { items: await fetchCatalogByIds(picks.results.map((p) => p.itemId), shopClient()), picks: picks.results.length, total: picks.total };
    },
    getNextPageParam: (last, pages) => {
      if (refusedRead(last) || last.picks === 0) return undefined;
      const read = pages.reduce((sum, page) => sum + (refusedRead(page) ? 0 : page.picks), 0);
      return read < last.total ? read : undefined;
    },
  });

/** The pages read, or null when the node refused one: then the whole list is refused. */
function readPages(data: InfiniteData<ItemsPage | Refused> | undefined): ItemsPage[] | null {
  const pages = data?.pages.filter((page): page is ItemsPage => !refusedRead(page)) ?? [];
  return pages.length === data?.pages.length ? pages : null;
}

/** One item's removal from the list: running, or failed with its error (a successful one leaves no entry). */
type Removal = { kind: "running"; name: string } | { kind: "failed"; name: string; error: unknown };

/** A read that failed after one that worked: what is on screen stays, with this notice and a retry of the reads alone. */
function RefreshNotice({ onRetry, testId }: { onRetry(): void; testId: string }) {
  return (
    <Alert
      tone="warning"
      title="Couldn't refresh this list"
      data-testid={testId}
      control={
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      What you see may be out of date.
    </Alert>
  );
}

/**
 * The list's items. Its parent mounts one for each list and viewer (its `key`), so a removal's state never carries over
 * to another list or account.
 */
function ListItems({ list, viewer, editable, owner }: { list: List; viewer: string | null; editable: boolean; owner: boolean }) {
  const qc = useQueryClient();
  // Each item's removal on its own, by item key: while it runs, its Remove from list shows its spinner and ignores
  // presses; when it fails, its own alert names it until it is dismissed, pressed again, or the item is gone from a
  // refreshed list, so one item's reply never reports or clears another's.
  const [removals, setRemovals] = useState<Readonly<Record<string, Removal>>>({});
  const itemsPath = shopPath("items");
  const itemsHref = useHref(itemsPath);
  const openItems = useLinkClickHandler<HTMLAnchorElement>(itemsPath);
  const query = listItemsQuery(list, viewer);
  const items = useInfiniteQuery(query);
  const refreshFailed = useRefreshFailed(items);
  // One card per item: a pick that moved onto the next page between two reads comes twice.
  const shown = useMemo(() => {
    const pages = readPages(items.data);
    return pages && [...new Map(pages.flatMap((page) => page.items).map((item) => [item.key, item])).values()];
  }, [items.data]);
  // A refreshed list drops the failures of items it no longer holds (removed after all, or from elsewhere), so one that
  // comes back later shows no stale alert. A removal still running keeps its entry.
  // A failure that lands after such a refresh (the removal still running when the list stopped holding the item) is
  // reconciled the same way, so the effect also follows the removals.
  const fresh = items.isSuccess ? shown : null;
  useEffect(() => {
    if (!fresh) return;
    const held = new Set(fresh.map((item) => item.key));
    setRemovals((all) => {
      const gone = Object.keys(all).filter((key) => all[key]!.kind === "failed" && !held.has(key));
      if (gone.length === 0) return all;
      const next = { ...all };
      for (const key of gone) delete next[key];
      return next;
    });
  }, [fresh, removals]);
  if (items.isPending) return <ShopFavoritesGrid loading loadingLabel="Loading the list…" />;
  // A list the node now refuses (private, deleted, or the session gone) hides what was read before, and its controls,
  // until a read succeeds again.
  if (items.data && !shown)
    return viewer ? (
      <ShopFavoriteListState icon={notFound} title="This list is private or doesn't exist." subtitle="Try with another list." testId="shop-list-unavailable" />
    ) : (
      <div data-testid="shop-list-signin">
        <MarketSignIn />
      </div>
    );
  // Only a list that never loaded is an error page: a refresh that fails keeps the grid, with a notice.
  if (!shown)
    return (
      <ShopFavoriteListState
        icon={couldNotLoad}
        title="Oops! This list couldn't load."
        subtitle="Please try again."
        testId="shop-list-error"
        actions={
          <Button size="md" onClick={() => void items.refetch()}>
            Try again
          </Button>
        }
      />
    );
  const settle = (key: string, next: Removal | null) =>
    setRemovals((all) => {
      const { [key]: _settled, ...rest } = all;
      return next ? { ...rest, [key]: next } : rest;
    });
  const remove = async (item: { key: string; name: string }) => {
    if (removals[item.key]?.kind === "running") return;
    settle(item.key, { kind: "running", name: item.name });
    try {
      await bulkPick(shopClient(), item.key, [], [list.id]);
    } catch (error) {
      settle(item.key, { kind: "failed", name: item.name, error });
      return;
    }
    // Removed: off the grid now, whatever the reads below answer.
    // A refusal read meanwhile stays: a late success never brings the old items back.
    qc.setQueryData(query.queryKey, (read) => {
      const pages = readPages(read);
      if (!read || !pages?.some((page) => page.items.some((other) => other.key === item.key))) return read;
      // The picks after it moved up by one, so the next page starts one earlier.
      const left = pages.map((page) => {
        const kept = page.items.filter((other) => other.key !== item.key);
        return { items: kept, picks: page.picks - (page.items.length - kept.length), total: page.total - 1 };
      });
      return { ...read, pages: left };
    });
    settle(item.key, null);
    // The list's items and header ("Last updated"), and every lists read: My lists' counts and previews, and each
    // item's list memberships. A read that fails here keeps what is shown, with a notice; the removal is not sent again.
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["favorite-list-items", list.id] }),
      qc.invalidateQueries({ queryKey: ["favorite-list", list.id] }),
      qc.invalidateQueries({ queryKey: ["favorite-lists"] }),
    ]);
  };
  const failures = Object.entries(removals).map(([key, removal]) =>
    removal.kind === "failed" ? (
      <Alert
        key={key}
        tone="error"
        title={`Couldn't remove ${removal.name} from this list`}
        data-testid="shop-list-remove-failed"
        control={
          <Button size="sm" variant="secondary" onClick={() => settle(key, null)} aria-label={`Dismiss the alert about ${removal.name}`}>
            Dismiss
          </Button>
        }
      >
        {writeFailureText(removal.error)} If it's still in the list, you can try again.
      </Alert>
    ) : null,
  );
  const notices = (
    <>
      {refreshFailed ? <RefreshNotice onRetry={() => void items.refetch()} testId="shop-list-refresh-failed" /> : null}
      {failures}
    </>
  );
  if (shown.length === 0 && !items.hasNextPage)
    return (
      <>
        {notices}
        {owner || editable ? (
          <ShopFavoriteListState
            icon={emptyList}
            title="You don't have any saved items in this list"
            subtitle="Discover amazing items."
            testId="shop-empty"
            actions={
              <Button href={itemsHref} onClick={openItems} variant="secondary" size="md">
                Explore collectibles
              </Button>
            }
          />
        ) : (
          <ShopFavoriteListState icon={emptyList} title="The list is empty" subtitle="Try with another list." testId="shop-empty" />
        )}
      </>
    );
  return (
    <>
      {notices}
      <ShopFavoritesGrid>
        {shown.map((item) => (
          <ItemCard
            key={item.key}
            item={item}
            action={
              editable
                ? {
                    label: "Remove from list",
                    icon: <GeneralDelete size={20} />,
                    busy: removals[item.key]?.kind === "running",
                    onClick: () => void remove(item),
                  }
                : undefined
            }
          />
        ))}
      </ShopFavoritesGrid>
      {/* Not while the pages are read again: the next one starts where they end. */}
      <ShopLoadMore hasNextPage={items.hasNextPage} isFetching={items.isFetching} isError={items.isFetchNextPageError} onLoadMore={() => void items.fetchNextPage()} />
    </>
  );
}

function Owner({ address }: { address: string }) {
  const name = useCreatorName(address);
  return <Link to={shopPath("account", { address })}>{name || shortAddr(address)}</Link>;
}

function Back() {
  const href = useHref(MY_LISTS);
  const open = useLinkClickHandler<HTMLAnchorElement>(MY_LISTS);
  return (
    <Button square="md" iconOnly variant="translucent" href={href} onClick={open} aria-label="Back to my lists">
      <GeneralLeftArrow size={24} />
    </Button>
  );
}

export function FavoriteListView({ listId }: { listId: string }) {
  const { account } = useShopWallet();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copied, setCopied] = useState(false);
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ["favorite-list", listId, account],
    queryFn: async (): Promise<List | Refused> => {
      try {
        return await getList(shopClient(), listId, account);
      } catch (error) {
        if (!(error instanceof ListNotAvailableError)) throw error;
        // Its items read before the refusal go too, so a list readable again later never draws them.
        qc.removeQueries({ queryKey: ["favorite-list-items", listId] });
        return REFUSED;
      }
    },
    retry: false,
  });
  useSeo({ title: list.data && !refusedRead(list.data) ? list.data.name : "List", noindex: true });

  if (list.isPending) return <ShopFavoritesGrid loading loadingLabel="Loading the list…" />;
  // A list that turned private or was deleted says so, even over a copy read before and through later failed reads,
  // until a read succeeds; any other failed read is an error page only when nothing was read yet, and otherwise a notice
  // over what was.
  if (refusedRead(list.data))
    return account ? (
      <ShopFavoriteListState icon={notFound} titleAs="h1" title="This list is private or doesn't exist." subtitle="Try with another list." testId="shop-list-unavailable" />
    ) : (
      <div data-testid="shop-list-signin">
        <MarketSignIn />
      </div>
    );
  if (list.isError && !list.data) {
    return (
      <ShopFavoriteListState
        icon={couldNotLoad}
        titleAs="h1"
        title="Oops! This list couldn't load."
        subtitle="Please try again."
        testId="shop-list-error"
        actions={
          <Button size="md" onClick={() => void list.refetch()}>
            Try again
          </Button>
        }
      />
    );
  }
  const data = list.data;
  const editable = canEditList(data, account);
  const owner = !!account && data.userAddress.toLowerCase() === account.toLowerCase();
  const shareUrl = typeof window !== "undefined" ? `${window.location.origin}${listPath(data.id)}` : listPath(data.id);
  const copyLink = !data.isPrivate ? (
    <Button
      size="md"
      variant="secondary"
      startIcon={<GeneralLink size={20} />}
      onClick={() => {
        void navigator.clipboard?.writeText(shareUrl).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
    >
      {copied ? "Link copied" : "Copy link"}
    </Button>
  ) : null;
  return (
    <>
      <ShopFavoriteListHead
        back={owner ? <Back /> : undefined}
        name={data.name}
        isPrivate={data.isPrivate}
        description={data.description}
        owner={!owner && data.userAddress ? <Owner address={data.userAddress} /> : undefined}
        updated={data.updatedAt ? timeAgo(data.updatedAt) : undefined}
        actions={
          copyLink || editable ? (
            <>
              {copyLink}
              {editable ? (
                <Button size="md" variant="secondary" startIcon={<GeneralEdit size={20} />} onClick={() => setEditing(true)}>
                  Edit list
                </Button>
              ) : null}
              {editable && owner ? (
                <Button size="md" variant="outline" tone="danger" startIcon={<GeneralDelete size={20} />} onClick={() => setDeleting(true)}>
                  Delete list
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      />
      {editing ? <ListEditor list={data} onCancel={() => setEditing(false)} onSaved={() => setEditing(false)} /> : null}
      {deleting ? <DeleteList list={data} onClose={() => setDeleting(false)} onDeleted={() => navigate(MY_LISTS)} /> : null}
      {list.isError ? <RefreshNotice onRetry={() => void list.refetch()} testId="shop-list-head-refresh-failed" /> : null}
      <ListItems key={`${data.id}:${account ?? ""}`} list={data} viewer={account} editable={editable} owner={owner} />
    </>
  );
}

export default function FavoriteList() {
  const { listId } = useParams();
  return (
    <EnsureQueryClient>
      <ShopFavoriteListPage>
        {listId ? (
          <FavoriteListView listId={listId} />
        ) : (
          <ShopFavoriteListState icon={notFound} titleAs="h1" title="This list is private or doesn't exist." subtitle="Try with another list." testId="shop-list-unavailable" />
        )}
      </ShopFavoriteListPage>
    </EnsureQueryClient>
  );
}
