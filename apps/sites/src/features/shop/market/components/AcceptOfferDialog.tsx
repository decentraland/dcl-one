// from: marketplace@3bf3662f:webapp/src/components/ConfirmInputValueModal, webapp/src/modules/bid/sagas.ts (ACCEPT_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Accepting an offer, in the purchase modal over the token's offers: the price and who gets the token, the wallet and the
// network, and how it ended. The wallet may be asked twice: to let the offer's marketplace move the collection's tokens, and
// to accept. An email account's in-app wallet asks nobody (`useEmailTrading`): the signed offer is read and matched before the
// press, that one is what it confirms, and both steps go through the relay. An acceptance that went out, or may have, is never sent again from this page, for any offer on that token.

import { Alert, cardRarity, InputWebCreatorTools, ShopCollectionBadge, ShopContractLink, ShopManaMark } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { explorerAddressUrl, explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { SHOP_BASE } from "@shop/route-aliases";
import { useCollectionName } from "../../discovery/components/filterNames";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchToken, type Bid } from "@shop/market/lib/api";
import { LEGACY_BID, marketplaceForTrade, marketplaceVersion } from "@shop/market/lib/contracts";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { sameAddress } from "@shop/model/address";
import { formatMana, parseRetypedMana, retypedManaProblem } from "@shop/model/money";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { useSellerListings } from "../../seller/components/ActiveListings";
import { forResale, resaleEnded, resaleHolds, reviewResale } from "../../seller/lib/resaleAuthority";
import { emailTradingStopped, inAppFailureText, OLDER_LISTINGS_TEXT, useEmailTrading } from "../emailTrading";
import { MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { ApprovalNotShownError, hasApproval } from "../lib/trades";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { BidderShortError, acceptablePrice, acceptBid, acceptPreparedOffer, isBidExpired, isBidTrade, OfferChangedError, OfferClosedError, OfferConditionsError, OfferMismatchError, OfferNotYetEffectiveError, OfferUnsupportedError, type AcceptStep } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { liveTradeId } from "../lib/dead-listings";
import { liveOrders } from "../purchase/ownListing";
import { reserveOfferAccept, tokenKey } from "../store/cancelledOffers";
import { listingLabel } from "./AssetTile";
import { ManaAmount, manaNetworkOf, useRelaysOnly, useShopProvider } from "./kit";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { AddressLines, BlockedBody, NewTabLink, DialogHint, DialogLead, SummaryRows, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useSignerBlock, type Block } from "./tokenDialog";
import { usePreparedOffer } from "./usePreparedOffer";

type Phase =
  | { kind: "review" }
  /** `step`: what the wallet was last asked for, or null while the offer is read again. `sent`: the network has it. */
  | { kind: "working"; step: AcceptStep | null; sent: boolean }
  | { kind: "pending"; step: AcceptStep; txHash: string }
  /** The wallet or the relay was asked and its answer was lost. */
  | { kind: "unknown"; wait?: string; step: AcceptStep }
  /** `retry`: the same offer can be accepted again. */
  | { kind: "error"; message: ReactNode; retry: boolean }
  /** The offer isn't the one shown any more, or not open: nothing was asked of the wallet. */
  | { kind: "gone"; title: string; message: string }
  | { kind: "done"; txHash: string };

const EMAIL_ACCEPT_OFF = "Accepting offers from this account isn't available right now.";
const PERMISSION_STAYS = "The Marketplace's permission for this collection stays on. You can turn it off in the Shop settings.";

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

/** The token isn't the account's any more. */
class TokenMovedError extends Error {
  override name = "TokenMovedError";
}

/**
 * How an email account's acceptance ended when it threw at `step`: its wallet asked nobody, and only the relay sends.
 * `permissionGiven`: the marketplace's permission went through in this attempt, and stays.
 */
function emailAcceptFailure(error: unknown, step: AcceptStep, token: TokenRecord, permissionGiven: boolean): Phase {
  if (isTxPending(error)) return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step };
  const stays = permissionGiven ? ` ${PERMISSION_STAYS}` : "";
  // The permission was sent: what follows only says that the item is still the account's.
  const unsent = permissionGiven ? "You still have your item." : "Nothing was sent.";
  const gone = (title: string, message: string): Phase => ({ kind: "gone", title, message: `${message}${stays}` });
  if (error instanceof OfferClosedError) return gone("Offer no longer available", permissionGiven ? "The offer ended before it could be accepted." : "It expired or was withdrawn before you confirmed. Nothing was sent.");
  if (error instanceof BidderShortError) return gone("Offer can't be accepted", `The buyer can't pay this offer right now${permissionGiven ? ", so it wasn't accepted." : ". Nothing was sent."}`);
  if (error instanceof OfferConditionsError) return gone("Offer can't be accepted", `It has conditions the Shop can't meet. ${unsent}`);
  if (error instanceof OfferUnsupportedError) return gone("Offer can't be accepted", error.message);
  if (error instanceof OfferChangedError || error instanceof OfferMismatchError) return gone("This offer changed", "It isn't the offer you reviewed anymore, so it wasn't accepted.");
  const failed = (message: ReactNode, retry = true): Phase => ({ kind: "error", retry, message: <>{message}{stays}</> });
  if (error instanceof EmailTradingOffError) return failed(EMAIL_ACCEPT_OFF, false);
  if (error instanceof TokenMovedError) return failed(<><TokenNameText token={token} /> isn&apos;t in this account anymore.</>, false);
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
  return failed(inAppFailureText(error, permissionGiven ? "We couldn't check this offer. Try again in a moment." : "We couldn't check this offer, so nothing was sent. Try again in a moment."));
}

