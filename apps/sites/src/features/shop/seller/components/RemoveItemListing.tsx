// from: shop@2d3bf62:app/src/components/RemoveListingModal/RemoveListingModal.tsx, app/src/pages/ItemDetail.tsx (cancelCurrentListing)
// A creator takes their own item off sale, over its page. The listing's signature is cancelled through the relay, with no
// fee; when the relay sends nothing, a browser wallet may send it and pay the fee, once its owner says so. Cancelling the same
// signature twice changes nothing, so a try that may have gone out can be made again.
//
// An email account's in-app wallet asks nobody before it signs, so it cancels only the listing read and matched as the dialog
// opened, under the sign-in it was read with.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { GeneralVerified } from "@dcl/one-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { signedInAs } from "@/data/lib/auth/typed-data";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayThrottleText } from "@shop/checkout/lib/errors";
import { t } from "@shop/discovery/intl";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { liveWhile } from "@shop/model/review";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { SIGN_IN_CHANGED, useShopProvider, useSignsInApp } from "../../market/components/kit";
import { BlockedBody, CancelRejectedText, TokenAsset, TokenDoneBody, useSignerBlock, type Block, type DialogAsset } from "../../market/components/tokenDialog";
import { markListingCancelled } from "../../market/lib/dead-listings";
import { callRejected, MetaTransactionError } from "../../market/lib/metaTx";
import { cancelTrade, onChainTrade, type CancelMode, type Trade } from "../../market/lib/trades";
import { declined, isTxPending, WalletAccountChangedError, type WaitOptions } from "../../market/lib/tx";
import { guardStep, noFundsForFee, OutcomeUnknownError } from "../../market/purchase/outcome";
import { ItemListingChangedError, ItemListingGoneError, prepareItemRemoval, type ListedItem } from "../lib/itemListing";

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed or sent it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the creator's wallet may send it and pay the fee. */
  | { kind: "pays" }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown"; wait?: string }
  | { kind: "error"; message: ReactNode; retry: boolean }
  | { kind: "done"; txHash: string };

type Prepared = { kind: "reading" } | { kind: "ready"; trade: Trade; signedIn: () => boolean } | { kind: "unread" } | { kind: "changed" } | { kind: "gone" };

/** Reads the listing for `account` as the dialog opens, and again when `again` moves or it was answered under another sign-in. */
function usePrepared(item: ListedItem, account: string | null, inApp: boolean, again: number): Prepared {
  const [prepared, setPrepared] = useState<Prepared>({ kind: "reading" });
  const [reread, setReread] = useState(0);
  const { contractAddress, itemId, tradeId } = item;
  useEffect(() => {
    if (!account) return;
    let current = true;
    const signedIn = inApp ? signedInAs(account) : () => true;
    setPrepared({ kind: "reading" });
    prepareItemRemoval({ contractAddress, itemId, tradeId }, account, inApp).then(
      (trade) => {
        if (!current) return;
        if (signedIn()) setPrepared({ kind: "ready", trade, signedIn });
        else setReread((n) => n + 1);
      },
      (error: unknown) => {
        if (!current) return;
        if (!signedIn()) setReread((n) => n + 1);
        else setPrepared({ kind: error instanceof ItemListingGoneError ? "gone" : error instanceof ItemListingChangedError ? "changed" : "unread" });
      },
    );
    return () => {
      current = false;
    };
  }, [account, inApp, contractAddress, itemId, tradeId, again, reread]);
  return prepared;
}

const GONE = "This listing is already gone.";

