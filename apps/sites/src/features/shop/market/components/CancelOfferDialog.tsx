// from: marketplace@3bf3662f:webapp/src/modules/bid/sagas.ts (CANCEL_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Cancelling an offer of one's own, in the purchase modal. A signed offer on Polygon is cancelled through the relay, with no
// fee. When the relay refuses it in a way that shows nothing was sent, a wallet that can send it may, and pay the fee, unless
// the relay's simulation of the call reverted (`relayRejectsCall`): the network would reject it too. Any other is the
// wallet's to send. A cancellation that went out, or may have, is never sent again from this page. An email account's on
// Ethereum has a dialog of its own (CancelEthereumOffer).

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import type { Bid } from "@shop/market/lib/api";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { bidPrice, cancelBid, isBidExpired, isBidTrade, OfferClosedError, OfferMismatchError } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { markOfferCancelled, offerKey, reserveOfferCancel } from "../store/cancelledOffers";
import { formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "./kit";
import { BlockedBody, DialogHint, FeeRow, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useSignerBlock, type Block, type DialogAsset } from "./tokenDialog";

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed or sent it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the bidder's wallet may send it and pay the fee. */
  | { kind: "pays" }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown"; wait?: string }
  | { kind: "error"; message: ReactNode; retry: boolean; closeLabel?: string }
  | { kind: "done"; txHash: string };

/** How a cancellation that threw ended. `web3`: the wallet can send it itself. */
function cancelFailure(error: unknown, bid: Bid, web3: boolean): Phase {
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait };
  // Paying for a call the network would reject would lose the fee.
  if (error instanceof MetaTransactionError && error.code === "rate_limited") {
    const message = relayLimitText(error) ?? "Too many fee-free requests. Try again later.";
    return { kind: "error", retry: true, message };
  }
  if (error instanceof MetaTransactionError && relayRejectsCall(error))
    return { kind: "error", retry: false, closeLabel: "Close", message: "The relay rejected the request, so nothing was sent." };
  if (error instanceof MetaTransactionError && web3) return { kind: "pays" };
  if (error instanceof OfferMismatchError || error instanceof OfferClosedError) return { kind: "error", retry: false, message: error.message };
  const failed = (message: string): Phase => ({ kind: "error", retry: true, message });
  if (error instanceof MetaTransactionError) return failed(relayLimitText(error) ?? "Cancelling with no network fee isn't available right now.");
  if (declined(error)) return failed("You cancelled the request in your wallet.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(bid.chainId as ChainId)} for the network fee.`);
  // What a contract rejects is most often an offer already taken or cancelled: paying for another try would lose the fee.
  if (isTxReverted(error)) return { kind: "error", retry: false, message: "The network rejected it. Your offer may have been accepted or cancelled already." };
  return failed(friendlyError(error, "We couldn't cancel it. Try again in a moment."));
}

/** `managed`: an email account's in-app signer signs it, and sends nothing itself. */
export function CancelOfferDialog({ bid, asset, managed, onClose, wait }: { bid: Bid; asset: DialogAsset; managed: boolean; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider({ managed });
  const [openedAs] = useState(account);
  const moved = account !== openedAs;
  const attempts = useReviewAttempts(moved);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  /** The last cancellation went through the relay alone, and never shows in the wallet's activity. */
  const [viaRelay, setViaRelay] = useState(false);
  const relayed = isBidTrade(bid) && isPolygon(bid.chainId);
  const pays = phase.kind === "pays" || !relayed;
  const signer = useSignerBlock({ what: "Cancelling an offer", managed, sendsOn: pays ? (bid.chainId as ChainId) : null });
  const block: Block | null = account && moved ? { text: "This account isn't the one that made the offer." } : signer;
  const price = bidPrice(bid);
  const network = chainLabel(bid.chainId);
  const named = <TokenNameText token={asset} />;
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  if (typeof document === "undefined") return null;

  // Confirming it locks the offer in the offers store before anything is asked, even once this dialog closes: its rows stop
  // offering Cancel, so a second fee is never asked for it. The lock stays when it went out, or may have, and ends when
  // nothing was sent, a relay's refusal included: paying for it is confirmed again.
  async function cancel(mode: "gasless-only" | "direct") {
    if (!provider || block || busy) return;
    setViaRelay(relayed && mode === "gasless-only");
    // Another cancellation of this offer is on its way from this page, or may have gone out: this one is never sent.
    const hold = reserveOfferCancel(offerKey(bid));
    if (!hold) {
      setPhase({ kind: "unknown" });
      return;
    }
    setPhase({ kind: "working", answered: false });
    try {
      const txHash = await cancelBid({ provider, review: attempts.begin(), bid, mode, wait, onAnswered: () => setPhase({ kind: "working", answered: true }) });
      setPhase({ kind: "done", txHash });
      markOfferCancelled(offerKey(bid));
      hold.sent();
    } catch (error) {
      const ended = cancelFailure(error, bid, !managed);
      if (ended.kind === "pending" || ended.kind === "unknown") hold.sent();
      else hold.release();
      setPhase(ended);
    }
  }
  /** My offers in My items, where the list is read again. */
  const myOffers = () => {
    close();
    navigate(`${shopPath("myItems")}?section=bids`);
  };
  /** The pages read their offers again as it closes: sooner, this would go with the row that opened it. */
  const close = () => {
    if (phase.kind !== "review" && phase.kind !== "pays") for (const key of ["bids-by-asset", "bids-by-address", "open-offers"]) void qc.invalidateQueries({ queryKey: [key] });
    onClose();
  };

  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(bid.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Phase["kind"], string> = {
    review: "Cancel offer",
    working: "Cancel offer",
    pays: "Cancel offer",
    pending: "Still confirming",
    unknown: viaRelay ? "Check your offer" : "Check your wallet",
    error: "Oops! Something went wrong",
    done: "Offer cancelled",
  };
  const working = phase.kind === "working" && (phase.answered || managed) ? "Cancelling your offer…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: "We couldn't tell whether the cancellation went out.",
    done: "Your offer was cancelled.",
  };
  const row = <TokenAsset token={asset} price={price === null ? null : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />} />;
  // Doing nothing is free while the offer is open: it ends by itself.
  const avoid = isBidExpired(bid) ? null : <DialogHint>You can avoid the network fee by letting your offer expire on {formatDate(bid.expiresAt)}.</DialogHint>;
  const fee = <FeeRow label="Network fee" value={`Paid in ${gasTokenSymbol(bid.chainId as ChainId)} from your wallet`} testId="shop-cancel-offer-fee" />;
  const ctas = (paid: boolean) => (
    <DialogCtas stack>
      <DialogButton variant="secondary" onClick={close}>
        Keep offer
      </DialogButton>
      <DialogButton variant="primary" onClick={() => void cancel(paid ? "direct" : "gasless-only")}>
        {phase.kind === "pays" ? "Pay the fee and cancel" : "Cancel offer"}
      </DialogButton>
    </DialogCtas>
  );

  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titled
      subject={tokenName(asset)}
      testId="shop-cancel-offer"
      busy={busy}
      onClose={close}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {(phase.kind === "review" || phase.kind === "pays") && block ? <BlockedBody asset={row} block={block} onClose={close} testId="shop-cancel-offer-blocked" /> : null}

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-cancel-offer-confirm">
          {row}
          {relayed ? <FeeRow label="Network fee" value="No fee" testId="shop-cancel-offer-fee" /> : fee}
          {relayed ? null : avoid}
          {ctas(!relayed)}
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !block ? (
        <DialogBody testId="shop-cancel-offer-pays">
          {row}
          <DialogWarning alert>Cancelling with no network fee isn&apos;t available right now, and nothing was sent. You can send it from your wallet and pay the fee on {network}.</DialogWarning>
          {fee}
          {avoid}
          {ctas(true)}
        </DialogBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody testId="shop-cancel-offer-pending" text={<>The cancellation was sent, and {network} hasn&apos;t confirmed it yet. Your offer for {named} can be accepted until it does.</>}>
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={close}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          wait={phase.wait}
          testId="shop-cancel-offer-unknown"
          text={
            <>
              We couldn&apos;t tell whether your offer for {named} was cancelled. Check {viaRelay ? "whether it's still in My items" : "your wallet's activity"} before you try again.
            </>
          }
        >
          <DialogCtas>
            <DialogButton variant="primary" onClick={close}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline="Your offer wasn't cancelled." message={phase.message} closeLabel={phase.closeLabel} onClose={close} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-cancel-offer-done" text="Your offer is no longer active. Your MANA stays in your account.">
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={myOffers}>
              My offers
            </DialogButton>
            <DialogButton variant="primary" onClick={close}>
              Done
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
