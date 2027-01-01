// from: shop@2d3bf62:app/src/components/RemoveListingModal/RemoveListingModal.tsx, app/src/pages/ItemDetail.tsx (cancelCurrentListing)
// A creator takes their own item off sale, over its page. The listing's signature is cancelled through the relay, with no
// fee; when the relay sends nothing, a browser wallet may send it and pay the fee, once its owner says so.
//
// An email account's in-app wallet asks nobody before it signs, so it cancels only the listing read and matched as the dialog
// opened, under the sign-in it was read with.

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import type { Exit } from "@shop/checkout/chain/attempts";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { GeneralVerified } from "@dcl/one-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { t } from "@shop/discovery/intl";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { liveWhile } from "@shop/model/review";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useShopProvider, useSignsInApp } from "../../market/components/kit";
import { PayFeeBody, type PayOffer } from "../../market/components/payFee";
import { TRY_AGAIN_TITLE, TryAgainBody } from "../../market/components/tryAgain";
import { BlockedBody, TokenAsset, TokenDoneBody, useSignerBlock, type DialogAsset } from "../../market/components/tokenDialog";
import { markListingCancelled } from "../../market/lib/dead-listings";
import type { CancelMode } from "../../market/lib/trades";
import type { WaitOptions } from "../../market/lib/tx";
import type { ListedItem } from "../lib/itemListing";
import { cancelItemListing, removalFailure, unreadyBlock, usePreparedRemoval } from "./itemListingRemoval";

type Phase =
  | { kind: "review" }
  /** `answered`: the wallet signed or sent it, and the network has to take it. */
  | { kind: "working"; answered: boolean }
  /** The relay sent nothing: the creator's wallet may send it and pay the fee. */
  | { kind: "pays"; offer: PayOffer }
  /** An earlier one may still run: this one goes only if its owner chooses to try again. */
  | { kind: "warned"; exit: Exit }
  | { kind: "pending"; txHash: string }
  | { kind: "unknown"; wait?: string }
  | { kind: "error"; message: ReactNode; retry: boolean; untold?: boolean }
  | { kind: "done"; txHash: string };

/** `onUnsure`: a removal went out, or may have, with no word of how it ended. */
export function RemoveItemListing({ item, asset, chainId, onUnsure, onClose, wait }: { item: ListedItem; asset: DialogAsset; chainId: ChainId; onUnsure: () => void; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const provider = useShopProvider({ managed: true });
  const inApp = useSignsInApp();
  const attempts = useReviewAttempts();
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const [again, setAgain] = useState(0);
  const prepared = usePreparedRemoval(item, account, inApp, again);
  const signer = useSignerBlock({ what: "Removing this listing", managed: true, sendsOn: null });
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  if (typeof document === "undefined") return null;

  /** `paying`: the wallet whose owner chose to send it and pay the fee. */
  async function remove(mode: Exclude<CancelMode, "auto">, paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet || !account || signer || busy || prepared.kind !== "ready") return;
    // Signed in anew since it was read: it is read again, and only a later press goes on.
    if (!prepared.signedIn()) return setAgain((n) => n + 1);
    const { trade, signedIn } = prepared;
    const review = liveWhile(attempts.begin(exit), signedIn);
    setPhase({ kind: "working", answered: false });
    try {
      const txHash = await cancelItemListing({ provider: wallet, account, inApp, trade, review, mode, wait, onAnswered: () => setPhase({ kind: "working", answered: true }) });
      setPhase({ kind: "done", txHash });
      markListingCancelled(qc, trade.id);
      for (const key of ["store-sale-state", "collection-sale-state"]) void qc.invalidateQueries({ queryKey: [key] });
    } catch (error) {
      const ended = removalFailure(error, asset, chainId, inApp);
      if (ended.kind === "pending" || ended.kind === "unknown" || ended.kind === "warned" || (ended.kind === "error" && ended.untold)) onUnsure();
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
    warned: TRY_AGAIN_TITLE,
    pending: "Still confirming",
    unknown: "Check your listing",
    error: "Oops! Something went wrong",
    done: "Listing removed!",
  };
  const working = inApp || (phase.kind === "working" && phase.answered) ? "Removing the listing…" : "Confirm the cancellation in your wallet…";
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the cancellation yet.`,
    unknown: "We couldn't tell whether it was taken off sale.",
    done: `Listing removed for ${asset.name}.`,
  };
  const row = <TokenAsset token={asset} />;
  const asks = phase.kind === "review" || phase.kind === "pays" || phase.kind === "warned";
  const unready = unreadyBlock(
    prepared,
    <DialogButton variant="primary" onClick={() => setAgain((n) => n + 1)}>
      Try again
    </DialogButton>,
  );
  const blocked = asks ? (signer ?? unready) : null;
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
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" disabled={prepared.kind !== "ready"} onClick={() => void remove("gasless-only")} data-testid="remove-item-confirm">
              {t("itemDetail.manageCancel")}
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}
      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}
      {phase.kind === "pays" && !blocked ? (
        <PayFeeBody
          testId="remove-item-pays"
          chainId={chainId}
          offer={phase.offer}
          unavailable="The cancellation with no network fee isn't available right now, and nothing was sent."
          disabled={prepared.kind !== "ready"}
          readTimeoutMs={wait?.readTimeoutMs}
          onLater={onClose}
          onFails={(error) => setPhase(removalFailure(error, asset, chainId, inApp))}
          onEnds={() => setPhase({ kind: "review" })}
          send={(from) => void remove("direct", from, phase.offer.call.exit)}
        >
          {row}
        </PayFeeBody>
      ) : null}
      {phase.kind === "warned" && !blocked ? (
        <TryAgainBody testId="remove-item-warned" check="wait" exit={phase.exit} chainId={chainId} onClose={onClose} onRetry={() => void remove("gasless-only", undefined, phase.exit)} onEnds={() => setPhase({ kind: "review" })}>
          {row}
        </TryAgainBody>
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
        <PendingBody wait={phase.wait} testId="remove-item-unknown" text={<>We couldn&apos;t tell whether {asset.name} was taken off sale. It may still happen, so check before you try again.</>}>
          <DialogCtas>{close}</DialogCtas>
        </PendingBody>
      ) : null}
      {phase.kind === "error" ? (
        <ErrorBody headline={phase.untold ? "We couldn't remove the listing." : "The listing wasn't removed."} message={phase.message} onClose={onClose} onRetry={phase.retry ? () => (setAgain((n) => n + 1), setPhase({ kind: "review" })) : undefined} />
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
