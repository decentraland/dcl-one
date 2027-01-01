// from: marketplace@3bf3662f:webapp/src/components/ConfirmInputValueModal, webapp/src/modules/bid/sagas.ts (ACCEPT_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Accepting an offer, in the purchase modal over the token's offers: the price and who gets the token, the wallet and the
// network, and how it ended. When the offer's marketplace can't move the collection's tokens yet, a wallet's owner goes on in
// two steps, each with its press: Authorize, and then Accept. An email account's in-app wallet asks nobody (`useEmailTrading`): the signed offer is read and matched before the
// press, that one is what it confirms, and both steps go through the relay. An acceptance that went out, or may have, is never sent again from this page, for any offer on that token.
// A token on sale is taken off sale first: its listings are read again before each write (`useOwnListing`).

import { AttemptEndedError, AttemptStaleError, type Exit } from "@shop/checkout/chain/attempts";
import { Alert, Button, InputWebCreatorTools, ShopAuthorizeSteps, ShopManaMark, ShopManaText } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { ERROR_COPY, friendlyError, relayLimitText, reportedText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { useCollectionName } from "../../discovery/components/filterNames";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchToken, type Bid } from "@shop/market/lib/api";
import { LEGACY_BID, latestOffChainMarketplace, marketplaceForTrade, marketplaceName, marketplaceVersion } from "@shop/market/lib/contracts";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { sameAddress } from "@shop/model/address";
import { formatMana, parseRetypedMana, retypedManaProblem } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { forResale, resaleEnded, resaleHolds, reviewResale } from "../../seller/lib/resaleAuthority";
import { REPORTED_LINE } from "../../detail/reportedToken";
import { emailTradingStopped, inAppFailureText, useEmailTrading } from "../emailTrading";
import { CANT_COMPLETE, MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { ReportedTokenError } from "../lib/reported";
import { ApprovalNotShownError, hasApproval } from "../lib/trades";
import { earlierUntold, declined, failureFor, isTxPending, isTxReverted, TokenMovedError, type WaitOptions } from "../lib/tx";
import { BidderShortError, acceptablePrice, acceptBid, acceptPreparedOffer, authorizeAcceptance, isBidTrade, OfferChangedError, OfferClosedError, OfferConditionsError, OfferMismatchError, OfferNotYetEffectiveError, offerPayment, OfferUnsupportedError, readBidderShort, TokenListedError, type AcceptStep, type BidderShort } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { reserveOfferAccept, tokenKey } from "../store/cancelledOffers";
import { EmailPermissionNote } from "./EmailPermissionNote";
import { manaNetworkOf, useRelaysOnly, useShopProvider } from "./kit";
import { PayFeeBody, payOffer, type PayOffer } from "./payFee";
import { retryOf, TryAgainBody } from "./tryAgain";
import { mayLeave } from "../lib/confirmed-sales";
import { forgetSold, OfferReview, useOwnListing } from "./offerReview";
import { salePermission, StillMoves } from "./saleAuthorization";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { BlockedBody, DialogHint, DialogLead, OthersWriteDialog, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useOwnWrite, useSignerBlock, type Block } from "./tokenDialog";
import { usePreparedOffer } from "./usePreparedOffer";
import { reportBidAccepted } from "../lib/funnelEvents";

/** The two steps a wallet's owner sees when the marketplace's permission is missing, each with a press of its own. */
type At = "authorize" | "action";

type Phase =
  | { kind: "review" }
  | { kind: "steps"; at: At }
  /**
   * `step`: what the wallet was last asked for, or null while the offer is read again. `sent`: the network has it. `at`: the
   * step it was pressed in, which stays on screen.
   */
  | { kind: "working"; step: AcceptStep | null; sent: boolean; at?: At }
  | { kind: "pending"; step: AcceptStep; txHash: string }
  /** The wallet or the relay was asked and its answer was lost. `relayed`: the relay had the step, so no wallet's activity shows it. */
  | { kind: "unknown"; wait?: string; step: AcceptStep; relayed?: boolean }
  /** `retry`: the same offer can be accepted again. `at`: from the step it failed in. */
  /** `busy`: another request for it is being made, so it isn't known yet that it failed. `left`: the token left, maybe to this offer's bidder. */
  | { kind: "error"; message: ReactNode; retry: boolean; at?: At; busy?: boolean; left?: boolean }
  /** The relay sent nothing of `step`, and its owner may send it from the wallet and pay the fee. */
  | { kind: "pays"; step: AcceptStep; offer: PayOffer; at?: At }
  /** An earlier one may still run: this one goes only if its owner chooses to try again. */
  | { kind: "warned"; step: AcceptStep; exit: Exit; at?: At }
  /** The offer isn't the one shown any more, or not open: nothing was asked of the wallet. */
  | { kind: "gone"; title: string; message: string }
  | { kind: "done"; txHash: string };

/** It may have left by an acceptance from another device: it isn't said that the offer wasn't accepted. */
const tokenLeft = (token: TokenRecord): Phase => ({ kind: "error", retry: false, left: true, message: <><TokenNameText token={token} /> isn&apos;t in this account anymore.</> });

const EMAIL_ACCEPT_OFF = "Accepting offers from this account isn't available right now.";

/** Why the buyer can't pay the offer now, as its owner reads it. */
const BUYER_SHORT: Record<BidderShort, string> = {
  balance: "The buyer doesn't have enough MANA for this offer right now.",
  permission: "The buyer hasn't allowed the Marketplace to use enough MANA for this offer.",
  both: "The buyer doesn't have enough MANA for this offer and hasn't allowed the Marketplace to use enough of it.",
};

/** Why the offer can't be accepted, as the dialog finds it before anything is pressed. */
function refusedText(error: Error): string {
  if (error instanceof OfferClosedError) return "This offer expired or was withdrawn.";
  if (error instanceof OfferConditionsError) return "This offer has conditions the Shop can't meet, so it can't be accepted.";
  if (error instanceof OfferUnsupportedError) return error.message;
  return "This offer changed since the page loaded. Reload the page to see it as it is now.";
}

/** The web Shop doesn't let this email account accept offers now (`reviewResale`): nothing more was signed. */
class EmailTradingOffError extends Error {
  override name = "EmailTradingOffError";
}

/** Another try may do. After the permission went through, it isn't said that nothing was sent. */
const uncheckedText = (permissionGiven: boolean) => (permissionGiven ? "We couldn't check this offer. Try again in a moment." : "We couldn't check this offer, so nothing was sent. Try again in a moment.");

/** What another request for the same thing makes of this one: the earlier one may have done it, or one is still being made. */
function attemptFailure(error: unknown, step: AcceptStep): Phase | null {
  if (error instanceof AttemptEndedError) return { kind: "unknown", step };
  return earlierUntold(error) ? { kind: "error", retry: true, busy: true, message: error.message } : null;
}

/**
 * How an email account's acceptance ended when it threw at `step`: its wallet asked nobody, and only the relay sends.
 * `permissionGiven`: the marketplace's permission went through in this dialog, and stays.
 */
function emailAcceptFailure(thrown: unknown, step: AcceptStep, token: TokenRecord, permissionGiven: boolean): Phase {
  const error = failureFor(thrown, true);
  if (isTxPending(error)) return { kind: "pending", step, txHash: error.txHash };
  const exit = retryOf(error);
  if (exit) return { kind: "warned", step, exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step };
  const attempted = attemptFailure(error, step);
  if (attempted) return attempted;
  // The permission was sent: what follows only says that the item is still the account's.
  const unsent = permissionGiven ? "You still have your item." : "Nothing was sent.";
  const gone = (title: string, message: string): Phase => ({ kind: "gone", title, message });
  if (error instanceof OfferClosedError) return gone("Offer no longer available", permissionGiven ? "The offer ended before it could be accepted." : "It expired or was withdrawn before you confirmed. Nothing was sent.");
  if (error instanceof BidderShortError) return gone("Offer can't be accepted", `${BUYER_SHORT[error.short]} ${permissionGiven ? "It wasn't accepted." : "Nothing was sent."}`);
  if (error instanceof OfferConditionsError) return gone("Offer can't be accepted", `It has conditions the Shop can't meet. ${unsent}`);
  if (reportedText(error) === ERROR_COPY.reported) return gone("Offer can't be accepted", REPORTED_LINE);
  if (error instanceof OfferUnsupportedError) return gone("Offer can't be accepted", error.message);
  if (error instanceof OfferChangedError || error instanceof OfferMismatchError) return gone("This offer changed", "It isn't the offer you reviewed anymore, so it wasn't accepted.");
  const failed = (message: ReactNode, retry = true): Phase => ({ kind: "error", retry, message });
  if (error instanceof EmailTradingOffError) return failed(EMAIL_ACCEPT_OFF, false);
  if (error instanceof TokenMovedError) return tokenLeft(token);
  if (error instanceof MetaTransactionError) {
    if (error.code === "sale_price_too_low") return failed(`This offer is too low to accept with no network fee. ${permissionGiven ? "You" : "Nothing was sent and you"} still have your item.`, false);
    const limit = relayLimitText(error);
    if (limit) return failed(limit);
    if (step === "accept" && relayRejectsCall(error)) return failed(`The offer can't go through now: it may have been cancelled, or its MANA spent. ${unsent}`);
    return failed(step === "approve" ? "The Marketplace's permission with no network fee isn't available right now." : "Accepting an offer with no network fee isn't available right now.");
  }
  if (isTxReverted(error))
    return failed(
      step === "approve" ? (
        "The network rejected the Marketplace's permission."
      ) : (
        <>
          The network rejected it: the offer may have been cancelled, or its MANA spent. Check that <TokenNameText token={token} /> is still in your items before you try again.
        </>
      ),
    );
  // Signed in anew, or the page moved on, before the next step was handed over.
  if (error instanceof ReviewEndedError) return failed("Your sign-in changed before the offer was accepted, so it wasn't. Review it and try again.");
  return failed(inAppFailureText(error, uncheckedText(permissionGiven)));
}

/** How accepting it ended when it threw at `step`. `permissionGiven`: the marketplace was authorized in this dialog, and stays so. */
function acceptFailure(error: unknown, step: AcceptStep, bid: Bid, token: TokenRecord, permissionGiven: boolean): Phase {
  if (isTxPending(error)) return { kind: "pending", step, txHash: error.txHash };
  const exit = retryOf(error);
  if (exit) return { kind: "warned", step, exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step, relayed: error.relayed };
  const attempted = attemptFailure(error, step);
  if (attempted) return attempted;
  const gone = (title: string, message: string, unasked = ""): Phase => ({ kind: "gone", title, message: permissionGiven ? message : `${message}${unasked}` });
  if (error instanceof OfferClosedError) {
    // Only an offer that ended once the permission was there ends after the wallet was asked.
    if (permissionGiven) return gone("Offer no longer available", "The offer ended before it could be accepted.");
    return gone("Offer no longer available", error.permissionAnswered ? "The offer expired before it could be accepted." : "It expired or was withdrawn before you confirmed. No wallet request was sent.");
  }
  if (error instanceof BidderShortError) return gone("Offer can't be accepted", `${BUYER_SHORT[error.short]}${permissionGiven ? " It wasn't accepted." : ""}`, " No wallet request was sent.");
  if (error instanceof OfferConditionsError) return gone("Offer can't be accepted", "It has conditions the Shop can't meet.", " No wallet request was sent.");
  if (error instanceof OfferMismatchError) return gone("This offer changed", error.message);
  if (reportedText(error) === ERROR_COPY.reported) return gone("Offer can't be accepted", REPORTED_LINE);
  const failed = (message: ReactNode): Phase => ({ kind: "error", retry: true, message });
  if (error instanceof TokenMovedError) return tokenLeft(token);
  // It starts in a moment: a later try may find it in effect.
  if (error instanceof OfferNotYetEffectiveError) return failed(uncheckedText(permissionGiven));
  const offer = payOffer(error);
  if (offer) return { kind: "pays", step, offer };
  if (error instanceof MetaTransactionError) {
    const limit = relayLimitText(error);
    if (limit) return failed(limit);
    if (step === "accept" && relayRejectsCall(error)) return failed("The offer can't go through now: it may have been cancelled, or its MANA spent. You still have your item.");
    if (relayRejectsCall(error)) return failed(`${CANT_COMPLETE} Nothing was sent.`);
    return failed(step === "approve" ? "Authorizing the Marketplace with no network fee isn't available right now." : "Accepting an offer with no network fee isn't available right now.");
  }
  if (declined(error)) return failed("The request was cancelled.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(bid.chainId as ChainId)} for the network fee.`);
  if (isTxReverted(error))
    return failed(
      step === "approve" ? (
        "The network rejected the authorization."
      ) : (
        <>
          The network rejected it: the offer may have been cancelled, or its MANA spent. Check that <TokenNameText token={token} /> is still in your items before you try again.
        </>
      ),
    );
  return failed(friendlyError(error, uncheckedText(permissionGiven)));
}

/**
 * The contract that takes the token: the marketplace a signed offer names, or the Bid contract of a legacy one. Each version of
 * the marketplace is authorized on its own, so an earlier one is told from the one its owner may have authorized already.
 */
function offerContract(bid: Bid): { name: string; address: string } | null {
  if (isBidTrade(bid)) {
    const marketplace = bid.tradeContractAddress ? marketplaceForTrade({ contract: bid.tradeContractAddress, chainId: bid.chainId }) : null;
    if (!marketplace) return null;
    const earlier = !sameAddress(marketplace.address, latestOffChainMarketplace(bid.chainId as ChainId).address);
    return { name: earlier ? marketplaceName({ contract: marketplace.address, chainId: bid.chainId }) : "Decentraland Marketplace", address: marketplace.address };
  }
  const legacy = LEGACY_BID[bid.chainId as ChainId];
  return legacy ? { name: legacy.name, address: legacy.address } : null;
}

/**
 * What a signed offer asks a wallet's owner first when its marketplace can't move the collection's tokens yet: a permission that
 * covers the whole collection and outlives the sale. `asks`: it is missing, so the wallet will ask for it. Otherwise it may
 * be: the permission couldn't be read. The offer's own rows link to the marketplace.
 */
function ApprovalNotice({ asks }: { asks: boolean }) {
  return (
    <Alert tone="info" role="note" data-testid="shop-accept-approval">
      {asks ? "Your wallet will first ask you to authorize the Marketplace" : "If the Marketplace isn't authorized yet, your wallet will ask you to authorize it"} to transfer all your items in this collection. It stays authorized until you turn that off in Settings.
    </Alert>
  );
}

/**
 * Why this account can't accept it now; null when it can. `moved`: another account signed in since the dialog opened.
 * `managed`: an email account's in-app wallet signs, where the web Shop lets it accept offers on this token. `stopped`: an
 * email account that the web Shop doesn't let accept them now (`emailTradingStopped`).
 */
function useAcceptBlock(token: TokenRecord, bid: Bid, moved: boolean, managed: boolean, stopped: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const signer = useSignerBlock({ what: "Accepting an offer", managed, sendsOn: managed || isPolygon(bid.chainId) ? null : (bid.chainId as ChainId) });
  if (!account) return signer;
  if (!owner || moved)
    return {
      text: (
        <>
          This account isn&apos;t the one that was accepting the offer for <TokenNameText token={token} />. Open the offer again.
        </>
      ),
    };
  if (stopped) return { text: EMAIL_ACCEPT_OFF };
  return signer;
}

/**
 * The last look at `bid` and what follows. Confirming it locks its token in the offers store before the wallet is asked, even
 * once this dialog closes, so nothing on the page sends a second acceptance while this one may still go out. The lock stays
 * for the page's life when it went out, or may have (the network confirmed it, is still confirming it, or the answer was
 * lost), and ends when nothing was sent.
 */
export function AcceptOfferDialog({ token, bid, reported = false, onClose, wait }: { token: TokenRecord; bid: Bid; /** Reported as stolen: nothing more is asked for, and what went out is still followed. */ reported?: boolean; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  // An email account accepts only where the web Shop lets it (`useEmailTrading`), with its in-app wallet, through the relay.
  const relaysOnly = useRelaysOnly();
  const trading = useEmailTrading(token);
  const managed = relaysOnly && trading === "on";
  const provider = useShopProvider({ managed });
  const [openedAs] = useState(account);
  const moved = account !== openedAs;
  const { block: listed, refuseListed } = useOwnListing(token, openedAs);
  // It may be sold or sent away from somewhere else while a confirmation goes on.
  const owner = useIsOwner(token);
  const attempts = useReviewAttempts(moved || !owner || reported || listed !== null);
  /** What the page knows now that ends a confirmation under way, which its owner didn't. */
  const stopper = useRef<() => Error | null>(() => null);
  stopper.current = () => (reported ? new ReportedTokenError() : !owner && !moved ? new TokenMovedError() : listed ? new TokenListedError() : null);
  /** The permission was given in this dialog: it stays, also while a listing holds the offer back. */
  const [stays, setStays] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  /** Whether an email account pressed: how it ended keeps its words, whoever is signed in by then. */
  const [byEmail, setByEmail] = useState(relaysOnly);
  const [typed, setTyped] = useState("");
  const { prepared, again } = usePreparedOffer(managed && !moved, bid, openedAs);
  const preparing = managed && (prepared.kind === "off" || prepared.kind === "reading");
  const signerBlock = useAcceptBlock(token, bid, moved, managed, emailTradingStopped(relaysOnly, trading, token));
  // Read as the dialog opens, so that an offer its buyer can't pay asks for nothing. Unread, or not yet read, the review stays:
  // it is read again before anything is asked of the wallet.
  const payment = offerPayment(bid);
  const short = useQuery({
    queryKey: ["offer-buyer-short", payment?.chainId, payment?.spender.toLowerCase(), payment?.bidder.toLowerCase(), payment?.priceWei.toString()],
    queryFn: () => readBidderShort(payment!, wait),
    enabled: payment !== null && signerBlock === null && !reported,
    retry: false,
    // What another opening of the dialog read may not be so any more: it is neither kept nor shown while it is read again.
    staleTime: 0,
    gcTime: 0,
  });
  const block: Block | null =
    signerBlock ??
    (reported ? { text: REPORTED_LINE } : null) ??
    (managed && prepared.kind === "refused" ? { text: refusedText(prepared.error) } : null) ??
    (short.data ? { text: `${BUYER_SHORT[short.data]} You can accept it later if they fix it before the offer ends.`, interrupts: true } : null) ??
    listed ??
    (managed && prepared.kind === "unread"
      ? { text: "We couldn't check this offer. Try again in a moment.", action: <DialogButton variant="primary" onClick={again}>Try again</DialogButton> }
      : null);
  // A signed offer is taken by the marketplace it names, which needs the owner's permission over the collection.
  const marketplace = isBidTrade(bid) ? (bid.tradeContractAddress ?? null) : null;
  const version = marketplace ? marketplaceVersion({ contract: marketplace, chainId: bid.chainId }) : null;
  const approvalKey = ["offer-approval", bid.chainId, bid.contractAddress.toLowerCase(), marketplace?.toLowerCase(), openedAs?.toLowerCase()];
  const approval = useQuery({
    queryKey: approvalKey,
    queryFn: () => hasApproval({ contractAddress: bid.contractAddress, chainId: bid.chainId as ChainId, owner: openedAs!, operator: marketplace! }),
    enabled: !!marketplace && !!version && !!openedAs,
    retry: false,
  });
  /** Acceptance found the permission missing after the review said nothing of it, so it asked for nothing. */
  const [needed, setNeeded] = useState(false);
  // Held, the review says nothing of it. Missing, it says the wallet will ask. Unread, or a read again that failed, it says the
  // wallet may.
  const notice = !marketplace || !version ? null : needed ? "asks" : approval.isError ? "may" : approval.data === false ? "asks" : approval.data === true ? null : "may";
  const price = acceptablePrice(bid);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(bid.chainId);
  const busy = phase.kind === "working";
  /** The offer can't be accepted, or wasn't: every such screen says what stays authorized, unless another account signed in for it. */
  const halted = phase.kind === "review" || phase.kind === "steps" || phase.kind === "pays" || phase.kind === "warned" ? block !== null && !moved : phase.kind !== "working" && phase.kind !== "done";
  useLeaveHold(busy);
  const own = useOwnWrite();
  const others = !own.mine && (busy || phase.kind === "pending" || phase.kind === "unknown" || phase.kind === "error" || phase.kind === "gone" || phase.kind === "done");
  if (others && !busy && !block) setPhase({ kind: "review" });
  // Read before the dialog may draw nothing, so that every render asks for it; nothing is read while it draws nothing.
  const shown = price !== null && typeof document !== "undefined";
  const collectionName = useCollectionName(shown ? bid.contractAddress : null);
  // Its row says why. Without a price there is nothing to confirm.
  if (!shown) return null;

  // The amount is typed again, and only that exact amount accepts it.
  // The amount as the review shows it, such as `1,234.5`, may be typed back so.
  const confirmed = parseRetypedMana(typed) === price;

  /** `at`: the step it was pressed in, when the marketplace had to be authorized first. `paying`: the wallet whose owner chose to pay that step's fee. */
  async function accept(at?: At, paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet || block || busy || !confirmed || !openedAs) return;
    // An email account accepts the offer it reviewed, and only once it is prepared, under the sign-in it was read with.
    // Signed in anew since, even as the same account: it is read again, and only a later press goes on.
    const reviewed = managed && prepared.kind === "ready" ? prepared : null;
    if (managed && !reviewed) return;
    if (reviewed && !reviewed.signedIn()) return again();
    setByEmail(relaysOnly);
    own.press();
    // Another acceptance on this token is on its way from this page, or may have gone out: this one is never sent.
    const hold = reserveOfferAccept(tokenKey(token));
    if (!hold) {
      setPhase({ kind: "unknown", step: "accept" });
      return;
    }
    let step: AcceptStep = at === "authorize" ? "approve" : "accept";
    let permissionGiven = at === "action" || stays;
    /** An email account's operation as reviewed on this press (`reviewResale`), every step of which is bound to it. */
    let resale: object | null = null;
    setPhase({ kind: "working", step: null, sent: false, at });
    try {
      const onStep = (next: AcceptStep) => {
        step = next;
        setPhase({ kind: "working", step: next, sent: false, at });
      };
      const onPermission = () => {
        permissionGiven = true;
        setStays(true);
      };
      const onPermissionMissing = () => {
        permissionGiven = false;
        setStays(false);
      };
      const onSubmitted = () => {
        // From here the pages of the token ask who has it, whether this dialog sees it confirm or not.
        mayLeave(token, openedAs);
        setPhase({ kind: "working", step: "accept", sent: true, at });
      };
      let txHash: string;
      if (reviewed) {
        const pressed = liveWhile(attempts.begin(exit), reviewed.signedIn);
        resale = reviewResale(
          { op: "acceptOffer", account: openedAs, chainId: bid.chainId as ChainId, contract: token.contractAddress, tokenId: BigInt(token.tokenId), disclosed: notice !== null, current: null, next: null, offer: reviewed.offer.reviewed },
          () => pressed.live(),
        );
        if (!resale) throw new EmailTradingOffError();
        const held = resale;
        txHash = await acceptPreparedOffer({
          provider: wallet,
          review: liveWhile(pressed, () => resaleHolds(held)),
          bid,
          prepared: reviewed.offer,
          account: openedAs,
          bind: (intent) => forResale(intent, held),
          checkToken: async () => {
            const [live] = await Promise.all([fetchToken(shopClient(), token.contractAddress, token.tokenId), refuseListed()]);
            if (!live || !sameAddress(live.owner, openedAs)) throw new TokenMovedError();
          },
          approvalShown: notice !== null,
          wait,
          onStep,
          onPermission,
          onPermissionMissing,
          onSubmitted,
        });
      } else {
        const offer = { provider: wallet, review: attempts.begin(exit), bid, token, account: openedAs, checkToken: refuseListed, wait, onStep, onPermission, onPermissionMissing, paid: !!paying };
        if (at === "authorize") {
          await authorizeAcceptance(offer);
          setStays(true);
          hold.release();
          qc.setQueryData(approvalKey, true);
          setPhase({ kind: "steps", at: "action" });
          return;
        }
        // The permission has a step of its own: a missing one is only found here, and nothing is asked.
        txHash = await acceptBid({ ...offer, approvalShown: false, authorized: at === "action" || stays, onSubmitted });
      }
      // Confirmed: held for the page's life before anything else, which can't undo that.
      hold.sent();
      setPhase({ kind: "done", txHash });
      void reportBidAccepted(bid);
      // The account that sold it, which the wallet may have left during a long wait for the network.
      forgetSold(qc, openedAs, token);
      // The permission may have been given on the way: the next offer on this collection reads it again.
      void qc.invalidateQueries({ queryKey: approvalKey });
    } catch (thrown) {
      // The report, or the listing, ended the confirmation, not the owner.
      const error = thrown instanceof ReviewEndedError ? (stopper.current() ?? thrown) : thrown;
      // What the permission covers is said before it is asked for.
      if (error instanceof ApprovalNotShownError) {
        hold.release();
        qc.setQueryData(approvalKey, false);
        setStays(false);
        if (!managed) return setPhase({ kind: "steps", at: "authorize" });
        setNeeded(true);
        setPhase({ kind: "review" });
        return;
      }
      // The permission may have gone through before it failed: a review after this one reads it again.
      setNeeded(false);
      void qc.invalidateQueries({ queryKey: approvalKey });
      // The list is read again, so going back shows the offer as it is now.
      if (error instanceof OfferMismatchError || error instanceof OfferChangedError || error instanceof OfferClosedError || isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      if (error instanceof TokenMovedError || isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      // An email account's operation that ended before a step was handed over: the in-app wallet or the page refused it. A step
      // that went out, or may have, still says so. One a report ended says that.
      const stopped = error instanceof ReviewEndedError || (error as { code?: unknown } | null)?.code === 4100;
      const end = resale !== null && stopped ? resaleEnded(resale) : null;
      const why = end === "off" ? new EmailTradingOffError() : end === "date" ? new OfferClosedError(permissionGiven) : end === "review" ? (stopper.current() ?? new ReviewEndedError()) : error;
      // Back at the review, which says that the listing goes first.
      if (why instanceof TokenListedError) {
        hold.release();
        setPhase({ kind: "review" });
        return;
      }
      const ended = managed ? emailAcceptFailure(why, step, token, permissionGiven) : acceptFailure(error, step, bid, token, permissionGiven);
      // An acceptance that went out, or may have, is never sent again from this page. A permission alone sends no acceptance.
      if ((ended.kind === "pending" || ended.kind === "unknown") && ended.step === "accept") hold.sent();
      else hold.release();
      if (ended.kind === "unknown" && ended.step === "accept") mayLeave(token, openedAs);
      // Once it was authorized, another try is the sale's step, which reads the permission again: authorizing isn't asked for twice.
      // Found missing since, it starts at the first step again. What changed since it was opened is reviewed again.
      setPhase(ended.kind === "error" || ended.kind === "pays" || ended.kind === "warned" ? { ...ended, at: error instanceof AttemptStaleError ? undefined : at && (permissionGiven ? "action" : "authorize") } : ended);
    }
  }

  const amount = formatMana(price, { group: true });
  const contract = offerContract(bid);
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(bid.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  // The step on screen, once the marketplace had to be authorized.
  const at = phase.kind === "working" ? phase.at : phase.kind === "steps" && !block ? phase.at : undefined;
  const working =
    phase.kind !== "working" || phase.step === null
      ? "Checking the offer…"
      : phase.sent
        ? `Waiting for ${network} to confirm…`
        : phase.step === "approve"
          ? byEmail
            ? "Letting the Marketplace move items of this collection…"
            : `Authorize it in your wallet, then wait for ${network} to confirm it.`
          : byEmail
            ? "Accepting the offer…"
            : "Confirm the sale in your wallet…";
  // The step whose answer was lost was the relay's: no wallet's activity shows it.
  const viaRelay = byEmail || (phase.kind === "unknown" && !!phase.relayed);
  // A wallet's owner pressed Authorize; an email account, whose dialog has no such step, reads of a permission.
  const asked = byEmail ? "the Marketplace's permission" : "the authorization";
  const title: Record<Phase["kind"], string> = {
    review: "Accept offer",
    steps: "Accept offer",
    pays: "Accept offer",
    warned: "Check your last try",
    working: "Accept offer",
    pending: "Still confirming",
    unknown: !viaRelay ? "Check your wallet" : phase.kind === "unknown" && phase.step === "approve" ? (byEmail ? "Permission not confirmed" : "Authorization not confirmed") : "Check My items",
    error: "Oops! Something went wrong",
    gone: phase.kind === "gone" ? phase.title : "",
    done: "Offer accepted!",
  };
  const status: Partial<Record<Phase["kind"], string>> = {
    // The steps read out their own.
    working: at ? "" : working,
    pending: `${network} hasn't confirmed it yet.`,
    unknown: "We couldn't tell how it ended.",
    done: `Offer accepted. ${name} is on its way to its new owner.`,
  };
  const close = (
    <DialogButton variant="primary" onClick={onClose}>
      Close
    </DialogButton>
  );

  if (others) return createPortal(<OthersWriteDialog title="Accept offer" titled subject={name} testId="shop-accept" busy={busy} asset={<TokenAsset token={token} />} block={block} onClose={onClose} />, document.body);
  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titled
      subject={name}
      testId="shop-accept"
      busy={busy}
      onClose={onClose}
      tall={busy && !at}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
      notice={stays && halted ? <StillMoves token={token} byEmail={byEmail} /> : null}
    >
      {(phase.kind === "review" || phase.kind === "steps" || phase.kind === "pays" || phase.kind === "warned") && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-accept-blocked" /> : null}

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-accept-confirm">
          <DialogLead>Review the offer before accepting. This action can&apos;t be undone.</DialogLead>
          <TokenAsset token={token} />
          <OfferReview token={token} bid={bid} price={price} collectionName={collectionName} contract={contract} />
          {needed ? (
            <Alert tone="warning" role="alert" data-testid="shop-accept-approval-needed">
              The Marketplace needs your permission first. Review it and accept again.
            </Alert>
          ) : null}
          {!notice ? null : managed ? (
            <EmailPermissionNote action="Accepting" testId="shop-accept-approval" />
          ) : (
            <ApprovalNotice asks={notice === "asks"} />
          )}
          <InputWebCreatorTools
            label="Enter the offer amount to confirm"
            inputMode="decimal"
            autoComplete="off"
            value={typed}
            leadingIcon={<ShopManaMark network={manaNetworkOf(bid.chainId)} size={20} tip={false} />}
            error={retypedManaProblem(typed)}
            onChange={(event) => setTyped(event.target.value)}
          />
          {preparing ? <p role="status">Checking the offer…</p> : null}
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" disabled={!confirmed || preparing} onClick={() => void accept()}>
              Accept offer
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" && !at ? <ProcessingBody text={working} /> : null}

      {at ? (
        <>
          <ShopAuthorizeSteps
            label="The sale's steps"
            action="Accept"
            settingsHref={shopPath("settings")}
            busy={busy ? working : undefined}
            {...(at === "authorize"
              ? { at, permission: salePermission(token, contract!) }
              : { at, title: "Accept the offer", lead: <>Authorized. Confirm to sell {named} for <ShopManaText network={manaNetworkOf(bid.chainId)} amount={amount} />.</>, unless: "accept this offer" })}
          />
          <Button type="button" size="xl" viewport="responsive" loading={busy} onClick={() => void accept(at)}>
            {at === "authorize" ? "Authorize" : "Accept offer"}
          </Button>
        </>
      ) : null}

      {phase.kind === "pays" && !block ? (
        <PayFeeBody
          testId="shop-accept-pays"
          chainId={bid.chainId as ChainId}
          offer={phase.offer}
          unavailable={phase.step === "approve" ? "Authorizing the Marketplace with no network fee isn't available right now, and nothing was sent." : "Accepting an offer with no network fee isn't available right now, and nothing was sent."}
          onLater={onClose}
          onFails={(error) => setPhase({ ...acceptFailure(error, phase.step, bid, token, phase.at === "action"), at: phase.at } as Phase)}
          onEnds={() => setPhase(phase.at ? { kind: "steps", at: phase.at } : { kind: "review" })}
          send={(from) => void accept(phase.at, from, phase.offer.call.exit)}
          readTimeoutMs={wait?.readTimeoutMs}
          after={phase.step === "approve" ? <DialogHint>This only authorizes the Marketplace. You accept the offer in the next step.</DialogHint> : <DialogHint>You get <ShopManaText network={manaNetworkOf(bid.chainId)} amount={amount} />. This can&apos;t be undone.</DialogHint>}
        >
          <TokenAsset token={token} />
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" && !block ? (
        <TryAgainBody testId="shop-accept-warned" check={phase.step === "accept" ? "items" : "wait"} exit={phase.exit} chainId={bid.chainId as ChainId} onClose={onClose} onRetry={() => void accept(phase.at, undefined, phase.exit)} onEnds={() => setPhase(phase.at ? { kind: "steps", at: phase.at } : { kind: "review" })}>
          <TokenAsset token={token} />
        </TryAgainBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-accept-pending"
          text={
            phase.step === "accept" ? (
              <>
                You accepted the offer for {named}, and {network} hasn&apos;t confirmed it yet. Check the transaction before you try anything else with it.
              </>
            ) : (
              <>
                {network} hasn&apos;t confirmed {asked} yet, so the offer wasn&apos;t accepted. Accept it once it does.
              </>
            )
          }
        >
          <DialogCtas stack>
            {viewTransaction}
            {close}
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          wait={phase.wait}
          testId="shop-accept-unknown"
          text={
            viaRelay ? (
              phase.step === "accept" ? (
                <>We couldn&apos;t tell whether the offer for {named} was accepted. Wait a few minutes and check whether it&apos;s still in My items before you try again.</>
              ) : (
                <>We couldn&apos;t tell whether {asked} went out, so the offer wasn&apos;t accepted. Wait a few minutes before you try again.</>
              )
            ) : phase.step === "accept" ? (
              <>We couldn&apos;t tell whether the offer for {named} was accepted. Check your wallet&apos;s activity, and whether it&apos;s still in My items, before you try again.</>
            ) : (
              <>We couldn&apos;t tell whether the authorization went out, so the offer wasn&apos;t accepted. Check your wallet&apos;s activity before you try again.</>
            )
          }
        >
          <DialogCtas>{close}</DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline={phase.busy || phase.left ? "" : "The offer wasn't accepted."} message={phase.message} closeLabel={!phase.retry ? "Close" : undefined} onClose={onClose} onRetry={phase.retry ? () => setPhase(phase.at ? { kind: "steps", at: phase.at } : { kind: "review" }) : undefined} /> : null}

      {phase.kind === "gone" ? (
        <TokenDoneBody testId="shop-accept-gone" failed text={phase.message}>
          <DialogCtas>{close}</DialogCtas>
        </TokenDoneBody>
      ) : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-accept-done" text={<>You sold {named} for <ShopManaText network={manaNetworkOf(bid.chainId)} amount={amount} />. Any fees and royalties came out of that amount before it reached your {byEmail ? "account" : "wallet"}.</>}>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              My items
            </DialogButton>
            <DialogButton variant="primary" onClick={onClose}>
              Done
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
