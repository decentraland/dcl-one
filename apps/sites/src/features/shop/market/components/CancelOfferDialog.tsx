// from: marketplace@3bf3662f:webapp/src/modules/bid/sagas.ts (CANCEL_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Cancelling an offer of one's own, in the purchase modal. A signed offer on Polygon is cancelled through the relay, with no
// fee; when the relay sends nothing, a wallet that can send it may, and pay the fee. Any other is the wallet's to send. An
// email account's on Ethereum has a dialog of its own (CancelEthereumOffer).

import { GeneralVerified } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import type { Bid } from "@shop/market/lib/api";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { MetaTransactionError } from "../lib/metaTx";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { bidPrice, cancelBid, isBidExpired, isBidTrade, OfferClosedError, OfferMismatchError } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { markOfferCancelled } from "../store/cancelledOffers";
import { formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "./kit";
import { BlockedBody, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useSignerBlock, type Block, type DialogAsset } from "./tokenDialog";

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed or sent it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the bidder's wallet may send it and pay the fee. */
  | { kind: "pays" }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown" }
  | { kind: "error"; message: ReactNode; retry: boolean }
  | { kind: "done"; txHash: string };

/** How a cancellation that threw ended. `web3`: the wallet can send it itself. */
function cancelFailure(error: unknown, bid: Bid, web3: boolean): Phase {
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown" };
  if (error instanceof MetaTransactionError && web3) return { kind: "pays" };
  if (error instanceof OfferMismatchError || error instanceof OfferClosedError) return { kind: "error", retry: false, message: error.message };
  const failed = (why: string): Phase => ({ kind: "error", retry: true, message: `${why} Your offer is still open.` });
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
  const { account } = useShopWallet();
  const provider = useShopProvider({ managed });
  const [openedAs] = useState(account);
  const moved = account !== openedAs;
  const attempts = useReviewAttempts(moved);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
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

  async function cancel(mode: "gasless-only" | "direct") {
    if (!provider || block || busy) return;
    setPhase({ kind: "working", answered: false });
    try {
      const txHash = await cancelBid({ provider, review: attempts.begin(), bid, mode, wait, onAnswered: () => setPhase({ kind: "working", answered: true }) });
      setPhase({ kind: "done", txHash });
      markOfferCancelled(bid.tradeId || bid.id);
    } catch (error) {
      setPhase(cancelFailure(error, bid, !managed));
    }
  }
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
    review: "Cancel your offer",
    working: "Cancel your offer",
    pays: "Cancel your offer",
    pending: "Still confirming",
    unknown: managed ? "Check your offer" : "Check your wallet",
    error: "Oops! Something went wrong",
    done: "Offer cancelled!",
  };
  const working = phase.kind === "working" && (phase.answered || managed) ? "Cancelling your offer…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: "We couldn't tell whether the cancellation went out.",
    done: "Your offer was cancelled.",
  };
  const row = <TokenAsset token={asset} price={price === null ? null : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />} />;
  const ends = isBidExpired(bid) ? null : <> If you do nothing, it ends by itself on {formatDate(bid.expiresAt)}, at no cost.</>;

  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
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
          <DialogNote>Nobody can accept your offer for {named} once it&apos;s cancelled.</DialogNote>
          {relayed ? null : (
            <DialogWarning>
              Your wallet pays the network fee on {network}.{ends}
            </DialogWarning>
          )}
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={close}>
              Keep it
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void cancel(relayed ? "gasless-only" : "direct")}>
              Cancel the offer
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !block ? (
        <DialogBody testId="shop-cancel-offer-pays">
          {row}
          <DialogWarning alert>
            Cancelling with no network fee isn&apos;t available right now, and nothing was sent. You can send it from your wallet and pay the fee on {network}.{ends}
          </DialogWarning>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={close}>
              Keep it
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void cancel("direct")}>
              Pay the fee and cancel
            </DialogButton>
          </DialogCtas>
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
          testId="shop-cancel-offer-unknown"
          text={
            <>
              We couldn&apos;t tell whether your offer for {named} was cancelled. Check {managed ? "whether it's still in My items" : "your wallet's activity"} before you try again.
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

      {phase.kind === "error" ? <ErrorBody headline="Your offer wasn't cancelled." message={phase.message} onClose={close} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-cancel-offer-done" text={<>Nobody can accept your offer for {named} any more. It can still show in the Shop for a few minutes.</>}>
          <DialogCtas stack>
            {viewTransaction}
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
