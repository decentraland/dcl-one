// Figma pdp-activity: an item's listings, owners and offers in one block of tabs, each sorted from a dropdown, five rows a
// page with a "Showing" summary and the pagination; on a phone every row is a stacked card. It takes the place of the item
// page's resale list and owners table, under the same Marketplace gate.
import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";

import { Button, Dropdown, EmptyState, GeneralRightArrow, Pager, ProfilePic, ShopManaMark, ShopOffer, ShopSale, Tabs, TabsBar, useMediaQuery, useShopQuery } from "@dcl/one-ui";
import { useProfiles, type CreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import type { Bid } from "@catalyst-api/market/Bid";
import type { UnifiedListing } from "@shop/discovery/api";
import { tokenRoute } from "@shop/discovery/lib/routes";
import { fetchResaleTokenInfos, type ClassicOrder } from "@shop/detail/api";
import { pdpText } from "@shop/detail/lib/copy";
import { t } from "@shop/discovery/intl";
import { fetchBidsByAsset, fetchOwners } from "@shop/market/lib/api";
import { shortAddress } from "@shop/model/address";
import { parseManaWei, type ManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { shopReads } from "@/data/lib/shop/reads";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { ManaAmount } from "../../discovery/components/PriceTag";
import { epochMs, relativeText } from "../../land/format";
import styles from "./ItemActivity.module.css";

export const ACTIVITY_PAGE = 5;

export type ActivityTab = "listings" | "owners" | "offers";

type Listing = { key: string; tokenId: string; seller: string | null; issuedId: string | null; mana: ManaWei | null; expiresAt: number | null };

const LISTING_SORTS = ["cheapest", "mostExpensive", "issueNumber"] as const;
type ListingSort = (typeof LISTING_SORTS)[number];
const OWNER_SORTS = ["issueNumber", "latestIssued"] as const;
type OwnerSort = (typeof OWNER_SORTS)[number];
const OFFER_SORTS = ["highest", "newest"] as const;
type OfferSort = (typeof OFFER_SORTS)[number];

const byIssue = (a: { issuedId: string | null }, b: { issuedId: string | null }) => Number(a.issuedId ?? Infinity) - Number(b.issuedId ?? Infinity);
/** By MANA price, `down` for the most expensive first; a listing without a figure goes last either way. */
const byMana = (down: boolean) => (a: { mana: ManaWei | null }, b: { mana: ManaWei | null }) => {
  if (a.mana == null || b.mana == null) return a.mana == null ? (b.mana == null ? 0 : 1) : -1;
  const order = a.mana < b.mana ? -1 : a.mana > b.mana ? 1 : 0;
  return down ? -order : order;
};

/** The listings, cheapest first by default: the Marketplace's trades and the classic order book's, as one list. */
export function activityListings(resales: UnifiedListing[], classic: ClassicOrder[], sort: ListingSort): Listing[] {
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
export function activityOffers(bids: Bid[], sort: OfferSort): Bid[] {
  const price = (b: Bid) => parseManaWei(b.price) ?? (0n as ManaWei);
  return [...bids].sort((a, b) => (sort === "newest" ? b.createdAt - a.createdAt : price(a) < price(b) ? 1 : price(a) > price(b) ? -1 : 0));
}

function Summary({ page, total }: { page: number; total: number }) {
  const from = total === 0 ? 0 : page * ACTIVITY_PAGE + 1;
  const to = Math.min(total, (page + 1) * ACTIVITY_PAGE);
  return <p className={styles.summary}>{pdpText("activity.showing", { from, to, total })}</p>;
}

/** Figma pdp-activity's phone layout, which also collapses the pagination to its counter. */
const PHONE = "(max-width: 767.98px)";

/** table-footer: the "Showing" summary and the pagination (the counter on a phone). */
export function Footer({
  page,
  total,
  onPage,
  label,
  previousLabel = pdpText("activity.previous"),
  nextLabel = pdpText("activity.next"),
}: {
  page: number;
  total: number;
  onPage(page: number): void;
  label: string;
  previousLabel?: string;
  nextLabel?: string;
}) {
  const count = Math.max(1, Math.ceil(total / ACTIVITY_PAGE));
  const phone = useMediaQuery(PHONE);
  return (
    <div className={styles.footer}>
      <Summary page={page} total={total} />
      {count > 1 ? <Pager variant="catalogue" layout={phone ? "counter" : undefined} previousLabel={previousLabel} nextLabel={nextLabel} page={page} count={count} label={label} onChange={onPage} /> : null}
    </div>
  );
}

/** Figma user-cell: the 24px profile picture and the name as a link to the account. */
export function UserCell({ address, profiles }: { address: string; profiles: Record<string, CreatorProfile> }) {
  const profile = profiles[address.toLowerCase()];
  const name = profile?.name || shortAddress(address);
  return (
    <Link className={styles.user} to={shopPath("account", { address })} title={address}>
      <ProfilePic size={24} name={name} src={profile?.picture || undefined} alt="" />
      <span className={styles.userName}>{name}</span>
    </Link>
  );
}

/** The design system's button as a link followed in the app (a modified or middle click opens it as a link does). */
function ButtonLink({ to, label, className, testId }: { to: string; label: string; className?: string; testId?: string }) {
  const navigate = useNavigate();
  return (
    <Button
      variant="primary"
      size="sm"
      className={className}
      href={to}
      startIcon={<ShopSale size={16} aria-hidden="true" />}
      data-testid={testId}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(to);
      }}
    >
      {label}
    </Button>
  );
}

function issueText(issuedId: string | null | undefined): string {
  return issuedId ? pdpText("activity.issue", { issued: issuedId }) : "—";
}

function expiresText(expiresAt: number | null | undefined): string {
  return expiresAt ? relativeText(epochMs(expiresAt)) : "—";
}

function ListingsPanel({ contractAddress, resales, classic, network, viewer }: Omit<ItemActivityProps, "itemId" | "bidHref" | "tab" | "onTab">) {
  const [sort, setSort] = useState<ListingSort>("cheapest");
  const [page, setPage] = useState(0);
  const rows = useMemo(() => activityListings(resales, classic, sort), [resales, classic, sort]);
  const visible = rows.slice(page * ACTIVITY_PAGE, (page + 1) * ACTIVITY_PAGE);
  const missing = visible.filter((r) => !r.seller || !r.issuedId).map((r) => r.tokenId);
  const { data: infos } = useShopQuery(missing.length ? ["resale-infos", contractAddress, ...missing] : null, (signal) => fetchResaleTokenInfos(contractAddress, missing, shopReads(signal)), { staleMs: 60_000 });
  const filled = visible.map((r) => ({ ...r, seller: r.seller ?? infos?.[r.tokenId]?.seller ?? null, issuedId: r.issuedId ?? infos?.[r.tokenId]?.issuedId ?? null }));
  const profiles = useProfiles(filled.map((r) => r.seller));
  return (
    <Panel
      sort={<SortDropdown label={pdpText("activity.sortListings")} value={sort} options={LISTING_SORTS} onChange={(v) => (setSort(v), setPage(0))} />}
      header={[pdpText("activity.seller"), pdpText("activity.issueNumber"), pdpText("activity.price"), pdpText("activity.expires")]}
      action
      empty={rows.length === 0 ? <EmptyState appearance="shop" variant="inline" title={pdpText("activity.noListings")} /> : null}
      footer={<Footer page={page} total={rows.length} onPage={setPage} label={pdpText("activity.listings")} />}
    >
      {filled.map((r) => {
        const own = !!viewer && !!r.seller && viewer.toLowerCase() === r.seller.toLowerCase();
        const to = tokenRoute(contractAddress, r.tokenId);
        // A listing the feed has no MANA figure for is priced when it is bought: "MANA only", as the cards say.
        const price = (size: "sm" | "md") => r.mana ? (
          <ManaAmount wei={r.mana} network={network} size={size} />
        ) : (
          <span className="shop-price" data-kind="mana-at-checkout" title={t("assetCard.manaPriceOnPage")}>
            <ShopManaMark size={14} network={network} />
            <span>{t("assetCard.manaOnly")}</span>
          </span>
        );
        return (
          <li key={r.key} className={styles.row} data-testid="activity-listing">
            <span className={styles.cell}>{r.seller ? <UserCell address={r.seller} profiles={profiles} /> : "—"}</span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(r.issuedId)}</span>
            <span className={`${styles.cell} ${styles.desktopOnly} ${styles.priceCell}`}>{price("sm")}</span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{expiresText(r.expiresAt)}</span>
            <span className={styles.action}>
              <span className={`${styles.price} ${styles.mobileOnly}`}>{price("md")}</span>
              {own ? (
                <Link className={styles.chevron} to={to} aria-label={pdpText("activity.viewYours", { issued: r.issuedId ?? r.tokenId })}>
                  <GeneralRightArrow size={20} aria-hidden="true" />
                </Link>
              ) : (
                <ButtonLink to={to} label={pdpText("activity.buy")} className={styles.buy} testId="activity-buy" />
              )}
            </span>
            <span className={`${styles.meta} ${styles.mobileOnly}`}>
              {issueText(r.issuedId)} · {expiresText(r.expiresAt)}
            </span>
          </li>
        );
      })}
    </Panel>
  );
}

