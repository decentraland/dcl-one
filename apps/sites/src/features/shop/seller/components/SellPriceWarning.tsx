// The last word on a price before a token goes on sale: anyone can buy it at that price. For LAND far below what parcels sell
// for lately, it says so first, with the figure. It never holds the sale back.
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { aroundMana, farBelow, recentLandSalesQuery, recentMiddlePrice } from "@/data/lib/shop/land-price";
import { landCategoryOf } from "@shop/land/contracts";
import { formatMana, type ManaWei } from "@shop/model/money";
import { DialogWarning } from "../../checkout/components/CheckoutDialog";

const LOW = "This price is well below recent sales";

/**
 * What to tell the seller of LAND at a `price` far below recent sales, or null: for any other price or token, with too few
 * sales to tell, or for an Estate whose count of `parcels` isn't known. The sales are read as the dialog opens; ones read
 * before count while they are recent, and not once a later read failed.
 */
export function useBelowRecentSales(contractAddress: string, price: ManaWei | null, parcels: number | undefined): string | null {
  const land = landCategoryOf(contractAddress);
  const { data: sales, isError } = useQuery(recentLandSalesQuery(land?.network.land ?? null));
  const perParcel = sales && !isError ? recentMiddlePrice(sales, Date.now()) : null;
  const count = land?.category === "parcel" ? 1 : parcels;
  const usual = price === null || perParcel === null || count === undefined ? null : farBelow(price, perParcel, count);
  if (usual === null || perParcel === null) return null;
  const recent = `Recent parcel sales are around ${aroundMana(perParcel)} MANA`;
  return count === 1 ? `${recent}.` : `${recent} each, so about ${aroundMana(usual)} MANA for this Estate's ${count} parcels.`;
}

/** `low`: what `useBelowRecentSales` says of the price. `children`: what else confirming does. */
export function SellPriceWarning({ low, children }: { low: string | null; children?: ReactNode }) {
  const check = <>Anyone can buy it at this price, so check it before you go on.{children}</>;
  return (
    <DialogWarning testId="shop-sell-warning" title={low === null ? undefined : LOW}>
      {low === null ? (
        check
      ) : (
        <>
          {low} <br />
          <br />
          {check}
        </>
      )}
    </DialogWarning>
  );
}

/**
 * The same, before the seller pays for the Marketplace's permission: the price was typed on the step before. `cancels`:
 * the screen has no way back to that step, only out of the dialog.
 */
export function LowPriceBeforeFee({ low, price, cancels = false }: { low: string; price: ManaWei; cancels?: boolean }) {
  return (
    <DialogWarning testId="shop-allow-price" title={LOW}>
      {low} You set {formatMana(price, { group: true })} MANA. To change it, {cancels ? "cancel and start again" : "go back before you pay"}.
    </DialogWarning>
  );
}
