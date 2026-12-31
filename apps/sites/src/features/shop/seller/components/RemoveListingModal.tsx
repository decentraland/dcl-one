// from: marketplace@3bf3662f:webapp/src/components/CancelSalePage (CancelSalePage.tsx),
//       webapp/src/modules/translation/locales/en.json (cancel_sale_page.*); shop@2d3bf62:app/src/components/RemoveListingModal/RemoveListingModal.tsx,
//       app/src/lib/buy.ts (cancelListing modes)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Taking a token off sale, in the purchase modal over the token's page (token/:contractAddress/:tokenId/cancel). A trade on
// Polygon is cancelled through the relay, with no fee; when the relay sends nothing, the owner may send it and pay the fee,
// unless the relay says that the network would reject it.
// An on-chain order there is an email account's to cancel through the relay too, and a web3 wallet's to send.
// An email account's listing on Ethereum is taken down from its own address: RemoveEthereumListing's.

import { AttemptBusyError, AttemptEndedError, AttemptError, EARLIER_ENDED, type Exit } from "@shop/checkout/chain/attempts";
import { cancellationAttempt, type CancellationAttempt, CancellationBusy, endedCancellation, matchesCancellation } from "../../market/store/cancellationAttempts";
import { cancellationFailure, cancellationTarget, checkRemoval, inactiveListing, inProgress, OtherOrderRemovedError, RemovalCheckFailed, removeOnce, removeOrderOnce, useRemovalBlock } from "./listingCancellation";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { Alert, GeneralVerified, ShopManaLine } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayThrottleText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { isMyLand } from "@shop/land/my-land";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { sameAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { parseManaWei } from "@shop/model/money";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import {
  DialogBody,
  DialogButton,
  DialogCtas,
  DialogLinkButton,
  DialogNote,
  DialogShell,
  DialogWarning,
  ErrorBody,
  PendingBody,
  ProcessingBody,
  useLeaveHold,
} from "../../checkout/components/CheckoutDialog";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { listingLabel, USD_PRICE_TEXT, usdPrice } from "../../market/components/AssetTile";
import { EnsureQueryClient, ManaAmount, manaNetworkOf, useRelaysOnly, useShopProvider } from "../../market/components/kit";
import { PayFeeBody, payOffer, type PayOffer } from "../../market/components/payFee";
import { retryOf, TryAgainBody } from "../../market/components/tryAgain";
import { useIsOwner, useTokenParams, type TokenRecord } from "../../market/components/TokenAction";
import { BlockedBody, CancelRejectedText, DialogHint, OthersWriteDialog, TokenAsset, TokenDialog, TokenDoneBody, tokenName, TokenNameText, useEthereumScreen, useKeptScreen, useOwnWrite, useSignerBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { emailTradingStopped, inAppFailureText, useEmailTrading } from "../../market/emailTrading";
import { liveTradeId, markListingCancelled } from "../../market/lib/dead-listings";
import { callRejected, MetaTransactionError } from "../../market/lib/metaTx";
import { cancelTrade, onChainTrade, TradeNotFoundError, type CancelMode } from "../../market/lib/trades";
import type { EthereumPurchaseEnv } from "../../market/ethereum/useEthereumPurchase";
import { earlierUntold, declined, failureFor, isTxPending, type WaitOptions } from "../../market/lib/tx";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { ActiveListings, useSellerListings } from "./ActiveListings";
import { type ListingRef, type RecoveryOrder, type SellerOrder, fetchOwnListings, listingOf, liveOrders, orderKey, orderRef, sameListing, sameOrder, verifyOwnTrade } from "../../market/purchase/ownListing";
import { ListingNotShownError, matchListing, matchOrder, preparedPrice, samePreparedListing } from "../lib/emailResale";
import { patchManageCaches } from "../lib/manage-cache";
import { forResale, resaleEnded, resaleHolds, reviewResale } from "../lib/resaleAuthority";
import { usePreparedListing } from "../lib/usePreparedListing";
import { RemoveEthereumListing, useRemovesAfterSignIn, useRemovesOnEthereum } from "./RemoveEthereumListing";
import { reportSaleCancelled } from "../../market/lib/funnelEvents";

/** The token has no such listing any more: somebody bought it, or it was removed elsewhere. */
class ListingGoneError extends Error {
  override name = "ListingGoneError";
}

/** The web Shop doesn't let this email account take listings down now (`reviewResale`): nothing was signed. */
class EmailTradingOffError extends Error {
  override name = "EmailTradingOffError";
}

type Phase =
  | { kind: "review"; revertedAttempt?: string }
  /** `answered`: the wallet signed it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  | { kind: "inactive" }
  /** The relay sent nothing, and not because the network would reject it: the owner may send it and pay the fee. */
  | { kind: "pays"; offer: PayOffer; replacement?: CancellationAttempt }
  /** An earlier one may still run: this one goes only if its owner chooses to try again. */
  | { kind: "warned"; exit: Exit }
  | { kind: "pending"; txHash: string; repeated?: boolean; attempt?: string }
  | { kind: "unknown"; wait?: string; relayed: boolean }
  /** `busy`: another request for it is being made, so it isn't known yet that it failed. */
  | { kind: "error"; message: ReactNode; retry: boolean; repeated?: boolean; busy?: boolean }
  | { kind: "done"; txHash: string; remaining: SellerOrder[] | null };

function rejectedRemoval(token: TokenRecord): Phase {
  return { kind: "error", retry: true, message: <CancelRejectedText token={token} /> };
}

/**
 * How a cancellation that threw ended (`guardStep`). Only the relay's word that it sent nothing opens the paid one, and
 * never for an email account (`relaysOnly`), which doesn't send it itself.
 */
function cancelFailure(thrown: unknown, token: TokenRecord, relaysOnly: boolean, replacement?: CancellationAttempt): Phase {
  const error = failureFor(thrown, relaysOnly);
  const held = cancellationFailure(error);
  if (held) return { kind: "error", retry: false, message: held };
  // The headline says that the listing wasn't removed. An earlier attempt may have removed it since.
  const check = replacement ? "Check My items to see if it's still for sale." : null;
  const after = check ? ` ${check}` : "";
  if (error instanceof OtherOrderRemovedError) return { kind: "error", retry: false, message: <>Another listing of <TokenNameText token={token} /> was removed instead of this one. Check My items to see if it&apos;s still for sale.</> };
  if (error instanceof RemovalCheckFailed) return { kind: "error", retry: true, message: check ?? "Try again in a moment." };
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  const exit = retryOf(error);
  if (exit) return { kind: "warned", exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, relayed: error.relayed };
  // The earlier one may have removed it.
  if (error instanceof AttemptEndedError) return { kind: "error", retry: true, repeated: true, message: `${EARLIER_ENDED} Check My items to see if it's still for sale.` };
  if (earlierUntold(error)) return { kind: "error", retry: true, busy: true, message: `${error.message}${error instanceof AttemptBusyError ? "" : after}` };
  if (error instanceof EmailTradingOffError) return { kind: "error", retry: false, message: `Removing listings from this account isn't available right now.${after}` };
  if (error instanceof ListingNotShownError) return { kind: "error", retry: false, message: <>This listing isn&apos;t the one shown here. Open it again to see how it is now.</> };
  const throttle = relayThrottleText(error);
  if (throttle) return { kind: "error", retry: true, message: `${throttle}${after}` };
  // What a contract rejects is most often a listing already sold or removed: paying for another try would lose the fee. The
  // relay's word that it would fail on chain reads as the network's own.
  if (callRejected(error)) return rejectedRemoval(token);
  if (error instanceof MetaTransactionError && relaysOnly) return { kind: "error", retry: true, message: `Removing it with no network fee isn't available right now.${after}` };
  const offer = payOffer(error);
  // An earlier request that may still run would remove it too, or another listing of the same token later: not paid for.
  if (offer && !offer.call.exit && replacement && (!replacement.nonce || replacement.repeated)) return { kind: "unknown", relayed: true };
  if (offer) return { kind: "pays", offer, replacement };
  if (declined(error)) return { kind: "error", retry: true, message: `The request was cancelled.${after}` };
  if (error instanceof ListingGoneError || error instanceof TradeNotFoundError) return { kind: "error", retry: false, message: "This listing is already gone." };
  if (noFundsForFee(error)) return { kind: "error", retry: true, message: `You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee.${after}` };
  return { kind: "error", retry: true, message: `${(relaysOnly ? inAppFailureText : friendlyError)(error, "Try again in a moment.")}${after}` };
}

/**
 * Why this account can't take the token off sale now; null when it can. `changed`: its listing is not the one on screen.
 * `managed`: an email account's in-app wallet signs, where the web Shop lets it take this token's listing down. `stopped`:
 * an email account that the web Shop doesn't let take it down now (`emailTradingStopped`).
 */
function useRemoveBlock(token: TokenRecord, changed: boolean, sendsItself: boolean, recovering: boolean, managed: boolean, stopped: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const name = <TokenNameText token={token} />;
  const signer = useSignerBlock({ what: "Removing this listing", managed, sendsOn: sendsItself ? token.chainId : null });
  if (!account) return signer;
  if (!token.isOnSale && !recovering) return { text: <>{name} isn&apos;t for sale.</> };
  if (!owner) return { text: <>You don&apos;t own {name}, so you can&apos;t remove its listing.</> };
  if (changed) return { text: <>The listing of {name} isn&apos;t the one you were looking at. Open it again to see how it is now.</> };
  if (stopped) return { text: <>Removing listings from this account isn&apos;t available right now.</> };
  return signer;
}

export function RemoveListing({ token, keep, onClose, wait, recovery }: { recovery?: RecoveryOrder; token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  // An email account takes a listing down only where the web Shop lets it (`useEmailTrading`), through the relay.
  const relaysOnly = useRelaysOnly();
  const trading = useEmailTrading(token);
  const managed = relaysOnly && trading === "on";
  const provider = useShopProvider({ managed });
  const [progress, setPhase] = useState<Phase>({ kind: "review" });
  const moved = useKeptScreen(keep, progress.kind !== "review" && progress.kind !== "pays" && progress.kind !== "warned");
  // The listing as it was when the dialog opened: no other one is taken down for it, here or after the fee is asked for.
  const dead = (tradeId: string) => !liveTradeId(qc, tradeId);
  const [initial] = useState(() => listingOf(token, dead));
  const book = useSellerListings(token, recovery);
  const [choice, setChoice] = useState<SellerOrder>();
  // A signed removal can start without an order row. Its trade id still identifies the attempt.
  const [sentTrade, setSentTrade] = useState<ListingRef>();
  // A failed index read cannot authorize a different cancellation. Only the original
  // signed listing can be checked independently through the trade endpoint.
  // An email account takes down only a listing its list read: its price is what the account confirms.
  const independent = !recovery && !relaysOnly && initial?.kind === "trade" ? initial : null;
  const fallback = book.isError && independent && (!choice || sameListing(orderRef(choice), independent)) ? independent : null;
  const orders = liveOrders(book.data ?? [], dead);
  const multiple = orders.length > 1;
  const selected = sentTrade
    ? orders.find((row) => sameListing(orderRef(row), sentTrade))
    : choice ?? (!fallback && orders.length === 1 ? orders[0] : undefined);
  const listing = sentTrade ?? fallback ?? (selected && orderRef(selected));
  const changed = !sameListing(listingOf(token, dead), initial) ||
    (!!choice && book.isSuccess && !orders.some((row) => sameOrder(row, choice))) ||
    (book.isSuccess && !orders.some((row) => recovery ? sameOrder(row, recovery) : sameListing(orderRef(row), initial)));
  const attempts = useReviewAttempts(moved || changed);
  const relayed = !!listing && isPolygon(token.chainId);
  const signer = useRemoveBlock(token, changed, !relaysOnly && !!listing && !relayed, !!recovery, managed, emailTradingStopped(relaysOnly, trading, token));
  // An email account's in-app wallet asks nobody, so the listing is read and matched to its list before the press: what the
  // account confirms is that one listing.
  const prepares = managed && relayed && !!selected && book.isSuccess;
  const { prepared, again } = usePreparedListing(prepares ? selected : null, token, account);
  const preparing = prepares && (prepared.kind === "off" || prepared.kind === "reading");
  // With one listing the dialog shows the token's own price: the listing taken down has to be at that one.
  const shown = !multiple && !recovery ? token.listing?.price : undefined;
  const otherPrice = prepares && !!shown && parseManaWei(selected.price) !== (shown.kind === "mana" ? shown.wei : shown.usdWei);
  // What an email account confirms is the price as signed, which says whether it is in MANA or in dollars.
  const signed = prepares && prepared.kind === "ready" ? preparedPrice(prepared.listing) : null;
  const unmatched = prepares && (prepared.kind === "changed" || prepared.kind === "unread" || otherPrice);
  const signedPrice = !signed || unmatched || changed ? null : signed.kind === "mana" ? <ManaAmount wei={signed.wei} network={manaNetworkOf(token.chainId)} /> : usdPrice(signed.usdWei);
  // The token's own price doesn't say its currency: an email account sees it only for an on-chain listing, always in MANA.
  const priced = !relaysOnly || initial?.kind === "order" ? listingLabel(token) : (signedPrice ?? (unmatched || changed || book.isError ? "Price unavailable" : null));
  const preparedBlock: Block | null = prepares && (prepared.kind === "changed" || otherPrice) ? {
    text: <>The listing of {<TokenNameText token={token} />} isn&apos;t the one you were looking at. Open it again to see how it is now.</>,
  } : null;
  const target = listing && sameAddress(account, token.owner) ? cancellationTarget(token, listing, selected?.marketplaceAddress) : null;
  const held = useRemovalBlock(token, target);
  const watching = progress.kind === "pending" || progress.kind === "unknown";
  if (watching && target && held?.removed) {
    setPhase({ kind: "review" });
  } else if (progress.kind === "pending" && target) {
    if (!held) setPhase(rejectedRemoval(token));
    // Only the same attempt losing its hash proves a revert. A different tab can have a new unanswered request.
    else if (held.retry?.status === "unknown") setPhase({ kind: "review", revertedAttempt: progress.attempt });
  }
  // A recovered list changes the screen only. Keep watching for the receipt and never clear the attempt here.
  const recovered = watching && sentTrade && target && book.isSuccess && (!selected || multiple);
  const phase: Phase = !recovered ? progress : selected ? { kind: "review" } : { kind: "inactive" };
  const [reviewAgain, setReviewAgain] = useState<CancellationAttempt>();
  const reviewedAttempt = phase.kind === "pays" ? phase.replacement : reviewAgain;
  const retry = reviewedAttempt && matchesCancellation(held?.retry ?? null, reviewedAttempt) ? reviewedAttempt : undefined;
  const hold = held?.retry ? (retry ? null : {
    ...held,
    text: phase.kind === "review" && phase.revertedAttempt === held.retry.attempt ? <>Your last try didn&apos;t remove the listing. <CancelRejectedText token={token} /> {held.text}</> : held.text,
    action: <>{held.action}<DialogButton variant="primary" onClick={() => { setReviewAgain(held.retry); setPhase({ kind: "review" }); }}>Try again</DialogButton></>,
  }) : held;
  // A receipt in another tab can release the earlier attempt while the fee question is open.
  // The next press then needs a new review, not a payment for the old attempt.
  if (phase.kind === "pays" && phase.replacement && !held) setPhase({ kind: "review" });
  // The refreshed list can lose the order before its receipt arrives.
  const block = (choice || sentTrade) && changed && held?.removed ? held : signer ?? hold ?? preparedBlock ?? ((book.isError && !fallback) || (prepares && prepared.kind === "unread") ? {
    text: "We couldn't verify your active listings.",
    action: <DialogButton variant="primary" onClick={() => (book.isError ? void book.refetch() : again())}>Try again</DialogButton>,
  } : null);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  const own = useOwnWrite();
  const others = !own.mine && (busy || progress.kind === "pending" || progress.kind === "unknown" || progress.kind === "error" || progress.kind === "done");
  if (others && !busy && !block) setPhase({ kind: "review" });

  async function remove(mode: CancelMode, paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet || !target || !listing || block || busy || (phase.kind === "pays" && phase.replacement && !retry)) return;
    // An email account takes down the listing it reviewed, and only once it is prepared, under the sign-in it was read with.
    // Signed in anew since, even as the same account: it is read again, and only a later press goes on.
    const reviewed = managed && prepared.kind === "ready" ? prepared : null;
    if (managed && !reviewed) return;
    if (reviewed && !reviewed.signedIn()) return again();
    own.press();
    setPhase({ kind: "working", answered: false });
    const pressedAs = reviewed && liveWhile(attempts.begin(exit), reviewed.signedIn);
    let review = pressedAs ?? attempts.begin(exit);
    let resale: object | null = null;
    const answered = () => setPhase({ kind: "working", answered: true });
    try {
      if (!sameAddress(account, token.owner)) throw new ListingGoneError();
      if (reviewed && pressedAs && account) {
        resale = reviewResale(
          { op: "removeListing", account, chainId: token.chainId as ChainId, contract: token.contractAddress, tokenId: BigInt(token.tokenId), disclosed: false, current: reviewed.listing.reviewed, next: null },
          () => pressedAs.live(),
        );
        if (!resale) throw new EmailTradingOffError();
        const held = resale;
        review = liveWhile(pressedAs, () => resaleHolds(held));
      }
      const live = fallback ? null : await fetchOwnListings(shopClient(), token.owner, token, recovery).catch((error: unknown) => {
        if (!sameListing(listing, independent)) throw error;
        return null;
      });
      const verified = live && liveOrders(live, dead);
      const order = verified?.find((row) => selected && sameOrder(row, selected));
      if (verified && !order) throw new ListingGoneError();

      if (retry) {
        const outcome = await checkRemoval(token, target, retry);
        if (outcome === "confirmed") return setPhase({ kind: "review" });
        if (outcome === "reverted") return setPhase(retry.repeated ? { kind: "review", revertedAttempt: retry.attempt } : rejectedRemoval(token));
      }
      let txHash: string;
      if (listing.kind === "trade") {
        const trade = await verifyOwnTrade(listing.id, token.owner, token);
        if (!trade || dead(listing.id) || (selected && !sameAddress(trade.contract, selected.marketplaceAddress))) throw new ListingGoneError();
        if (reviewed && resale && account) {
          // Read again only to confirm it is still the listing reviewed: that one, as prepared, is what is cancelled.
          const read = order ? await matchListing(trade, order, token, account) : null;
          const cancelled = reviewed.listing.trade;
          const venue = cancelled && marketplaceForTrade({ contract: cancelled.contract, chainId: cancelled.chainId });
          if (!read || !venue || !samePreparedListing(read, reviewed.listing)) throw new ListingNotShownError();
          const signer = account.toLowerCase();
          const cancellation = forResale(confirmIntent({ kind: "tradeCancel", account: signer, chainId: token.chainId as ChainId, venue: venue.address, trade: onChainTrade(cancelled, signer) as unknown as OnChainTrade }), resale);
          const confirmed = review;
          txHash = await removeOnce(target, (onSubmitted, reserveNonce) => guardStep(intentProvider(wallet, cancellation, () => confirmed.live()), (to) => cancelTrade({ ...to, reserveNonce, onSubmitted, review: confirmed, trade: cancelled, mode: "gasless-only", wait }), answered), retry);
        } else {
          txHash = await removeOnce(target, (onSubmitted, reserveNonce) => guardStep(wallet, (to) => cancelTrade({ ...to, reserveNonce, onSubmitted, review, trade, mode, wait }), answered), retry);
        }
        markListingCancelled(qc, listing.id);
      } else {
        if (!order) throw new ListingGoneError();
        if (reviewed && resale && account) {
          // Its book is read again: the call takes down whichever order it holds for the token.
          const read = await matchOrder(order, token, account);
          if (!read || !samePreparedListing(read, reviewed.listing)) throw new ListingNotShownError();
          const cancellation = forResale(confirmIntent({ kind: "orderCancel", account: account.toLowerCase(), chainId: token.chainId as ChainId, venue: read.reviewed.venue, contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) }), resale);
          const confirmed = review;
          txHash = await removeOrderOnce(target, intentProvider(wallet, cancellation, () => confirmed.live()), { order, token, review: confirmed, wait }, retry, answered);
        } else {
          txHash = await removeOrderOnce(target, wallet, { order, token, review, direct: mode === "direct", wait }, retry, answered);
        }
        markListingCancelled(qc, listing.id);
      }

      // Show the receipt immediately. A lagging index cannot keep the dialog busy or prove all sales are gone.
      setPhase({ kind: "done", txHash, remaining: null });
      void reportSaleCancelled({ category: token.category, tokenId: token.tokenId, priceWei: order?.price ?? null });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      if (!recovery && verified?.length === 1) {
        patchManageCaches(qc, { address: token.owner, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId, category: token.category }, { kind: "removed" });
      }
      void qc.invalidateQueries({ queryKey: ["my-assets", account] });
      void qc.invalidateQueries({ predicate: isMyLand });
      void qc.invalidateQueries({ queryKey: ["owned-token", token.contractAddress, token.tokenId] });
      void qc.invalidateQueries({ queryKey: ["secondary-sale-state"] });
      if (order) {
        void book.refetch().then((refreshed) => {
          if (!refreshed.isSuccess) return;
          const others = liveOrders(refreshed.data, dead).filter((row) => !sameOrder(row, order));
          if (others.length) setPhase({ kind: "done", txHash, remaining: others });
        });
      }
    } catch (error) {
      // Another try starts from the token as it is now.
      if (callRejected(error) || error instanceof OtherOrderRemovedError) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      if (error instanceof OtherOrderRemovedError) void qc.invalidateQueries({ queryKey: ["my-assets", account] });
      // The web Shop stopped letting this account take listings down, and the in-app wallet signed nothing for it: that is
      // what it says. A cancellation that went out, or may have, still says so.
      const refused = error instanceof ReviewEndedError || (error as { code?: unknown } | null)?.code === 4100;
      const ended = resale !== null && refused && resaleEnded(resale) === "off" ? new EmailTradingOffError() : error;
      // Nothing was sent, and what is known of the earlier one was said already: another try goes straight to the review.
      if (!(error instanceof AttemptError) && !retryOf(error)) setReviewAgain(undefined);
      // A missing trade ends this review only. A 404 cannot settle the stored attempt.
      if (retry && listing.kind === "trade" && error instanceof TradeNotFoundError && error.tradeId === listing.id) {
        return setPhase({ kind: "inactive" });
      }
      if (error instanceof CancellationBusy) {
        const current = cancellationAttempt(target.key);
        if (endedCancellation(current)) return setPhase({ kind: "review" });
        // The watcher may have settled this receipt while the retry was checking the listing.
        if (retry?.status === "pending") {
          if (!current) return setPhase(rejectedRemoval(token));
          if (current.status === "unknown" && current.attempt === retry.attempt) return setPhase({ kind: "review", revertedAttempt: retry.attempt });
        }
      }
      const failure = cancelFailure(ended, token, relaysOnly, retry);
      // Keep watching the exact row used by this send, even when it was the only one.
      if (failure.kind === "pending" || failure.kind === "unknown") {
        setChoice(selected);
        setSentTrade(selected ? undefined : listing);
      }
      if (retry && failure.kind === "pending") {
        const sent = cancellationAttempt(target.key);
        const attempt = sent?.status === "pending" && sent.hash === failure.txHash ? sent.attempt : undefined;
        return setPhase({ ...failure, repeated: true, attempt });
      }
      setPhase(retry && failure.kind === "error" ? { ...failure, repeated: true } : failure);
    }
  }

  const txUrl = progress.kind === "done" || progress.kind === "pending" ? explorerTxUrl(token.chainId, progress.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  // The step whose answer was lost went through the relay: the wallet's activity doesn't show it.
  const viaRelay = relaysOnly || (phase.kind === "unknown" && phase.relayed);
  const title: Record<Phase["kind"], string> = {
    review: "Remove listing",
    inactive: "Remove listing",
    working: "Remove listing",
    pays: "Remove listing",
    warned: "Check your last try",
    pending: "Still confirming",
    unknown: viaRelay ? "Check your listing" : "Check your wallet",
    error: "Oops! Something went wrong",
    done: "Listing removed!",
  };
  // An email account's in-app wallet asks nobody.
  const working = (phase.kind === "working" && phase.answered) || relaysOnly ? "Removing the listing…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: viaRelay ? "We couldn't tell whether the listing was taken down." : "We couldn't tell whether the cancellation went out.",
    done: phase.kind === "done" && phase.remaining?.length ? `Listing removed. ${name} is still for sale.` : `Listing removed for ${name}.`,
  };
  const asset = <TokenAsset token={token} price={!token.isOnSale || recovery || held?.removed || phase.kind === "inactive" ? null : multiple ? signedPrice : priced} />;
  // A listing that went while the dialog was open: what it says then is how this removal ended, not that nothing is for sale.
  const choices = multiple && !fallback ? (
    <ActiveListings orders={orders} selected={selected && orderKey(selected)} onSelect={(id) => {
      setSentTrade(undefined);
      setChoice(orders.find((row) => orderKey(row) === id));
      if (phase.kind === "inactive" || recovered) setPhase({ kind: "review" });
    }} />
  ) : null;
  const inDollars = signed?.kind === "usdPegged" ? <DialogHint testId="shop-remove-in-usd"><ShopManaLine network={manaNetworkOf(token.chainId)}>{USD_PRICE_TEXT}</ShopManaLine></DialogHint> : null;
  // A signed Polygon listing can use the relay even if another choice needs a network switch.
  const canReselect = (phase.kind === "review" || phase.kind === "inactive") && !changed && !!provider && sameAddress(account, token.owner) && book.isSuccess;
  const blocked: Block | null = recovered
    ? { text: inProgress, closeLabel: "Close", action: viewTransaction }
    : phase.kind === "inactive" ? { text: inactiveListing } : phase.kind === "review" || phase.kind === "pays" || phase.kind === "warned" ? block : null;

  if (others) return <OthersWriteDialog title="Remove listing" subject={name} testId="shop-remove" busy={busy} asset={<TokenAsset token={token} />} block={block} onClose={onClose} />;
  return (
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-remove"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {blocked ? <BlockedBody asset={<>{asset}{canReselect ? choices : null}</>} block={blocked} onClose={onClose} testId="shop-remove-blocked" /> : null}

      {phase.kind === "review" && !blocked && (book.isPending || (preparing && !multiple)) ? <ProcessingBody text="Checking active listings…" /> : null}
      {phase.kind === "review" && !blocked && (book.isSuccess || fallback) && !(preparing && !multiple) ? (
        <DialogBody testId="shop-remove-confirm">
          {asset}
          {fallback ? <DialogWarning>We couldn&apos;t check your other listings. You can still remove this one.</DialogWarning> : null}
          {choices ? (
            <>
              {choices}
              {inDollars}
              <Alert tone="info" role="note">Only the selected listing will be removed. Other listings will stay active.</Alert>
            </>
          ) : (
            <>
              {recovery ? <ActiveListings orders={orders} /> : null}
              {inDollars}
              <DialogNote>Remove this listing for {named}?</DialogNote>
            </>
          )}
          {!listing || relayed ? null : <DialogWarning>Your wallet pays the network fee on {network}.</DialogWarning>}
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" disabled={!listing || preparing} onClick={() => void remove(relayed ? "gasless-only" : "direct")}>
              Remove listing
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !blocked ? (
        <PayFeeBody
          testId="shop-gasless-failed"
          chainId={token.chainId as ChainId}
          offer={phase.offer}
          unavailable={phase.replacement ? "This request couldn't be sent without a network fee." : "The cancellation with no network fee isn't available right now, and nothing was sent."}
          onLater={onClose}
          onFails={() => setPhase(rejectedRemoval(token))}
          onEnds={() => setPhase({ kind: "review" })}
          send={(from) => void remove("direct", from, phase.offer.call.exit)}
          readTimeoutMs={wait?.readTimeoutMs}
        >
          {asset}
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" && !blocked ? (
        <TryAgainBody testId="shop-remove-warned" exit={phase.exit} chainId={token.chainId as ChainId} check={listing?.kind === "order" ? "order" : "listing"} onClose={onClose} onRetry={() => void remove(relayed ? "gasless-only" : "direct", undefined, phase.exit)} onEnds={() => setPhase({ kind: "review" })}>
          {asset}
        </TryAgainBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-remove-pending"
          text={
            <>
              The cancellation was sent, and {network} hasn&apos;t confirmed it yet.{phase.repeated ? null : <> {named} is for sale until it does.</>}
            </>
          }
        >
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          wait={phase.wait}
          testId="shop-remove-unknown"
          text={
            viaRelay ? (
              // No wallet shows a step the relay had: My items shows whether it is still for sale.
              <>We couldn&apos;t tell whether the listing of {named} was taken down. Check My items before you try again.</>
            ) : (
              <>We couldn&apos;t tell whether the cancellation of {named} went out. Check your wallet&apos;s activity before you try again.</>
            )
          }
        >
          {viaRelay ? (
            <DialogCtas stack>
              <DialogButton variant="secondary" onClick={onClose}>
                Close
              </DialogButton>
              <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
                Go to my items
              </DialogButton>
            </DialogCtas>
          ) : (
            <DialogCtas>
              <DialogButton variant="primary" onClick={onClose}>
                Close
              </DialogButton>
            </DialogCtas>
          )}
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline={phase.busy ? "" : phase.repeated ? "We couldn't confirm the removal." : "The listing wasn't removed."} message={phase.message} closeLabel={phase.retry ? undefined : "Close"} onClose={onClose} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-remove-done" text={
          phase.remaining?.length ? <>{named} is still for sale.</>
          : <>Check My items for any other listings of {named} once the marketplace updates.</>
        }>
          {phase.remaining?.length ? <ActiveListings orders={phase.remaining} /> : null}
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>
  );
}

function RemoveListingBody(props: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions; env?: EthereumPurchaseEnv }) {
  const { wait, env, keep: hold, ...rest } = props;
  const removes = useRemovesOnEthereum(props.token);
  const signsIn = useRemovesAfterSignIn(props.token);
  const { onEthereum, keep } = useEthereumScreen(removes || signsIn, hold);
  return onEthereum ? <RemoveEthereumListing {...rest} keep={keep} env={env} /> : <RemoveListing {...rest} keep={keep} wait={wait} />;
}

export function RemoveListingDialog({ contractAddress, tokenId, onClose, wait, env }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions; env?: EthereumPurchaseEnv }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Remove listing" testId="shop-remove" onClose={onClose}>
      {(token, { key, keep }) => <RemoveListingBody key={key} token={token} keep={keep} onClose={onClose} wait={wait} env={env} />}
    </TokenDialog>
  );
}

function RemoveListingRoute() {
  const ids = useTokenParams();
  const navigate = useNavigate();
  // A link that names no token: the token's page says so.
  if (!ids?.tokenId) return null;
  const { contractAddress, tokenId } = ids;
  return <RemoveListingDialog contractAddress={contractAddress} tokenId={tokenId} onClose={() => navigate(shopPath("tokenDetail", { contractAddress, tokenId }), { replace: true })} />;
}

export default function RemoveListingPage() {
  return (
    <>
      <ItemDetailRoute />
      <EnsureQueryClient>
        <RemoveListingRoute />
      </EnsureQueryClient>
    </>
  );
}