function OwnersPanel({ contractAddress, itemId }: { contractAddress: string; itemId: string }) {
  const [sort, setSort] = useState<OwnerSort>("issueNumber");
  const [page, setPage] = useState(0);
  const q = useShopQuery(
    ["activity-owners", contractAddress.toLowerCase(), itemId, sort, page],
    (signal) => fetchOwners(shopClient(), { contractAddress, itemId, first: ACTIVITY_PAGE, skip: page * ACTIVITY_PAGE, sortBy: "issuedId", orderDirection: sort === "issueNumber" ? "asc" : "desc" }, signal),
    { staleMs: 60_000, keepPrevious: true },
  );
  const rows = q.data?.data ?? [];
  const total = q.data?.total ?? rows.length;
  const profiles = useProfiles(rows.map((o) => o.ownerId));
  return (
    <Panel
      sort={<SortDropdown label={pdpText("activity.sortOwners")} value={sort} options={OWNER_SORTS} onChange={(v) => (setSort(v), setPage(0))} />}
      header={[pdpText("activity.owner"), pdpText("activity.issueNumber")]}
      chevron
      empty={q.data && total === 0 ? <EmptyState appearance="shop" variant="inline" title={pdpText("activity.noOwners")} /> : null}
      footer={<Footer page={page} total={total} onPage={setPage} label={pdpText("activity.owners")} />}
    >
      {rows.map((o) => (
        <li key={o.tokenId} className={styles.row} data-kind="owner" data-testid="activity-owner">
          <span className={styles.cell}>
            <UserCell address={o.ownerId} profiles={profiles} />
          </span>
          <span className={`${styles.cell} ${styles.desktopOnly}`}>{issueText(o.issuedId)}</span>
          <span className={styles.action}>
            <span className={styles.issue}>{issueText(o.issuedId)}</span>
            <Link className={styles.chevron} to={tokenRoute(contractAddress, o.tokenId)} aria-label={pdpText("activity.viewCopy", { issued: o.issuedId })}>
              <GeneralRightArrow size={20} aria-hidden="true" />
            </Link>
          </span>
        </li>
      ))}
    </Panel>
  );
}

