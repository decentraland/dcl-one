// from: marketplace@f3956826:webapp/src/components/Modals/{ClaimLandModal/ClaimLandModal,RemoveRentalModal/
// RemoveRentalModal,SubmitTransactionModal/SubmitTransactionModal}.tsx
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
// Claim a LAND back from the Rentals contract, or remove a rental listing: one transaction each, paid
// in the network's gas by the owner. A transaction that is sent but not confirmed is shown as pending
// with its link, and never offered again. One the network reverted can be sent again.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { Alert } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import type { ShopClient } from "@shop/api/shop";
import { TxRevertedError, txHref } from "@dcl/one-ui/apps/shop/land/evm";
import { type RentalListing } from "@shop/land/rentalTerms";
import { useGoneSignal } from "./useGoneSignal";
import { claimAsset, removeRental, type RentalTxStage } from "./rentals";
import { txOutcome, type TxOutcome } from "./txText";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, ProcessingBody, useLeaveHold } from "../checkout/components/CheckoutDialog";
import { useShopAccountKind } from "../market/components/kit";
import { TokenAsset } from "../market/components/tokenDialog";
import { reportShopFailure } from "../market/lib/failureReport";
import { reportRentalClaimed } from "../market/lib/funnelEvents";

export type RentalTxKind = "claim" | "remove";

export type RentalTxModalProps = {
  kind: RentalTxKind;
  asset: { chainId: number; contractAddress: string; tokenId: string; openRentalId: string | null; category: "parcel" | "estate"; name: string; image: string };
  rental: RentalListing;
  account: string;
  provider: Eip1193Provider;
  client?: ShopClient;
  onClose(): void;
  onDone(rental: RentalListing): void;
  /** Its transaction, as it is sent, even when the modal is gone by then: from there on the page watches it. */
  onSent?(txHash: string): void;
  /** The network reverted it while the modal was open. */
  onReverted?(txHash: string): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  timing?: { poll?: { retries?: number; delayMs?: number }; wait?: { pollMs?: number; timeoutMs?: number } };
};

const STAGE_TEXT: Partial<Record<RentalTxStage, string>> = {
  "awaiting-confirmation": "Confirm the transaction in your wallet to continue.",
  confirming: "Waiting for the network to confirm the transaction…",
  indexing: "Confirmed. Updating the listing…",
};

export default function RentalTxModal(props: RentalTxModalProps) {
  return createPortal(<RentalTxDialog {...props} />, document.body);
}

function RentalTxDialog({ kind, asset, rental, account, provider, client, onClose, onDone, onSent, onReverted, returnFocusRef, timing }: RentalTxModalProps) {
  const assetWord = asset.category === "estate" ? "Estate" : "Parcel";
  const [stage, setStage] = useState<RentalTxStage | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TxOutcome | null>(null);
  const busy = stage !== null && outcome === null;
  useLeaveHold(busy);
  // Each press is the owner's confirmation (`@shop/model/review`), ended when the modal goes.
  const attempts = useReviewAttempts();
  const accountKind = useShopAccountKind();
  const gone = useGoneSignal();
  const sent = txHash !== null;

  const title = kind === "claim" ? `Claim ${assetWord}` : "Remove listing";

  const go = async () => {
    setOutcome(null);
    setStage("awaiting-confirmation");
    const { signal } = gone.current;
    let submitted = false;
    const common = {
      provider,
      review: attempts.begin(),
      account,
      client,
      asset,
      onStage: (s: RentalTxStage, hash?: string) => {
        setStage(s);
        if (hash) setTxHash(hash);
      },
      onSubmitted: (hash: string) => {
        submitted = true;
        onSent?.(hash);
      },
      poll: timing?.poll,
      wait: { ...timing?.wait, signal },
    };
    try {
      const out = kind === "claim" ? await claimAsset({ ...common, rental }) : await removeRental(common);
      // Gone meanwhile: the page watches what was sent, and tells how it ended.
      if (signal.aborted) return;
      setStage(null);
      if (kind === "claim") void reportRentalClaimed({ nftId: rental.nftId, rentalId: rental.id });
      onDone(out.rental);
    } catch (e) {
      if (signal.aborted && submitted) return;
      const out = txOutcome(e);
      if (e instanceof TxRevertedError) {
        setTxHash(null);
        onReverted?.(e.txHash);
      }
      // A transaction that confirmed while the index lags is not a failure, and nothing here watches one still confirming,
      // which may yet go through.
      if (out.kind !== "indexing" && out.kind !== "pending") void reportShopFailure({ flow: kind === "claim" ? "claim_land" : "remove_land_rental", error: e, chainId: asset.chainId, account: accountKind });
      setOutcome(out);
    }
  };

  const over = sent && outcome !== null;
  const working = (stage && STAGE_TEXT[stage]) ?? "Working…";
  const failed = outcome?.kind === "failed" || outcome?.kind === "declined";
  return (
    <DialogShell title={title} subject={asset.name} testId="shop-land-rental-tx" busy={busy} onClose={onClose} tall={busy} phase={busy ? "working" : "review"} status={busy ? working : ""} returnFocusRef={returnFocusRef}>
      {busy ? (
        <ProcessingBody text={working}>
          {txHash ? (
            <DialogLinkButton variant="secondary" href={txHref(asset.chainId, txHash)} target="_blank" rel="noreferrer">
              View transaction
            </DialogLinkButton>
          ) : null}
        </ProcessingBody>
      ) : (
        <DialogBody>
          <TokenAsset token={asset} />
          {over ? null : (
            <Alert tone="info" role="note">
              {kind === "claim" ? `Your ${assetWord.toLowerCase()} goes back to your wallet, and its rental listing ends.` : "Nobody will be able to rent it from this listing anymore."} It has a network fee.
            </Alert>
          )}
          {outcome ? (
            <Alert tone={failed ? "error" : "warning"} role={failed ? "alert" : "status"}>
              {outcome.text}
            </Alert>
          ) : null}
          <DialogCtas stack>
            {over ? (
              <DialogLinkButton variant="secondary" href={txHref(asset.chainId, txHash)} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : (
              <DialogButton variant="secondary" onClick={onClose}>
                Cancel
              </DialogButton>
            )}
            {over ? (
              <DialogButton variant="primary" onClick={onClose}>
                Close
              </DialogButton>
            ) : !outcome || outcome.kind === "declined" || (outcome.kind === "failed" && outcome.retry) ? (
              <DialogButton variant="primary" onClick={() => void go()}>
                {outcome ? "Try again" : title}
              </DialogButton>
            ) : null}
          </DialogCtas>
        </DialogBody>
      )}
    </DialogShell>
  );
}
