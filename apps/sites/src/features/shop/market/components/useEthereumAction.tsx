// What every dialog of an account's action on Ethereum (market/ethereum/actions.ts) does around its own review: it reads the
// review again as it opens, stays on what it started, and shows the screens of the purchase store under way. The dialog
// brings what is reviewed, its words and how it ended.
import { ShopEthereumFundsCheck, ShopEthereumNotice, ShopEthereumSend, shopEthereumWaits, formatEth, shopEthereumChecks, type ShopEthereumNameRecord, type ShopEthereumPurpose } from "@dcl/one-ui";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { readsAgainOnOpen } from "../../detail/lib/ethereumPay";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import type { ActionDone } from "../ethereum/actions";
import { useEthereumPurchase, type EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { FeeRow } from "./tokenDialog";

/** Failures the account saw with the dialog open: opening it again reviews the action again. */
const seenFailures = new WeakSet<object>();
/** For a failure the account was told outside the dialog. */
export const markFailureSeen = (send: object): void => void seenFailures.add(send);

type Options<T> = {
  /** What the dialog reviews now, null until it is read. The same object while it is the same review. */
  reviewed: T | null;
  account: string | null;
  purpose: ShopEthereumPurpose;
  done: ActionDone;
  /** The fee row's test id. */
  feeTestId: string;
  onClose: () => void;
  env?: EthereumPurchaseEnv;
  /** What confirming a moved fee does instead of sending at once, with `checking` while it is at it. */
  onConfirmFee?: () => void;
  checking?: boolean;
  /** What else to know before confirming a moved fee. */
  feeWarning?: ReactNode;
  /** Nothing new is sent, so no ETH is bought for it. */
  stopped?: boolean;
  /** One that failed is offered again, over a new review; not once the token left the account. */
  retries?: boolean;
  /** Who controls the ENS record of the NAME it is for (`ShopEthereumSend`). */
  record?: ShopEthereumNameRecord;
};

export function useEthereumAction<T extends { purchase: EthereumPurchase }>({ reviewed, account, purpose, done: ends, feeTestId, onClose, env, onConfirmFee, checking = false, feeWarning, stopped = false, retries = false, record }: Options<T>) {
  // While something of it is being sent, or it ended, the dialog stays on that action, whatever its page reads meanwhile.
  // Back at a review nothing is under way, so it is the page's own again: what is confirmed is what is chosen there.
  const [started, setStarted] = useState<T | null>(null);
  const action = started ?? reviewed;
  const view = useEthereumPurchase(action?.purchase ?? null, env, { staysOnceSent: true });
  const done = view.done?.kind === ends;
  const under = view.send !== null || done;
  useLayoutEffect(() => {
    setStarted((now) => (under ? (now ?? action) : null));
  }, [under, action]);
  useLeaveHold(view.mustStayOpen);
  const opened = useRef<EthereumPurchase | null>(null);
  useLayoutEffect(() => {
    if (!action || opened.current === action.purchase) return;
    opened.current = action.purchase;
    // Before the paint, so a review left from an earlier opening never shows.
    if (readsAgainOnOpen(view, view.send !== null && seenFailures.has(view.send))) void view.refresh();
  }, [action, view]);
  useEffect(() => {
    if (view.send?.kind === "failed") markFailureSeen(view.send);
  }, [view.send]);
  // Done, it isn't read again: an order of ETH that ends then would take away what it says of how it ended.
  const funding = useEthereumFunding({ account, free: !done && (view.send === null || view.send.kind === "fee-moved"), refresh: () => void view.refresh(), stopped });
  const close = () => {
    if (!view.mustStayOpen) onClose();
  };

  const nothingSent = view.send === null || (view.send.kind === "failed" && view.send.steps.every((step) => step.state === "waiting"));
  /** The screen that takes the dialog's place, or null while the dialog shows its own. */
  let screen: ReactNode = null;
  if (done) screen = null;
  else if (action && nothingSent && view.historyBlocked) screen = <ShopEthereumNotice forOffers reason="history" onRetry={() => void view.refresh()} onClose={onClose} />;
  // Another send of the same token goes first (`nonceFor`).
  else if (action && nothingSent && view.waitsForAnother) screen = <ShopEthereumNotice forOffers reason="waits" txUrl={view.waitsForAnother.txUrl} onRetry={() => void view.refresh()} busy={view.busy} onClose={onClose} />;
  else if (funding.dialog) screen = funding.dialog;
  else if (view.send) {
    // A failure (a step of it was kept) or a new fee that a new read finds behind another send: the screen says so, links that
    // send and reads again, as the notice would over nothing sent.
    const keptBehind = (view.send.kind === "failed" || view.send.kind === "fee-moved") && !!view.waitsForAnother;
    screen = (
      <ShopEthereumSend
        purpose={purpose}
        state={view.send}
        txUrl={keptBehind ? (view.waitsForAnother?.txUrl ?? null) : view.txUrl}
        usd={view.usd}
        busy={view.busy || checking}
        onConfirmFee={onConfirmFee ?? (() => void view.confirmFee())}
        warning={feeWarning}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        onRetry={retries && !keptBehind && view.send.kind === "failed" && !(view.send.reason === "rejected" && view.send.cause === "moved") ? () => void view.refresh() : undefined}
        record={record}
        waits={keptBehind && shopEthereumWaits(view.waitsForAnother)}
        onCheckAgain={keptBehind || (view.send.kind === "unconfirmed" && !view.tryAgain) ? () => void view.refresh() : undefined}
        onClose={close}
      />
    );
  }

  const fundsReady = view.funds !== "checking" && shopEthereumChecks(view.funds).eth.state === "ready";
  const review = view.review;
  /** What it costs, or what the account needs first to pay for it. */
  const fee =
    !action || (fundsReady && !review) ? null : fundsReady && review ? (
      <FeeRow label="Network fee" value={`about ${formatEth(review.fee.likely, "up")} ETH · up to ${formatEth(review.fee.max, "up")} ETH`} testId={feeTestId} />
    ) : (
      <ShopEthereumFundsCheck feeOnly funds={view.funds} onBuyEth={funding.onBuyEth} onItsWay={funding.onItsWay} address={account ?? undefined} onRetry={() => void view.refresh()} ethUsd={view.usd.eth} />
    );
  return { action, view, done, under, close, screen, buying: funding.dialog !== null, fee, ready: !!review && fundsReady && !view.busy };
}
