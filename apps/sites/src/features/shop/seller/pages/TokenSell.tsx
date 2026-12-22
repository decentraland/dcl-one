// from: marketplace@3bf3662f:webapp/src/components/SellPage (SellPage.tsx, SellModal/SellModal.tsx),
//       webapp/src/modules/order/utils.ts (getDefaultExpirationDate),
//       webapp/src/modules/translation/locales/en.json (sell_page.*); shop@2d3bf62:app/src/lib/trades.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Putting a token up for sale, or giving its listing another price (token/:contractAddress/:tokenId/sell): the design's Sell
// Product in the purchase modal, over the token's page, and then the price to check once more. A resale is priced and paid in
// MANA. The wallet may be asked up to three times: to take the current listing down, to let the Marketplace move the collection's items, and to sign the listing.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { Alert, Button, fitsManaAction, GeneralVerified, InputWebCreatorTools, ShopManaAction, ShopManaMark } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { isShopApiError, raisedBeforeTransport } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText, relayThrottleText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { fetchToken } from "@shop/market/lib/api";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { sameAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import { assertReviewLive, liveWhile } from "@shop/model/review";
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
import { listingLabel } from "../../market/components/AssetTile";
import { EnsureQueryClient, formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "../../market/components/kit";
import { manaInUsd, tomorrow } from "../../market/components/OfferDialog";
import { useIsOwner, useTokenParams, type TokenRecord } from "../../market/components/TokenAction";
import { EstateCheckError, useOfferedEstate } from "../../market/components/useOfferedEstate";
import { BlockedBody, TokenAsset, TokenDialog, TokenDoneBody, tokenName, TokenNameText, useKeptScreen, useSignerBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { liveTradeId, markListingCancelled } from "../../market/lib/dead-listings";
import { parseTypedMana, typedManaProblem } from "../../market/lib/mana";
import { MetaTransactionError } from "../../market/lib/metaTx";
import { cancelTrade, createManaListing, ensureApproval } from "../../market/lib/trades";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../../market/lib/tx";
import { dateInputMs, dateInputValue } from "../../market/pages/tokenActionUi";
import { cancelLegacyOrder } from "../../market/purchase/executeOrder";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { RemoveListing } from "../components/RemoveListingModal";
import { ActiveListings, useSellerListings } from "../components/ActiveListings";
import { recoveryOrder, type RecoveryOrder, fetchOwnListings, fetchOwnTrade, listingOf, liveOrders, orderRef, sameListing, sameToken, sameOrder, type ListingRef } from "../../market/purchase/ownListing";
import { type CancelledOrder, cancelledOrderConflict, legacyConflict, postListingWithRetry } from "../lib/import";
import { patchManageCaches } from "../lib/manage-cache";
import styles from "./TokenSell.module.css";

const DAY = 86_400_000;
const DEFAULT_EXPIRATION_DAYS = 30;

type Step = "cancel" | "approve" | "sign" | "publish";
const STEP_TEXT: Record<Step, string> = {
  cancel: "Taking the current listing down. Confirm it in your wallet…",
  approve: "Letting the Marketplace sell items of this collection. Your wallet asks once…",
  sign: "Sign the listing in your wallet…",
  publish: "Publishing your listing…",
};

type Phase =
  | { kind: "form" }
  | { kind: "review" }
  | { kind: "working"; step: Step }
  /** The relay sent nothing of the cancellation: the wallet may send it and pay the fee. */
  | { kind: "pays" }
  /** A step before the listing is still confirming: nothing was listed. */
  | { kind: "pending"; step: "cancel" | "approve"; txHash: string }
  /** The wallet, the relay, or the Shop the signed listing was sent to had it, and its answer was lost or says neither. */
  | { kind: "unknown"; wait?: string; step: Step }
  | { kind: "changed" }
  | { kind: "error"; message: ReactNode; retry?: boolean; recovery?: RecoveryOrder }
  | { kind: "done"; wei: ManaWei };

/** The listing on screen is not the one the token has now: another was signed, or this one was taken down or sold. */
class ListingChangedError extends Error {
  override name = "ListingChangedError";
}

/** The listing's date passed while a step waited: nothing is asked or listed, and the form shows again. */
class ListingDatePassedError extends Error {
  override name = "ListingDatePassedError";
}

/**
 * The Shop's own word that it took no listing: it read the signed one and refused it. Not a 409, which it also answers for a
 * signature it already holds, nor what a gateway answers for it.
 */
function listingRefused(error: unknown): boolean {
  if (raisedBeforeTransport(error)) return true;
  return isShopApiError(error) && [400, 401, 403].includes(error.status) && (error.body as { ok?: unknown } | null)?.ok === false;
}

/** How listing it ended when `step` threw. `removed`: its earlier listing is already down. */
function sellFailure(error: unknown, step: Step, removed: boolean, token: TokenRecord, cancelledOrder?: CancelledOrder): Phase {
  if (error instanceof ListingChangedError) return { kind: "changed" };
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
  // The Estate isn't the one the page shows, or couldn't be read: nothing is signed for it.
  if (error instanceof EstateCheckError) return failed(error.why);
  // Signed and sent to the Shop: its words are read as its own, never as the wallet's.
  if (orderRefusal) {
    if (cancelledOrderConflict(error, cancelledOrder)) {
      return { kind: "error", message: "The earlier listing was removed. The Shop is still updating. Try again in a minute." };
    }
    if (legacyConflict(error)) return failed("This item still has an on-chain listing.", false, recoveryOrder(error.body, token));
    return failed("The Shop couldn't check for on-chain listings. Try again in a minute.");
  }
  if (step === "publish") return listingRefused(error) ? failed("The Shop didn't accept the listing.") : { kind: "unknown", step };
  if (isTxPending(error) && step !== "sign") return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, step };
  const throttle = relayThrottleText(error);
  if (throttle) return failed(throttle);
  if (error instanceof MetaTransactionError) return step === "cancel" ? { kind: "pays" } : failed(relayLimitText(error) ?? "The step with no network fee isn't available right now.");
  if (declined(error)) return failed("You cancelled the request in your wallet.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee.`);
  if (isTxReverted(error)) return failed("The network rejected it.");
  return failed(friendlyError(error, "Try again in a moment."));
}

/** Why this account can't list the token now; null when it can. `sendsItself`: its wallet sends a step, so it needs the network. */
function useSellBlock(token: TokenRecord, sendsItself: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const signer = useSignerBlock({ what: "Listing an item", managed: false, sendsOn: sendsItself ? (token.chainId as ChainId) : null });
  if (!account) return signer;
  if (!owner)
    return {
      text: (
        <>
          You don&apos;t own <TokenNameText token={token} />, so you can&apos;t sell it.
        </>
      ),
    };
  return signer;
}

function SellItem({ token, keep, onClose, wait, now = () => Date.now() }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const rate = useManaRate().data;
  // The listing this sale replaces, as it was when the dialog opened: another one is never taken down for it.
  // A listing this page saw cancelled is down, whatever the index still says of it.
  const dead = (tradeId: string) => !liveTradeId(qc, tradeId);
  const [current] = useState(() => {
    const listing = listingOf(token, dead);
    return listing === null ? null : { ...listing, price: token.listing?.price?.kind === "mana" ? token.listing.price.wei : null };
  });
  const [price, setPrice] = useState(() => (current?.price ? formatMana(current.price) : ""));
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [recovering, setRecovering] = useState<RecoveryOrder>();
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  /** The earlier listing went down in an attempt that failed later: the next one has nothing to take down. */
  const [removal, setRemoval] = useState<"trade" | CancelledOrder>();
  const removed = removal !== undefined;
  const replaces = current !== null && !removed;
  /** Whether `live` has another listing than the one on screen. A list that still shows the one taken down here isn't another. */
  const isAnother = (live: ListingRef | null, down: boolean) => !sameListing(live, current) && !(down && live === null);
  const editing = phase.kind === "form" || phase.kind === "review" || phase.kind === "pays";
  const changed = phase.kind === "changed" || (editing && isAnother(listingOf(token, dead), removed));
  const moved = useKeptScreen(keep, !editing);
  const attempts = useReviewAttempts(changed || moved);
  const chainId = token.chainId as ChainId;
  // Off Polygon the wallet sends the approval, and what takes a listing down, itself; a classic order's cancellation, always.
  const classic = replaces && current.kind === "order";
  const pays = !isPolygon(chainId) || classic || phase.kind === "pays";
  // An Estate is listed bound to the parcels its page shows: the Marketplace sells it only with their fingerprint.
  const estate = useOfferedEstate({ contractAddress: token.contractAddress, chainId, tokenId: token.tokenId }, true, "sell");
  const book = useSellerListings(token);
  const signer = useSellBlock(token, pays);
  const active = liveOrders(book.data ?? [], dead, removed ? current : null);
  const multiple = active.length > 1;
  const bookBlock: Block | null = book.isError ? {
    text: "We couldn't verify your active listings.",
    action: <DialogButton variant="primary" onClick={() => void book.refetch()}>Try again</DialogButton>,
  } : multiple ? {
    text: "Remove the extra listings before changing the price.",
    action: <DialogButton variant="primary" onClick={() => navigate(shopPath("tokenCancel", { contractAddress: token.contractAddress, tokenId: token.tokenId }))}>Manage listings</DialogButton>,
  } : null;
  const block: Block | null = signer ?? bookBlock ?? (estate.empty ? { text: estate.empty } : null);
  const network = manaNetworkOf(chainId);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = !Number.isFinite(expiresAtMs) || expiresAtMs <= now();
  const ready = book.isSuccess && amount !== null && !invalidDate && !block && !changed && estate.ready;
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  /** `paid`: the wallet sends the cancellation of the current listing, for its fee. */
  async function list({ paid = false }: { paid?: boolean } = {}) {
    if (!provider || !account || !ready || amount === null || busy) return;
    // The date was checked as the form drew: a dialog left open past it lists nothing.
    if (!(expiresAtMs > now())) return setPhase({ kind: "form" });
    // The confirmation, under the sign-in it was given with: another one since signs and relays nothing of it.
    const review = liveWhile(attempts.begin(), signedInAs(account));
    let step = "approve" as Step;
    let down = removed;
    let cancelledOrder = removal === "trade" ? undefined : removal;
    const go = (next: Step) => {
      step = next;
      setPhase({ kind: "working", step: next });
    };
    /** The token as it is now, whatever this page last read: another owner, or another listing than this one, sends nothing. */
    const checkToken = async () => {
      const live = await fetchToken(shopClient(), token.contractAddress, token.tokenId);
      if (!live || !sameToken(live, token) || !sameAddress(live.owner, account) || isAnother(listingOf(live, dead), down)) {
        if (live) qc.setQueryData(["token", token.contractAddress, token.tokenId], live);
        throw new ListingChangedError();
      }
    };
    /** The listing this sale replaces, read again: one gone, or not this seller's listing of this token, sends nothing. */
    const readCurrent = async () => {
      const orders = await fetchOwnListings(shopClient(), account, token);
      const live = liveOrders(orders, dead, removed ? current : null);
      if (!replaces) {
        if (live.length) throw new ListingChangedError();
        return null;
      }
      const [order] = live;
      if (live.length !== 1 || !order || !sameListing(orderRef(order), current) || !active.some((row) => sameOrder(row, order))) throw new ListingChangedError();
      if (current.kind === "order") return { kind: "order", order } as const;
      const trade = await fetchOwnTrade(current.id, account, token);
      if (!trade || !sameAddress(trade.contract, order.marketplaceAddress)) throw new ListingChangedError();
      return { kind: "trade", trade } as const;
    };
    try {
      go("approve");
      await checkToken();
      // Another permission for this collection can hold the queue. The catalogue can still
      // show the same token when another order has appeared in the meantime.
      const recheck = async () => {
        if (!(expiresAtMs > now())) throw new ListingDatePassedError();
        await checkToken();
        return readCurrent();
      };
      const beforeAsk = async () => {
        await recheck();
        await estate.fingerprint();
        if (!(expiresAtMs > now())) throw new ListingDatePassedError();
      };
      // The permission as confirmed here: this collection, to the marketplace a new listing is signed on, by this seller.
      const permission = confirmIntent({ kind: "operatorGrant", account, chainId, registry: token.contractAddress.toLowerCase(), operator: latestOffChainMarketplace(chainId).address });
      await guardStep(intentProvider(provider, permission, () => review.live()), (to) =>
        ensureApproval({ ...to, review, contractAddress: token.contractAddress, chainId, wait, account, beforeAsk }),
      );
      // A permission granted while queued skips beforeAsk. Recheck even in that case
      // before cancelling any listing or signing a new one.
      const old = await recheck();
      if (old) {
        await estate.fingerprint();
        // The date once more, right before the listing on sale goes down: a replacement past it couldn't be listed.
        if (!(expiresAtMs > now())) return setPhase({ kind: "form" });
        go("cancel");
        if (old.kind === "trade") {
          const trade = old.trade;
          await guardStep(provider, (to) => cancelTrade({ ...to, review, trade, mode: isPolygon(chainId) && !paid ? "gasless-only" : "direct", wait }));
          down = true;
          setRemoval("trade");
          markListingCancelled(qc, trade.id);
        } else {
          const order = old.order;
          await guardStep(provider, (to) => cancelLegacyOrder({ provider: to.provider, review, order, wait }));
          down = true;
          cancelledOrder = { id: order.id, marketplaceAddress: order.marketplaceAddress };
          setRemoval(cancelledOrder);
        }
      }
      go("sign");
      // Read again after the wallet's steps: what is signed is the Estate as it is now, still the one the page shows.
      // A read that fails here may follow a paid cancellation: it is tried again before the attempt ends.
      const fingerprint = await estate.fingerprint({ tries: 3 });
      if (!(expiresAtMs > now())) throw new ListingDatePassedError();
      // The listing as confirmed here: this token, this price to this account, until this date.
      const confirmed = confirmIntent({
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
        provider: intentProvider(provider, confirmed, () => review.live()),
        review,
        nft: { contractAddress: token.contractAddress, tokenId: token.tokenId, chainId },
        priceWei: amount,
        expiresAtMs,
        fingerprint,
      });
      // A review that ended while the wallet signed sends nothing, and says so as a failure of signing.
      assertReviewLive(review);
      go("publish");
      const created = await postListingWithRetry(trade, { review, cancelledOrder });
      patchManageCaches(qc, { address: account, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "listed", price: { kind: "mana", wei: amount }, tradeId: created.id });
      setPhase({ kind: "done", wei: amount });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // Taken down in this attempt, or rejected by the network (most often a listing already sold or removed): the pages read
      // the token again.
      if (down || isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      if (error instanceof ListingDatePassedError) return setPhase({ kind: "form" });
      setPhase(sellFailure(error, step, current !== null && down, token, cancelledOrder));
    }
  }

  const shownAmount = amount === null ? null : formatMana(amount, { group: true });
  const sellLabel = shownAmount !== null && fitsManaAction(shownAmount) ? <ShopManaAction action="Sell for" amount={shownAmount} network={network} /> : "Put up for sale";
  const heading = current ? "Edit price" : "Sell item";
  const title: Record<Phase["kind"], string> = {
    form: heading,
    review: "Check the price",
    working: heading,
    pays: heading,
    pending: "Still confirming",
    unknown: phase.kind === "unknown" && phase.step === "publish" ? "Check your listing" : "Check your wallet",
    changed: "This listing changed",
    error: "Oops! Something went wrong",
    done: "Your item is on sale!",
  };
  const status: Partial<Record<Phase["kind"], string>> = {
    working: phase.kind === "working" ? STEP_TEXT[phase.step] : "",
    pending: `${chainLabel(chainId)} hasn't confirmed it yet, and nothing was listed.`,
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
  const asset = <TokenAsset token={token} price={replaces ? listingLabel(token) : null} />;

  if (recovering) return <RemoveListing token={token} keep={keep} onClose={onClose} wait={wait} recovery={recovering} />;
  return (
    <DialogShell
      title={changed ? title.changed : editing && multiple && !signer ? "Multiple listings" : title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-sell"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {changed ? (
        <BlockedBody
          asset={<TokenAsset token={token} />}
          block={{ text: <>The listing of {named} isn&apos;t the one you were editing. Open it again to see how it is now.</> }}
          onClose={onClose}
          testId="shop-sell-changed"
        />
      ) : editing && block ? (
        <BlockedBody asset={<><TokenAsset token={token} />{multiple && !signer ? <ActiveListings orders={active} /> : null}</>} block={block} onClose={onClose} testId="shop-sell-blocked" />
      ) : null}

      {phase.kind === "form" && !block && !changed && book.isPending ? <ProcessingBody text="Checking active listings…" /> : null}
      {phase.kind === "form" && !block && !changed && book.isSuccess ? (
        <DialogBody>
          <p className={styles.lead}>{current ? "Set a new price for your item and choose an expiration date." : "Set a price for your item and choose an expiration date."}</p>
          {asset}
          {gone ? <DialogNote>{gone}</DialogNote> : null}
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
              if (ready) setPhase({ kind: "review" });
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
                error={expiresAt === "" ? "Choose an expiration date." : invalidDate ? "Choose a date after today." : undefined}
                onChange={(event) => setExpiresAt(event.target.value)}
              />
            </div>
            <DialogNote>Buyers pay a resale in MANA, and it goes to your wallet.</DialogNote>
            <DialogCtas>
              <DialogButton variant="secondary" onClick={onClose}>
                Cancel
              </DialogButton>
              <DialogButton variant="primary" type="submit" disabled={!ready}>
                Continue
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : null}

      {phase.kind === "review" && !block && !changed && amount !== null ? (
        <DialogBody testId="shop-sell-confirm">
          {asset}
          <dl className={styles.terms}>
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
          </dl>
          <DialogWarning testId="shop-sell-warning">
            Anyone can buy it at this price, so check it before you go on.
            {" Your wallet may first ask to let the Marketplace sell items of this whole collection."}
            {replaces ? " Then it takes the current listing down and signs the new one." : ""}
            {pays ? ` Your wallet pays the network fee on ${chainLabel(chainId)}.` : ""}
          </DialogWarning>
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

      {phase.kind === "working" ? <ProcessingBody text={STEP_TEXT[phase.step]} /> : null}

      {phase.kind === "pays" && !block && !changed ? (
        <DialogBody testId="shop-sell-pays">
          {asset}
          <DialogWarning alert>
            The current listing couldn&apos;t be taken down with no network fee, so it&apos;s still on. You can send that step from your wallet and pay the fee on {chainLabel(chainId)}, and then sign the new one.
          </DialogWarning>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void list({ paid: true })} disabled={!ready}>
              Pay the fee and go on
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-sell-pending"
          text={
            phase.step === "cancel" ? (
              <>
                {chainLabel(chainId)} hasn&apos;t confirmed yet that the current listing of {named} is down, so it wasn&apos;t listed again. Set its new price once it is.
              </>
            ) : (
              <>
                {chainLabel(chainId)} hasn&apos;t confirmed the Marketplace&apos;s permission yet, so {named} wasn&apos;t listed. Put it up for sale once it does.{gone}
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
              <>We couldn&apos;t tell whether the current listing of {named} was taken down, so it wasn&apos;t listed again. Check your wallet&apos;s activity and My items before you try again.</>
            ) : (
              <>
                We couldn&apos;t tell whether the Marketplace&apos;s permission went out, so {named} wasn&apos;t listed. Check your wallet&apos;s activity before you try again.{gone}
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
      ) : phase.kind === "error" ? <ErrorBody headline="We couldn't list it." message={phase.message} onClose={onClose} onRetry={phase.retry === false ? undefined : () => setPhase({ kind: "form" })} /> : null}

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

export function SellDialog({ contractAddress, tokenId, onClose, wait, now }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Sell item" testId="shop-sell" onClose={onClose}>
      {(token, { key, keep }) => <SellItem key={key} token={token} keep={keep} onClose={onClose} wait={wait} now={now} />}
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
