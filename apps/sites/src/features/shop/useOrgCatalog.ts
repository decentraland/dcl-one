import { useEffect, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMarketplaceAccess } from "@dcl/one-ui/apps/shop/capabilities";
import { useShopFlags } from "@dcl/one-ui/apps/shop/flags";
import { isSaleActive } from "@shop/discovery/lib/sale";

import { catalogPreviewQuery } from "@/data/lib/shop/catalog-preview-query";
import type { OrgRequest, OrgRow } from "@/data/lib/shop/org-catalog";

const noSubscription = () => () => {};

// LAND orders disappear at expiry. A collectible stays visible at its regular price, except
// in the deals filter. A suspended browser can return after a sale has already ended.
function useLiveRows(rows: OrgRow[] | undefined, creatorSales: boolean, deals: boolean) {
  const [checkedAt, setTime] = useState(0);
  const now = Date.now();
  let next = Infinity;
  const visible: OrgRow[] = [];
  for (const row of rows ?? []) {
    if (row.saleEndsAt && row.saleEndsAt > now) next = Math.min(next, row.saleEndsAt);
    if (row.category === "parcel" || row.category === "estate") {
      if (row.saleEndsAt && row.saleEndsAt > now) visible.push(row);
    } else if (creatorSales && row.priceCredits !== undefined && isSaleActive({ ...row, priceCredits: row.priceCredits }, now)) {
      visible.push(row);
    } else if (!deals) {
      visible.push({ ...row, priceCredits: row.compareAtCredits ?? row.priceCredits, compareAtCredits: undefined });
    }
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const update = () => setTime(Date.now());
    // Some LAND listings outlive the browser's maximum timer. Re-arm on every check
    // even when the closest expiry has not changed.
    const timer = window.setTimeout(update, Math.min(2_147_483_647, next - Date.now()));
    window.addEventListener("pageshow", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", update);
    };
  }, [next, checkedAt]);
  return visible;
}

export function useOrgCatalog(request: OrgRequest) {
  const hydrated = useSyncExternalStore(noSubscription, () => true, () => false);
  const landAccess = useMarketplaceAccess("everyone");
  const { creatorSales } = useShopFlags();
  const land = request.op === "land" || request.op === "lands";
  const deals = request.op === "items" && !!request.deals;
  const restricted = land ? landAccess === "off" : (deals || (request.op === "items" && request.sort === "discount")) && !creatorSales;
  const enabled = hydrated && !restricted && (!land || landAccess === "on");
  const result = useQuery({ ...catalogPreviewQuery(request, creatorSales), enabled });
  const rows = useLiveRows(enabled ? result.data?.rows : undefined, creatorSales, deals);
  return { result, rows, land, landAccess, restricted, creatorSales, hydrated };
}
