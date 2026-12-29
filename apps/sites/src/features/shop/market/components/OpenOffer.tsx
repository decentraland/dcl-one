// The account's own signed offer on what an offer dialog is for, in place of its form: the Shop takes one at a time.
import { Alert, Button, ShopManaText } from "@dcl/one-ui";
import type { Bid } from "@shop/market/lib/api";
import { formatMana, type ManaWei } from "@shop/model/money";
import { bidPrice, bidUsd } from "../purchase/bids";
import { offerKey, useCancelledOffers, useCancelLockedOffers } from "../store/cancelledOffers";
import { usdPrice } from "./AssetTile";
import { formatDate, manaNetworkOf } from "./kit";

/**
 * `onCheck` reads the account's offers again. Cancelled here, or being cancelled, an offer is still listed until the Shop
 * reads it from the chain, and until then it takes no other.
 */
export function OpenOffer({ offer, onCancel, onCheck }: { offer: Bid; onCancel: () => void; onCheck: () => void }) {
  const cancelled = useCancelledOffers().has(offerKey(offer));
  const cancelling = useCancelLockedOffers().has(offerKey(offer));
  const control = (label: string, onClick: () => void) => (
    <Button size="sm" variant="secondary" onClick={onClick}>
      {label}
    </Button>
  );
  if (cancelled)
    return (
      <Alert tone="info" title="Your offer was cancelled" control={control("Check again", onCheck)}>
        The Shop can take a few minutes to see it. After that you can make another one.
      </Alert>
    );
  if (cancelling)
    return (
      <Alert tone="info" title="Your offer is being cancelled" control={control("Check again", onCheck)}>
        Once that&apos;s confirmed you can make another one. If it&apos;s still open in a few minutes, reload the page to cancel it again.
      </Alert>
    );
  const usd = bidUsd(offer);
  return (
    <Alert tone="info" title="You already have an offer on this" control={control("Cancel it", onCancel)}>
      {usd !== null ? usdPrice(usd) : <ShopManaText network={manaNetworkOf(offer.chainId)} amount={formatMana(bidPrice(offer) ?? (0n as ManaWei), { group: true })} />}, until {formatDate(offer.expiresAt)}. To make another one, cancel it first or let it expire.
    </Alert>
  );
}
