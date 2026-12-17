// from: marketplace@3bf3662f:webapp/src/components/SellPage (SellPage.tsx, SellModal/SellModal.tsx),
//       webapp/src/modules/order/utils.ts (getDefaultExpirationDate),
//       webapp/src/modules/translation/locales/en.json (sell_page.*); shop@2d3bf62:app/src/lib/trades.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Putting a token up for sale, or giving its listing another price (token/:contractAddress/:tokenId/sell): the design's Sell
// Product in the purchase modal, over the token's page. A resale is priced and paid in MANA. The wallet may be asked up to
// three times: to take the current listing down, to let the Marketplace move the collection's items, and to sign the listing.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { GeneralVerified, InputWebCreatorTools, ShopManaMark, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { isShopApiError } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { fetchLegacyOrders } from "@shop/market/lib/api";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { chainLabel, gasTokenSymbol, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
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
import { useManaRate } from "../../credits/hooks";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import { listingLabel } from "../../market/components/AssetTile";
import { EnsureQueryClient, ManaAmount, manaNetworkOf, useShopProvider } from "../../market/components/kit";
import { manaInUsd, tomorrow } from "../../market/components/OfferDialog";
import { useIsOwner, useTokenParams, type TokenRecord } from "../../market/components/TokenAction";
import { BlockedBody, TokenAsset, TokenDialog, tokenName, TokenNameText, useSignerBlock, type Block } from "../../market/components/tokenDialog";
import styles from "../../market/components/tokenDialog.module.css";
import { markListingCancelled } from "../../market/lib/dead-listings";
import { parseTypedMana, typedManaProblem } from "../../market/lib/mana";
import { MetaTransactionError } from "../../market/lib/metaTx";
import { cancelTrade, createManaListing, ensureApproval, fetchTrade } from "../../market/lib/trades";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../../market/lib/tx";
import { dateInputMs, dateInputValue } from "../../market/pages/tokenActionUi";
import { cancelLegacyOrder } from "../../market/purchase/executeOrder";
import { noFundsForFee, OutcomeUnknownError, watchSends } from "../../market/purchase/outcome";
import { postListingWithRetry } from "../lib/import";
import { patchManageCaches } from "../lib/manage-cache";

const DAY = 86_400_000;
const DEFAULT_EXPIRATION_DAYS = 30;
/** The longest amount that fits on the button, at the dialog's narrowest. */
const BUTTON_AMOUNT = 8;

type Step = "cancel" | "approve" | "sign" | "publish";
const STEP_TEXT: Record<Step, string> = {
  cancel: "Taking the current listing down. Confirm it in your wallet…",
  approve: "Letting the Marketplace sell items of this collection. Your wallet asks once…",
  sign: "Sign the listing in your wallet…",
  publish: "Publishing your listing…",
};

type Phase =
  | { kind: "form" }
  | { kind: "working"; step: Step }
  /** A step before the listing is still confirming: nothing was listed. */
  | { kind: "pending"; step: "cancel" | "approve"; txHash: string }
  /** The wallet, or the Shop the signed listing was sent to, was asked and its answer was lost. */
  | { kind: "unknown"; step: Step }
  | { kind: "error"; message: ReactNode }
  | { kind: "done"; wei: ManaWei };

/** How listing it ended when `step` threw. `removed`: its earlier listing is already down. */
function sellFailure(error: unknown, step: Step, removed: boolean, token: TokenRecord): Phase {
  if (isTxPending(error) && (step === "cancel" || step === "approve")) return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", step };
  // Signed and sent to the Shop: only its own refusal says that it isn't listed.
  if (step === "publish" && !(isShopApiError(error) && error.status >= 400 && error.status < 500)) return { kind: "unknown", step };
  const nothingListed = removed ? (
    <>
      The earlier listing was taken down, so <TokenNameText token={token} /> isn&apos;t for sale now.
    </>
  ) : (
    "Nothing was listed."
  );
  const why =
    error instanceof MetaTransactionError
      ? (relayLimitText(error) ?? "The network step with no fee isn't available right now.")
      : declined(error)
        ? "You cancelled the request in your wallet."
        : noFundsForFee(error)
          ? `You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee.`
          : isTxReverted(error)
            ? "The network rejected it."
            : friendlyError(error, "Try again in a moment.");
  return {
    kind: "error",
    message: (
      <>
        {why} {nothingListed}
      </>
    ),
  };
}

/** Why this account can't list the token now; null when it can. */
function useSellBlock(token: TokenRecord): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  // Off Polygon the wallet sends the approval, and what takes a listing down, itself.
  const signer = useSignerBlock({ what: "Listing an item", managed: false, sendsOn: isPolygon(token.chainId) ? null : (token.chainId as ChainId) });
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

