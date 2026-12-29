import type { InfiniteData, UseInfiniteQueryResult } from "@tanstack/react-query";
import type { MouseEvent, ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import {
  CreationCard as CreationView,
  ProfileLoadMore as LoadMore,
  type CollectibleLinkProps,
  type CollectiblesState,
  type FocusRows,
  Button,
  type ShopCardCreator,
  type ShopCardLinkProps,
  profileCopy,
  type ProfileCopy,
} from "@dcl/one-ui";

import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { MemberProfiles } from "@/data/lib/catalyst/social/member-profiles";
import { assetPage } from "@/core/lib/shop/redirects";
import { resalePayment } from "@/data/lib/catalyst/marketplace/index";
import type { CollectiblePage, ProfileCreation } from "@/data/lib/catalyst/marketplace/profile-collectibles";
import { useEthereumResale } from "@/data/lib/shop/ethereum-resale";
import { useResalesHere } from "@/data/lib/shop/marketplace-access";

export function itemCreator(address?: string, profiles?: MemberProfiles): ShopCardCreator | undefined {
  if (!address) return undefined;
  const profile = profiles?.[address];
  return {
    name: profile?.name || shortAddress(address),
    picture: profile?.picture ?? undefined,
  };
}

export type CollectiblesQuery<T> = UseInfiniteQueryResult<InfiniteData<CollectiblePage<T>>, Error>;

/** Opening an item or token is a client navigation, loaded on hover or focus. */
export function CollectibleLink({ to, ...props }: CollectibleLinkProps) {
  return <Link to={to} prefetch="intent" {...props} />;
}

/**
 * Every loaded page's rows, once each. A row can repeat across pages when a newer one shifts the
 * catalogue's offsets between two reads.
 */
export function loadedRows<T extends { id: string }>(data: InfiniteData<CollectiblePage<T>>): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const page of data.pages) {
    for (const row of page.items) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

/** Whether the catalogue sent any row at all, so no row shown means none could be read, not an empty list. */
export function receivedAny(data: InfiniteData<CollectiblePage<unknown>>): boolean {
  return data.pages.some((page) => page.received > 0);
}

/** How many the catalogue holds, as the latest page reports it. */
export function catalogueTotal(data: InfiniteData<CollectiblePage<unknown>>): number {
  return data.pages[data.pages.length - 1]?.total ?? 0;
}

export function loadMore<T>(query: CollectiblesQuery<T>, noun: string, onRequest: () => void): ReactNode {
  const fetching = query.isFetchingNextPage;
  if (!query.hasNextPage && !fetching) return null;
  return (
    <LoadMore
      noun={noun}
      fetching={fetching}
      failed={query.isFetchNextPageError && !fetching}
      onRequest={() => {
        onRequest();
        void query.fetchNextPage();
      }}
    />
  );
}
/** Try again for a read that ended without rows to show: read every loaded page again. */
function tryAgain<T>(query: CollectiblesQuery<T>, focus: FocusRows, label: string): ReactNode {
  return (
    <Button
      variant="secondary"
      size="md"
      // A refetch with data already read keeps the query a success: the button shows it is working.
      loading={query.isFetching}
      onClick={() => {
        focus.retryAgain();
        void query.refetch();
      }}
    >
      {label}
    </Button>
  );
}

type ListText = Pick<ProfileCopy["screens"], "loadingList" | "readingAgain" | "retryFailed"> & {
  tryAgain: string;
};

/** The shared list lines in the copy's language, for `unreadyState`. */
export function listText(copy: ProfileCopy): ListText {
  const { loadingList, readingAgain, retryFailed } = copy.screens;
  return { loadingList, readingAgain, retryFailed, tryAgain: copy.tryAgain };
}

/** Two desktop rows of the card grid, drawn as skeletons while the first page loads. */
const LOADING_CARDS = 8;
/** Three rows of a list drawn as rows. */
const LOADING_ROWS = 3;

/**
 * The state of a list before it has rows to show: the first read failed (with no data yet, a Try
 * again refetch puts the query back to pending, so it shows as loading), is loading, or brought a
 * page whose every row failed to read (not an empty list; Load more when later pages may still read,
 * Try again otherwise). `null` once there are rows, or none to show.
 */
export function unreadyState<T extends { id: string }>(
  query: CollectiblesQuery<T>,
  rows: readonly T[],
  /**
   * `showCount: false` for a list that shows no count, so its loading holds no line for one; `rows` for a list drawn
   * as rows (NAMEs), whose loading draws row skeletons instead of cards.
   */
  copy: { noun: string; unavailable: string; unreadable: string; showCount?: boolean; rows?: boolean },
  focus: FocusRows,
  /** The list states' shared lines, in the site's language; English by default. */
  text: ListText = listText(profileCopy.en),
): CollectiblesState | null {
  if (query.isError && !query.data) {
    return { kind: "error", message: copy.unavailable, action: tryAgain(query, focus, text.tryAgain) };
  }
  if (!query.data) {
    const label = text.loadingList(copy.noun);
    return copy.rows
      ? { kind: "loading", label, cards: LOADING_ROWS, showCount: copy.showCount, layout: "rows" }
      : { kind: "loading", label, cards: LOADING_CARDS, showCount: copy.showCount };
  }
  if (rows.length === 0 && receivedAny(query.data)) {
    // The status line says when the reader's Try again is reading and when it failed; a refetch they
    // did not ask for (e.g. on window focus) keeps the first result's copy.
    const message =
      query.isRefetching && focus.retry === "reading"
        ? text.readingAgain(copy.noun)
        : query.isRefetchError && focus.retry === "done"
          ? text.retryFailed(copy.unreadable)
          : copy.unreadable;
    return {
      kind: "error",
      message,
      action: loadMore(query, copy.noun, () => focus.expectRowsFrom(0)) ?? tryAgain(query, focus, text.tryAgain),
    };
  }
  return null;
}

/**
 * Card actions are links into the Shop and Create, which this router serves: a plain click
 * navigates in place, as the card's title does; a modified or middle click keeps the browser's own.
 */
export function useRouterClick(): (href: string) => (event: MouseEvent<HTMLAnchorElement>) => void {
  const navigate = useNavigate();
  return (href) => (event) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    void navigate(href);
  };
}

