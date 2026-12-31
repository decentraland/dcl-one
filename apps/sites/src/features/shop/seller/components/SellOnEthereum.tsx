// An email account's token on Ethereum put up for sale, from its own address: the price and the date, then the marketplace's
// permission over the collection when it is missing (AllowMarketplace, with a fee), then the listing, which costs nothing to
// sign. The in-app wallet asks nobody, so the review here is the only one. A token already on sale is taken down first
// (RemoveEthereumListing): there is no new price for a listing without its cancellation, which is a transaction of its own.
import { Alert, Button, fitsManaAction, GeneralVerified, InputWebCreatorTools, ShopAuthorizeSteps, ShopManaAction, ShopManaMark, ShopManaText } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { reportedText } from "@shop/checkout/lib/errors";
import { fetchToken } from "@shop/market/lib/api";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { OFFERS_CEILING } from "@shop/market/lib/sendIntent";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import { assertReviewLive, liveWhile, ReviewEndedError } from "@shop/model/review";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { DialogBody, DialogButton, DialogCtas, DialogShell, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useManaRate } from "../../credits/hooks";
import { AllowMarketplace } from "../../market/components/AllowMarketplace";
import { formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "../../market/components/kit";
import { manaInUsd, tomorrow } from "../../market/components/OfferDialog";
import { useIsOwner, type TokenRecord } from "../../market/components/TokenAction";
import { BlockedBody, DialogHint, TokenAsset, tokenKind, tokenName, TokenNameText, TokenDoneBody, useKeptScreen, useSignInBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { EstateCheckError, useOfferedEstate } from "../../market/components/useOfferedEstate";
import { useTradesAfterSignIn, useTradesOnEthereum } from "../../market/emailTrading";
import { ethereumWalletNow, holdWallet } from "../../market/ethereum/capability";
import { SendRefusedError } from "../../market/ethereum/sender";
import { listingCancelled, liveTradeId } from "../../market/lib/dead-listings";
import { parseTypedMana, typedManaProblem } from "../../market/lib/mana";
import { refuseReported } from "../../market/lib/reported";
import { createManaListing, hasApproval } from "../../market/lib/trades";
import { dateAfterToday, dateInputMs, dateInputValue, dateProblem, dateRefused, lastDateInput } from "../../market/pages/tokenActionUi";
import { fetchOwnListings, listingOf, liveOrders, orderRef, sameToken, type ListingRef } from "../../market/purchase/ownListing";
import { cancelledOrderConflict, legacyConflict, listingRefused, postListingWithRetry } from "../lib/import";
import { patchManageCaches } from "../lib/manage-cache";
import { dateAhead, emailTradingNow } from "../lib/resaleAuthority";
import { LowPriceBeforeFee, SellPriceWarning, useBelowRecentSales } from "./SellPriceWarning";
import styles from "../pages/TokenSell.module.css";
import { reportResalePublished } from "../../market/lib/funnelEvents";

const DAY = 86_400_000;
const DEFAULT_EXPIRATION_DAYS = 30;

type Stage =
  | { kind: "form" | "allow" | "review" | "unknown" }
  | { kind: "working"; text: string }
  | { kind: "error"; message: string }
  | { kind: "done"; wei: ManaWei };

/** What the listing rests on isn't as it was reviewed: nothing was signed. */
class ListingStoppedError extends Error {}

const NOTHING = "Nothing was listed.";
const DATE_PASSED = "The expiration date has already passed.";
const NOT_NOW = "Selling from this account isn't available right now.";

/** Why nothing was listed. `sent`: the signed listing had been handed to the Shop, which refused it. `removed`: an older listing the page took down. */
function whyNot(error: unknown, sent: boolean, removed?: (orderId: string) => boolean): string {
  if (error instanceof ListingStoppedError) return `${error.message} ${NOTHING}`;
  const reported = reportedText(error);
  if (reported) return `${reported} ${NOTHING}`;
  if (error instanceof EstateCheckError) return `${error.why} ${NOTHING}`;
  if (sent && cancelledOrderConflict(error, removed)) return "The earlier listing was removed. The Shop is still updating. Try again in a minute.";
  if (sent) return `${legacyConflict(error) ? "This item still has an on-chain listing." : (dateRefused(error) ?? "The Shop didn't accept the listing.")} ${NOTHING}`;
  if (error instanceof SendRefusedError && error.reason === "capability") return `Your sign-in changed, or selling from this account isn't available right now. ${NOTHING}`;
  return `Try again in a moment. ${NOTHING}`;
}

export function SellOnEthereum({ token, keep, onClose, now = () => Date.now() }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; now?: () => number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const [seller] = useState(account);
  const owner = useIsOwner(token);
  const capable = useTradesOnEthereum(token);
  const signsIn = useTradesAfterSignIn(token);
  const signIn = useSignInBlock();
  const provider = useShopProvider({ managed: true });
  const rate = useManaRate().data;
  const [price, setPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  // This dialog asked for the permission first, so the listing is the second step.
  const [authorized, setAuthorized] = useState(false);
  const moved = useKeptScreen(keep, stage.kind !== "form");
  const attempts = useReviewAttempts(moved || !owner);
  const busy = stage.kind === "working";
  useLeaveHold(busy);

  const chainId = token.chainId as ChainId;
  const collection = token.contractAddress.toLowerCase();
  const network = manaNetworkOf(chainId);
  const marketplace = latestOffChainMarketplace(chainId).address.toLowerCase();
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const estate = useOfferedEstate({ contractAddress: token.contractAddress, chainId, tokenId: token.tokenId }, true, "sell");
  const approvalKey = ["resale-approval", chainId, collection, marketplace, seller?.toLowerCase()];
  const allowed = () => hasApproval({ contractAddress: token.contractAddress, chainId, owner: seller!, operator: marketplace });
  const approval = useQuery({ queryKey: approvalKey, queryFn: allowed, enabled: !!seller && capable, retry: false, staleTime: 0 });
  const allow = useMemo(
    () => ({
      purchase: {
        kind: "action" as const,
        chainId,
        action: { name: "allowSales" as const, args: { owner: (seller ?? "").toLowerCase(), collection, marketplace } },
        token: { contractAddress: token.contractAddress, tokenId: token.tokenId },
        item: { name, kind: tokenKind(token), image: token.image || undefined },
      },
    }),
    [chainId, seller, collection, marketplace, name, token],
  );

  const dead = (id: string) => !liveTradeId(qc, id);
  const removed = (orderId: string) => listingCancelled(qc, orderId);
  /** The listing the token has now, by itself or in the account's own. */
  const listingNow = (live: TokenRecord, orders: Parameters<typeof liveOrders>[0]): ListingRef | null => {
    const [order] = liveOrders(orders, dead);
    return listingOf(live, dead) ?? (order ? orderRef(order) : null);
  };
  // A listing found as it was read again, which the page didn't know of. Back from another tab, where it may have been
  // removed, it is looked for again.
  const foundKey = ["listing-found", chainId, collection, token.tokenId, seller?.toLowerCase()];
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const found = useQuery<ListingRef | null>({
    queryKey: foundKey,
    queryFn: async () => {
      const [live, orders] = await Promise.all([fetchToken(shopClient(), token.contractAddress, token.tokenId), fetchOwnListings(shopClient(), seller!, token)]);
      return live ? listingNow(live, orders) : null;
    },
    enabled: (query) => !!query.state.data,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  }).data;
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const low = useBelowRecentSales(token.contractAddress, amount, estate.parcels);
  const expiresAtMs = dateInputMs(expiresAt);
  const dateOpen = () => Number.isFinite(expiresAtMs) && dateAhead(expiresAtMs, now());
  const invalidDate = dateProblem(expiresAt, now());
  const overCeiling = amount !== null && amount > OFFERS_CEILING;
  // The permission is read again on the press, so a read that fails under the review doesn't hold it back.
  const ready = amount !== null && !overCeiling && !invalidDate && estate.ready && approval.data !== undefined;
  const editing = stage.kind === "form" || stage.kind === "allow" || stage.kind === "review";
  // Its page read it on sale only once this one is listed: a listing under way, or done, isn't blocked by it.
  const listed = editing ? (listingOf(token, dead) ?? found ?? null) : null;
  const block: Block | null =
    moved || !seller
      ? { text: <>This account isn&apos;t the one that was selling {named}. Open it again.</> }
      : !owner
        ? { text: <>You don&apos;t own {named}, so you can&apos;t sell it.</> }
        : listed
          ? {
              text: <>{named} is already on sale. To give it another price, remove its listing first and then sell it again. In between, nobody can buy it.</>,
              action: (
                <DialogButton variant="primary" onClick={() => navigate(shopPath("tokenCancel", { contractAddress: token.contractAddress, tokenId: token.tokenId }))}>
                  Remove listing
                </DialogButton>
              ),
            }
          : !capable
            ? signsIn
              ? signIn
              : { text: NOT_NOW }
            : estate.empty
              ? { text: estate.empty }
              : null;

  /** Holds the token to this account and off sale as it is now, and answers whether the marketplace may move it. */
  async function standing(self: string): Promise<boolean> {
    const [live, orders, mayMove] = await Promise.all([fetchToken(shopClient(), token.contractAddress, token.tokenId), fetchOwnListings(shopClient(), self, token), allowed()]);
    if (!live || !sameToken(live, token) || !sameAddress(live.owner, self)) throw new ListingStoppedError("This isn't in your account anymore.");
    const other = listingNow(live, orders);
    if (other) {
      // Closed meanwhile, the next opening reads it for itself.
      if (here.current) qc.setQueryData(foundKey, other);
      throw new ListingStoppedError("This item is already on sale.");
    }
    return mayMove;
  }

  /** The permission asked for as it is pressed: only while the listing it is for could still be made, and it is missing. */
  async function stillNeeded(): Promise<boolean> {
    try {
      const mayMove = await standing(seller!);
      if (mayMove) qc.setQueryData(approvalKey, true);
      else await refuseReported(token);
      // After every read: the date can pass during any of them.
      if (!dateOpen()) throw new ListingStoppedError(DATE_PASSED);
      // On the chosen day the form takes a later date: back to it before the permission's fee is paid.
      if (!dateAfterToday(expiresAt, now())) {
        setStage({ kind: "form" });
        return false;
      }
      if (!mayMove) return true;
      setAuthorized(true);
      setStage({ kind: "review" });
    } catch (error) {
      setStage({ kind: "error", message: whyNot(error, false) });
    }
    return false;
  }

  /** The token as it is now: this account's, not on sale, and the marketplace still allowed to move it. */
  async function check(self: string): Promise<`0x${string}` | undefined> {
    if (!(await standing(self))) {
      qc.setQueryData(approvalKey, false);
      throw new ListingStoppedError("The Marketplace isn't authorized to move this item yet. Try again to authorize it.");
    }
    const fingerprint = await estate.fingerprint({ tries: 3 });
    if (!dateOpen()) throw new ListingStoppedError(DATE_PASSED);
    return fingerprint;
  }

  async function list() {
    if (stage.kind === "review" && !dateAfterToday(expiresAt, now())) return setStage({ kind: "form" });
    if (!provider || !seller || !ready || amount === null || busy || block) return;
    // Held to its date and to the switch from here to each time it is handed to the Shop, as the page reads them then.
    const review = liveWhile(attempts.begin(), () => dateOpen() && emailTradingNow());
    // The wallet the account confirms with, read on the press: the listing is signed by it or not at all.
    const wallet = ethereumWalletNow(seller);
    let sent = false;
    setStage({ kind: "working", text: "Checking your item…" });
    try {
      const fingerprint = await check(seller);
      assertReviewLive(review);
      setStage({ kind: "working", text: "Signing the listing…" });
      const confirmed = confirmIntent({
        kind: "listing",
        account: seller,
        chainId,
        asset: { kind: "token", contract: token.contractAddress, tokenId: BigInt(token.tokenId), ...(fingerprint ? { extra: fingerprint } : {}) },
        price: { kind: "mana", wei: amount },
        beneficiary: seller,
        uses: 1,
        expiresAtMs,
      });
      holdWallet(confirmed, wallet);
      const trade = await createManaListing({
        provider: intentProvider(provider, confirmed, () => review.live()),
        review,
        nft: { contractAddress: token.contractAddress, tokenId: token.tokenId, chainId },
        priceWei: amount,
        expiresAtMs,
        fingerprint,
      });
      assertReviewLive(review);
      setStage({ kind: "working", text: "Publishing your listing…" });
      sent = true;
      const created = await postListingWithRetry(trade, { review, cancelledOrder: removed });
      setStage({ kind: "done", wei: amount });
      void reportResalePublished({ category: token.category, tokenId: token.tokenId, priceWei: amount });
      patchManageCaches(qc, { address: seller, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId, category: token.category }, { kind: "listed", price: { kind: "mana", wei: amount }, tradeId: created.id });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      if (sent && !listingRefused(error) && !legacyConflict(error)) return setStage({ kind: "unknown" });
      if (!sent && error instanceof ReviewEndedError) {
        const why = !dateOpen() ? DATE_PASSED : !emailTradingNow() ? NOT_NOW : null;
        return setStage(why ? { kind: "error", message: `${why} ${NOTHING}` } : { kind: "form" });
      }
      setStage({ kind: "error", message: whyNot(error, sent, removed) });
    }
  }

  const stopped =
    editing && block ? (
      <DialogShell title="Sell item" subject={name} testId="shop-sell" busy={false} onClose={onClose} phase={stage.kind} status="">
        <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-sell-blocked" />
      </DialogShell>
    ) : null;
  // A permission on its way stays on screen whatever stops the listing.
  if (stage.kind === "allow")
    return (
      <AllowMarketplace
        token={token}
        reviewed={allow}
        title="Sell item"
        blocked={stopped}
        warning={low === null || amount === null ? null : <LowPriceBeforeFee low={low} price={amount} />}
        feeWarning={low === null || amount === null ? null : <LowPriceBeforeFee low={low} price={amount} cancels />}
        onBack={() => setStage({ kind: "form" })}
        beforeAllow={stillNeeded}
        holds={() => dateAfterToday(expiresAt, now())}
        onAllowed={() => {
          qc.setQueryData(approvalKey, true);
          setAuthorized(true);
          setStage({ kind: "review" });
        }}
        onClose={onClose}
      />
    );
  if (stopped) return stopped;

  const usd = manaInUsd(amount, rate);
  const label = amount === null ? "" : formatMana(amount, { group: true });
  const title = stage.kind === "done" ? "Your item is on sale!" : stage.kind === "error" ? "Oops! Something went wrong" : stage.kind === "unknown" ? "Check your listing" : stage.kind === "review" && !authorized ? "Check the price" : "Sell item";
  const toMyItems = () => navigate(myItemsRouteFor([token.category]));
  return (
    <DialogShell
      title={title}
      titleIcon={stage.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-sell"
      busy={busy}
      onClose={onClose}
      tall={busy}
      titled={stage.kind === "review" && authorized}
      phase={stage.kind}
      status={stage.kind === "working" ? stage.text : stage.kind === "done" ? `${name} is now on sale.` : stage.kind === "unknown" ? "We couldn't tell how it ended." : ""}
    >
      {stage.kind === "form" ? (
        <DialogBody>
          <p className={styles.lead}>Set a price for your item and choose an expiration date.</p>
          <TokenAsset token={token} detail={estate.detail} />
          {estate.retry ? (
            <Alert tone="error" control={<Button size="sm" variant="secondary" onClick={estate.retry}>Try again</Button>}>
              We couldn&apos;t read this Estate&apos;s parcels, so it can&apos;t be listed yet.
            </Alert>
          ) : null}
          {approval.isError ? (
            <Alert tone="error" control={<Button size="sm" variant="secondary" onClick={() => void approval.refetch()}>Try again</Button>}>
              We couldn&apos;t check if the Marketplace is authorized, so it can&apos;t be listed yet.
            </Alert>
          ) : null}
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (ready) setStage({ kind: approval.data ? "review" : "allow" });
            }}
          >
            <div className={styles.fields}>
              <InputWebCreatorTools
                label="Price"
                inputMode="decimal"
                placeholder="0"
                value={price}
                leadingIcon={<ShopManaMark network={network} size={16} tip={false} />}
                suffix={usd}
                error={typedManaProblem(price) ?? (price && amount === null ? "Enter a positive MANA amount." : overCeiling ? `Enter ${formatMana(OFFERS_CEILING as ManaWei, { group: true })} MANA or less.` : undefined)}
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
            <Alert tone="info" role="note">
              Buyers pay in <ShopManaText network={network} /> on Ethereum, and it goes to your account. {approval.data === undefined ? "" : approval.data ? "Listing is free. " : "You first authorize the Marketplace to sell it, which has a network fee. Listing it is free. "}Removing the listing before its date has a network fee.
            </Alert>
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

      {stage.kind === "review" && authorized && amount !== null ? (
        <ShopAuthorizeSteps
          label="The sale's steps"
          action="Sign"
          settingsHref={null}
          at="action"
          title="Sign your listing"
          lead={<>Authorized. Sign to put {named} on sale for <ShopManaText network={network} amount={label} /> until {formatDate(expiresAtMs)}.</>}
          unless="sign this listing"
        />
      ) : null}
      {stage.kind === "review" && amount !== null ? (
        <DialogBody testId="shop-sell-confirm">
          {authorized ? null : <TokenAsset token={token} detail={estate.detail} />}
          <dl className={styles.terms}>
            <div>
              <dt className={styles.label}>Price</dt>
              <dd className={styles.price} data-testid="shop-sell-price">
                <ManaAmount wei={amount} network={network} valueClassName={styles.priceValue} />
                {usd ? <span className={styles.usd}>{usd}</span> : null}
              </dd>
            </div>
            <div>
              <dt className={styles.label}>On sale until</dt>
              <dd className={styles.until} data-testid="shop-sell-until">
                {formatDate(expiresAtMs)}
              </dd>
            </div>
          </dl>
          <SellPriceWarning low={low} />
          <DialogHint>Fees and royalties, if any, are taken from the price before it reaches your account.</DialogHint>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={() => setStage({ kind: "form" })}>
              Back
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void list()} disabled={!ready && !invalidDate}>
              {fitsManaAction(label) ? <ShopManaAction action="Sell for" amount={label} network={network} /> : "Put up for sale"}
            </DialogButton>
          </DialogCtas>
          <DialogHint>Confirming here signs it from your email account, with no network fee.</DialogHint>
        </DialogBody>
      ) : null}

      {stage.kind === "working" ? <ProcessingBody text={stage.text} /> : null}

      {stage.kind === "unknown" ? (
        <PendingBody testId="shop-sell-unknown" text={<>You signed the listing of {named}, and we couldn&apos;t tell whether it was published. Check whether it&apos;s on sale in My items before you list it again.</>}>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Close
            </DialogButton>
            <DialogButton variant="primary" onClick={toMyItems}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {stage.kind === "error" ? <ErrorBody headline="We couldn't list it." message={stage.message} onClose={onClose} onRetry={() => setStage({ kind: "form" })} /> : null}

      {stage.kind === "done" ? (
        <TokenDoneBody
          testId="shop-sell-done"
          text={
            <>
              {named} is now on sale for{" "}
              <b className={styles.strong}>
                <ManaAmount wei={stage.wei} network={network} />
              </b>
              . You can manage it from its page.
            </>
          }
        >
          <DialogCtas>
            <DialogButton variant="secondary" onClick={toMyItems}>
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
