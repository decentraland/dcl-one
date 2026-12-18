// from: marketplace@3bf3662f:webapp/src/components/ConfirmInputValueModal, webapp/src/modules/bid/sagas.ts (ACCEPT_BID)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Accepting an offer, in the purchase modal over the token's offers: the price and who gets the token, the wallet and the
// network, and how it ended. The wallet may be asked twice: to let the offer's marketplace move the collection's tokens, and
// to accept. An acceptance that went out, or may have, is never sent again from here.

import { fitsManaAction, GeneralVerified, ShopManaAction } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { explorerAddressUrl, explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import type { Bid } from "@shop/market/lib/api";
import { marketplaceVersion } from "@shop/market/lib/contracts";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { formatMana } from "@shop/model/money";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { MetaTransactionError } from "../lib/metaTx";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { acceptablePrice, acceptBid, isBidTrade, OfferClosedError, OfferMismatchError, type AcceptStep } from "../purchase/bids";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { manaNetworkOf, useShopProvider } from "./kit";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { AddressCard, AddressName, BlockedBody, TokenAsset, TokenDoneBody, tokenName, TokenNameText, useSignerBlock, WorthPrice, type Block } from "./tokenDialog";

type Phase =
  | { kind: "review" }
  /** `step`: what the wallet was last asked for, or null while the offer is read again. `sent`: the network has it. */
  | { kind: "working"; step: AcceptStep | null; sent: boolean }
  | { kind: "pending"; step: AcceptStep; txHash: string }
  /** The wallet or the relay was asked and its answer was lost. */
  | { kind: "unknown"; step: AcceptStep }
  /** `retry`: the same offer can be accepted again. */
  | { kind: "error"; message: ReactNode; retry: boolean }
  | { kind: "done"; txHash: string };

/** How accepting it ended when it threw at `step`. */
function acceptFailure(error: unknown, step: AcceptStep, bid: Bid, token: TokenRecord): Phase {
  if (isTxPending(error)) return { kind: "pending", step, txHash: error.txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", step };
  // These say what happened to the offer in their own words, and that nothing was sent.
  if (error instanceof OfferMismatchError || error instanceof OfferClosedError) return { kind: "error", retry: false, message: error.message };
  const failed = (message: ReactNode): Phase => ({ kind: "error", retry: true, message });
  if (error instanceof MetaTransactionError) return failed(relayLimitText(error) ?? "The Marketplace's permission with no network fee isn't available right now.");
  if (declined(error)) return failed("You cancelled the request in your wallet.");
  if (noFundsForFee(error)) return failed(`You don't have enough ${gasTokenSymbol(bid.chainId as ChainId)} for the network fee.`);
  if (isTxReverted(error))
    return failed(
      step === "approve" ? (
        "The network rejected the Marketplace's permission."
      ) : (
        <>
          The network rejected it: the offer may have been cancelled, or its MANA spent. Check that <TokenNameText token={token} /> is still in your items before you try again.
        </>
      ),
    );
  return failed(friendlyError(error, "We couldn't check this offer, so nothing was sent. Try again in a moment."));
}

/**
 * What a signed offer may ask its owner first: to let the marketplace it was signed for take the token. That covers the whole
 * collection and outlives the sale, so it is said before the wallet asks. A legacy offer takes the token straight away.
 */
function ApprovalNotice({ bid }: { bid: Bid }) {
  const contract = isBidTrade(bid) ? (bid.tradeContractAddress ?? null) : null;
  const version = contract && marketplaceVersion({ contract, chainId: bid.chainId });
  if (!contract || !version) return null;
  const name = `Decentraland Marketplace ${version}`;
  const explorer = explorerAddressUrl(bid.chainId, contract);
  return (
    <DialogNote testId="shop-accept-approval">
      This offer uses{" "}
      {explorer ? (
        <a href={explorer} target="_blank" rel="noopener noreferrer" aria-label={`${name} (opens in a new tab)`}>
          {name}
        </a>
      ) : (
        name
      )}{" "}
      on {chainLabel(bid.chainId)}. If you haven&apos;t approved it, you&apos;ll be asked to let it transfer all your tokens in this collection until you revoke that permission.
    </DialogNote>
  );
}

/** Why this account can't accept it now; null when it can. `moved`: another account signed in since the dialog opened. */
function useAcceptBlock(token: TokenRecord, bid: Bid, moved: boolean): Block | null {
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const signer = useSignerBlock({ what: "Accepting an offer", managed: false, sendsOn: bid.chainId as ChainId });
  if (!account) return signer;
  if (!owner || moved)
    return {
      text: (
        <>
          This account isn&apos;t the one that was accepting the offer for <TokenNameText token={token} />. Open the offer again.
        </>
      ),
    };
  return signer;
}

/** The last look at `bid` and what follows. `onAccepted`: the network confirmed it. */
export function AcceptOfferDialog({ token, bid, onAccepted, onClose, wait }: { token: TokenRecord; bid: Bid; onAccepted: () => void; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const provider = useShopProvider();
  const [openedAs] = useState(account);
  const moved = account !== openedAs;
  const attempts = useReviewAttempts(moved);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const block = useAcceptBlock(token, bid, moved);
  const price = acceptablePrice(bid);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(bid.chainId);
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  // Its row says why. Without a price there is nothing to confirm.
  if (price === null || typeof document === "undefined") return null;

  async function accept() {
    if (!provider || block || busy) return;
    const review = attempts.begin();
    let step: AcceptStep = "accept";
    setPhase({ kind: "working", step: null, sent: false });
    try {
      const txHash = await acceptBid({
        provider,
        review,
        bid,
        token,
        account: openedAs ?? "",
        wait,
        onStep: (next) => {
          step = next;
          setPhase({ kind: "working", step: next, sent: false });
        },
        onSubmitted: () => setPhase({ kind: "working", step: "accept", sent: true }),
      });
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "gone" });
      setPhase({ kind: "done", txHash });
      onAccepted();
      void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      // The offer's MANA reaches the seller's wallet: the header's balances read it again.
      void qc.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] });
    } catch (error) {
      // The list is read again, so going back shows the offer as it is now.
      if (error instanceof OfferMismatchError || error instanceof OfferClosedError || isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      if (isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      setPhase(acceptFailure(error, step, bid, token));
    }
  }

  const amount = formatMana(price, { group: true });
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(bid.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const working =
    phase.kind !== "working" || phase.step === null
      ? "Checking the offer…"
      : phase.sent
        ? `Waiting for ${network} to confirm…`
        : phase.step === "approve"
          ? "Letting the Marketplace move items of this collection. Your wallet asks once…"
          : "Confirm the sale in your wallet…";
  const title: Record<Phase["kind"], string> = {
    review: "Accept offer",
    working: "Accept offer",
    pending: "Still confirming",
    unknown: "Check your wallet",
    error: "Oops! Something went wrong",
    done: "Offer accepted!",
  };
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed it yet.`,
    unknown: "We couldn't tell how it ended.",
    done: `Offer accepted. ${name} is on its way to its new owner.`,
  };
  const close = (
    <DialogButton variant="primary" onClick={onClose}>
      Close
    </DialogButton>
  );

  return createPortal(
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-accept"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {phase.kind === "review" && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-accept-blocked" /> : null}

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-accept-confirm">
          <TokenAsset token={token} price={<WorthPrice wei={price} chainId={bid.chainId} testId="shop-accept-price" />} />
          {/* Anyone can pick a name, so who gets the token is also said by their whole address, on a line no name can change. */}
          <AddressCard label="Goes to" address={bid.bidder} testId="shop-accept-bidder" />
          <DialogWarning testId="shop-accept-warning">
            This can&apos;t be undone, so check the price and the address. The MANA goes to your wallet, which pays the network fee on {network}.
            {token.isOnSale ? " Your open listing for this item stops working once it is sold." : ""}
            {token.openRentalId ? " This LAND has an open rental listing, and accepting ends it." : ""}
          </DialogWarning>
          <ApprovalNotice bid={bid} />
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void accept()}>
              {fitsManaAction(amount) ? <ShopManaAction action="Accept" amount={amount} network={manaNetworkOf(bid.chainId)} /> : "Accept offer"}
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-accept-pending"
          text={
            phase.step === "accept" ? (
              <>
                You accepted the offer for {named}, and {network} hasn&apos;t confirmed it yet. Check the transaction before you try anything else with it.
              </>
            ) : (
              <>
                {network} hasn&apos;t confirmed the Marketplace&apos;s permission yet, so the offer wasn&apos;t accepted. Accept it once it does.
              </>
            )
          }
        >
          <DialogCtas stack>
            {viewTransaction}
            {close}
          </DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "unknown" ? (
        <PendingBody
          testId="shop-accept-unknown"
          text={
            phase.step === "accept" ? (
              <>We couldn&apos;t tell whether the offer for {named} was accepted. Check your wallet&apos;s activity, and whether it&apos;s still in My items, before you try again.</>
            ) : (
              <>We couldn&apos;t tell whether the Marketplace&apos;s permission went out, so the offer wasn&apos;t accepted. Check your wallet&apos;s activity before you try again.</>
            )
          }
        >
          <DialogCtas>{close}</DialogCtas>
        </PendingBody>
      ) : null}

      {phase.kind === "error" ? <ErrorBody headline="The offer wasn't accepted." message={phase.message} onClose={onClose} onRetry={phase.retry ? () => setPhase({ kind: "review" }) : undefined} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody
          testId="shop-accept-done"
          text={
            <>
              {named} is on its way to <AddressName address={bid.bidder} />, and the MANA to your wallet. It can take a few minutes to show up.
            </>
          }
        >
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>,
    document.body,
  );
}
