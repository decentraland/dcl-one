// from: shop@2d3bf62:app/src/pages/MyFavorites.tsx, app/src/pages/MyFavorites.styles.ts,
//       app/src/components/EmptyState/EmptyState.tsx (favorites-empty.svg vendored from app/src/assets/empty);
//       marketplace@3bf3662f:webapp/src/components/ListsPage (the signed-in "My lists" tab, which upstream Shop lacks)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useHref, useLinkClickHandler, useNavigate, useSearchParams } from "react-router";

import {
  Button,
  ChromeLink,
  GeneralAdd,
  GeneralEntityList,
  listsCount,
  savedItemsCount,
  ShopFavoriteLists,
  ShopFavoritesView,
  ShopSavedItems,
  ShopThumbnailImage,
  useThumbnailPublicBase,
  type ShopCollectionMosaicCell,
} from "@dcl/one-ui";
import { publicThumbnail } from "@web-core/thumbnail";
import SuggestedForYouRow from "../../discovery/components/SuggestedForYouRow";
import { useSeo } from "../../discovery/catalogue-document";
import { shopPath } from "@shop/route-pages";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchCatalogByIds } from "@shop/market/lib/catalog";
import { fetchLists, type FavoriteList } from "@shop/market/lib/favorites";
import { shopFavorites, useFavorites } from "../store/favorites";
import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import ItemCard from "../components/ItemCard";
import { ListEditor } from "../components/ListEditor";
import SaveToLists from "../components/SaveToLists";
import { EnsureQueryClient, LoadFailure } from "../components/kit";
import "../../discovery/components/browselayout.css";

const PAGE_SIZE = 24;

const SUGGESTED_EXCLUDE_CAP = 20;

const TITLE = "My Favorites";
const SUGGESTED_TITLE = "More like what you saved";

function SavedItems({ lists }: { lists: boolean }) {
  const { items, status, error } = useFavorites();
  const itemsPath = shopPath("items");
  const itemsHref = useHref(itemsPath);
  const openItems = useLinkClickHandler<HTMLAnchorElement>(itemsPath);
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [picking, setPicking] = useState<{ key: string; name: string } | null>(null);
  const list = useMemo(() => Object.values(items), [items]);
  const exclude = useMemo(() => list.slice(0, SUGGESTED_EXCLUDE_CAP).map((item) => item.key), [list]);

  if (status === "error") return <LoadFailure error={error} what="Your favorites" onRetry={() => shopFavorites.retry()} />;
  return (
    <>
      <ShopSavedItems
        count={list.length}
        loading={status === "loading"}
        updateFailed={!!error}
        hasMore={status !== "loading" && visible < list.length}
        onLoadMore={() => setVisible((v) => v + PAGE_SIZE)}
        exploreHref={itemsHref}
        onExplore={openItems}
        suggestions={<SuggestedForYouRow title={SUGGESTED_TITLE} exclude={list.length ? exclude : undefined} />}
      >
        {list.slice(0, visible).map((item) => (
          <ItemCard
            key={item.key}
            item={item}
            saved
            onToggleSave={() => shopFavorites.toggle(item)}
            action={lists ? { label: "Add to list", icon: <GeneralEntityList size={20} />, onClick: () => setPicking({ key: item.key, name: item.name }) } : undefined}
          />
        ))}
      </ShopSavedItems>
      {picking && <SaveToLists itemKey={picking.key} itemName={picking.name} onClose={() => setPicking(null)} />}
    </>
  );
}