function SellItem({ token, onClose, wait, now = Date.now }: { token: TokenRecord; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const attempts = useReviewAttempts();
  const rate = useManaRate().data;
  // Read once: what was for sale when the dialog opened is what this sale replaces.
  const [current] = useState(() => (token.isOnSale ? { price: token.listing?.price?.kind === "mana" ? token.listing.price.wei : null } : null));
  const [price, setPrice] = useState(() => (current?.price ? formatMana(current.price) : ""));
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  /** The earlier listing went down in an attempt that failed later: the next one has nothing to take down. */
  const [removed, setRemoved] = useState(false);
  const block = useSellBlock(token);
  const chainId = token.chainId as ChainId;
  const network = manaNetworkOf(chainId);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = !Number.isFinite(expiresAtMs) || expiresAtMs <= now();
  const ready = amount !== null && !invalidDate && !block;
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  async function list() {
    if (!provider || !ready || amount === null || busy) return;
    const review = attempts.begin();
    const watched = watchSends(provider);
    let step = "approve" as Step;
    let down = removed;
    const go = (next: Step) => {
      step = next;
      setPhase({ kind: "working", step: next });
    };
    try {
      if (current && !down) {
        go("cancel");
        if (token.listing?.tradeId) {
          const old = await fetchTrade(token.listing.tradeId);
          await cancelTrade({ provider: watched.provider, review, trade: old, wait });
          markListingCancelled(qc, old.id);
        } else {
          const [order] = await fetchLegacyOrders(shopClient(), { contractAddress: token.contractAddress, tokenId: token.tokenId, owner: token.owner });
          if (order) await cancelLegacyOrder({ provider: watched.provider, review, order, wait });
        }
        down = true;
        setRemoved(true);
      }
      go("approve");
      await ensureApproval({ provider: watched.provider, review, contractAddress: token.contractAddress, chainId, wait });
      go("sign");
      // The listing as confirmed here: this token, this price to this account, until this date.
      const confirmed = confirmIntent({
        kind: "listing",
        account: account ?? "",
        chainId,
        asset: { kind: "token", contract: token.contractAddress, tokenId: BigInt(token.tokenId) },
        price: { kind: "mana", wei: amount },
        beneficiary: account ?? "",
        uses: 1,
        expiresAtMs,
      });
      const trade = await createManaListing({
        provider: intentProvider(provider, confirmed, () => review.live()),
        review,
        nft: { contractAddress: token.contractAddress, tokenId: token.tokenId, chainId },
        priceWei: amount,
        expiresAtMs,
      });
      go("publish");
      const created = await postListingWithRetry(trade, { review });
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "listed", price: { kind: "mana", wei: amount }, tradeId: created.id });
      setPhase({ kind: "done", wei: amount });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      const onChain = step === "cancel" || step === "approve";
      const settled = !onChain || isTxPending(error) || isTxReverted(error) || error instanceof MetaTransactionError;
      setPhase(sellFailure(settled ? error : watched.outcome(error), step, current !== null && down, token));
    }
  }

  const shownAmount = amount === null ? null : formatMana(amount, { group: true });
  const onButton = shownAmount !== null && shownAmount.length <= BUTTON_AMOUNT ? shownAmount : null;
  const heading = current ? "Edit price" : "Sell item";
  const title: Record<Phase["kind"], string> = {
    form: heading,
    working: heading,
    pending: "Still confirming",
    unknown: phase.kind === "unknown" && phase.step === "publish" ? "Check your listing" : "Check your wallet",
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

  return (
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-sell"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {phase.kind === "form" && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-sell-blocked" /> : null}

      {phase.kind === "form" && !block ? (
        <DialogBody>
          <p className={styles.lead}>{current ? "Set a new price for your item and choose an expiration date." : "Set a price for your item and choose an expiration date."}</p>
          <TokenAsset token={token} price={current && !removed ? listingLabel(token) : null} />
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              void list();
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
            {current && !removed ? <DialogWarning testId="shop-sell-replaces">Your wallet takes the current listing down first, and then signs the new one.</DialogWarning> : null}
            <DialogNote>Buyers pay a resale in MANA, and it goes to your wallet.</DialogNote>
            {shownAmount !== null && onButton === null ? (
              <p className={styles.spelledOut} data-testid="shop-sell-amount">
                {current ? "New price" : "Price"}: <ManaAmount wei={amount!} network={network} />
              </p>
            ) : null}
            <DialogCtas stack>
              <DialogButton variant="secondary" onClick={onClose}>
                Cancel
              </DialogButton>
              <DialogButton variant="primary" type="submit" disabled={!ready}>
                {onButton ? `Sell for ${onButton} MANA` : "Put up for sale"}
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={STEP_TEXT[phase.step]} /> : null}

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
                {chainLabel(chainId)} hasn&apos;t confirmed the Marketplace&apos;s permission yet, so {named} wasn&apos;t listed. Put it up for sale once it does.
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
          testId="shop-sell-unknown"
          text={
            phase.step === "publish" ? (
              <>You signed the listing of {named}, and we couldn&apos;t tell whether it was published. Check whether it&apos;s on sale in My items before you list it again.</>
            ) : (
              <>We couldn&apos;t tell whether your wallet sent the transaction, so {named} wasn&apos;t listed. Check its activity before you try again.</>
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

      {phase.kind === "error" ? <ErrorBody headline="We couldn't list it." message={phase.message} onClose={onClose} onRetry={() => setPhase({ kind: "form" })} /> : null}

      {phase.kind === "done" ? (
        <DialogBody testId="shop-sell-done">
          <div className={styles.done}>
            <img className={styles.illustration} src={shopModalIllustrationSuccessUrl} alt="" width={64} height={64} />
            <p className={styles.doneText}>
              {named} is now on sale for{" "}
              <b className={styles.strong}>
                <ManaAmount wei={phase.wei} network={network} />
              </b>
              . You can manage it from My items.
            </p>
          </div>
          <DialogCtas>
            <DialogButton variant="secondary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              My items
            </DialogButton>
            <DialogButton variant="primary" onClick={onClose}>
              Done
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}
    </DialogShell>
  );
}

export function SellDialog({ contractAddress, tokenId, onClose, wait, now }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Sell item" testId="shop-sell" onClose={onClose}>
      {(token, key) => <SellItem key={key} token={token} onClose={onClose} wait={wait} now={now} />}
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