function OffersPanel({ contractAddress, itemId, network, bidHref }: { contractAddress: string; itemId: string; network: "polygon" | "ethereum"; bidHref: string }) {
  const [sort, setSort] = useState<OfferSort>("highest");
  const [page, setPage] = useState(0);
  const q = useShopQuery(["activity-offers", contractAddress.toLowerCase(), itemId], () => fetchBidsByAsset(shopClient(), { contractAddress, itemId }, { status: "open" }), { staleMs: 60_000 });
  const all = useMemo(() => activityOffers(q.data?.results ?? [], sort), [q.data, sort]);
  const visible = all.slice(page * ACTIVITY_PAGE, (page + 1) * ACTIVITY_PAGE);
  const profiles = useProfiles(visible.map((b) => b.bidder));
  const navigate = useNavigate();
  return (
    <Panel
      sort={<SortDropdown label={pdpText("activity.sortOffers")} value={sort} options={OFFER_SORTS} onChange={(v) => (setSort(v), setPage(0))} />}
      header={all.length ? [pdpText("activity.bidder"), pdpText("activity.price"), pdpText("activity.expires")] : null}
      empty={
        q.data && all.length === 0 ? (
          <EmptyState
            variant="inline"
            size="lg"
            className={styles.empty}
            icon={<ShopOffer size={48} aria-hidden="true" />}
            iconWash
            title={pdpText("activity.noOffers")}
            subtitle={pdpText("activity.noOffersLine")}
            actions={
              <a
                className={styles.textAction}
                href={bidHref}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  navigate(bidHref);
                }}
                data-testid="activity-make-offer"
              >
                {pdpText("activity.makeOffer")}
              </a>
            }
          />
        ) : null
      }
      footer={all.length ? <Footer page={page} total={all.length} onPage={setPage} label={pdpText("activity.offers")} /> : null}
    >
      {visible.map((b) => {
        const mana = parseManaWei(b.price);
        return (
          <li key={b.id} className={styles.row} data-kind="offer" data-testid="activity-offer">
            <span className={styles.cell}>
              <UserCell address={b.bidder} profiles={profiles} />
            </span>
            <span className={`${styles.cell} ${styles.desktopOnly} ${styles.priceCell}`}>{mana ? <ManaAmount wei={mana} network={network} size="sm" /> : "—"}</span>
            <span className={`${styles.cell} ${styles.desktopOnly}`}>{expiresText(b.expiresAt)}</span>
            <span className={`${styles.action} ${styles.mobileOnly}`}>{mana ? <ManaAmount wei={mana} network={network} size="md" /> : "—"}</span>
            <span className={`${styles.meta} ${styles.mobileOnly}`}>{expiresText(b.expiresAt)}</span>
          </li>
        );
      })}
    </Panel>
  );
}