/** How accepting it ended when it threw at `step`. */
function acceptFailure(error: unknown, step: AcceptStep, bid: Bid, token: TokenRecord): Phase {
  if (isTxPending(error)) return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step };
  if (error instanceof OfferClosedError)
    return {
      kind: "gone",
      title: "Offer no longer available",
      // Only an offer that ran out once the wallet had answered for the permission ends after the wallet was asked.
      message: error.permissionAnswered ? "The offer expired before it could be accepted." : "It expired or was withdrawn before you confirmed. No wallet request was sent.",
    };
  if (error instanceof OfferConditionsError) return { kind: "gone", title: "Offer can't be accepted", message: "It has conditions the Shop can't meet. No wallet request was sent." };
  if (error instanceof OfferMismatchError) return { kind: "gone", title: "This offer changed", message: error.message };
  const failed = (message: ReactNode): Phase => ({ kind: "error", retry: true, message });
  // It starts in a moment: a later try may find it in effect.
  if (error instanceof OfferNotYetEffectiveError) return failed("We couldn't check this offer, so nothing was sent. Try again in a moment.");
  if (error instanceof MetaTransactionError) return failed(relayLimitText(error) ?? "The Marketplace's permission with no network fee isn't available right now.");
  if (declined(error)) return failed("You cancelled the request in your wallet.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(bid.chainId as ChainId)} for the network fee.`);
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
  return failed(friendlyError(error, "We couldn't check this offer, so nothing was sent. Try again in a moment."));
}

/** The contract that takes the token: the marketplace a signed offer names, or the Bid contract of a legacy one. */
function offerContract(bid: Bid): { name: string; address: string } | null {
  if (isBidTrade(bid)) {
    const marketplace = bid.tradeContractAddress ? marketplaceForTrade({ contract: bid.tradeContractAddress, chainId: bid.chainId }) : null;
    return marketplace ? { name: "Decentraland Marketplace", address: marketplace.address } : null;
  }
  const legacy = LEGACY_BID[bid.chainId as ChainId];
  return legacy ? { name: legacy.name, address: legacy.address } : null;
}

/**
 * What a signed offer asks its owner first when its marketplace can't move the collection's tokens yet: a permission that
 * covers the whole collection and outlives the sale. `asks`: it is missing, so the wallet will ask for it. Otherwise it may
 * be: the permission couldn't be read.
 */
