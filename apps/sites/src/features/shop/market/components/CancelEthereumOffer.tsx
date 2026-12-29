// Cancelling an offer an email account made on Ethereum, from its own address: the offer, its fee and the free way out
// (ShopCancelOffer), then how it goes. The cancel is the purchase store's (market/ethereum), and it is done once the chain
// says that the offer can't be accepted any more.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { ShopCancelOffer, ShopEthereumNotice, ShopEthereumSend, ShopManaAmount, ShopManaLine, ShopOfferCancelled, shopEthereumWaits, type ShopEthereumItem } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import type { Bid } from "@shop/market/lib/api";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import { useEthereumPurchase, type EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { markOfferCancelled } from "../store/cancelledOffers";
import { bidPrice, bidUsd, OfferChangedError, OfferClosedError, prepareOfferCancel } from "../purchase/bids";
import { USD_OFFER_TEXT, UsdOfferPrice } from "./AssetTile";
import { formatDate } from "./kit";

export function CancelEthereumOffer({ bid, item, onClose, env }: { bid: Bid; item: ShopEthereumItem; onClose(): void; env?: EthereumPurchaseEnv }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  // Matched to the row, and frozen: this very trade is what is reviewed and sent, never one read again.
  const trade = useQuery({ queryKey: ["offer-trade", bid.tradeId, account], queryFn: () => prepareOfferCancel(bid, account!), enabled: !!bid.tradeId && !!account, staleTime: Infinity, retry: false });
  const purchase = useRef<EthereumPurchase | null>(null);
  if (trade.data && purchase.current === null) purchase.current = { kind: "cancel", trade: trade.data, item };
  const view = useEthereumPurchase(purchase.current, env);
  useLeaveHold(view.mustStayOpen);
  const usd = bidUsd(bid);
  const mana = bidPrice(bid);
  const cancelled = view.done?.kind === "cancelled";
  useEffect(() => {
    if (cancelled && bid.tradeId) markOfferCancelled(bid.tradeId);
  }, [cancelled, bid.tradeId]);
  /** Closed once it is cancelled, or isn't the row's any more: the pages read their offers again. Not before, or this would go with the row that opened it. */
  const end = () => {
    for (const key of ["bids-by-asset", "bids-by-address", "open-offers"]) void qc.invalidateQueries({ queryKey: [key] });
    invalidateShopQueries('["activity-offers"');
    invalidateShopQueries('["land-bids"');
    onClose();
  };
  const funding = useEthereumFunding({ account, free: view.send === null || view.send.kind === "fee-moved", refresh: () => void view.refresh() });
  const close = () => {
    if (!view.mustStayOpen) onClose();
  };
  if (cancelled) return <ShopOfferCancelled onClose={end} />;
  // Read, and it isn't the row's any more: another read of the same row would end the same.
  if (trade.error instanceof OfferChangedError || trade.error instanceof OfferClosedError)
    return <ShopEthereumNotice reason={trade.error instanceof OfferClosedError ? "offer-closed" : "offer-changed"} onRetry={end} onClose={onClose} />;
  if (trade.isError) return <ShopEthereumNotice reason="offer-unread" onRetry={() => void trade.refetch()} onClose={onClose} />;
  // A cancel waits for nobody, but this browser has to keep what it sends.
  if (view.historyBlocked && (view.send === null || (view.send.kind === "failed" && view.send.steps.every((step) => step.state === "waiting"))))
    return <ShopEthereumNotice forOffers reason="history" onRetry={() => void view.refresh()} onClose={onClose} />;
  if (funding.dialog) return funding.dialog;
  // The sender may still find a step it can't go before (a lost one at a lower nonce): the failure or new fee says so, as the
  // others do.
  const keptBehind = (view.send?.kind === "failed" || view.send?.kind === "fee-moved") && !!view.waitsForAnother;
  if (view.send)
    return (
      <ShopEthereumSend
        purpose="cancel"
        state={view.send}
        txUrl={keptBehind ? (view.waitsForAnother?.txUrl ?? null) : view.txUrl}
        usd={view.usd}
        busy={view.busy}
        onConfirmFee={() => void view.confirmFee()}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        waits={keptBehind && shopEthereumWaits(view.waitsForAnother)}
        onCheckAgain={keptBehind || (view.send.kind === "unconfirmed" && !view.tryAgain) ? () => void view.refresh() : undefined}
        onClose={close}
      />
    );
  return (
    <ShopCancelOffer
      item={item}
      offered={usd !== null ? <UsdOfferPrice usdWei={usd} /> : mana !== null ? <ShopManaAmount wei={mana} chainId={bid.chainId} /> : "Price unavailable"}
      offeredNote={usd !== null ? <ShopManaLine network="ethereum">{USD_OFFER_TEXT}</ShopManaLine> : undefined}
      expires={formatDate(bid.expiresAt)}
      funds={view.funds}
      address={account ?? undefined}
      onBuyEth={funding.onBuyEth}
      onItsWay={funding.onItsWay}
      onRetry={() => void view.refresh()}
      ethUsd={view.usd.eth}
      onConfirm={() => void view.confirm()}
      busy={view.busy}
      onClose={close}
    />
  );
}