/** Up to four of each list's items, read in one request: the pictures its card shows. */
function useListPreviews(lists: readonly FavoriteList[]) {
  const thumbnailBase = useThumbnailPublicBase();
  const ids = useMemo(() => [...new Set(lists.flatMap((l) => l.previewOfItemIds.slice(0, 4)))], [lists]);
  const items = useQuery({ queryKey: ["favorite-list-previews", ids], queryFn: () => fetchCatalogByIds(ids, shopClient()), enabled: ids.length > 0, staleTime: 60_000 });
  const found = new Map((items.data ?? []).map((item) => [item.key.toLowerCase(), item]));
  // Only the items the catalogue returned with a picture: an item it no longer has, or has without one, leaves no
  // blank cell, and a list with none of them draws the lists mark.
  return (list: FavoriteList): ShopCollectionMosaicCell[] =>
    list.previewOfItemIds.slice(0, 4).flatMap((id) => {
      const item = found.get(id.toLowerCase());
      if (!item?.thumbnail) return [];
      const picture = <ShopThumbnailImage src={publicThumbnail(item.thumbnail, 320, thumbnailBase)} fallbackSrc={item.thumbnail} alt="" loading="lazy" decoding="async" />;
      return [{ id, rarity: item.rarity, picture }];
    });
}

export function ListsOverview({ lists, onCreate }: { lists: ReturnType<typeof useOwnLists>; onCreate: () => void }) {
  const previews = useListPreviews(lists.own);
  return (
    <ShopFavoriteLists
      onCreate={onCreate}
      loading={lists.query.isPending}
      error={lists.query.isError ? <LoadFailure error={lists.query.error} what="Your lists" onRetry={() => void lists.query.refetch()} /> : null}
      linkComponent={ChromeLink}
      rows={lists.own.map((list) => ({ ...list, href: shopPath("favoriteList", { listId: list.id }), previews: previews(list) }))}
    />
  );
}

/** The account's own lists, newest change first; the default list is the Saved items tab. */
function useOwnLists(account: string | null, enabled: boolean) {
  const query = useQuery({
    queryKey: ["favorite-lists", account],
    queryFn: () => fetchLists(shopClient(), { first: 100, sortBy: "updatedAt", sortDirection: "desc" }),
    enabled: enabled && !!account,
  });
  const own = useMemo(() => (query.data?.results ?? []).filter((l) => !l.isDefaultList), [query.data]);
  return { query, own };
}

/** The page's reads run below its query client: a host may mount it without one. */
export default function MyFavorites() {
  return (
    <EnsureQueryClient>
      <MyFavoritesPage />
    </EnsureQueryClient>
  );
}

function MyFavoritesPage() {
  const { account } = useShopWallet();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  // The lists tab: anyone signed in, with the rollout on (market/access-rule.ts `everyone`).
  const marketplace = useMarketplace("everyone");
  const tab = params.get("tab") === "lists" && account && marketplace ? "lists" : "saved";
  const [creating, setCreating] = useState(false);
  const favorites = useFavorites();
  const lists = useOwnLists(account, tab === "lists");
  useSeo({ title: TITLE, noindex: true });
  useEffect(() => {
    shopFavorites.reloadFor(account);
  }, [account]);
  const hasTabs = !!account && marketplace;
  const savedCount = Object.keys(favorites.items).length;
  const count =
    tab === "lists"
      ? lists.query.isSuccess
        ? listsCount(lists.own.length)
        : undefined
      : favorites.status === "loading" || favorites.status === "error"
        ? undefined
        : savedItemsCount(savedCount);
  return (
    <>
      <ShopFavoritesView
        tab={tab}
        count={count}
        onTabChange={hasTabs ? (next) => setParams(next === "lists" ? { tab: "lists" } : {}, { replace: true }) : undefined}
        action={
          tab === "lists" && lists.own.length > 0 ? (
            <Button size="md" startIcon={<GeneralAdd size={20} />} onClick={() => setCreating(true)}>
              Create a list
            </Button>
          ) : undefined
        }
      >
        {tab === "lists" && account ? <ListsOverview lists={lists} onCreate={() => setCreating(true)} /> : <SavedItems lists={hasTabs} />}
      </ShopFavoritesView>
      {creating && <ListEditor onCancel={() => setCreating(false)} onSaved={(list) => navigate(shopPath("favoriteList", { listId: list.id }))} />}
    </>
  );
}