function SortDropdown<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly T[]; onChange(value: T): void }) {
  return (
    <Dropdown
      variant="semiTransparent"
      className={styles.sort}
      label={label}
      labelHidden
      value={value}
      options={options.map((o) => ({ value: o, label: pdpText(`activity.sort.${o}`) }))}
      onChange={(v) => onChange(v as T)}
    />
  );
}

/** One tab's content: the sort over it (the bar's on desktop), the column titles, the rows and the footer. */
function Panel({
  sort,
  header,
  action = false,
  chevron = false,
  empty,
  footer,
  children,
}: {
  sort: ReactNode;
  header: string[] | null;
  action?: boolean;
  chevron?: boolean;
  empty: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <div className={styles.sortSlot}>{sort}</div>
      {empty ?? (
        <>
          {header ? (
            <div className={styles.header} aria-hidden="true" data-action={action || undefined} data-chevron={chevron || undefined}>
              {header.map((h) => (
                <span key={h}>{h}</span>
              ))}
              {action || chevron ? <span /> : null}
            </div>
          ) : null}
          <ul className={styles.rows}>{children}</ul>
          {footer}
        </>
      )}
    </>
  );
}

export type ItemActivityProps = {
  contractAddress: string;
  itemId: string;
  resales: UnifiedListing[];
  classic: ClassicOrder[];
  network: "polygon" | "ethereum";
  viewer: string | null;
  bidHref: string;
  tab: ActivityTab;
  onTab(tab: ActivityTab): void;
};

/** Figma pdp-activity: Listings, Owners and Offers, the tab kept by the page so "View all resellers" can open Listings. */
export default function ItemActivity(props: ItemActivityProps) {
  const { tab, onTab } = props;
  const tabs: ActivityTab[] = ["listings", "owners", "offers"];
  return (
    <section className={styles.activity} id="shop-resales" data-testid="item-activity" data-tab={tab} aria-label={pdpText("activity.label")}>
      <div className={styles.topBar}>
        <TabsBar label={pdpText("activity.label")} variant="compact" className={styles.tabs}>
          {tabs.map((id) => (
            <Tabs key={id} variant="underline" label={pdpText(`activity.${id}`)} id={`item-activity-${id}`} aria-controls="item-activity-panel" selected={tab === id} onClick={() => onTab(id)} />
          ))}
        </TabsBar>
      </div>
      <div className={styles.panel} role="tabpanel" id="item-activity-panel" aria-labelledby={`item-activity-${tab}`}>
        {tab === "listings" ? (
          <ListingsPanel contractAddress={props.contractAddress} resales={props.resales} classic={props.classic} network={props.network} viewer={props.viewer} />
        ) : tab === "owners" ? (
          <OwnersPanel contractAddress={props.contractAddress} itemId={props.itemId} />
        ) : (
          <OffersPanel contractAddress={props.contractAddress} itemId={props.itemId} network={props.network} bidHref={props.bidHref} />
        )}
      </div>
    </section>
  );
}
