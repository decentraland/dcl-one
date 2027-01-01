// from: marketplace@3bf3662f:webapp/src/modules/bid/sagas.ts (CANCEL_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Cancelling an offer of one's own, in the purchase modal. A signed offer on Polygon is cancelled through the relay, with no
// fee. When the relay refuses it in a way that shows nothing was sent, a wallet that can send it may, and pay the fee, unless
// the relay's simulation of the call reverted (`relayRejectsCall`): the network would reject it too. Any other is the
// wallet's to send. A cancellation that went out, or may have, is never sent again from this page. An email account's on
// Ethereum has a dialog of its own (CancelEthereumOffer).
//
// An email account's in-app wallet asks nobody before it signs, so it cancels only the trade the account confirmed here:
// read as the dialog opens and matched to exactly the row shown (`prepareOfferCancel`), Cancel offer waiting until it is.
// That frozen trade is the confirmed intent, under the sign-in it was read with.

import { AttemptEndedError, type Exit } from "@shop/checkout/chain/attempts";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { ShopManaLine } from "@dcl/one-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText, relayThrottleText } from "@shop/checkout/lib/errors";
import type { Bid } from "@shop/market/lib/api";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { sameAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { liveWhile } from "@shop/model/review";
import { shopPath } from "@shop/route-pages";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { onChainTrade, type Trade } from "../lib/trades";
import { earlierUntold, declined, failureFor, isTxPending, isTxReverted, WALLET_ON_ANOTHER_ACCOUNT, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { bidPrice, bidUsd, cancelBid, isBidExpired, isBidTrade, OFFER_UNCONFIRMED_TEXT, OfferCancelledError, OfferChangedError, OfferClosedError, OfferMismatchError, prepareOfferCancel } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { markOfferCancelled, offerKey, reserveOfferCancel } from "../store/cancelledOffers";
import { USD_OFFER_TEXT, usdPrice } from "./AssetTile";
import { formatDate, ManaAmount, manaNetworkOf, useShopProvider, useSignsInApp } from "./kit";
import { PayFeeBody, payOffer, type PayOffer } from "./payFee";
import { retryOf, TryAgainBody } from "./tryAgain";
import { BlockedBody, DialogHint, FeeRow, OthersWriteDialog, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useOwnWrite, useSignerBlock, type Block, type DialogAsset } from "./tokenDialog";
import { reportBidCancelled } from "../lib/funnelEvents";

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed or sent it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the bidder's wallet may send it and pay the fee. */
  | { kind: "pays"; offer: PayOffer }
  /** An earlier one may still run: this one goes only if its owner chooses to try again. */
  | { kind: "warned"; exit: Exit }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown"; wait?: string }
  /** `headline`: what is known of the offer, when the failure can't say that it is still there. */
  | { kind: "error"; headline?: string; message: ReactNode; retry: boolean; closeLabel?: string }
  | { kind: "done" };

/**
 * An email account's cancellation as its dialog prepares it: `off` for any other, `reading` its trade, `ready` matched
 * (the trade and the sign-in it was read under), `unread` when the read failed, `changed` when it isn't the row's.
 */
type Prepared = { kind: "off" } | { kind: "reading" } | { kind: "ready"; trade: Trade; signedIn: () => boolean } | { kind: "unread" } | { kind: "changed"; message: string };

/**
 * Prepares the cancellation of `bid` for `account` while `on`: its trade read and matched to the row, again whenever the
 * row's terms change or `again` is bumped. The sign-in is taken before the read: a read answered under another one,
 * even of the same account, is read again under it, and a late answer for an earlier row or sign-in is dropped.
 */
function usePreparedCancel(on: boolean, bid: Bid, account: string | null, again: number): Prepared {
  const [prepared, setPrepared] = useState<Prepared>(on ? { kind: "reading" } : { kind: "off" });
  const [reread, setReread] = useState(0);
  const { tradeId, price, expiresAt, fingerprint, contractAddress, tokenId, itemId, chainId, bidder, tradeContractAddress } = bid;
  useEffect(() => {
    if (!on || !account) {
      setPrepared({ kind: "off" });
      return;
    }
    let current = true;
    const signedIn = signedInAs(account);
    setPrepared({ kind: "reading" });
    prepareOfferCancel(bid, account).then(
      (trade) => {
        if (!current) return;
        if (signedIn()) setPrepared({ kind: "ready", trade, signedIn });
        else setReread((n) => n + 1);
      },
      (error: unknown) => {
        if (!current) return;
        if (!signedIn()) setReread((n) => n + 1);
        else if (error instanceof OfferChangedError || error instanceof OfferClosedError) setPrepared({ kind: "changed", message: error.message });
        else setPrepared({ kind: "unread" });
      },
    );
    return () => {
      current = false;
    };
    // The row's terms, not its object: a list read again with the same offer keeps what was prepared.
  }, [on, account, again, reread, tradeId, price, expiresAt, fingerprint, contractAddress, tokenId, itemId, chainId, bidder, tradeContractAddress]);
  return prepared;
}

const NOT_CANCELLED = "Your offer wasn't cancelled.";
const NOT_THE_BIDDER_TEXT = "This account isn't the one that made the offer.";
/** An earlier cancellation, from before a reload, may have gone out, or the offer may be taken: it doesn't say that the offer stands. */
const COULD_NOT_CANCEL = "We couldn't cancel this offer.";

/** How a cancellation that threw ended. `web3`: the wallet can send it itself. `switches`: the offer is the signed-in account's, and its own wallet can go back to that account. `inApp`: an email account's signer signed it, with no wallet to unlock. */
function cancelFailure(thrown: unknown, bid: Bid, web3: boolean, switches: boolean, inApp: boolean): Phase {
  const error = failureFor(thrown, !web3);
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  const exit = retryOf(error);
  if (exit) return { kind: "warned", exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait };
  // The earlier one may have cancelled it; with one still being made, it isn't known yet that it failed.
  if (error instanceof AttemptEndedError) return { kind: "unknown" };
  if (earlierUntold(error)) return { kind: "error", retry: true, headline: "", message: error.message };
  /** Nothing is left to try: the only way on is to close. */
  const over = (headline: string, message: string, closeLabel = "Close"): Phase => ({ kind: "error", retry: false, headline, message, closeLabel });
  const throttle = relayThrottleText(error);
  if (throttle) return { kind: "error", retry: true, message: throttle };
  // Paying for a call the network would reject would lose the fee.
  if (error instanceof MetaTransactionError && relayRejectsCall(error))
    return over(COULD_NOT_CANCEL, "The relay rejected the request, so nothing was sent. Your offer may have been accepted or cancelled already.");
  const offer = web3 ? payOffer(error) : null;
  if (offer) return { kind: "pays", offer };
  if (error instanceof OfferClosedError) return over("This offer isn't open any more.", "There's nothing left to cancel.");
  // Closing it reads the offers again. An older offer, checked on its own contract, would be read the same.
  if (error instanceof OfferMismatchError)
    return isBidTrade(bid) ? over("We couldn't check this offer.", OFFER_UNCONFIRMED_TEXT, "Refresh") : over("We couldn't check this offer.", "It can't be cancelled from here.");
  if (error instanceof WalletAccountChangedError) return { kind: "error", retry: true, headline: COULD_NOT_CANCEL, message: switches ? WALLET_ON_ANOTHER_ACCOUNT : NOT_THE_BIDDER_TEXT };
  const failed = (message: string): Phase => ({ kind: "error", retry: true, message });
  if (error instanceof MetaTransactionError) return failed(relayLimitText(error) ?? "Cancelling with no network fee isn't available right now.");
  if (declined(error)) return failed("The request was cancelled.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(bid.chainId as ChainId)} for the network fee.`);
  // What a contract rejects is most often an offer already taken or cancelled: paying for another try would lose the fee.
  if (isTxReverted(error)) return over(COULD_NOT_CANCEL, "The network rejected it. Your offer may have been accepted or cancelled already.");
  return { kind: "error", retry: true, headline: COULD_NOT_CANCEL, message: friendlyError(error, "Try again in a moment.", { inApp }) };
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
  const relayed = isPolygon(bid.chainId);
  // The in-app wallet signs only what this dialog prepared; a browser wallet asks its user, as before.
  const inApp = useSignsInApp();
  const [again, setAgain] = useState(0);
  const prepared = usePreparedCancel(inApp && relayed && isBidTrade(bid) && !moved, bid, openedAs, again);
  const signer = useSignerBlock({ what: "Cancelling an offer", managed, sendsOn: relayed ? null : (bid.chainId as ChainId) });
  const block: Block | null = account && moved ? { text: NOT_THE_BIDDER_TEXT } : signer;
  const price = bidPrice(bid);
  const usd = bidUsd(bid);
  const network = chainLabel(bid.chainId);
  const named = <TokenNameText token={asset} />;
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  const own = useOwnWrite();
  const others = !own.mine && phase.kind !== "review" && phase.kind !== "pays" && phase.kind !== "warned";
  if (others && !busy && !block) setPhase({ kind: "review" });
  if (typeof document === "undefined") return null;

  // Confirming it locks the offer in the offers store before anything is asked, even once this dialog closes: its rows stop
  // offering Cancel, so a second fee is never asked for it. The lock stays when it went out, or may have, and ends when
  // nothing was sent, a relay's refusal included: paying for it is confirmed again.
  async function cancel(mode: "gasless-only" | "direct", paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet || block || busy) return;
    // Signed in anew since it was read, even as the same account: it is read again under this sign-in, and only a later
    // press, once that read is done, cancels anything.
    if (prepared.kind === "ready" && !prepared.signedIn()) {
      setAgain((n) => n + 1);
      return;
    }
    // An email account cancels the trade it confirmed, and only once it is prepared, under the sign-in it was read with.
    const reviewed = prepared.kind === "ready" ? prepared : null;
    if (prepared.kind !== "off" && (!reviewed || !openedAs)) return;
    own.press();
    setViaRelay(relayed && mode === "gasless-only");
    // Another cancellation of this offer is on its way from this page, or may have gone out: this one is never sent.
    const hold = reserveOfferCancel(offerKey(bid));
    if (!hold) {
      setPhase({ kind: "unknown" });
      return;
    }
    setPhase({ kind: "working", answered: false });
    const done = () => {
      setPhase({ kind: "done" });
      markOfferCancelled(offerKey(bid));
      hold.sent();
    };
    try {
      const onAnswered = () => setPhase({ kind: "working", answered: true });
      if (reviewed && openedAs) {
        const review = liveWhile(attempts.begin(exit), reviewed.signedIn);
        const { trade } = reviewed;
        const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
        if (!venue) throw new OfferMismatchError();
        // What the account confirmed: this one trade, on the marketplace it was signed for, by its signer.
        const confirmed = confirmIntent({
          kind: "tradeCancel",
          account: openedAs.toLowerCase(),
          chainId: trade.chainId,
          venue: venue.address,
          trade: onChainTrade(trade, openedAs.toLowerCase()) as unknown as OnChainTrade,
        });
        await cancelBid({ provider: intentProvider(wallet, confirmed, () => review.live()), review, bid, reviewed: trade, mode, wait, onAnswered });
      } else {
        await cancelBid({ provider: wallet, review: attempts.begin(exit), bid, mode, wait, onAnswered });
      }
      void reportBidCancelled(bid);
      done();
    } catch (error) {
      // Cancelled before, which the page hadn't heard: what its bidder wanted is done, and nothing was sent now.
      if (error instanceof OfferCancelledError) return done();
      const ended = cancelFailure(error, bid, !managed, !inApp && !!openedAs && sameAddress(openedAs, bid.bidder), inApp);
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
  const readOffersAgain = () => {
    for (const key of ["bids-by-asset", "bids-by-address", "open-offers", "offer-terms"]) void qc.invalidateQueries({ queryKey: [key] });
  };
  /** The pages read their offers again as it closes: sooner, this would go with the row that opened it. */
  const close = () => {
    if (phase.kind !== "review" && phase.kind !== "pays" && phase.kind !== "warned") readOffersAgain();
    onClose();
  };
  /** An offer that changed: the pages read it again, and it shows as it is now. */
  const refresh = () => {
    readOffersAgain();
    onClose();
  };

  const txUrl = phase.kind === "pending" ? explorerTxUrl(bid.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Phase["kind"], string> = {
    review: "Cancel offer",
    working: "Cancel offer",
    pays: "Cancel offer",
    warned: "Check your last try",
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
  const row = <TokenAsset token={asset} price={usd !== null ? usdPrice(usd) : price === null ? null : <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />} />;
  const inDollars = usd === null ? null : <DialogHint testId="shop-cancel-offer-in-usd"><ShopManaLine network={manaNetworkOf(bid.chainId)}>{USD_OFFER_TEXT}</ShopManaLine></DialogHint>;
  // Doing nothing is free while the offer is open: it ends by itself.
  const avoid = isBidExpired(bid) ? null : <DialogHint>You can avoid the network fee by letting your offer expire on {formatDate(bid.expiresAt)}.</DialogHint>;
  const fee = <FeeRow label="Network fee" value={`Paid in ${gasTokenSymbol(bid.chainId as ChainId)} from your wallet`} testId="shop-cancel-offer-fee" />;
  const ctas = (paid: boolean) => (
    <DialogCtas stack>
      <DialogButton variant="secondary" onClick={close}>
        Keep offer
      </DialogButton>
      <DialogButton variant="primary" disabled={prepared.kind === "reading"} onClick={() => void cancel(paid ? "direct" : "gasless-only")}>
        Cancel offer
      </DialogButton>
    </DialogCtas>
  );

  if (others) return createPortal(<OthersWriteDialog title="Cancel offer" titled subject={tokenName(asset)} testId="shop-cancel-offer" busy={busy} asset={row} block={block} onClose={close} />, document.body);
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
      {(phase.kind === "review" || phase.kind === "pays" || phase.kind === "warned") && block ? <BlockedBody asset={row} block={block} onClose={close} testId="shop-cancel-offer-blocked" /> : null}

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-cancel-offer-confirm">
          {row}
          {inDollars}
          {relayed ? <FeeRow label="Network fee" value="No fee" testId="shop-cancel-offer-fee" /> : fee}
          {relayed ? null : avoid}
          {prepared.kind === "reading" ? <p role="status">Checking your offer…</p> : null}
          {prepared.kind === "unread" ? <DialogWarning alert>We couldn&apos;t check your offer. Try again in a moment.</DialogWarning> : null}
          {prepared.kind === "changed" ? <DialogWarning alert>{prepared.message}</DialogWarning> : null}
          {prepared.kind === "unread" ? (
            <DialogCtas stack>
              <DialogButton variant="secondary" onClick={close}>
                Keep offer
              </DialogButton>
              <DialogButton variant="primary" onClick={() => setAgain((n) => n + 1)}>
                Try again
              </DialogButton>
            </DialogCtas>
          ) : prepared.kind === "changed" ? (
            <DialogCtas stack>
              <DialogButton variant="secondary" onClick={close}>
                Close
              </DialogButton>
              <DialogButton variant="primary" onClick={refresh}>
                Refresh
              </DialogButton>
            </DialogCtas>
          ) : (
            ctas(!relayed)
          )}
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !block ? (
        <PayFeeBody
          testId="shop-cancel-offer-pays"
          chainId={bid.chainId as ChainId}
          offer={phase.offer}
          unavailable="Cancelling with no network fee isn't available right now, and nothing was sent."
          onLater={close}
          onFails={(error) => setPhase(cancelFailure(error, bid, !managed, false, inApp))}
          readTimeoutMs={wait?.readTimeoutMs}
          onEnds={() => setPhase({ kind: "review" })}
          send={(from) => void cancel("direct", from, phase.offer.call.exit)}
          after={avoid}
        >
          {row}
          {inDollars}
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" && !block ? (
        <TryAgainBody testId="shop-cancel-offer-warned" check={isBidTrade(bid) ? "items" : "offer"} exit={phase.exit} chainId={bid.chainId as ChainId} onClose={close} onRetry={() => void cancel(relayed ? "gasless-only" : "direct", undefined, phase.exit)} onEnds={() => setPhase({ kind: "review" })}>
          {row}
          {inDollars}
        </TryAgainBody>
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

      {phase.kind === "error" ? <ErrorBody headline={phase.headline ?? NOT_CANCELLED} message={phase.message} closeLabel={phase.closeLabel} onClose={close} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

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