/** The Shop page of a token its owner holds, where they can sell it. */
export function tokenHref(token: { contractAddress: string; tokenId: string }): string {
  return assetPage(token.contractAddress, token.tokenId, "token");
}

/** The public ShopCard's link: this router's, loaded on hover or focus. */
export function ShopCardRouterLink({ href, ...props }: ShopCardLinkProps) {
  return <Link to={href} prefetch="intent" {...props} />;
}

/** An item's card. Its image, title and action open one page: the item's, or its token's when `tokenId` names a copy. */
export function CreationCard({
  item,
  tokenId,
  creator,
  actions,
}: {
  item: ProfileCreation;
  tokenId?: string;
  creator?: ShopCardCreator;
  actions?: boolean | "view";
}) {
  const navigate = useRouterClick();
  const { contractAddress, itemId } = item;
  // The Shop's item catalogue names no resales, the only sales there are on Ethereum: read for whoever would see them.
  const unsaid = item.network === "ethereum" && item.payment.kind === "resalesUnknown";
  const resale = useEthereumResale(useResalesHere(unsaid) ? item : null);
  const href = tokenId === undefined ? assetPage(contractAddress, itemId, "item") : tokenHref({ contractAddress, tokenId });
  return (
    <CreationView
      item={resale === undefined ? item : { ...item, payment: resalePayment(resale) }}
      creator={creator}
      actions={actions}
      href={href}
      onNavigate={navigate(href)}
      linkComponent={ShopCardRouterLink}
    />
  );
}
