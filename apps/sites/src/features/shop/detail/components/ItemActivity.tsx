// Listings, owners and offers are ordered and paged by their readers.
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";

import {
  SHOP_ACTIVITY_PAGE,
  ShopActivityListings,
  ShopActivityOffers,
  ShopActivityOwners,
  ShopItemActivity,
  useShopQuery,
  type ShopActivityTab,
  type ShopCardLinkProps,
  type ShopListingSort,
  type ShopOfferSort,
  type ShopOwnerSort,
} from "@dcl/one-ui";
import { useProfiles } from "@dcl/one-ui/apps/shop/useShopProfiles";
import type { CatalogNetwork } from "@shop/discovery/lib/catalogItem";
import { tokenRoute } from "@shop/discovery/lib/routes";
import { fetchItemListings } from "@shop/detail/api";
import { fetchBidsByAsset, fetchOwners } from "@shop/market/lib/api";
import { parseManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { shopReads } from "@/data/lib/shop/reads";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { epochMs, relativeText } from "../../land/format";
import { pdpText } from "@shop/detail/lib/copy";

export const ACTIVITY_PAGE = SHOP_ACTIVITY_PAGE;

export type ActivityTab = ShopActivityTab;

/** The bids reader's order for each Offers sort: the highest price first, or the newest offer first. */
export const OFFER_SORT_BY: Record<ShopOfferSort, "most_expensive" | "recently_offered"> = { highest: "most_expensive", newest: "recently_offered" };

/** The router's link for the library's activity pieces. */
export function ActivityLink({ href, ...props }: ShopCardLinkProps) {
  return <Link {...props} to={href} />;
}

/** An account's page in the Shop. */
export const accountHref = (address: string) => shopPath("account", { address });

/** When a listing or an offer runs out: "in 3 days", "Expired" once past, "—" when the feed sends no date. */
export function expiresText(expiresAt: number | null | undefined, now: number = Date.now()): string {
  if (!expiresAt) return "—";
  const ms = epochMs(expiresAt);
  return ms <= now ? pdpText("activity.expired") : relativeText(ms, now, { counted: true });
}

type ListingKey = readonly [contract: string, item: string, network: CatalogNetwork];
type Selection = { scope: string; sort: ShopListingSort; page: number; total: number; soleSeller: string | null; singleCopy: boolean | null };

/** The action and the tab share this read. Carry only the summary across pages of the same item. */
export function useItemListings(key: ListingKey | null, excluded?: string | null) {
  const scope = JSON.stringify([key, excluded]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const current = selection?.scope === scope ? selection : null;
  const page = current?.page ?? 0;
  const sort = current?.sort ?? "cheapest";
  const q = useShopQuery(
    key && ["item-resales", ...key, excluded, sort, page],
    (signal) => fetchItemListings(...key!, { sortBy: sort, first: ACTIVITY_PAGE, skip: page * ACTIVITY_PAGE, excludeTradeTokenId: excluded ?? undefined }, shopReads(signal)),
    { staleMs: 0 },
  );
  const data = q.isFetching || q.error ? undefined : q.data;
  const total = data?.total ?? current?.total ?? 0;
  const soleSeller = data ? data.soleSeller : (current?.soleSeller ?? null);
  const singleCopy = data ? data.singleCopy : (current?.singleCopy ?? null);
  const last = Math.max(0, Math.ceil(total / ACTIVITY_PAGE) - 1);
  // A purchase between requests can remove the last page.
  useEffect(() => {
    if (data && page > last) setSelection({ scope, sort, page: last, total, soleSeller, singleCopy });
  }, [scope, page, last, data, sort, total, soleSeller, singleCopy]);
  return {
    page: Math.min(page, last),
    sort,
    total,
    soleSeller,
    singleCopy,
    rows: data?.data ?? [],
    loaded: !!data && page <= last,
    failed: q.error ? { onRetry: q.refetch } : null,
    onPage: (next: number) => setSelection({ scope, sort, page: next, total, soleSeller, singleCopy }),
    onSort: (next: ShopListingSort) => setSelection({ scope, sort: next, page: 0, total, soleSeller, singleCopy }),
  };
}

function ListingsPanel({ contractAddress, listings, network, viewer }: Pick<ItemActivityProps, "contractAddress" | "listings" | "network" | "viewer">) {
  const navigate = useNavigate();
  const shown = listings.rows.map((r) => ({
    key: [r.source, r.listingId, r.tokenId].join(":"),
    tokenId: r.tokenId,
    seller: r.seller,
    issuedId: r.issuedId,
    mana: r.manaWei == null ? null : parseManaWei(r.manaWei),
    expires: expiresText(r.expiresAt),
    href: tokenRoute(contractAddress, r.tokenId),
    own: !!viewer && !!r.seller && viewer.toLowerCase() === r.seller.toLowerCase(),
  }));
  const profiles = useProfiles(shown.map((r) => r.seller));
  return (
    <ShopActivityListings
      {...listings}
      rows={shown}
      network={network}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
      onNavigate={navigate}
    />
  );
}

/** One page of who holds an item's copies: its key, and how it is read. */
export function ownersPage(contractAddress: string, itemId: string, sort: ShopOwnerSort = "issueNumber", page = 0) {
  return {
    key: ["activity-owners", contractAddress.toLowerCase(), itemId, sort, page],
    read: (signal: AbortSignal) => fetchOwners(shopClient(), { contractAddress, itemId, first: ACTIVITY_PAGE, skip: page * ACTIVITY_PAGE, sortBy: "issuedId", orderDirection: sort === "issueNumber" ? "asc" : "desc" }, signal),
  };
}

function OwnersPanel({ contractAddress, itemId }: { contractAddress: string; itemId: string }) {
  const [sort, setSort] = useState<ShopOwnerSort>("issueNumber");
  const [page, setPage] = useState(0);
  const asked = ownersPage(contractAddress, itemId, sort, page);
  const q = useShopQuery(asked.key, asked.read, { staleMs: 60_000, keepPrevious: true });
  const rows = q.data?.data ?? [];
  const profiles = useProfiles(rows.map((o) => o.ownerId));
  return (
    <ShopActivityOwners
      rows={rows.map((o) => ({ key: o.tokenId, owner: o.ownerId, issuedId: o.issuedId ?? null, href: tokenRoute(contractAddress, o.tokenId) }))}
      loaded={!!q.data}
      failed={q.error ? { onRetry: q.refetch } : null}
      sort={sort}
      onSort={(v) => (setSort(v), setPage(0))}
      page={page}
      total={q.data?.total ?? rows.length}
      onPage={setPage}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
    />
  );
}

function OffersPanel({ contractAddress, itemId, tokenId, network, bidHref, reviewHref, onMakeOffer }: { contractAddress: string; itemId: string; tokenId: string | null; network: "polygon" | "ethereum"; bidHref?: string; reviewHref?: string; onMakeOffer?: () => void }) {
  const [sort, setSort] = useState<ShopOfferSort>("highest");
  const [page, setPage] = useState(0);
  const navigate = useNavigate();
  // A token page's offers are that copy's, as its Make an offer bids on it; an item page's, the item's.
  const asset = tokenId ? { contractAddress, tokenId } : { contractAddress, itemId };
  // One page at a time, sorted and counted by the server: every open offer is reachable, however many there are (a
  // single read returns 100 at most). Pages are read at different times and the count can change in between (a bid
  // cancelled), so a page shown again is read again: its cached answer shows meanwhile.
  const q = useShopQuery(["activity-offers", contractAddress.toLowerCase(), tokenId ? `token-${tokenId}` : itemId, sort, page], () => fetchBidsByAsset(shopClient(), asset, { status: "open", sortBy: OFFER_SORT_BY[sort], first: ACTIVITY_PAGE, skip: page * ACTIVITY_PAGE }), { staleMs: 0 });
  const total = q.data?.total ?? 0;
  const lastPage = Math.max(0, Math.ceil(total / ACTIVITY_PAGE) - 1);
  // A read that counts fewer pages than the one shown: move to the last that still has rows (placeholders meanwhile).
  const pastEnd = !!q.data && page > lastPage;
  useEffect(() => {
    if (pastEnd) setPage(lastPage);
  }, [pastEnd, lastPage]);
  const visible = pastEnd ? [] : (q.data?.results ?? []);
  const profiles = useProfiles(visible.map((b) => b.bidder));
  return (
    <ShopActivityOffers
      rows={visible.map((b) => ({ key: b.id, bidder: b.bidder, mana: parseManaWei(b.price), expires: expiresText(b.expiresAt) }))}
      loaded={!!q.data && !pastEnd}
      failed={q.error ? { onRetry: q.refetch } : null}
      sort={sort}
      onSort={(v) => (setSort(v), setPage(0))}
      page={Math.min(page, lastPage)}
      total={total}
      onPage={setPage}
      network={network}
      bidHref={bidHref}
      reviewHref={reviewHref}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
      // Make an offer opens the page's offer dialog in place when it has one; the link still names the offer's route.
      onNavigate={(href) => (href === bidHref && onMakeOffer ? onMakeOffer() : navigate(href))}
    />
  );
}

export type ItemActivityProps = {
  contractAddress: string;
  itemId: string;
  /** On a token page, the token: its Offers are that copy's. */
  tokenId?: string | null;
  listings: ReturnType<typeof useItemListings>;
  network: "polygon" | "ethereum";
  viewer: string | null;
  /** The page that makes an offer; none when the item takes no new ones. */
  bidHref?: string;
  /** For the token's owner, who may accept its offers: the page that does. */
  reviewHref?: string;
  /** Opens the page's offer dialog in place of following `bidHref`. */
  onMakeOffer?: () => void;
  tab: ActivityTab;
  onTab(tab: ActivityTab): void;
  /** Whether the visitor sees what is traded here (the Marketplace's `resales` audience): Listings and Offers then show beside Owners. */
  trades?: boolean;
};

/** Figma pdp-activity: Listings, Owners and Offers, the tab kept by the page so "View all resellers" can open Listings. */
/** Owners is anyone's; Listings and Offers only for who sees resales (`trades`), signed out included. */
const OWNERS_ONLY: readonly ActivityTab[] = ["owners"];

export default function ItemActivity(props: ItemActivityProps) {
  const trades = props.trades ?? true;
  const tab = trades ? props.tab : "owners";
  return (
    <ShopItemActivity id="shop-resales" tab={tab} onTab={props.onTab} tabs={trades ? undefined : OWNERS_ONLY}>
      {tab === "listings" ? (
        <ListingsPanel contractAddress={props.contractAddress} listings={props.listings} network={props.network} viewer={props.viewer} />
      ) : tab === "owners" ? (
        <OwnersPanel contractAddress={props.contractAddress} itemId={props.itemId} />
      ) : (
        <OffersPanel contractAddress={props.contractAddress} itemId={props.itemId} tokenId={props.tokenId ?? null} network={props.network} bidHref={props.bidHref} reviewHref={props.reviewHref} onMakeOffer={props.onMakeOffer} />
      )}
    </ShopItemActivity>
  );
}