function ApprovalNotice({ bid, contract, version, asks, managed }: { bid: Bid; contract: string; version: string; asks: boolean; managed: boolean }) {
  const name = `Decentraland Marketplace ${version}`;
  const explorer = explorerAddressUrl(bid.chainId, contract);
  if (managed)
    return (
      <DialogHint testId="shop-accept-approval">
        This offer uses <ShopContractLink name={name} href={explorer} /> on {chainLabel(bid.chainId)}.{" "}
        {asks ? (
          <>Accepting it first lets it transfer all your items in this collection until you revoke that permission in the Shop settings.</>
        ) : (
          <>If you haven&apos;t approved it, accepting first lets it transfer all your items in this collection until you revoke that permission in the Shop settings.</>
        )}{" "}
        {OLDER_LISTINGS_TEXT}
      </DialogHint>
    );
  return (
    <DialogHint testId="shop-accept-approval">
      This offer uses <ShopContractLink name={name} href={explorer} /> on {chainLabel(bid.chainId)}.{" "}
      {asks ? (
        <>Your wallet will first ask you to let it transfer all your tokens in this collection until you revoke that permission.</>
      ) : (
        <>If you haven&apos;t approved it, you&apos;ll be asked to let it transfer all your tokens in this collection until you revoke that permission.</>
      )}
    </DialogHint>
  );
}

/**
 * An email account's own listing of the token, which accepting the offer doesn't remove: said whenever there is one, or it
 * can't be told that there is none.
 */
