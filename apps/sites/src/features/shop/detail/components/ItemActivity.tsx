// The item page's activity (Figma pdp-activity): the listings, owners and offers the item page reads, sorted and paged
// here and drawn by the library's ShopItemActivity. It takes the place of the item page's resale list and owners
// table, under the same Marketplace gate.
import { useMemo, useState } from "react";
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
import type { Bid } from "@catalyst-api/market/Bid";
import type { UnifiedListing } from "@shop/discovery/api";
import { tokenRoute } from "@shop/discovery/lib/routes";
import { fetchResaleTokenInfos, type ClassicOrder } from "@shop/detail/api";
import { fetchBidsByAsset, fetchOwners } from "@shop/market/lib/api";
import { parseManaWei, type ManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { shopReads } from "@/data/lib/shop/reads";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { epochMs, relativeText } from "../../land/format";
import { pdpText } from "@shop/detail/lib/copy";

export const ACTIVITY_PAGE = SHOP_ACTIVITY_PAGE;

export type ActivityTab = ShopActivityTab;

type Listing = { key: string; tokenId: string; seller: string | null; issuedId: string | null; mana: ManaWei | null; expiresAt: number | null };

const byIssue = (a: { issuedId: string | null }, b: { issuedId: string | null }) => Number(a.issuedId ?? Infinity) - Number(b.issuedId ?? Infinity);
/** By MANA price, `down` for the most expensive first; a listing without a figure goes last either way. */
const byMana = (down: boolean) => (a: { mana: ManaWei | null }, b: { mana: ManaWei | null }) => {
  if (a.mana == null || b.mana == null) return a.mana == null ? (b.mana == null ? 0 : 1) : -1;
  const order = a.mana < b.mana ? -1 : a.mana > b.mana ? 1 : 0;
  return down ? -order : order;
};

/** The listings, cheapest first by default: the Marketplace's trades and the classic order book's, as one list. */
export function activityListings(resales: UnifiedListing[], classic: ClassicOrder[], sort: ShopListingSort): Listing[] {
  const rows: Listing[] = [
    ...resales
      .filter((r) => !!r.tokenId)
      // The listing's expiry, once the feed sends it (`expiresAt`); until then the column says nothing for these.
      .map((r) => ({ key: r.tradeId ?? r.tokenId!, tokenId: r.tokenId!, seller: r.seller ?? null, issuedId: r.issuedId ?? null, mana: parseManaWei(r.manaWei ?? null), expiresAt: (r as { expiresAt?: number | null }).expiresAt ?? null })),
    ...classic.map((o) => ({ key: `classic-${o.tokenId}`, tokenId: o.tokenId, seller: o.seller, issuedId: o.issuedId ?? null, mana: parseManaWei(o.priceWei), expiresAt: o.expiresAt })),
  ];
  if (sort === "issueNumber") return rows.sort(byIssue);
  return rows.sort(byMana(sort === "mostExpensive"));
}

/** The open offers, highest first by default. */
export function activityOffers(bids: Bid[], sort: ShopOfferSort): Bid[] {
  const price = (b: Bid) => parseManaWei(b.price) ?? (0n as ManaWei);
  return [...bids].sort((a, b) => (sort === "newest" ? b.createdAt - a.createdAt : price(a) < price(b) ? 1 : price(a) > price(b) ? -1 : 0));
}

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

function ListingsPanel({ contractAddress, resales, classic, listingsRead, network, viewer }: Omit<ItemActivityProps, "itemId" | "bidHref" | "tab" | "onTab">) {
  const [sort, setSort] = useState<ShopListingSort>("cheapest");
  const [page, setPage] = useState(0);
  const navigate = useNavigate();
  const rows = useMemo(() => activityListings(resales, classic, sort), [resales, classic, sort]);
  // A refetch (or a purchase) can leave fewer pages than the one shown: show the last that still has rows.
  const shownPage = Math.min(page, Math.max(0, Math.ceil(rows.length / ACTIVITY_PAGE) - 1));
  const visible = rows.slice(shownPage * ACTIVITY_PAGE, (shownPage + 1) * ACTIVITY_PAGE);
  const missing = visible.filter((r) => !r.seller || !r.issuedId).map((r) => r.tokenId);
  const { data: infos } = useShopQuery(missing.length ? ["resale-infos", contractAddress, ...missing] : null, (signal) => fetchResaleTokenInfos(contractAddress, missing, shopReads(signal)), { staleMs: 60_000 });
  const shown = visible.map((r) => {
        const seller = r.seller ?? infos?.[r.tokenId]?.seller ?? null;
        return {
          key: r.key,
          tokenId: r.tokenId,
          seller,
          issuedId: r.issuedId ?? infos?.[r.tokenId]?.issuedId ?? null,
          mana: r.mana,
          expires: expiresText(r.expiresAt),
          href: tokenRoute(contractAddress, r.tokenId),
          own: !!viewer && !!seller && viewer.toLowerCase() === seller.toLowerCase(),
        };
      });
  const profiles = useProfiles(shown.map((r) => r.seller));
  return (
    <ShopActivityListings
      rows={shown}
      loaded={listingsRead.loaded}
      failed={listingsRead.failed}
      sort={sort}
      onSort={(v) => (setSort(v), setPage(0))}
      page={shownPage}
      total={rows.length}
      onPage={setPage}
      network={network}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
      onNavigate={navigate}
    />
  );
}

function OwnersPanel({ contractAddress, itemId }: { contractAddress: string; itemId: string }) {
  const [sort, setSort] = useState<ShopOwnerSort>("issueNumber");
  const [page, setPage] = useState(0);
  const q = useShopQuery(
    ["activity-owners", contractAddress.toLowerCase(), itemId, sort, page],
    (signal) => fetchOwners(shopClient(), { contractAddress, itemId, first: ACTIVITY_PAGE, skip: page * ACTIVITY_PAGE, sortBy: "issuedId", orderDirection: sort === "issueNumber" ? "asc" : "desc" }, signal),
    { staleMs: 60_000, keepPrevious: true },
  );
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

function OffersPanel({ contractAddress, itemId, tokenId, network, bidHref }: { contractAddress: string; itemId: string; tokenId: string | null; network: "polygon" | "ethereum"; bidHref: string }) {
  const [sort, setSort] = useState<ShopOfferSort>("highest");
  const [page, setPage] = useState(0);
  const navigate = useNavigate();
  // A token page's offers are that copy's, as its Make an offer bids on it; an item page's, the item's.
  const asset = tokenId ? { contractAddress, tokenId } : { contractAddress, itemId };
  const q = useShopQuery(["activity-offers", contractAddress.toLowerCase(), tokenId ? `token-${tokenId}` : itemId], () => fetchBidsByAsset(shopClient(), asset, { status: "open" }), { staleMs: 60_000 });
  const all = useMemo(() => activityOffers(q.data?.results ?? [], sort), [q.data, sort]);
  // A refetch (a bid cancelled) can leave fewer pages than the one shown: show the last that still has rows.
  const shownPage = Math.min(page, Math.max(0, Math.ceil(all.length / ACTIVITY_PAGE) - 1));
  const visible = all.slice(shownPage * ACTIVITY_PAGE, (shownPage + 1) * ACTIVITY_PAGE);
  const profiles = useProfiles(visible.map((b) => b.bidder));
  return (
    <ShopActivityOffers
      rows={visible.map((b) => ({ key: b.id, bidder: b.bidder, mana: parseManaWei(b.price), expires: expiresText(b.expiresAt) }))}
      loaded={!!q.data}
      failed={q.error ? { onRetry: q.refetch } : null}
      sort={sort}
      onSort={(v) => (setSort(v), setPage(0))}
      page={shownPage}
      total={all.length}
      onPage={setPage}
      network={network}
      bidHref={bidHref}
      Link={ActivityLink}
      accountHref={accountHref}
      profiles={profiles}
      onNavigate={navigate}
    />
  );
}

export type ItemActivityProps = {
  contractAddress: string;
  itemId: string;
  /** On a token page, the token: its Offers are that copy's. */
  tokenId?: string | null;
  resales: UnifiedListing[];
  classic: ClassicOrder[];
  /** Whether the resales and the classic orders have answered, and the retry when either failed. */
  listingsRead: { loaded: boolean; failed: { onRetry(): void } | null };
  network: "polygon" | "ethereum";
  viewer: string | null;
  bidHref: string;
  tab: ActivityTab;
  onTab(tab: ActivityTab): void;
  /** Whether the visitor can trade here (the Marketplace's `mana` audience): Listings and Offers then show beside Owners. */
  trades?: boolean;
};

/** Figma pdp-activity: Listings, Owners and Offers, the tab kept by the page so "View all resellers" can open Listings. */
/** Owners is anyone's; Listings and Offers (buying and bidding) only for who can trade (`trades`). */
const OWNERS_ONLY: readonly ActivityTab[] = ["owners"];

export default function ItemActivity(props: ItemActivityProps) {
  const trades = props.trades ?? true;
  const tab = trades ? props.tab : "owners";
  return (
    <ShopItemActivity id="shop-resales" tab={tab} onTab={props.onTab} tabs={trades ? undefined : OWNERS_ONLY}>
      {tab === "listings" ? (
        <ListingsPanel contractAddress={props.contractAddress} resales={props.resales} classic={props.classic} listingsRead={props.listingsRead} network={props.network} viewer={props.viewer} />
      ) : tab === "owners" ? (
        <OwnersPanel contractAddress={props.contractAddress} itemId={props.itemId} />
      ) : (
        <OffersPanel contractAddress={props.contractAddress} itemId={props.itemId} tokenId={props.tokenId ?? null} network={props.network} bidHref={props.bidHref} />
      )}
    </ShopItemActivity>
  );
}
