// from: marketplace@3bf3662f:webapp/src/components/AssetPage/TransactionHistory/{TransactionHistory,utils}.tsx (an
// asset's latest sales, five a page, hidden while there is none). Copyright 2020 Metaverse Holdings Ltd.
// (marketplace), Apache-2.0. Drawn as the design system's pdp-sales-table, on the item page activity's pieces
// (ItemActivity). An item's owners are the activity's Owners tab.

import { useState } from "react";

import { ManaAmount } from "../../discovery/components/PriceTag";
import { t } from "@shop/discovery/intl";
import { GeneralRightArrow, useShopQuery } from "@dcl/one-ui";
import { useProfiles } from "@dcl/one-ui/apps/shop/useShopProfiles";

import { dateText, epochMs, relativeText } from "../../land/format";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchSales } from "@shop/market/lib/api";
import styles from "./TradeHistory.module.css";
import activity from "./ItemActivity.module.css";
import { Footer, UserCell } from "./ItemActivity";

export const HISTORY_PAGE = 5;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The marketplace's "When": relative within a week, the date after. */
export function saleWhen(timestamp: number, now: number = Date.now()): string {
  const ms = epochMs(timestamp);
  return now - ms > WEEK_MS ? dateText(ms) : relativeText(ms, now);
}

/** The MANA a sale settled in: Ethereum's (mainnet, Sepolia) or Polygon's. */
function saleNetwork(chainId: number): "polygon" | "ethereum" {
  return chainId === 1 || chainId === 11_155_111 ? "ethereum" : "polygon";
}

function saleType(type: string): string {
  if (type === "order") return t("history.typeListing");
  if (type === "bid") return t("history.typeBid");
  if (type === "mint") return t("history.typeMint");
  return type;
}

/** A later page that failed: says so, with a retry, instead of an empty table that reads as "no more". */
function PageError({ onRetry }: { onRetry: () => void }) {
  return (
    <p className={styles.empty} role="alert" data-testid="history-error">
      {t("history.loadError")}{" "}
      <button type="button" className={styles.retry} onClick={onRetry}>
        {t("loadMore.retry")}
      </button>
    </p>
  );
}

/** Latest sales of one token (`tokenId`) or of every token of an item (`itemId`). */
export function LatestSales({ contractAddress, tokenId, itemId }: { contractAddress: string; tokenId?: string; itemId?: string }) {
  const [page, setPage] = useState(0);
  const target = tokenId ? { tokenId } : itemId ? { itemId } : null;
  const q = useShopQuery(
    target ? ["asset-sales", contractAddress.toLowerCase(), tokenId ?? "", itemId ?? "", page] : null,
    (signal) => fetchSales(shopClient(), { contractAddress: contractAddress.toLowerCase(), ...target, first: HISTORY_PAGE, skip: page * HISTORY_PAGE }, signal),
    { staleMs: 60_000, keepPrevious: true },
  );
  const rows = q.data?.items ?? [];
  const profiles = useProfiles(rows.flatMap((s) => [s.seller, s.buyer]));
  // Hidden only while the first page is empty: a later page that fails or comes back empty keeps the pager.
  if (rows.length === 0 && page === 0) return null;
  // A later page that failed or came back empty keeps its pager, so the visitor can go back.
  const total = q.data?.total ?? rows.length;
  return (
    // Figma pdp-sales-table: the title, the From · To · Type · When · Price table (stacked cards on a phone) and the
    // table footer, in the activity block's look.
    <section className={`${activity.activity} ${activity.sales}`} data-testid="latest-sales" aria-labelledby="shop-sales-title">
      <h2 id="shop-sales-title" className={activity.salesTitle}>
        {t("history.latestSales")}
      </h2>
      <div className={activity.header} data-sales aria-hidden="true">
        <span>{t("history.from")}</span>
        <span>{t("history.to")}</span>
        <span>{t("history.type")}</span>
        <span>{t("history.when")}</span>
        <span>{t("history.price")}</span>
      </div>
      <ul className={activity.rows} aria-label={t("history.latestSales")}>
        {rows.map((s) => {
          const price = (size: "sm" | "md") => <ManaAmount wei={s.manaWei} network={saleNetwork(s.chainId)} size={size} />;
          return (
            <li key={s.id} className={activity.row} data-kind="sale" data-testid="sale-row">
              <span className={`${activity.cell} ${activity.parties}`}>
                <UserCell address={s.seller} profiles={profiles} />
                <GeneralRightArrow size={16} aria-hidden="true" className={activity.mobileOnly} />
                <span className={activity.mobileOnly}>
                  <UserCell address={s.buyer} profiles={profiles} />
                </span>
              </span>
              <span className={`${activity.cell} ${activity.desktopOnly}`}>
                <UserCell address={s.buyer} profiles={profiles} />
              </span>
              <span className={`${activity.cell} ${activity.desktopOnly}`}>{saleType(s.type)}</span>
              <span className={`${activity.cell} ${activity.desktopOnly}`}>{saleWhen(s.createdAt)}</span>
              <span className={`${activity.cell} ${activity.desktopOnly} ${activity.priceCell}`}>{price("sm")}</span>
              <span className={`${activity.action} ${activity.mobileOnly}`}>{price("md")}</span>
              <span className={`${activity.meta} ${activity.mobileOnly}`}>
                {saleType(s.type)} · {saleWhen(s.createdAt)}
              </span>
            </li>
          );
        })}
      </ul>
      {q.error && rows.length === 0 ? <PageError onRetry={q.refetch} /> : null}
      <Footer page={page} total={Math.max(total, page * HISTORY_PAGE + 1)} onPage={setPage} label={t("history.latestSales")} previousLabel={t("overview.previous")} nextLabel={t("overview.next")} />
    </section>
  );
}

/** Who holds each token of an item, by issue number. `total` counts tokens, not distinct holders. */
