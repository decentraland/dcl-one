// from: marketplace@3bf3662f:webapp/src/components/CancelSalePage (CancelSalePage.tsx),
//       webapp/src/modules/translation/locales/en.json (cancel_sale_page.*); shop@2d3bf62:app/src/components/RemoveListingModal/RemoveListingModal.tsx,
//       app/src/lib/buy.ts (cancelListing modes)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Taking a token off sale, in the purchase modal over the token's page (token/:contractAddress/:tokenId/cancel). A trade on
// Polygon is cancelled through the relay, with no fee; when that isn't confirmed, the owner may send it and pay the fee.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { GeneralVerified, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { fetchLegacyOrders } from "@shop/market/lib/api";
import { chainLabel, gasTokenSymbol, isPolygon } from "@shop/model/chain";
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
import { listingLabel } from "../../market/components/AssetTile";
import { EnsureQueryClient, useShopProvider } from "../../market/components/kit";
import { useIsOwner, useTokenParams, type TokenRecord } from "../../market/components/TokenAction";
import { BlockedBody, TokenAsset, TokenDialog, tokenName, TokenNameText, useSignerBlock, type Block } from "../../market/components/tokenDialog";
import styles from "../../market/components/tokenDialog.module.css";
import { markListingCancelled } from "../../market/lib/dead-listings";
import { cancelTrade, fetchTrade, GaslessCancelFailedError, type CancelMode } from "../../market/lib/trades";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../../market/lib/tx";
import { cancelLegacyOrder } from "../../market/purchase/executeOrder";
import { noFundsForFee, OutcomeUnknownError, relayRefused, watchSends } from "../../market/purchase/outcome";
import { patchManageCaches } from "../lib/manage-cache";

/** The order is gone from the Marketplace's contract: somebody bought it, or it was removed elsewhere. */
class ListingGoneError extends Error {
  override name = "ListingGoneError";
}

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay's cancellation wasn't confirmed: the owner may send it and pay the fee. */
  | { kind: "pays" }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown" }
  | { kind: "error"; message: ReactNode; retry: boolean }
  | { kind: "done"; txHash: string };

/**
 * How a cancellation that threw ended. `posted`: the relay was handed it, so what it says decides before any reading of the
 * error's words: only that it sent nothing opens the paid one.
 */
function cancelFailure(thrown: unknown, posted: boolean, token: TokenRecord): Phase {
  const error = thrown instanceof GaslessCancelFailedError ? thrown.original : thrown;
  const stillOnSale = (
    <>
      <TokenNameText token={token} /> is still for sale.
    </>
  );
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  // What a contract rejects is most often a listing already sold or removed: paying for another try would lose the fee.
  if (isTxReverted(error)) return { kind: "error", retry: true, message: <>The network rejected it. <TokenNameText token={token} /> may have been sold or taken off sale already.</> };
  if (posted) return relayRefused(error) ? { kind: "pays" } : { kind: "unknown" };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown" };
  if (declined(error)) return { kind: "error", retry: true, message: <>You cancelled the request in your wallet. {stillOnSale}</> };
  if (thrown instanceof GaslessCancelFailedError) return { kind: "pays" };
  if (error instanceof ListingGoneError) return { kind: "error", retry: false, message: "This listing is already gone." };
  if (noFundsForFee(error)) return { kind: "error", retry: true, message: <>You don&apos;t have enough {gasTokenSymbol(token.chainId)} for the network fee. {stillOnSale}</> };
  return { kind: "error", retry: true, message: <>{friendlyError(error, "Try again in a moment.")} {stillOnSale}</> };
}

/** Why this account can't take the token off sale now; null when it can. */
function useRemoveBlock(token: TokenRecord, sendsItself: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const name = <TokenNameText token={token} />;
  const signer = useSignerBlock({ what: "Removing this listing", managed: false, sendsOn: sendsItself ? token.chainId : null });
  if (!account) return signer;
  if (!token.isOnSale) return { text: <>{name} isn&apos;t for sale.</> };
  if (!owner) return { text: <>You don&apos;t own {name}, so you can&apos;t remove its listing.</> };
  return signer;
}

