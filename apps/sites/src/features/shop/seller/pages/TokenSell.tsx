// from: marketplace@3bf3662f:webapp/src/components/SellPage (SellPage.tsx, SellModal/SellModal.tsx),
//       webapp/src/modules/order/utils.ts (getDefaultExpirationDate),
//       webapp/src/modules/translation/locales/en.json (sell_page.*); shop@2d3bf62:app/src/lib/trades.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Putting a token up for sale, or giving its listing another price (token/:contractAddress/:tokenId/sell): the design's Sell
// Product in the purchase modal, over the token's page, and then the price to check once more. A resale is priced and paid in
// MANA. An email account's token on Ethereum is SellOnEthereum's. A wallet may be asked up to three times: to let the
// Marketplace move the collection's items, to take the current listing down, and to sign the listing. While the first is
// missing, its owner goes on in two steps, each with its press: Authorize, and then Sign.

import { AttemptBusyError, AttemptEndedError, AttemptStaleError, type Exit } from "@shop/checkout/chain/attempts";
import { cancellationAttempt, CancellationBusy, endedCancellation } from "../../market/store/cancellationAttempts";
import { cancellationFailure, cancellationTarget, endedNow, OtherOrderRemovedError, removeOnce, removeOrderOnce, sawRemoved, useRemovalBlock } from "../components/listingCancellation";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { Alert, Button, fitsManaAction, GeneralVerified, InputWebCreatorTools, ShopAuthorizeSteps, ShopContractLink, ShopManaAction, ShopManaMark, ShopManaText } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isShopApiError } from "@shop/api/client";
import { explorerAddressUrl, explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText, relayThrottleText, reportedText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { landCategoryOf } from "@shop/land/contracts";
import { isMyLand } from "@shop/land/my-land";
import { fetchToken } from "@shop/market/lib/api";
import { latestOffChainMarketplace, marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import type { SigningIntent } from "@shop/market/lib/signingIntent";
import { sameAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, parseManaWei, type ManaWei } from "@shop/model/money";
import { assertReviewLive, liveWhile, ReviewEndedError } from "@shop/model/review";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { signedInAs } from "@/data/lib/auth/typed-data";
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
import { useManaRate } from "../../credits/hooks";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { listingLabel, USD_PRICE_TEXT, usdPrice } from "../../market/components/AssetTile";
import { EmailPermissionNote } from "../../market/components/EmailPermissionNote";
import { EnsureQueryClient, formatDate, ManaAmount, manaNetworkOf, useRelaysOnly, useShopProvider } from "../../market/components/kit";
import { PayFeeBody, payOffer, type PayOffer } from "../../market/components/payFee";
import { retryOf, TryAgainBody } from "../../market/components/tryAgain";
import { manaInUsd, tomorrow } from "../../market/components/OfferDialog";
import { salePermission, StillMoves } from "../../market/components/saleAuthorization";
import { useIsOwner, useTokenParams, type TokenRecord } from "../../market/components/TokenAction";
import { EstateCheckError, useOfferedEstate } from "../../market/components/useOfferedEstate";
import { BlockedBody, CancelRejectedText, DialogHint, OthersWriteDialog, TokenAsset, TokenDialog, TokenDoneBody, tokenName, TokenNameText, useEthereumScreen, useKeptScreen, useOwnWrite, useSignerBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { emailTradingStopped, inAppFailureText, useEmailTrading, useTradesAfterSignIn, useTradesOnEthereum } from "../../market/emailTrading";
import { liveTradeId, markListingCancelled } from "../../market/lib/dead-listings";
import { parseTypedMana, typedManaProblem } from "../../market/lib/mana";
import { callRejected, CANT_COMPLETE, MetaTransactionError, relayRejectsCall } from "../../market/lib/metaTx";
import { refuseReported } from "../../market/lib/reported";
import { ApprovalNotShownError, cancelTrade, createManaListing, ensureApproval, hasApproval, onChainTrade, priceAmount, tradePrice } from "../../market/lib/trades";
import { earlierUntold, declined, failureFor, isTxPending, isTxReverted, TokenMovedError, type WaitOptions } from "../../market/lib/tx";
import { dateAfterToday, dateInputMs, dateInputValue, dateProblem, dateRefused, lastDateInput } from "../../market/pages/tokenActionUi";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { RemoveListing } from "../components/RemoveListingModal";
import { SellPriceWarning, useBelowRecentSales } from "../components/SellPriceWarning";
import { ActiveListings, UNREADABLE, useSellerListings, useSignedPrice } from "../components/ActiveListings";
import { SellOnEthereum } from "../components/SellOnEthereum";
import { BookCheckFailed, otherOrder, recoveryOrder, type RecoveryOrder, fetchOwnListings, fetchOwnTrade, listingOf, liveOrders, orderRef, sameListing, sameToken, sameOrder, type ListingRef, type SellerOrder } from "../../market/purchase/ownListing";
import { type CancelledOrder, cancelledOrderConflict, legacyConflict, listingRefused, postListingWithRetry } from "../lib/import";
import { ListingNotShownError, matchListing, matchOrder, preparedPrice, type PreparedListing, samePreparedListing } from "../lib/emailResale";
import { patchManageCaches } from "../lib/manage-cache";
import { dateAhead, forResale, resaleEnded, resaleHolds, reviewResale } from "../lib/resaleAuthority";
import { usePreparedListing } from "../lib/usePreparedListing";
import styles from "./TokenSell.module.css";
import { reportResalePublished } from "../../market/lib/funnelEvents";

const DAY = 86_400_000;
const DEFAULT_EXPIRATION_DAYS = 30;

type Step = "cancel" | "approve" | "sign" | "publish";
/** The two steps a wallet's owner sees while the Marketplace's permission is missing, each with a press of its own. */
type At = "authorize" | "action";
const STEP_TEXT: Record<Exclude<Step, "approve">, string> = {
  cancel: "Taking the current listing down. Confirm it in your wallet…",
  sign: "Sign the listing in your wallet…",
  publish: "Publishing your listing…",
};
/** An email account's in-app wallet asks nobody: the steps only say what happens. */
const IN_APP_STEP_TEXT: Record<Step, string> = {
  cancel: "Taking the current listing down…",
  approve: "Letting the Marketplace sell items of this collection…",
  sign: "Signing the listing…",
  publish: "Publishing your listing…",
};
/** The web Shop stopped letting this email account sell, as this page last read it: nothing more is signed. */
const EMAIL_TRADING_OFF = "Selling from this account isn't available right now.";

type Phase =
  | { kind: "form" }
  | { kind: "review" }
  | { kind: "steps"; at: At }
  /** `checking`: the token and its listing are read again, and nothing was asked yet. `at`: the step it was pressed in, which stays on screen. */
  | { kind: "working"; step: Step; checking?: boolean; at?: At }
  /** The relay sent nothing of `step` (the permission, or taking the listing down): the wallet may send it and pay the fee. */
  | { kind: "pays"; step: Step; offer: PayOffer }
  /** An earlier permission may still run: another goes only if its owner chooses to try again. */
  | { kind: "warned"; exit: Exit }
  /** A step before the listing is still confirming: nothing was listed. */
  | { kind: "pending"; step: "cancel" | "approve"; txHash: string }
  /** The wallet, the relay, or the Shop the signed listing was sent to had it, and its answer was lost or says neither. */
  | { kind: "unknown"; wait?: string; step: Step; relayed?: boolean }
  | { kind: "changed" }
  /** `headline`: what failed, when it isn't the listing (a price change whose listing is still on). `at`: the step it failed in. `over`: nothing is left to cancel. */
  | { kind: "error"; message: ReactNode; retry?: boolean; recovery?: RecoveryOrder; headline?: string; at?: At; over?: boolean }
  | { kind: "done"; wei: ManaWei };

/** The listing on screen is not the one the token has now: another was signed, or this one was taken down or sold. */
class ListingChangedError extends Error {
  override name = "ListingChangedError";
}

class OtherListing extends Error {
  constructor(readonly order: RecoveryOrder) { super(); }
}

/** The listing's date passed while a step waited: nothing is asked or listed, and the form shows again. */
class ListingDatePassedError extends Error {
  override name = "ListingDatePassedError";
}

/** The web Shop doesn't let this email account sell now (`reviewResale`): nothing was confirmed or signed. */
class EmailTradingOffError extends Error {
  override name = "EmailTradingOffError";
}

/**
 * How listing it ended when `step` threw. `removed`: its earlier listing is already down. `relaysOnly`: an email account's,
 * which never sends a step itself, so a relay that sent nothing is a failure, not a fee to pay. `stillUp`: its price was
 * being changed and the listing on sale wasn't taken down, which is all that is said of it: it may be sold, or reach its own
 * date, while the message is on screen.
 */
function sellFailure(thrown: unknown, step: Step, removed: boolean, token: TokenRecord, cancelledOrder?: CancelledOrder, relaysOnly = false, stillUp = false): Phase {
  const error = failureFor(thrown, relaysOnly);
  const held = cancellationFailure(error, true);
  if (held) return { kind: "error", headline: "We couldn't change its price.", retry: false, message: held };
  if (error instanceof OtherListing) return { kind: "error", retry: false, recovery: error.order, message: "We found another active listing for this item, so the price wasn't changed. Your current listing wasn't removed." };
  if (error instanceof BookCheckFailed && stillUp) return { kind: "error", headline: "We couldn't change its price.", message: "We couldn't check for other listings, so the price wasn't changed. Your current listing wasn't removed. Try again in a minute." };
  if (error instanceof OtherOrderRemovedError) return { kind: "error", headline: "We couldn't change its price.", retry: false, over: true, message: <>Another listing of <TokenNameText token={token} /> was removed instead of this one, and nothing was listed. Check My items to see if it&apos;s still for sale.</> };
  if (error instanceof ListingChangedError || error instanceof ListingNotShownError) return { kind: "changed" };
  if (error instanceof TokenMovedError) return { kind: "error", headline: "Nothing was listed.", retry: false, over: true, message: <><TokenNameText token={token} /> isn&apos;t in this account anymore.{removed ? " The earlier listing was removed." : null}</> };
  const orderRefusal = step === "publish" && isShopApiError(error) && (error.body as { ok?: unknown } | null)?.ok === false &&
    (legacyConflict(error) || (error.status === 503 && error.code === "order_lookup_unavailable"));
  const nothingListed = removed ? (
    <>The earlier listing was removed. Check My items for any other listings of <TokenNameText token={token} />.</>
  ) : (
    "Nothing was listed."
  );
  const failed = (why: string, retry = true, recovery?: RecoveryOrder): Phase => ({
    recovery,
    retry,
    kind: "error",
    message: (
      <>
        {why} {nothingListed}
      </>
    ),
  });
  /** A price change that stopped before the listing came down. */
  const unchanged = (why: ReactNode, retry = true): Phase => ({
    retry,
    kind: "error",
    headline: "We couldn't change its price.",
    message: why,
  });
  /** It stopped at `why`, before the listing on sale came down when its price was being changed. */
  const stopped = (why: string, retry = true): Phase => (stillUp ? unchanged(`${why} Its current listing wasn't taken down.`, retry) : failed(why, retry));
  if (error instanceof BookCheckFailed) return failed("We couldn't check for other listings.");
  // The Estate isn't the one the page shows, or couldn't be read: nothing is signed for it.
  if (error instanceof EstateCheckError) return stopped(error.why);
  if (error instanceof EmailTradingOffError) {
    // The headline already says nothing was listed.
    return stillUp || removed ? stopped(EMAIL_TRADING_OFF, false) : { kind: "error", retry: false, message: EMAIL_TRADING_OFF };
  }
  // Signed and sent to the Shop: its words are read as its own, never as the wallet's.
  if (orderRefusal) {
    if (cancelledOrderConflict(error, cancelledOrder)) {
      return { kind: "error", message: "The earlier listing was removed. The Shop is still updating. Try again in a minute." };
    }
    if (legacyConflict(error)) return failed("This item still has an on-chain listing.", false, recoveryOrder(error.body, token));
    return failed("The Shop couldn't check for on-chain listings. Try again in a minute.");
  }
  if (step === "publish") return listingRefused(error) ? failed(dateRefused(error) ?? "The Shop didn't accept the listing.") : { kind: "unknown", step };
  if (isTxPending(error) && step !== "sign") return { kind: "pending", step, txHash: error.txHash };
  const exit = step === "approve" ? retryOf(error) : null;
  if (exit) return { kind: "warned", exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step, relayed: error.relayed };
  // The earlier one may have done it; with one still being made, it isn't known yet that it failed.
  if (error instanceof AttemptEndedError) return { kind: "unknown", step };
  // Once the earlier listing is down, what follows says that too.
  if (earlierUntold(error) && (!removed || error instanceof AttemptBusyError)) return { kind: "error", headline: "", message: error.message };
  const throttle = relayThrottleText(error);
  if (throttle) return stopped(throttle);
  // That listing may be sold or gone already: nothing is said of it.
  if (stillUp && step === "cancel" && callRejected(error)) return unchanged(<CancelRejectedText token={token} />);
  if (error instanceof MetaTransactionError) {
    const offer = (step === "cancel" || step === "approve") && !relaysOnly ? payOffer(error) : null;
    if (offer) return { kind: "pays", step, offer };
    const limit = relayLimitText(error);
    if (!relaysOnly && relayRejectsCall(error)) return stopped(CANT_COMPLETE);
    return stopped(limit ?? (stillUp && step === "cancel" ? "Taking the current listing down with no network fee isn't available right now." : "The step with no network fee isn't available right now."));
  }
  if (declined(error)) return stopped("The request was cancelled.");
  if (noFundsForFee(error)) return stopped(`You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee.`);
  if (isTxReverted(error)) return stopped(!stillUp ? "The network rejected it." : relaysOnly ? "The network rejected the Marketplace's permission." : "The network rejected the authorization.");
  if (!relaysOnly) return stopped(friendlyError(error, "Try again in a moment."));
  const why = inAppFailureText(error, "Try again in a moment.");
  // A report doesn't end by trying again.
  const retry = reportedText(error) === null;
  return stopped(why, retry);
}

/**
 * Why this account can't list the token now; null when it can. `sendsItself`: its wallet sends a step, so it needs the
 * network. `managed`: an email account's in-app wallet signs, where the web Shop lets it sell this token. `stopped`: an
 * email account that the web Shop doesn't let sell it now (`emailTradingStopped`).
 */
function useSellBlock(token: TokenRecord, sendsItself: boolean, managed: boolean, stopped: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const signer = useSignerBlock({ what: "Listing an item", managed, sendsOn: sendsItself ? (token.chainId as ChainId) : null });
  if (!account) return signer;
  if (!owner)
    return {
      text: (
        <>
          You don&apos;t own <TokenNameText token={token} />, so you can&apos;t sell it.
        </>
      ),
    };
  if (stopped) return { text: EMAIL_TRADING_OFF };
  return signer;
}

const PRICE_UNREAD: Block = { title: "Price unavailable", text: "We couldn't read the price of this listing, so it can't be changed right now." };

function SellItem({ token, keep, onClose, wait, now = () => Date.now() }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  // An email account sells only where the web Shop lets it (`useEmailTrading`), with its in-app wallet, through the relay.
  const relaysOnly = useRelaysOnly();
  const trading = useEmailTrading(token);
  const managed = relaysOnly && trading === "on";
  const provider = useShopProvider({ managed });
  const rate = useManaRate().data;
  // The listing this sale replaces, as it was when the dialog opened: another one is never taken down for it.
  // A listing this page saw cancelled is down, whatever the index still says of it.
  const dead = (tradeId: string) => !liveTradeId(qc, tradeId);
  const [current] = useState(() => {
    const listing = listingOf(token, dead);
    const listed = token.listing?.price;
    return listing === null ? null : { ...listing, price: listed ? priceAmount(listed) : null };
  });
  /** The price as typed: null until it is, or until the review keeps the one the form started with. */
  const [typed, setPrice] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [recovering, setRecovering] = useState<RecoveryOrder>();
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  /** Whether an email account pressed: how it ended keeps its words, whoever is signed in by then. */
  const [byEmail, setByEmail] = useState(relaysOnly);
  /** The earlier listing went down in an attempt that failed later: the next one has nothing to take down. */
  const [removal, setRemoval] = useState<"trade" | CancelledOrder>();
  const removed = removal !== undefined;
  const replaces = current !== null && !removed;
  /** Whether `live` has another listing than the one on screen. A list that still shows the one taken down here isn't another. */
  const isAnother = (live: ListingRef | null, down: boolean) => !sameListing(live, current) && !(down && live === null);
  /** The account gave the Marketplace's permission in this dialog, and it stays however the sale ends. */
  const [authorized, setAuthorized] = useState(false);
  const editing = phase.kind === "form" || phase.kind === "review" || phase.kind === "steps" || phase.kind === "pays" || phase.kind === "warned";
  const book = useSellerListings(token);
  // The list may keep one this browser saw cancelled before a reload too. How the replaced one's own removal ended is `held`'s to say.
  const cameDown = (id: string) => dead(id) || (id !== current?.id && sawRemoved(token, id));
  const active = liveOrders(book.data ?? [], cameDown, removed ? current : null);
  const multiple = active.length > 1;
  // An email account's in-app wallet asks nobody, so the listing it replaces is read and matched to its list before the
  // press: what the account confirms is that one listing.
  const replacesPrepared = managed && replaces && current.price !== null && book.isSuccess && !multiple;
  const row = replacesPrepared ? active[0] : undefined;
  const { prepared, again } = usePreparedListing(row ?? null, token, account);
  const notShown = replacesPrepared && (!row || parseManaWei(row.price) !== current.price || prepared.kind === "changed");
  // The rows carry an amount with no currency: the current price is the one the listing was signed at, in MANA or dollars.
  const only = !relaysOnly && replaces && book.isSuccess && active.length === 1 ? active[0]! : null;
  const another = only !== null && !sameListing(orderRef(only), current);
  const readsPrice = only !== null && !another && current?.kind === "trade";
  const read = useSignedPrice(readsPrice ? only : null);
  const signed = replacesPrepared ? (prepared.kind === "ready" ? preparedPrice(prepared.listing) : null) : readsPrice && read.data !== UNREADABLE ? (read.data ?? null) : null;
  const unpriced = readsPrice && read.isError && !read.isFetching && !signed;
  // Read, and it isn't the listing its row shows: it was taken down, sold, or is another one.
  const notRead = readsPrice && read.isSuccess && !read.isFetching && !signed && read.data !== UNREADABLE;
  // Read, and it is that listing, at a price the Shop can't tell.
  const unreadable = readsPrice && read.data === UNREADABLE;
  const preparing = (replacesPrepared && !notShown && (prepared.kind === "off" || prepared.kind === "reading")) || (readsPrice && !signed && (read.isPending || read.isFetching));
  const inUsd = signed?.kind === "usdPegged";
  // A new price is in MANA: it starts from the current one only when that is in MANA too.
  const startsAt = current?.kind === "order" ? current.price : signed?.kind === "mana" ? signed.wei : null;
  const price = typed ?? (startsAt ? formatMana(startsAt as ManaWei) : "");
  const changed = phase.kind === "changed" || (editing && (notShown || another || notRead || isAnother(listingOf(token, dead), removed)));
  const moved = useKeptScreen(keep, !editing);
  // It may be sold or sent away from somewhere else while a confirmation goes on.
  const owner = useIsOwner(token);
  const lost = useRef(false);
  lost.current = !owner && !moved;
  const attempts = useReviewAttempts(changed || moved || !owner);
  const chainId = token.chainId as ChainId;
  // Off Polygon the wallet sends the approval, and what takes a listing down, itself.
  // An email account never does: what the relay can't take, it doesn't sell.
  const classic = replaces && current.kind === "order";
  const pays = !relaysOnly && !isPolygon(chainId);
  // An Estate is listed bound to the parcels its page shows: the Marketplace sells it only with their fingerprint.
  const estate = useOfferedEstate({ contractAddress: token.contractAddress, chainId, tokenId: token.tokenId }, true, "sell");
  const signer = useSellBlock(token, pays, managed, emailTradingStopped(relaysOnly, trading, token));
  const priceBlock: Block | null = unreadable || (relaysOnly && replaces && current.price === null) ? PRICE_UNREAD : null;
  // The Marketplace's permission over the collection, read as the dialog opens: an email account is shown what it covers
  // before it is asked for, and asked for nothing it wasn't shown (`ensureApproval`'s `shown`).
  const marketplace = latestOffChainMarketplace(chainId);
  const approvalKey = ["resale-approval", chainId, token.contractAddress.toLowerCase(), marketplace.address.toLowerCase(), account?.toLowerCase()];
  const approval = useQuery({
    queryKey: approvalKey,
    queryFn: () => hasApproval({ contractAddress: token.contractAddress, chainId, owner: account!, operator: marketplace.address }),
    enabled: managed && !!account,
    retry: false,
  });
  /** Listing found the permission missing after the review said nothing of it, so it asked for nothing. */
  const [needed, setNeeded] = useState(false);
  // Held, the review says nothing of it. Missing or unread, it says what selling lets the Marketplace do.
  const notice = managed && (needed || approval.isError || approval.data !== true);
  const manage = () => navigate(shopPath("tokenCancel", { contractAddress: token.contractAddress, tokenId: token.tokenId }));
  // A LAND's page has no button of its own to take it off sale, as an item's has: this one does, like the rental listing's.
  const removes =
    replaces && landCategoryOf(token.contractAddress) ? (
      <DialogButton variant="secondary" onClick={manage}>
        Remove listing
      </DialogButton>
    ) : null;
  const unread = unpriced || (replacesPrepared && prepared.kind === "unread");
  const bookBlock: Block | null = book.isError || unread ? {
    text: "We couldn't verify your active listings.",
    action: <DialogButton variant="primary" onClick={() => (book.isError ? void book.refetch() : unpriced ? void read.refetch() : again())}>Try again</DialogButton>,
  } : multiple ? {
    text: "Remove the extra listings before changing the price.",
    action: <DialogButton variant="primary" onClick={manage}>Manage listings</DialogButton>,
  } : null;
  // Once sent, the order's marketplace stays part of the lookup key even if a refresh drops the row.
  const [submittedMarket, setSubmittedMarket] = useState<string>();
  const prior = replaces && sameAddress(account, token.owner)
    ? cancellationTarget(token, current, submittedMarket ?? active.find((order) => sameListing(orderRef(order), current))?.marketplaceAddress)
    : null;
  const held = useRemovalBlock(token, prior, manage);
  if ((phase.kind === "pending" || phase.kind === "unknown") && phase.step === "cancel" && prior) {
    if (held?.removed) setPhase({ kind: "form" });
    else if (phase.kind === "pending" && !held) {
      setSubmittedMarket(undefined);
      setPhase({ kind: "error", headline: "We couldn't change its price.", retry: true, message: <CancelRejectedText token={token} /> });
    }
  }
  const block: Block | null = signer ?? held ?? bookBlock ?? (priceBlock && removes ? { ...priceBlock, action: removes } : priceBlock) ?? (estate.empty ? { text: estate.empty } : null);
  /** The sale stopped, or can't go on as it is: every such screen says what stays authorized. */
  const halted = changed || (editing ? block !== null : phase.kind === "pending" || phase.kind === "unknown" || phase.kind === "error");
  const network = manaNetworkOf(chainId);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const low = useBelowRecentSales(token.contractAddress, amount, estate.parcels);
  const expiresAtMs = dateInputMs(expiresAt);
  /** Whether the listing's date is still ahead, in the whole seconds the Marketplace holds. */
  const dateOpen = () => dateAhead(expiresAtMs, now());
  const dayPassed = () => !dateAfterToday(expiresAt, now());
  const invalidDate = dateProblem(expiresAt, now());
  const ready = book.isSuccess && !preparing && amount !== null && !invalidDate && !block && !changed && estate.ready;
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  const own = useOwnWrite();
  const others = !own.mine && !editing && phase.kind !== "changed";
  if (others && !busy && !block) setPhase({ kind: "form" });

  /**
   * `paying`: the wallet that sends the cancellation of the current listing, for its fee. `at`: the step it was pressed in, once the
   * Marketplace's permission was found missing: `authorize` asks for that alone, and lists nothing.
   */
  async function list({ paying, at, exit }: { paying?: Eip1193Provider; at?: At; exit?: Exit } = {}) {
    const paid = !!paying;
    const wallet = paying ?? provider;
    if (busy) return;
    // The day chosen came since the dialog was drawn: only the form can take another date, and drawn again it says so.
    if (dayPassed()) return setPhase({ kind: "form" });
    if (!wallet || !account || !ready || amount === null) return;
    // The listing an email account replaces, as prepared. Signed in anew since it was read, even as the same account: it is
    // read again under this sign-in, and only a later press, once that read is done, goes on.
    const replaced = replacesPrepared && prepared.kind === "ready" ? prepared : null;
    if (replacesPrepared && !replaced) return;
    if (replaced && !replaced.signedIn()) return again();
    const reviewed: PreparedListing | null = replaced?.listing ?? null;
    // The confirmation, under the sign-in it was given with: another one since signs and relays nothing of it.
    const confirmedAs = liveWhile(attempts.begin(exit), replaced?.signedIn ?? signedInAs(account));
    let review = confirmedAs;
    /** An email account's operation as reviewed on this press (`reviewResale`), every step of which is bound to it. */
    let resale: object | null = null;
    const bound = <I extends SigningIntent>(intent: I) => {
      const confirmed = confirmIntent(intent);
      return resale ? forResale(confirmed, resale) : confirmed;
    };
    setByEmail(relaysOnly);
    own.press();
    let step = "approve" as Step;
    let down = removed;
    /** The permission given in this dialog still stands, as far as this attempt read. */
    let stands = authorized;
    let orderMarket: string | undefined;
    let cancelledOrder = removal === "trade" ? undefined : removal;
    const go = (next: Step, checking = false) => {
      step = next;
      setPhase({ kind: "working", step: next, checking, at });
    };
    /** The token as it is now, whatever this page last read: another owner, or another listing than this one, sends nothing. */
    const checkToken = async () => {
      const live = await fetchToken(shopClient(), token.contractAddress, token.tokenId);
      if (!live || !sameToken(live, token) || !sameAddress(live.owner, account) || isAnother(listingOf(live, dead), down)) {
        if (live) qc.setQueryData(["token", token.contractAddress, token.tokenId], live);
        throw live && !sameAddress(live.owner, account) ? new TokenMovedError() : new ListingChangedError();
      }
    };
    /** Listings left out only for what this browser kept of their cancellation. The network may have undone it since: it is asked again. */
    let leftOut: SellerOrder[] = [];
    const checkLeftOut = async () => {
      const ends = await Promise.all(leftOut.map((order) => endedNow(token, order).catch(() => false)));
      if (ends.includes(false)) throw new BookCheckFailed();
    };
    /** The listing this sale replaces, read again: one gone, or not this seller's listing of this token, sends nothing. */
    const readCurrent = async () => {
      const orders = await fetchOwnListings(shopClient(), account, token);
      const live = liveOrders(orders, cameDown, removed ? current : null);
      leftOut = liveOrders(orders, dead, removed ? current : null).filter((order) => !live.includes(order));
      await checkLeftOut();
      if (!replaces) {
        if (live.length) throw new ListingChangedError();
        return null;
      }
      const [order] = live;
      if (live.length !== 1 || !order || !sameListing(orderRef(order), current) || !active.some((row) => sameOrder(row, order))) throw new ListingChangedError();
      if (current.kind === "order") return { kind: "order", order } as const;
      const trade = await fetchOwnTrade(current.id, account, token);
      if (!trade || !sameAddress(trade.contract, order.marketplaceAddress)) throw new ListingChangedError();
      // Still at the signed price reviewed, in its currency: the rows' amounts don't say which.
      const still = tradePrice(trade);
      if (!still || !signed || still.kind !== signed.kind || priceAmount(still) !== priceAmount(signed)) throw new ListingChangedError();
      return { kind: "trade", trade, order } as const;
    };
    try {
      go("approve", true);
      if (managed) {
        // What is reviewed, fixed on the press: the listing this replaces as prepared, this price and this date, and
        // whether the permission was shown.
        resale = reviewResale(
          {
            op: reviewed ? "editPrice" : "sell",
            account,
            chainId,
            contract: token.contractAddress,
            tokenId: BigInt(token.tokenId),
            disclosed: notice,
            current: reviewed?.reviewed ?? null,
            next: { priceWei: amount, expiresAtMs },
          },
          () => confirmedAs.live(),
        );
        if (!resale) throw new EmailTradingOffError();
        const held = resale;
        review = liveWhile(confirmedAs, () => resaleHolds(held));
      }
      await checkToken();
      // Another permission for this collection can hold the queue. The catalogue can still
      // show the same token when another order has appeared in the meantime.
      const recheck = async () => {
        if (!dateOpen()) throw new ListingDatePassedError();
        // The permission, or taking a listing down, would be paid for a sale that is then refused.
        await refuseReported(token);
        await checkToken();
        const old = await readCurrent();
        // An email account goes on only over the listing it reviewed: another one, or another signature under its id, is a
        // listing that changed. This read only confirms it; what is cancelled is the reviewed one.
        if (resale && old) {
          const read = old.kind === "trade" ? await matchListing(old.trade, old.order, token, account) : await matchOrder(old.order, token, account);
          if (!read || !reviewed || !samePreparedListing(read, reviewed)) throw new ListingChangedError();
        }
        if (old) {
          const other = await otherOrder(token, old.order);
          if (other) throw new OtherListing(other);
          await checkToken();
        }
        return old;
      };
      const turnedOff = () => {
        stands = false;
        setAuthorized(false);
      };
      const beforeAsk = async () => {
        await recheck();
        await estate.fingerprint();
        if (!dateOpen()) throw new ListingDatePassedError();
      };
      // The permission as confirmed here: this collection, to the marketplace a new listing is signed on, by this seller.
      const permission = bound({ kind: "operatorGrant", account, chainId, registry: token.contractAddress.toLowerCase(), operator: latestOffChainMarketplace(chainId).address });
      const given = await guardStep(intentProvider(wallet, permission, () => review.live()), (to) =>
        ensureApproval({ ...to, review, contractAddress: token.contractAddress, chainId, wait, account, onMissing: turnedOff, beforeAsk, onAsk: () => go("approve"), shown: resale ? notice : at === "authorize", given: authorized, paid: paid && at === "authorize" }),
      );
      if (at === "authorize") {
        setAuthorized(true);
        return setPhase({ kind: "steps", at: "action" });
      }
      // An email account gives it on the way to its listing: it was asked for just now, and is confirmed.
      if (given !== null) {
        stands = true;
        setAuthorized(true);
      }
      // A permission granted while queued skips beforeAsk. Recheck even in that case
      // before cancelling any listing or signing a new one.
      const old = await recheck();
      if (old) {
        const target = cancellationTarget(token, orderRef(old.order), old.order.marketplaceAddress);
        await estate.fingerprint();
        // The date once more, right before the listing on sale goes down: a replacement past it couldn't be listed.
        if (!dateOpen()) throw new ListingDatePassedError();
        go("cancel");
        if (old.kind === "trade") {
          const trade = reviewed?.trade ?? old.trade;
          if (resale) {
            // What the account confirmed: this one trade, on the marketplace it was signed for, by its signer.
            const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
            if (!venue) throw new ListingChangedError();
            const signer = account.toLowerCase();
            const cancellation = bound({ kind: "tradeCancel", account: signer, chainId, venue: venue.address, trade: onChainTrade(trade, signer) as unknown as OnChainTrade });
            await removeOnce(target, (onSubmitted, reserveNonce) => guardStep(intentProvider(wallet, cancellation, () => review.live()), (to) => cancelTrade({ ...to, reserveNonce, onSubmitted, review, trade, mode: "gasless-only", wait })));
          } else {
            await removeOnce(target, (onSubmitted, reserveNonce) => guardStep(wallet, (to) => cancelTrade({ ...to, reserveNonce, onSubmitted, review, trade, mode: isPolygon(chainId) && !paid ? "gasless-only" : "direct", wait })));
          }
          down = true;
          setRemoval("trade");
          markListingCancelled(qc, trade.id);
        } else {
          const order = old.order;
          orderMarket = order.marketplaceAddress;
          if (resale) {
            // What the account confirmed: this token's order on its book, which the read above found to be the one reviewed.
            const cancellation = bound({ kind: "orderCancel", account: account.toLowerCase(), chainId, venue: order.marketplaceAddress.toLowerCase(), contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) });
            await removeOrderOnce(target, intentProvider(wallet, cancellation, () => review.live()), { order, token, review, wait });
          } else {
            await removeOrderOnce(target, wallet, { order, token, review, direct: paid || !isPolygon(chainId), wait });
          }
          down = true;
          cancelledOrder = { id: order.id, marketplaceAddress: order.marketplaceAddress };
          setRemoval(cancelledOrder);
          markListingCancelled(qc, order.id);
        }
      }
      go("sign");
      // Read again after the wallet's steps: what is signed is the Estate as it is now, still the one the page shows.
      // A read that fails here may follow a paid cancellation: it is tried again before the attempt ends.
      const fingerprint = await estate.fingerprint({ tries: 3 });
      if (!dateOpen()) throw new ListingDatePassedError();
      await checkLeftOut();
      // The listing as confirmed here: this token, this price to this account, until this date.
      const confirmed = bound({
        kind: "listing",
        account,
        chainId,
        asset: { kind: "token", contract: token.contractAddress, tokenId: BigInt(token.tokenId), ...(fingerprint ? { extra: fingerprint } : {}) },
        price: { kind: "mana", wei: amount },
        beneficiary: account,
        uses: 1,
        expiresAtMs,
      });
      const trade = await createManaListing({
        provider: intentProvider(wallet, confirmed, () => review.live()),
        review,
        account,
        nft: { contractAddress: token.contractAddress, tokenId: token.tokenId, chainId },
        priceWei: amount,
        expiresAtMs,
        fingerprint,
      });
      // A review that ended while the wallet signed sends nothing, and says so as a failure of signing.
      assertReviewLive(review);
      go("publish");
      const created = await postListingWithRetry(trade, { review, cancelledOrder });
      patchManageCaches(qc, { address: account, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId, category: token.category }, { kind: "listed", price: { kind: "mana", wei: amount }, tradeId: created.id });
      setPhase({ kind: "done", wei: amount });
      void reportResalePublished({ category: token.category, tokenId: token.tokenId, priceWei: amount });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (thrown) {
      // Its new owner ended the confirmation.
      const error = thrown instanceof ReviewEndedError && lost.current ? new TokenMovedError() : thrown;
      // It is down: My items stops showing its price, and is read again for a listing that may be up. When an earlier attempt
      // took it down, that one did so, and what is on sale by now may be what it published. Then, or
      // when the network rejected it (most often a listing already sold or removed), the pages read the token again.
      if (down) {
        if (!removed) patchManageCaches(qc, { address: account, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId, category: token.category }, { kind: "removed" });
        void qc.invalidateQueries({ queryKey: ["my-assets", account] });
        void qc.invalidateQueries({ predicate: isMyLand });
        void qc.invalidateQueries({ queryKey: ["owned-token", token.contractAddress, token.tokenId] });
        void qc.invalidateQueries({ queryKey: ["secondary-sale-state"] });
      }
      if (down || callRejected(error) || error instanceof OtherOrderRemovedError) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      // It sends the seller to My items to see what is on sale.
      if (error instanceof OtherOrderRemovedError) void qc.invalidateQueries({ queryKey: ["my-assets", account] });
      // An email account's operation that ended before a step was handed over: the in-app wallet or the page refused it, and
      // nothing more went out. A step that went out, or may have, still says so.
      const refused = error instanceof ReviewEndedError || error instanceof RangeError || (error as { code?: unknown } | null)?.code === 4100;
      const end = resale !== null && refused ? resaleEnded(resale) : null;
      // What the permission covers is said before it is asked for: the review shows it, and another press goes on.
      if (error instanceof ApprovalNotShownError) {
        if (!managed) {
          // One given here and turned off since no longer stands.
          setAuthorized(false);
          return setPhase({ kind: "steps", at: "authorize" });
        }
        qc.setQueryData(approvalKey, false);
        setNeeded(true);
        return setPhase({ kind: "review" });
      }
      // The permission may have gone through on the way: the next review reads it again.
      if (managed) {
        setNeeded(false);
        void qc.invalidateQueries({ queryKey: approvalKey });
      }
      // The form says that the date passed, and that the earlier listing is down when it is.
      if (error instanceof ListingDatePassedError || end === "date") return setPhase({ kind: "form" });
      // The web Shop stopped letting this account sell while it went on: that is what it says.
      const ended = end === "off" ? new EmailTradingOffError() : end === "review" && lost.current ? new TokenMovedError() : error;
      const stillUp = current !== null && !down;
      if (error instanceof CancellationBusy && prior && endedCancellation(cancellationAttempt(prior.key))) return setPhase({ kind: "form" });
      const failure = sellFailure(ended, step, current !== null && down, token, cancelledOrder, relaysOnly, stillUp);
      if (orderMarket && !down && (failure.kind === "pending" || failure.kind === "unknown")) setSubmittedMarket(orderMarket);
      // One the Shop refused may need another price, and what changed since it was opened another look: that is the form's.
      setPhase(failure.kind === "error" && step !== "publish" && !(error instanceof AttemptStaleError) ? { ...failure, at: at === "action" && !stands ? "authorize" : at } : failure);
    }
  }

  const shownAmount = amount === null ? null : formatMana(amount, { group: true });
  const sellLabel = shownAmount !== null && fitsManaAction(shownAmount) ? <ShopManaAction action="Sell for" amount={shownAmount} network={network} /> : "Put up for sale";
  const heading = current ? "Edit price" : "Sell item";
  // The step whose answer was lost was the relay's: no wallet's activity shows it.
  const viaRelay = byEmail || (phase.kind === "unknown" && !!phase.relayed);
  // A wallet's owner pressed Authorize; an email account, whose dialog has no such step, reads of a permission.
  const asked = byEmail ? "the Marketplace's permission" : "the authorization";
  const title: Record<Phase["kind"], string> = {
    form: heading,
    review: "Check the price",
    steps: heading,
    working: heading,
    pays: heading,
    warned: "Check your last try",
    pending: "Still confirming",
    // A relayed permission that may not have gone through: nothing was listed, or changed, yet.
    unknown: phase.kind === "unknown" && phase.step === "approve" && viaRelay ? (replaces ? "Price not changed yet" : "Not listed yet") : (phase.kind === "unknown" && phase.step === "publish") || viaRelay ? "Check your listing" : "Check your wallet",
    changed: "This listing changed",
    error: "Oops! Something went wrong",
    done: "Your item is on sale!",
  };
  const working =
    phase.kind !== "working"
      ? ""
      : relaysOnly
        ? IN_APP_STEP_TEXT[phase.step]
        : phase.checking
          ? "Checking your item…"
          : phase.step === "approve"
            ? `Authorize it in your wallet, then wait for ${chainLabel(chainId)} to confirm it.`
            : STEP_TEXT[phase.step];
  // The step on screen, once the Marketplace had to be authorized.
  const at = phase.kind === "working" ? phase.at : phase.kind === "steps" && !block && !changed && amount !== null ? phase.at : undefined;
  const status: Partial<Record<Phase["kind"], string>> = {
    // The steps read out their own.
    working: at ? "" : working,
    pending: `${chainLabel(chainId)} hasn't confirmed it yet, and ${phase.kind === "pending" && phase.step === "approve" && replaces ? "the price wasn't changed" : "nothing was listed"}.`,
    unknown: "We couldn't tell how it ended.",
    done: `${name} is now on sale.`,
  };
  const txUrl = phase.kind === "pending" ? explorerTxUrl(chainId, phase.txHash) : null;
  const gone = removed ? (
    <>
      {" "}
      The earlier listing was removed. Check My items for any other listings.
    </>
  ) : null;
  // The catalogue doesn't say a signed listing's currency: its price shows only once its trade says it.
  const label = !replaces ? null : classic || signed?.kind === "mana" ? listingLabel(token) : signed ? usdPrice(signed.usdWei) : preparing || book.isFetching ? "Checking price…" : "Price unavailable";
  const asset = (
    <>
      <TokenAsset token={token} price={label} />
      {inUsd ? <DialogHint testId="shop-sell-in-usd">{USD_PRICE_TEXT}</DialogHint> : null}
    </>
  );

  const showOriginal = !multiple && ((held && block === held && !held.removed) || (unread && block === bookBlock));
  if (others) return <OthersWriteDialog title={heading} subject={name} testId="shop-sell" busy={busy} asset={<TokenAsset token={token} />} block={block} onClose={onClose} />;
  if (recovering) return <RemoveListing token={token} keep={keep} onClose={onClose} wait={wait} recovery={recovering} />;
  return (
    <DialogShell
      title={changed ? title.changed : editing && multiple && !signer ? "Multiple listings" : (editing && block?.title) || title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-sell"
      titled={!!at}
      busy={busy}
      onClose={onClose}
      tall={busy && !at}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
      notice={authorized && halted ? <StillMoves token={token} byEmail={byEmail} /> : null}
    >
      {changed ? (
        <BlockedBody
          asset={<TokenAsset token={token} />}
          block={{ text: <>The listing of {named} isn&apos;t the one you were editing. Open it again to see how it is now.</> }}
          onClose={onClose}
          testId="shop-sell-changed"
        />
      ) : editing && block ? (
        <BlockedBody asset={<>{showOriginal ? asset : <TokenAsset token={token} />}{multiple && !signer ? <ActiveListings orders={active} /> : null}</>} block={block} onClose={onClose} testId="shop-sell-blocked" />
      ) : null}

      {phase.kind === "form" && !block && !changed && (book.isPending || preparing) ? <ProcessingBody text="Checking active listings…" /> : null}
      {phase.kind === "form" && !block && !changed && book.isSuccess && !preparing ? (
        <DialogBody>
          <p className={styles.lead}>{current ? "Set a new price for your item and choose an expiration date." : "Set a price for your item and choose an expiration date."}</p>
          {asset}
          {gone && managed ? <DialogWarning alert>{gone}</DialogWarning> : gone ? <DialogNote>{gone}</DialogNote> : null}
          {estate.retry ? (
            <Alert
              tone="error"
              control={
                <Button size="sm" variant="secondary" onClick={estate.retry}>
                  Try again
                </Button>
              }
            >
              We couldn&apos;t read this Estate&apos;s parcels, so it can&apos;t be listed yet.
            </Alert>
          ) : null}
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (!ready) return;
              setPrice(price);
              setPhase({ kind: "review" });
            }}
          >
            <div className={styles.fields}>
              <InputWebCreatorTools
                label="Price"
                inputMode="decimal"
                placeholder="0"
                value={price}
                leadingIcon={<ShopManaMark network={network} size={16} tip={false} />}
                suffix={manaInUsd(amount, rate)}
                error={typedManaProblem(price) ?? (price && amount === null ? "Enter a positive MANA amount." : undefined)}
                onChange={(event) => setPrice(event.target.value)}
              />
              <InputWebCreatorTools
                label="Expiration date"
                type="date"
                value={expiresAt}
                min={dateInputValue(tomorrow(now()))}
                max={lastDateInput(now())}
                error={invalidDate}
                onChange={(event) => setExpiresAt(event.target.value)}
              />
            </div>
            <Alert tone="info" role="note">Buyers pay a resale in <ShopManaText network={network} />, and it goes to your {relaysOnly ? "account" : "wallet"}.</Alert>
            <DialogCtas>
              {removes ?? (
                <DialogButton variant="secondary" onClick={onClose}>
                  Cancel
                </DialogButton>
              )}
              <DialogButton variant="primary" type="submit" disabled={!ready}>
                Continue
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : null}

      {phase.kind === "review" && !block && !changed && amount !== null ? (
        <DialogBody testId="shop-sell-confirm">
          {inUsd ? <TokenAsset token={token} /> : asset}
          <dl className={styles.terms}>
            {signed?.kind === "usdPegged" ? (
              <div>
                <dt className={styles.label}>Current price</dt>
                <dd className={styles.price} data-testid="shop-sell-current">
                  <span className={styles.priceValue}>{usdPrice(signed.usdWei)}</span>
                </dd>
              </div>
            ) : null}
            <div>
              <dt className={styles.label}>{replaces ? "New price" : "Price"}</dt>
              <dd className={styles.price} data-testid="shop-sell-price">
                <ManaAmount wei={amount} network={network} valueClassName={styles.priceValue} />
                {manaInUsd(amount, rate) ? <span className={styles.usd}>{manaInUsd(amount, rate)}</span> : null}
              </dd>
            </div>
            <div>
              <dt className={styles.label}>On sale until</dt>
              <dd className={styles.until} data-testid="shop-sell-until">
                {formatDate(expiresAtMs)}
              </dd>
            </div>
            {managed ? (
              <div className={styles.row}>
                <dt className={styles.label}>Marketplace</dt>
                <dd data-testid="shop-sell-contract">
                  <ShopContractLink name="Decentraland Marketplace" href={explorerAddressUrl(chainId, marketplace.address)} />
                </dd>
              </div>
            ) : null}
          </dl>
          {managed ? (
            <>
              <SellPriceWarning low={low}>
                {replaces ? " The current listing is taken down first, and then the new one is listed." : ""}
              </SellPriceWarning>
              {needed ? (
                <Alert tone="warning" role="alert" data-testid="shop-sell-approval-needed">
                  The Marketplace needs your permission first. Review it and sell again.
                </Alert>
              ) : null}
              {notice ? <EmailPermissionNote action="Selling" testId="shop-sell-approval" /> : null}
            </>
          ) : (
            <SellPriceWarning low={low}>
              {" Your wallet may first ask to let the Marketplace sell items of this whole collection."}
              {replaces ? " Then it takes the current listing down and signs the new one." : ""}
              {pays ? ` Your wallet pays the network fee on ${chainLabel(chainId)}.` : ""}
            </SellPriceWarning>
          )}
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={() => setPhase({ kind: "form" })}>
              Back
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void list()} disabled={!ready}>
              {sellLabel}
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" && !at ? <ProcessingBody text={working} /> : null}

      {at ? (
        <>
          <ShopAuthorizeSteps
            label="The sale's steps"
            action="Sign"
            settingsHref={shopPath("settings")}
            busy={busy ? working : undefined}
            {...(at === "authorize"
              ? { at, permission: salePermission(token, { name: "Decentraland Marketplace", address: marketplace.address }) }
              : {
                  at,
                  title: "Sign your listing",
                  lead: (
                    <>
                      Authorized. {replaces ? "First confirm taking down the current listing, then sign" : "Sign"} to put {named} on sale for <ShopManaText network={network} amount={shownAmount ?? undefined} /> until {formatDate(expiresAtMs)}.
                    </>
                  ),
                  unless: "sign this listing",
                })}
          />
          <Button type="button" size="xl" viewport="responsive" loading={busy} disabled={!busy && !ready && !invalidDate} onClick={() => void list({ at })}>
            {at === "authorize" ? "Authorize" : "Sign listing"}
          </Button>
        </>
      ) : null}

      {phase.kind === "pays" && !block && !changed ? (
        <PayFeeBody
          testId="shop-sell-pays"
          chainId={chainId as ChainId}
          offer={phase.offer}
          unavailable={phase.step === "approve" ? "Authorizing the Marketplace with no network fee isn't available right now, and nothing was sent." : "The current listing couldn't be taken down with no network fee, so it's still on."}
          disabled={!ready}
          onLater={onClose}
          onFails={(error) => setPhase({ ...sellFailure(error, phase.step, current !== null && removed, token, undefined, false, current !== null && !removed), ...(phase.step === "approve" ? { at: "authorize" } : {}) } as Phase)}
          onEnds={() => setPhase(phase.step === "approve" ? { kind: "steps", at: "authorize" } : { kind: "form" })}
          send={(from) => void list({ paying: from, at: phase.step === "approve" ? "authorize" : undefined, exit: phase.offer.call.exit })}
          readTimeoutMs={wait?.readTimeoutMs}
          after={<DialogHint>{phase.step === "approve" ? "This only authorizes the Marketplace. You sign the listing in the next step." : <>The current listing stays on until it&apos;s taken down. Then you sign the new one.</>}</DialogHint>}
        >
          {asset}
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" && !block && !changed ? (
        <TryAgainBody testId="shop-sell-warned" check="wait" exit={phase.exit} chainId={chainId as ChainId} onClose={onClose} onRetry={() => void list({ at: managed ? undefined : "authorize", exit: phase.exit })} onEnds={() => setPhase(managed ? { kind: "form" } : { kind: "steps", at: "authorize" })}>
          {asset}
        </TryAgainBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-sell-pending"
          text={
            phase.step === "cancel" ? (
              <>
                {chainLabel(chainId)} hasn&apos;t confirmed yet that the current listing of {named} is down, so it wasn&apos;t listed again. Set its new price once it is.
              </>
            ) : replaces ? (
              // The permission is asked for before the listing on sale is taken down: that one is left as it was.
              <>
                {chainLabel(chainId)} hasn&apos;t confirmed {asked} yet, so the price of {named} wasn&apos;t changed. Its current listing wasn&apos;t taken down. Set its new price once {byEmail ? "the permission is confirmed" : "it does"}.
              </>
            ) : (
              <>
                {chainLabel(chainId)} hasn&apos;t confirmed {asked} yet, so {named} wasn&apos;t listed. Put it up for sale once it does.{gone}
              </>
            )
          }
        >
          <DialogCtas stack>
            {txUrl ? (
              <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          wait={phase.wait}
          testId="shop-sell-unknown"
          text={
            phase.step === "publish" ? (
              <>You signed the listing of {named}, and we couldn&apos;t tell whether it was published. Check whether it&apos;s on sale in My items before you list it again.</>
            ) : phase.step === "cancel" ? (
              viaRelay ? (
                <>We couldn&apos;t tell whether the current listing of {named} was taken down, so it wasn&apos;t listed again. Check My items before you try again.</>
              ) : (
                <>We couldn&apos;t tell whether the current listing of {named} was taken down, so it wasn&apos;t listed again. Check your wallet&apos;s activity and My items before you try again.</>
              )
            ) : viaRelay && replaces ? (
              // The permission is asked for before the listing on sale is taken down: that one is left as it was.
              <>
                We couldn&apos;t tell whether {asked} went through, so the price of {named} wasn&apos;t changed. Its current listing wasn&apos;t taken down. Wait a few minutes before you try again.
              </>
            ) : viaRelay ? (
              <>
                We couldn&apos;t tell whether {asked} went through, so {named} wasn&apos;t listed. Wait a few minutes before you try again.{gone}
              </>
            ) : replaces ? (
              <>
                We couldn&apos;t tell whether the authorization went out, so the price of {named} wasn&apos;t changed. Its current listing wasn&apos;t taken down. Check your wallet&apos;s activity before you try again.
              </>
            ) : (
              <>
                We couldn&apos;t tell whether the authorization went out, so {named} wasn&apos;t listed. Check your wallet&apos;s activity before you try again.{gone}
              </>
            )
          }
        >
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Close
            </DialogButton>
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" && phase.recovery ? (
        <BlockedBody asset={asset} block={{
          text: phase.message,
          action: <DialogButton variant="primary" onClick={() => setRecovering(phase.recovery)}>Manage listings</DialogButton>,
        }} onClose={onClose} testId="shop-sell-blocked" />
      ) : phase.kind === "error" ? <ErrorBody closeLabel={phase.over ? "Close" : undefined} headline={phase.headline ?? "We couldn't list it."} message={phase.message} onClose={onClose} onRetry={phase.retry === false ? undefined : () => setPhase(phase.at ? { kind: "steps", at: phase.at } : { kind: "form" })} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody
          testId="shop-sell-done"
          text={
            <>
              {named} is now on sale for{" "}
              <b className={styles.strong}>
                <ManaAmount wei={phase.wei} network={network} />
              </b>
              . You can manage it from My items.
            </>
          }
        >
          <DialogCtas>
            <DialogButton variant="secondary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              My items
            </DialogButton>
            <DialogButton variant="primary" onClick={onClose}>
              Done
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>
  );
}

function SellBody(props: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  const { wait, keep: hold, ...rest } = props;
  const trades = useTradesOnEthereum(props.token);
  const signsIn = useTradesAfterSignIn(props.token);
  const { onEthereum, keep } = useEthereumScreen(trades || signsIn, hold);
  return onEthereum ? <SellOnEthereum {...rest} keep={keep} /> : <SellItem {...rest} keep={keep} wait={wait} />;
}

export function SellDialog({ contractAddress, tokenId, onClose, wait, now }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Sell item" testId="shop-sell" onClose={onClose}>
      {(token, { key, keep }) => <SellBody key={key} token={token} keep={keep} onClose={onClose} wait={wait} now={now} />}
    </TokenDialog>
  );
}

function SellRoute() {
  const ids = useTokenParams();
  const navigate = useNavigate();
  // A link that names no token: the token's page says so.
  if (!ids?.tokenId) return null;
  const { contractAddress, tokenId } = ids;
  return <SellDialog contractAddress={contractAddress} tokenId={tokenId} onClose={() => navigate(shopPath("tokenDetail", { contractAddress, tokenId }), { replace: true })} />;
}

export default function TokenSell() {
  return (
    <>
      <ItemDetailRoute />
      <EnsureQueryClient>
        <SellRoute />
      </EnsureQueryClient>
    </>
  );
}
