// from: marketplace@3bf3662f:webapp/src/components/CancelSalePage (CancelSalePage.tsx),
//       webapp/src/modules/translation/locales/en.json (cancel_sale_page.*); shop@2d3bf62:app/src/components/RemoveListingModal/RemoveListingModal.tsx,
//       app/src/lib/buy.ts (cancelListing modes)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Taking a token off sale, in the purchase modal over the token's page (token/:contractAddress/:tokenId/cancel). A trade on
// Polygon is cancelled through the relay, with no fee; when the relay sends nothing, the owner may send it and pay the fee.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { GeneralVerified } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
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
import { BlockedBody, TokenAsset, TokenDialog, TokenDoneBody, tokenName, TokenNameText, useKeptScreen, useSignerBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { liveTradeId, markListingCancelled } from "../../market/lib/dead-listings";
import { MetaTransactionError } from "../../market/lib/metaTx";
import { cancelTrade, TradeNotFoundError, type CancelMode } from "../../market/lib/trades";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../../market/lib/tx";
import { cancelLegacyOrder } from "../../market/purchase/executeOrder";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { fetchOwnOrder, fetchOwnTrade, listingOf, sameListing } from "../../market/purchase/ownListing";
import { patchManageCaches } from "../lib/manage-cache";

/** The token has no such listing any more: somebody bought it, or it was removed elsewhere. */
class ListingGoneError extends Error {
  override name = "ListingGoneError";
}

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the owner may send it and pay the fee. */
  | { kind: "pays" }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown"; wait?: string }
  | { kind: "error"; message: ReactNode; retry: boolean }
  | { kind: "done"; txHash: string };

/** How a cancellation that threw ended (`guardStep`). Only the relay's word that it sent nothing opens the paid one. */
function cancelFailure(error: unknown, token: TokenRecord): Phase {
  const stillOnSale = (
    <>
      <TokenNameText token={token} /> is still for sale.
    </>
  );
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait };
  if (error instanceof MetaTransactionError && error.code === "rate_limited") {
    const message = relayLimitText(error) ?? "Too many fee-free requests. Try again later.";
    return { kind: "error", retry: true, message };
  }
  if (error instanceof MetaTransactionError) return { kind: "pays" };
  if (declined(error)) return { kind: "error", retry: true, message: <>You cancelled the request in your wallet. {stillOnSale}</> };
  // What a contract rejects is most often a listing already sold or removed: paying for another try would lose the fee.
  if (isTxReverted(error)) return { kind: "error", retry: true, message: <>The network rejected it. <TokenNameText token={token} /> may have been sold or taken off sale already.</> };
  if (error instanceof ListingGoneError || error instanceof TradeNotFoundError) return { kind: "error", retry: false, message: "This listing is already gone." };
  if (noFundsForFee(error)) return { kind: "error", retry: true, message: <>You don&apos;t have enough {gasTokenSymbol(token.chainId)} for the network fee. {stillOnSale}</> };
  return { kind: "error", retry: true, message: <>{friendlyError(error, "Try again in a moment.")} {stillOnSale}</> };
}

/** Why this account can't take the token off sale now; null when it can. `changed`: its listing is not the one on screen. */
function useRemoveBlock(token: TokenRecord, changed: boolean, sendsItself: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const name = <TokenNameText token={token} />;
  const signer = useSignerBlock({ what: "Removing this listing", managed: false, sendsOn: sendsItself ? token.chainId : null });
  if (!account) return signer;
  if (!token.isOnSale) return { text: <>{name} isn&apos;t for sale.</> };
  if (!owner) return { text: <>You don&apos;t own {name}, so you can&apos;t remove its listing.</> };
  if (changed) return { text: <>The listing of {name} isn&apos;t the one you were looking at. Open it again to see how it is now.</> };
  return signer;
}

function RemoveListing({ token, keep, onClose, wait }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const moved = useKeptScreen(keep, phase.kind !== "review" && phase.kind !== "pays");
  // The listing as it was when the dialog opened: no other one is taken down for it, here or after the fee is asked for.
  const dead = (tradeId: string) => !liveTradeId(qc, tradeId);
  const [listing] = useState(() => listingOf(token, dead));
  const changed = !sameListing(listingOf(token, dead), listing);
  const attempts = useReviewAttempts(moved || changed);
  const relayed = listing?.kind === "trade" && isPolygon(token.chainId);
  const block = useRemoveBlock(token, changed, !relayed || phase.kind === "pays");
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  async function remove(mode: CancelMode) {
    if (!provider || !listing || block || busy) return;
    setPhase({ kind: "working", answered: false });
    const review = attempts.begin();
    const answered = () => setPhase({ kind: "working", answered: true });
    try {
      let txHash: string;
      if (listing.kind === "trade") {
        const trade = await fetchOwnTrade(listing.id, token.owner, token);
        if (!trade) throw new ListingGoneError();
        txHash = await guardStep(provider, (to) => cancelTrade({ ...to, review, trade, mode, wait }), answered);
        markListingCancelled(qc, listing.id);
      } else {
        const order = await fetchOwnOrder(shopClient(), listing.id, token.owner, token);
        if (!order) throw new ListingGoneError();
        txHash = await guardStep(provider, (to) => cancelLegacyOrder({ provider: to.provider, review, order, wait }), answered);
      }
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "removed" });
      setPhase({ kind: "done", txHash });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // Another try starts from the token as it is now.
      if (isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      setPhase(cancelFailure(error, token));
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
          <DialogWarning alert>The cancellation with no network fee isn&apos;t available right now, and nothing was sent. You can send it from your wallet and pay the fee on {network}.</DialogWarning>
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
        <PendingBody wait={phase.wait} testId="shop-remove-unknown" text={<>We couldn&apos;t tell whether the cancellation of {named} went out. Check your wallet&apos;s activity before you try again.</>}>
          <DialogCtas>
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline="The listing wasn't removed." message={phase.message} onClose={onClose} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody testId="shop-remove-done" text={<>{named} is no longer for sale. You can list it again anytime.</>}>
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

export function RemoveListingDialog({ contractAddress, tokenId, onClose, wait }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Remove listing" testId="shop-remove" onClose={onClose}>
      {(token, { key, keep }) => <RemoveListing key={key} token={token} keep={keep} onClose={onClose} wait={wait} />}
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