function removeFailure(error: unknown, asset: DialogAsset, chainId: ChainId, inApp: boolean): Phase {
  if (isTxPending(error)) return { kind: "pending", txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait };
  const failed = (message: ReactNode): Phase => ({ kind: "error", retry: true, message });
  const throttle = relayThrottleText(error);
  if (throttle) return failed(throttle);
  // Paying for a call the network would reject would lose the fee.
  if (callRejected(error)) return failed(<CancelRejectedText token={asset} />);
  if (error instanceof MetaTransactionError) return inApp ? failed("Removing it with no network fee isn't available right now.") : { kind: "pays" };
  if (inApp && error instanceof WalletAccountChangedError) return failed(SIGN_IN_CHANGED);
  if (declined(error)) return failed("The request was cancelled.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(chainId)} for the network fee.`);
  return failed(friendlyError(error, "Try again in a moment.", { inApp }));
}

/** `onUnsure`: a removal went out, or may have, with no word of how it ended. */
export function RemoveItemListing({ item, asset, chainId, onUnsure, onClose, wait }: { item: ListedItem; asset: DialogAsset; chainId: ChainId; onUnsure: () => void; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const provider = useShopProvider({ managed: true });
  const inApp = useSignsInApp();
  const attempts = useReviewAttempts();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [again, setAgain] = useState(0);
  const prepared = usePrepared(item, account, inApp, again);
  const signer = useSignerBlock({ what: "Removing this listing", managed: true, sendsOn: phase.kind === "pays" ? chainId : null });
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  if (typeof document === "undefined") return null;

  async function remove(mode: Exclude<CancelMode, "auto">) {
    if (!provider || !account || signer || busy || prepared.kind !== "ready") return;
    // Signed in anew since it was read: it is read again, and only a later press goes on.
    if (!prepared.signedIn()) return setAgain((n) => n + 1);
    const { trade, signedIn } = prepared;
    const review = liveWhile(attempts.begin(), signedIn);
    setPhase({ kind: "working", answered: false });
    try {
      const own = account.toLowerCase();
      const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
      if (!venue) throw new ItemListingChangedError();
      const signs = inApp
        ? intentProvider(provider, confirmIntent({ kind: "tradeCancel", account: own, chainId: trade.chainId, venue: venue.address, trade: onChainTrade(trade, own) as unknown as OnChainTrade }), () => review.live())
        : provider;
      const txHash = await guardStep(signs, (to) => cancelTrade({ ...to, review, trade, mode, wait }), () => setPhase({ kind: "working", answered: true }));
      setPhase({ kind: "done", txHash });
      markListingCancelled(qc, trade.id);
      for (const key of ["store-sale-state", "collection-sale-state"]) void qc.invalidateQueries({ queryKey: [key] });
    } catch (error) {
      const ended = removeFailure(error, asset, chainId, inApp);
      if (ended.kind === "pending" || ended.kind === "unknown") onUnsure();
      setPhase(ended);
    }
  }

  const network = chainLabel(chainId);
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Phase["kind"], string> = {
    review: "Remove from sale?",
    working: "Remove from sale",
    pays: "Remove from sale",
    pending: "Still confirming",
    unknown: "Check your listing",
    error: "Oops! Something went wrong",
    done: "Listing removed!",
  };
  const working = inApp || (phase.kind === "working" && phase.answered) ? "Removing the listing…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: "We couldn't tell whether the listing was taken down.",
    done: `Listing removed for ${asset.name}.`,
  };
  const row = <TokenAsset token={asset} />;
  const asks = phase.kind === "review" || phase.kind === "pays";
  const unready: Block | null =
    prepared.kind === "gone"
      ? { text: GONE }
      : prepared.kind === "changed"
        ? { text: "This listing isn't the one shown here. Open it again to see how it is now." }
        : prepared.kind === "unread"
          ? { text: "We couldn't verify your active listings.", action: <DialogButton variant="primary" onClick={() => setAgain((n) => n + 1)}>Try again</DialogButton> }
          : null;
  const blocked = asks ? (signer ?? unready) : null;
  const ctas = (label: string, mode: "gasless-only" | "direct") => (
    <DialogCtas stack>
      <DialogButton variant="secondary" onClick={onClose}>
        Cancel
      </DialogButton>
      <DialogButton variant="primary" disabled={prepared.kind !== "ready"} onClick={() => void remove(mode)} data-testid="remove-item-confirm">
        {label}
      </DialogButton>
    </DialogCtas>
  );
  const close = (
    <DialogButton variant="primary" onClick={onClose}>
      Close
    </DialogButton>
  );

  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={asset.name}
      testId="remove-item"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {blocked ? <BlockedBody asset={row} block={blocked} onClose={onClose} testId="remove-item-blocked" /> : null}
      {phase.kind === "review" && !blocked ? (
        <DialogBody testId="remove-item-review">
          {row}
          <DialogNote>“{asset.name}” will no longer be available in the Shop. You can put it on sale again anytime.</DialogNote>
          {ctas(t("itemDetail.manageCancel"), "gasless-only")}
        </DialogBody>
      ) : null}
      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}
      {phase.kind === "pays" && !blocked ? (
        <DialogBody testId="remove-item-pays">
          {row}
          <DialogWarning alert>
            The cancellation with no network fee isn&apos;t available right now, and nothing was sent. You can send it from your wallet and pay the fee on {network}.
          </DialogWarning>
          {ctas("Pay the fee and remove", "direct")}
        </DialogBody>
      ) : null}
      {phase.kind === "pending" ? (
        <PendingBody
          testId="remove-item-pending"
          text={
            <>
              The cancellation was sent, and {network} hasn&apos;t confirmed it yet. {asset.name} is for sale until it does.
            </>
          }
        >
          <DialogCtas stack>
            {viewTransaction}
            {close}
          </DialogCtas>
        </PendingBody>
      ) : null}
      {phase.kind === "unknown" ? (
        <PendingBody wait={phase.wait} testId="remove-item-unknown" text={<>We couldn&apos;t tell whether the listing of {asset.name} was taken down. It may still complete, so check before trying again.</>}>
          <DialogCtas>{close}</DialogCtas>
        </PendingBody>
      ) : null}
      {phase.kind === "error" ? (
        <ErrorBody headline="The listing wasn't removed." message={phase.message} onClose={onClose} onRetry={phase.retry ? () => (setAgain((n) => n + 1), setPhase({ kind: "review" })) : undefined} />
      ) : null}
      {phase.kind === "done" ? (
        <TokenDoneBody testId="remove-item-done" text={`Listing removed for ${asset.name}.`}>
          <DialogCtas stack>
            {viewTransaction}
            {close}
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