function RemoveListing({ token, onClose, wait }: { token: TokenRecord; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const attempts = useReviewAttempts();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const tradeId = token.listing?.tradeId ?? null;
  const relayed = !!tradeId && isPolygon(token.chainId);
  const block = useRemoveBlock(token, !relayed || phase.kind === "pays");
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  async function remove(mode: CancelMode) {
    if (!provider || block || busy) return;
    setPhase({ kind: "working", answered: false });
    const review = attempts.begin();
    let posted = false;
    const watched = watchSends(provider, () => setPhase({ kind: "working", answered: true }));
    try {
      let txHash: string;
      if (tradeId) {
        const trade = await fetchTrade(tradeId);
        txHash = await cancelTrade({ provider: watched.provider, review, trade, mode, wait, onPosted: () => void (posted = true) });
        markListingCancelled(qc, tradeId);
      } else {
        const [order] = await fetchLegacyOrders(shopClient(), { contractAddress: token.contractAddress, tokenId: token.tokenId, owner: token.owner });
        if (!order) throw new ListingGoneError();
        txHash = await cancelLegacyOrder({ provider: watched.provider, review, order, wait });
      }
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "removed" });
      setPhase({ kind: "done", txHash });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // Another try starts from the token as it is now.
      const reverted = isTxReverted(error instanceof GaslessCancelFailedError ? error.original : error);
      if (reverted) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      const settled = isTxPending(error) || isTxReverted(error) || error instanceof GaslessCancelFailedError;
      setPhase(cancelFailure(settled ? error : watched.outcome(error), posted, token));
    }
  }

  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(token.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Phase["kind"], string> = {
    review: "Remove listing",
    working: "Remove listing",
    pays: "Remove listing",
    pending: "Still confirming",
    unknown: "Check your wallet",
    error: "Oops! Something went wrong",
    done: "Listing removed!",
  };
  const working = phase.kind === "working" && phase.answered ? "Removing the listing…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: "We couldn't tell whether the cancellation went out.",
    done: `${name} is no longer for sale.`,
  };
  const asset = <TokenAsset token={token} price={token.isOnSale ? listingLabel(token) : null} />;
  // A listing that went while the dialog was open: what it says then is how this removal ended, not that nothing is for sale.
  const blocked = block !== null && (phase.kind === "review" || phase.kind === "pays") ? block : null;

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
      {blocked ? <BlockedBody asset={asset} block={blocked} onClose={onClose} testId="shop-remove-blocked" /> : null}

      {phase.kind === "review" && !blocked ? (
        <DialogBody testId="shop-remove-confirm">
          {asset}
          <DialogNote>{named} stops being for sale. You can list it again anytime.</DialogNote>
          {relayed ? null : <DialogWarning>Your wallet pays the network fee on {network}.</DialogWarning>}
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void remove(relayed ? "gasless-only" : "direct")}>
              Remove listing
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !blocked ? (
        <DialogBody testId="shop-gasless-failed">
          {asset}
          <DialogWarning alert>The cancellation with no network fee wasn&apos;t confirmed. You can send it from your wallet and pay the fee on {network}.</DialogWarning>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void remove("direct")}>
              Pay the fee and remove
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-remove-pending"
          text={
            <>
              The cancellation was sent, and {network} hasn&apos;t confirmed it yet. {named} is for sale until it does.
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
        <PendingBody testId="shop-remove-unknown" text={<>We couldn&apos;t tell whether the cancellation of {named} went out. Check your wallet&apos;s activity before you try again.</>}>
          <DialogCtas>
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline="The listing wasn't removed." message={phase.message} onClose={onClose} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <DialogBody testId="shop-remove-done">
          <div className={styles.done}>
            <img className={styles.illustration} src={shopModalIllustrationSuccessUrl} alt="" width={64} height={64} />
            <p className={styles.doneText}>{named} is no longer for sale. You can list it again anytime.</p>
          </div>
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}
    </DialogShell>
  );
}

export function RemoveListingDialog({ contractAddress, tokenId, onClose, wait }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Remove listing" testId="shop-remove" onClose={onClose}>
      {(token, key) => <RemoveListing key={key} token={token} onClose={onClose} wait={wait} />}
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