function OwnListingNotice({ token }: { token: TokenRecord }) {
  const qc = useQueryClient();
  const listings = useSellerListings(token);
  // One this page saw cancelled is down, whatever the index still says of it; one past its date sells nothing.
  const live = liveOrders(listings.data ?? [], (tradeId) => !liveTradeId(qc, tradeId)).filter((order) => order.expiresAt === null || !isBidExpired({ expiresAt: order.expiresAt }));
  if (listings.isSuccess && live.length === 0) return null;
  return (
    <DialogHint testId="shop-accept-listed">
      {listings.isSuccess
        ? "This item is also for sale. Accepting the offer doesn't remove that listing: if you get this item back before it expires, it can be bought at that price."
        : "If this item is also for sale, accepting the offer doesn't remove that listing."}
    </DialogHint>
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
  const signer = useSignerBlock({ what: "Accepting an offer", managed, sendsOn: managed ? null : (bid.chainId as ChainId) });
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
export function AcceptOfferDialog({ token, bid, onClose, wait }: { token: TokenRecord; bid: Bid; onClose: () => void; wait?: WaitOptions }) {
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
  const attempts = useReviewAttempts(moved);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [typed, setTyped] = useState("");
  const { prepared, again } = usePreparedOffer(managed && !moved, bid, openedAs);
  const preparing = managed && (prepared.kind === "off" || prepared.kind === "reading");
  const signerBlock = useAcceptBlock(token, bid, moved, managed, emailTradingStopped(relaysOnly, trading, token));
  const block: Block | null =
    signerBlock ??
    (managed && prepared.kind === "refused"
      ? { text: refusedText(prepared.error) }
      : managed && prepared.kind === "unread"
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
  useLeaveHold(busy);
  // Read before the dialog may draw nothing, so that every render asks for it; nothing is read while it draws nothing.
  const shown = price !== null && typeof document !== "undefined";
  const collectionName = useCollectionName(shown ? bid.contractAddress : null);
  // Its row says why. Without a price there is nothing to confirm.
  if (!shown) return null;

  // The amount is typed again, and only that exact amount accepts it.
  // The amount as the review shows it, such as `1,234.5`, may be typed back so.
  const confirmed = parseRetypedMana(typed) === price;

  async function accept() {
    if (!provider || block || busy || !confirmed || !openedAs) return;
    // An email account accepts the offer it reviewed, and only once it is prepared, under the sign-in it was read with.
    // Signed in anew since, even as the same account: it is read again, and only a later press goes on.
    const reviewed = managed && prepared.kind === "ready" ? prepared : null;
    if (managed && !reviewed) return;
    if (reviewed && !reviewed.signedIn()) return again();
    // Another acceptance on this token is on its way from this page, or may have gone out: this one is never sent.
    const hold = reserveOfferAccept(tokenKey(token));
    if (!hold) {
      setPhase({ kind: "unknown", step: "accept" });
      return;
    }
    let step: AcceptStep = "accept";
    let permissionGiven = false;
    /** An email account's operation as reviewed on this press (`reviewResale`), every step of which is bound to it. */
    let resale: object | null = null;
    setPhase({ kind: "working", step: null, sent: false });
    try {
      const onStep = (next: AcceptStep) => {
        step = next;
        setPhase({ kind: "working", step: next, sent: false });
      };
      const onSubmitted = () => setPhase({ kind: "working", step: "accept", sent: true });
      let txHash: string;
      if (reviewed) {
        const pressed = liveWhile(attempts.begin(), reviewed.signedIn);
        resale = reviewResale(
          { op: "acceptOffer", account: openedAs, chainId: bid.chainId as ChainId, contract: token.contractAddress, tokenId: BigInt(token.tokenId), disclosed: notice !== null, current: null, next: null, offer: reviewed.offer.reviewed },
          () => pressed.live(),
        );
        if (!resale) throw new EmailTradingOffError();
        const held = resale;
        txHash = await acceptPreparedOffer({
          provider,
          review: liveWhile(pressed, () => resaleHolds(held)),
          bid,
          prepared: reviewed.offer,
          account: openedAs,
          bind: (intent) => forResale(intent, held),
          checkToken: async () => {
            const live = await fetchToken(shopClient(), token.contractAddress, token.tokenId);
            if (!live || !sameAddress(live.owner, openedAs)) throw new TokenMovedError();
          },
          approvalShown: notice !== null,
          wait,
          onStep,
          onPermission: () => void (permissionGiven = true),
          onSubmitted,
        });
      } else {
        txHash = await acceptBid({ provider, review: attempts.begin(), bid, token, account: openedAs, approvalShown: notice !== null, wait, onStep, onSubmitted });
      }
      // Confirmed: held for the page's life before anything else, which can't undo that.
      hold.sent();
      setPhase({ kind: "done", txHash });
      try {
        // The account that sold it, which the wallet may have left during a long wait for the network.
        patchManageCaches(qc, { address: openedAs, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "gone" });
      } catch {
        // The sale is confirmed: a list of this page that can't be updated says nothing about it, and the reads below still go.
      }
      void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      // The offer's MANA reaches the seller's wallet: the header's balances read it again.
      void qc.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] });
      // The permission may have been given on the way: the next offer on this collection reads it again.
      void qc.invalidateQueries({ queryKey: approvalKey });
    } catch (error) {
      // What the permission covers is said before it is asked for.
      if (error instanceof ApprovalNotShownError) {
        hold.release();
        qc.setQueryData(approvalKey, false);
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
      // that went out, or may have, still says so.
      const stopped = error instanceof ReviewEndedError || (error as { code?: unknown } | null)?.code === 4100;
      const end = resale !== null && stopped ? resaleEnded(resale) : null;
      const why = end === "off" ? new EmailTradingOffError() : end === "date" ? new OfferClosedError(permissionGiven) : end === "review" ? new ReviewEndedError() : error;
      const ended = managed ? emailAcceptFailure(why, step, token, permissionGiven) : acceptFailure(error, step, bid, token);
      // An acceptance that went out, or may have, is never sent again from this page. A permission alone sends no acceptance.
      if ((ended.kind === "pending" || ended.kind === "unknown") && ended.step === "accept") hold.sent();
      else hold.release();
      setPhase(ended);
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
  const working =
    phase.kind !== "working" || phase.step === null
      ? "Checking the offer…"
      : phase.sent
        ? `Waiting for ${network} to confirm…`
        : phase.step === "approve"
          ? managed
            ? "Letting the Marketplace move items of this collection…"
            : "Letting the Marketplace move items of this collection. Your wallet asks once…"
          : managed
            ? "Accepting the offer…"
            : "Confirm the sale in your wallet…";
  const title: Record<Phase["kind"], string> = {
    review: "Accept offer",
    working: "Accept offer",
    pending: "Still confirming",
    unknown: !relaysOnly ? "Check your wallet" : phase.kind === "unknown" && phase.step === "approve" ? "Permission not confirmed" : "Check My items",
    error: "Oops! Something went wrong",
    gone: phase.kind === "gone" ? phase.title : "",
    done: "Offer accepted!",
  };
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed it yet.`,
    unknown: "We couldn't tell how it ended.",
    done: `Offer accepted. ${name} is on its way to its new owner.`,
  };
  const close = (
    <DialogButton variant="primary" onClick={onClose}>
      Close
    </DialogButton>
  );

  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titled
      subject={name}
      testId="shop-accept"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {phase.kind === "review" && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-accept-blocked" /> : null}

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-accept-confirm">
          <DialogLead>Review the offer before accepting. This action can&apos;t be undone.</DialogLead>
          <TokenAsset token={token} price={token.isOnSale ? listingLabel(token) : null} />
          <SummaryRows
            testId="shop-accept-summary"
            rows={[
              { label: "You send", value: name },
              { label: "Offer amount", value: <ManaAmount wei={price} network={manaNetworkOf(bid.chainId)} />, testId: "shop-accept-price" },
              // Anyone can pick a name, so who gets the token is also said by their whole address, which no name can change.
              { label: "To", value: <AddressLines address={bid.bidder} testId="shop-accept-bidder" /> },
              // The collection the token is from, apart from the contract that takes it: two collections can share a name.
              {
                label: "Collection",
                value: <ShopCollectionBadge linkComponent={NewTabLink} href={`${SHOP_BASE}/collection/${bid.contractAddress}`} name={collectionName ?? bid.contractAddress} image={token.image || null} rarity={cardRarity(token.rarity)} />,
                testId: "shop-accept-collection",
                centered: true,
              },
              ...(contract ? [{ label: "Marketplace", value: <ShopContractLink name={contract.name} href={explorerAddressUrl(bid.chainId, contract.address)} />, testId: "shop-accept-contract" }] : []),
            ]}
          />
          <DialogHint>Fees and royalties, if any, are taken from the offer amount before it reaches your {managed ? "account" : "wallet"}.</DialogHint>
          {managed ? <OwnListingNotice token={token} /> : null}
          {token.isOnSale && !managed ? <DialogHint>Your open listing for this item stops working once it is sold.</DialogHint> : null}
          {token.openRentalId ? <DialogHint>This LAND has an open rental listing, and accepting ends it.</DialogHint> : null}
          {needed ? (
            <Alert tone="warning" role="alert" data-testid="shop-accept-approval-needed">
              The Marketplace needs your permission first. Review it and accept again.
            </Alert>
          ) : null}
          {notice && marketplace && version ? <ApprovalNotice bid={bid} contract={marketplace} version={version} asks={notice === "asks"} managed={managed} /> : null}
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

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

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
                {network} hasn&apos;t confirmed the Marketplace&apos;s permission yet, so the offer wasn&apos;t accepted. Accept it once it does.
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
            relaysOnly ? (
              phase.step === "accept" ? (
                <>We couldn&apos;t tell whether the offer for {named} was accepted. Wait a few minutes and check whether it&apos;s still in My items before you try again.</>
              ) : (
                <>We couldn&apos;t tell whether the Marketplace&apos;s permission went out, so the offer wasn&apos;t accepted. Wait a few minutes before you try again.</>
              )
            ) : phase.step === "accept" ? (
              <>We couldn&apos;t tell whether the offer for {named} was accepted. Check your wallet&apos;s activity, and whether it&apos;s still in My items, before you try again.</>
            ) : (
              <>We couldn&apos;t tell whether the Marketplace&apos;s permission went out, so the offer wasn&apos;t accepted. Check your wallet&apos;s activity before you try again.</>
            )
          }
        >
          <DialogCtas>{close}</DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline="The offer wasn't accepted." message={phase.message} closeLabel={relaysOnly && !phase.retry ? "Close" : undefined} onClose={onClose} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "gone" ? (
        <TokenDoneBody testId="shop-accept-gone" failed text={phase.message}>
          <DialogCtas>{close}</DialogCtas>
        </TokenDoneBody>
      ) : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-accept-done" text={`You sold ${name} for ${amount} MANA. Any fees and royalties came out of that amount before it reached your ${relaysOnly ? "account" : "wallet"}.`}>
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
