// from: marketplace@3bf3662f:webapp/src/components/SellPage (SellPage.tsx, SellModal/SellModal.tsx),
//       webapp/src/modules/order/utils.ts (getDefaultExpirationDate),
//       webapp/src/modules/translation/locales/en.json (sell_page.*); shop@2d3bf62:app/src/lib/trades.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Putting a token up for sale, or giving its listing another price (token/:contractAddress/:tokenId/sell): the design's Sell
// Product in the purchase modal, over the token's page, and then the price to check once more. A resale is priced and paid in
// MANA. The wallet may be asked up to three times: to take the current listing down, to let the Marketplace move the collection's items, and to sign the listing.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { fitsManaAction, GeneralVerified, InputWebCreatorTools, ShopManaAction, ShopManaMark, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { isShopApiError, raisedBeforeTransport } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { fetchLegacyOrders, fetchToken } from "@shop/market/lib/api";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { sameAddress } from "@shop/model/address";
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
import { EnsureQueryClient, formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "../../market/components/kit";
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
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { postListingWithRetry } from "../lib/import";
import { patchManageCaches } from "../lib/manage-cache";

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
  | { kind: "unknown"; step: Step }
  | { kind: "changed" }
  | { kind: "error"; message: ReactNode }
  | { kind: "done"; wei: ManaWei };

/** The listing on screen is not the one the token has now: another was signed, or this one was taken down or sold. */
class ListingChangedError extends Error {
  override name = "ListingChangedError";
}

/** Which listing a token has, by its kind and id; null when it has none. */
function listingId(token: Pick<TokenRecord, "isOnSale" | "listing">): string | null {
  if (!token.isOnSale || !token.listing) return null;
  return token.listing.tradeId ? `trade:${token.listing.tradeId}` : `order:${token.listing.orderId}`;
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
function sellFailure(error: unknown, step: Step, removed: boolean, token: TokenRecord): Phase {
  if (error instanceof ListingChangedError) return { kind: "changed" };
  const nothingListed = removed ? (
    <>
      The earlier listing was taken down, so <TokenNameText token={token} /> isn&apos;t for sale now.
    </>
  ) : (
    "Nothing was listed."
  );
  const failed = (why: string): Phase => ({
    kind: "error",
    message: (
      <>
        {why} {nothingListed}
      </>
    ),
  });
  // Signed and sent to the Shop: its words are read as its own, never as the wallet's.
  if (step === "publish") return listingRefused(error) ? failed("The Shop didn't accept the listing.") : { kind: "unknown", step };
  if (isTxPending(error) && step !== "sign") return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", step };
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

function SellItem({ token, onClose, wait, now = Date.now }: { token: TokenRecord; onClose: () => void; wait?: WaitOptions; now?: () => number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const rate = useManaRate().data;
  // The listing this sale replaces, as it was when the dialog opened: another one is never taken down for it.
  const [current] = useState(() => {
    const id = listingId(token);
    return id === null ? null : { id, price: token.listing?.price?.kind === "mana" ? token.listing.price.wei : null };
  });
  const [price, setPrice] = useState(() => (current?.price ? formatMana(current.price) : ""));
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  /** The earlier listing went down in an attempt that failed later: the next one has nothing to take down. */
  const [removed, setRemoved] = useState(false);
  const replaces = current !== null && !removed;
  /** Whether `live` has another listing than the one on screen. A list that still shows the one taken down here isn't another. */
  const isAnother = (live: string | null, down: boolean) => (down ? live !== null && live !== current?.id : live !== (current?.id ?? null));
  const editing = phase.kind === "form" || phase.kind === "review" || phase.kind === "pays";
  const changed = phase.kind === "changed" || (editing && isAnother(listingId(token), removed));
  const attempts = useReviewAttempts(changed);
  const chainId = token.chainId as ChainId;
  // Off Polygon the wallet sends the approval, and what takes a listing down, itself; a classic order's cancellation, always.
  const classic = replaces && current.id.startsWith("order:");
  const pays = !isPolygon(chainId) || classic || phase.kind === "pays";
  const block = useSellBlock(token, pays);
  const network = manaNetworkOf(chainId);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = !Number.isFinite(expiresAtMs) || expiresAtMs <= now();
  const ready = amount !== null && !invalidDate && !block && !changed;
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  /** `paid`: the wallet sends the cancellation of the current listing, for its fee. */
  async function list({ paid = false }: { paid?: boolean } = {}) {
    if (!provider || !account || !ready || amount === null || busy) return;
    const review = attempts.begin();
    let step = "approve" as Step;
    let down = removed;
    const go = (next: Step) => {
      step = next;
      setPhase({ kind: "working", step: next });
    };
    try {
      go(replaces ? "cancel" : "approve");
      // The token as it is now, whatever this page last read.
      const live = await fetchToken(shopClient(), token.contractAddress, token.tokenId);
      if (!live || !sameAddress(live.owner, account) || isAnother(listingId(live), down)) {
        if (live) qc.setQueryData(["token", token.contractAddress, token.tokenId], live);
        throw new ListingChangedError();
      }
      if (replaces) {
        const [kind, id] = [current.id.slice(0, current.id.indexOf(":")), current.id.slice(current.id.indexOf(":") + 1)];
        if (kind === "trade") {
          const old = await fetchTrade(id);
          const isThis = old.id === id && sameAddress(old.signer, account) && old.sent.some((asset) => sameAddress(asset.contractAddress, token.contractAddress) && "tokenId" in asset && asset.tokenId === token.tokenId);
          if (!isThis) throw new ListingChangedError();
          await guardStep(provider, (to) => cancelTrade({ ...to, review, trade: old, mode: isPolygon(chainId) && !paid ? "gasless-only" : "direct", wait }));
          setRemoved((down = true));
          markListingCancelled(qc, old.id);
        } else {
          const order = (await fetchLegacyOrders(shopClient(), { contractAddress: token.contractAddress, tokenId: token.tokenId, owner: token.owner })).find((open) => open.id === id);
          if (!order) throw new ListingChangedError();
          await guardStep(provider, (to) => cancelLegacyOrder({ provider: to.provider, review, order, wait }));
          setRemoved((down = true));
        }
      }
      go("approve");
      await guardStep(provider, (to) => ensureApproval({ ...to, review, contractAddress: token.contractAddress, chainId, wait }));
      go("sign");
      // The listing as confirmed here: this token, this price to this account, until this date.
      const confirmed = confirmIntent({
        kind: "listing",
        account,
        chainId,
        asset: { kind: "token", contract: token.contractAddress, tokenId: BigInt(token.tokenId) },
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
      });
      go("publish");
      const created = await postListingWithRetry(trade, { review });
      patchManageCaches(qc, { address: account, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "listed", price: { kind: "mana", wei: amount }, tradeId: created.id });
      setPhase({ kind: "done", wei: amount });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // Taken down in this attempt: the pages read the token again, whatever came after.
      if (down) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      setPhase(sellFailure(error, step, current !== null && down, token));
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
      The earlier listing was taken down, so it isn&apos;t for sale now.
    </>
  ) : null;
  const asset = <TokenAsset token={token} price={replaces ? listingLabel(token) : null} />;

  return (
    <DialogShell
      title={changed ? title.changed : title[phase.kind]}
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
        <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-sell-blocked" />
      ) : null}

      {phase.kind === "form" && !block && !changed ? (
        <DialogBody>
          <p className={styles.lead}>{current ? "Set a new price for your item and choose an expiration date." : "Set a price for your item and choose an expiration date."}</p>
          {asset}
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
                <ManaAmount wei={amount} network={network} />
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
            {replaces ? " Your wallet takes the current listing down first, and then signs the new one." : ""}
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
