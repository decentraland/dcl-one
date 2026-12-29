// An email account's transfer of a token on Ethereum, from its own address: the purchase store's `transfer`
// (market/ethereum), after the dialog's address step (TransferDialog). The address is read once more with the network
// fee, a NAME's two steps and what the store read of the address; then how it goes, on the Ethereum screens the account's
// purchases use. What was sent is the store's: closing and opening the dialog again, or a reload, comes back to it.
import { GeneralVerified, ShopEthereumFundsCheck, ShopEthereumNotice, ShopEthereumSend, formatEth, shopEthereumChecks, type ShopEthereumRefusal, type ShopEthereumSentStep } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Hex } from "viem";
import { useNavigate } from "react-router";

import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { landCategoryOf } from "@shop/land/contracts";
import { chainLabel } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, DialogWarning, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { readsAgainOnOpen } from "../../detail/lib/ethereumPay";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import { invalidateManageCaches, patchManageCaches } from "../../seller/lib/manage-cache";
import { useEthereumPurchase, type EthereumPurchaseEnv, type EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { otherChain } from "../purchase/recipient";
import type { TokenRecord } from "./TokenAction";
import { EstateCheckError, useOfferedEstate } from "./useOfferedEstate";
import { AddressCard, AddressName, BlockedBody, DialogHint, FeeRow, TokenAsset, TokenDoneBody, tokenKind, tokenName, TokenNameText, type Block } from "./tokenDialog";

/** Failures the account saw with the dialog open: opening it again reviews the transfer again. */
const seenFailures = new WeakSet<object>();

/** The addresses as a choice in a sentence: "A", "A or B", "A, B or C". */
/** Two lists of a try's steps that say the same. */
function sameSteps(a: readonly ShopEthereumSentStep[], b: readonly ShopEthereumSentStep[]): boolean {
  return a.length === b.length && a.every((step, i) => step.step === b[i]!.step && step.state === b[i]!.state && step.fee === b[i]!.fee && step.cleared === b[i]!.cleared);
}

/** Two waits for another send that say the same: the hook gives a new object at each render. */
function sameWait(a: EthereumPurchaseView["waitsForAnother"], b: EthereumPurchaseView["waitsForAnother"]): boolean {
  return a === b || (a !== null && b !== null && a.txUrl === b.txUrl && a.earlierTransfer === b.earlierTransfer);
}

/** What a read last said a try left: the transfers sent before that can still go, and a NAME's transfer left halfway. */
type Left = Pick<EthereumPurchaseView, "stillOut" | "stillHeld" | "stillGiven" | "halfway">;

/** Two such answers that say the same: the hook gives new values at each render. */
function sameLeft(a: Left, b: Left): boolean {
  return a.stillHeld === b.stillHeld && a.stillGiven === b.stillGiven && a.halfway === b.halfway && a.stillOut.length === b.stillOut.length && a.stillOut.every((to, i) => to === b.stillOut[i]);
}

function addressChoice(addresses: readonly string[]) {
  return addresses.map((address, i) => (
    <span key={address}>
      {i === 0 ? null : i === addresses.length - 1 ? " or " : ", "}
      <AddressName address={address} />
    </span>
  ));
}

/**
 * Refused for what a new try would meet again: the address, the token gone from the account, the lost tries in the way, an
 * Estate that isn't the one its page shows (the dialog doesn't read its parcels again: the page has to be reloaded).
 */
const NO_NEW_TRY: ReadonlySet<ShopEthereumRefusal> = new Set<ShopEthereumRefusal>(["decentraland-contract", "too-many-tries", "moved", "cannot-receive", "estate-empty", "estate-changed"]);

/**
 * `block`: why the token can't be given now (the account doesn't hold it, it is on sale), as the dialog's address step says
 * it. It holds a try of which nothing went yet, after a reload too, as it holds the wallet's review.
 */
export function EthereumTransfer({ token, to, onBack, onClose, env, block = null }: { token: TokenRecord; to: string; onBack(): void; onClose(): void; env?: EthereumPurchaseEnv; block?: Block | null }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const recipient = to.toLowerCase();
  // An Estate goes only with the parcels its page shows: they are read again with its fingerprint, which the review needs.
  const isEstate = landCategoryOf(token.contractAddress)?.category === "estate";
  const estate = useOfferedEstate({ contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId }, isEstate, "transfer");
  // `later`: the parcels couldn't be read yet, so reading them again may work (EstateCheckError's own word).
  const [estateRead, setEstateRead] = useState<{ fingerprint: Hex } | { why: string; later: boolean } | null>(null);
  // One read at a time: a new one only once the last has answered and was put aside (Try again).
  const reading = useRef(false);
  useEffect(() => {
    if (!isEstate || !estate.ready || estateRead !== null || reading.current) return;
    reading.current = true;
    estate.fingerprint().then(
      (fingerprint) => setEstateRead(fingerprint ? { fingerprint } : { why: "We couldn't read this Estate's parcels.", later: true }),
      (error: unknown) => setEstateRead(error instanceof EstateCheckError ? { why: error.why, later: error.later } : { why: "We couldn't read this Estate's parcels.", later: true }),
    ).finally(() => {
      reading.current = false;
    });
  }, [isEstate, estate, estateRead]);
  const fingerprint = estateRead && "fingerprint" in estateRead ? estateRead.fingerprint : null;
  const purchase = useMemo<EthereumPurchase>(
    () => ({
      kind: "transfer",
      chainId: token.chainId,
      contractAddress: token.contractAddress,
      tokenId: token.tokenId,
      to: recipient,
      item: { name: tokenName(token), kind: tokenKind(token), image: token.image },
      ...(isEstate ? { fingerprint } : {}),
    }),
    // The same transfer while the token and the address are: a new record of the token reuses it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token.chainId, token.contractAddress, token.tokenId, recipient, isEstate, fingerprint],
  );
  // What was sent stays on screen if the switch goes off while it goes (`staysOnceSent`): it can't be signed again.
  const view = useEthereumPurchase(purchase, env, { staysOnceSent: true });
  // An Estate's new fee left from an earlier opening was for the parcels read then: it can't be confirmed until they are
  // read again and the transfer reviewed with them (`readOnFingerprint`). The review's screen stands in for it meanwhile,
  // and says why they couldn't be read.
  const [earlierFee] = useState(() => (isEstate && view.send?.kind === "fee-moved" ? view.send : null));
  const feeHeld = earlierFee !== null && view.send === earlierFee;
  // Read before its fingerprint, an Estate's transfer has no review yet: it is made once the Estate is read, and so is what
  // opening the dialog reads again (`readOnFingerprint`: the stale screen it replaces, so a newer one of this opening, a
  // failure or a finished transfer, is never read over). Not while the store still reads what was sent (`funds` is
  // "checking" until its first read ends): a transfer already on its way would come back as a new review.
  const readOnFingerprint = useRef<EthereumPurchaseView["send"]>(null);
  const reviewed = useRef(false);
  // A read without the fingerprint (Check again) that can no longer tie that refusal to another send leaves it with the same
  // steps and no cause: it is still the screen to read again once the Estate is. Any other screen, this opening's or another
  // tab's, is newer and stays.
  useEffect(() => {
    const stale = readOnFingerprint.current;
    if (reviewed.current || stale?.kind !== "failed" || view.send?.kind !== "failed" || view.send === stale) return;
    if (stale.reason === "rejected" && stale.cause === "another-pending" && view.send.reason === "rejected" && view.send.cause === undefined && sameSteps(view.send.steps, stale.steps))
      readOnFingerprint.current = view.send;
  }, [view]);
  useEffect(() => {
    if (!fingerprint || reviewed.current || view.busy) return;
    const unread = view.funds !== "checking" && view.send === null && view.review === null && view.done === null;
    const stale = view.send !== null && view.send === readOnFingerprint.current;
    if (!stale && !unread) return;
    reviewed.current = true;
    readOnFingerprint.current = null;
    void view.refresh();
  }, [fingerprint, view]);

  useLeaveHold(view.mustStayOpen);
  // The wait for another send that a read last answered: Check again over a new fee reads with none known until it answers,
  // and the fee's screen keeps this one meanwhile, so its warning, link and Check again don't turn into Confirm the new fee.
  const [lastWait, setLastWait] = useState(view.waitsForAnother);
  if (!sameWait(lastWait, view.waitsForAnother) && (view.waitsForAnother !== null || !view.busy)) setLastWait(view.waitsForAnother);
  // What the last read said the try left, kept the same way: a read starts with none of it known, and the screen's lead would
  // say meanwhile that we couldn't check who has a NAME, and drop what can still go.
  const nowLeft: Left = { stillOut: view.stillOut, stillHeld: view.stillHeld, stillGiven: view.stillGiven, halfway: view.halfway };
  const [lastLeft, setLastLeft] = useState(nowLeft);
  if (!sameLeft(lastLeft, nowLeft) && (nowLeft.halfway || nowLeft.stillOut.length > 0 || !view.busy)) setLastLeft(nowLeft);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current) return;
    opened.current = true;
    // Before the first paint, so a review left from an earlier opening never shows. A transfer shown as done is read again
    // too: the token may have come back since, which the records tell only as the store starts.
    if (view.done === null && !readsAgainOnOpen(view, view.send !== null && seenFailures.has(view.send))) return;
    // An Estate's is read again once its fingerprint is: read without it, its transfer can't be reviewed, and an earlier
    // failure or fee would stay on screen. A review left from an earlier opening is put away now all the same.
    if (isEstate && !fingerprint && view.review === null && view.done === null) readOnFingerprint.current = view.send;
    else void view.refresh();
  }, [view]);
  useEffect(() => {
    if (view.send?.kind === "failed") seenFailures.add(view.send);
  }, [view.send]);
  const done = view.done?.kind === "transferred";
  // A completion read with the dialog open marks its token gone in the caches, once. Not the one the dialog opened on, which
  // it reads again first (above), nor one that is unverified, learned after a reload from the account's records while
  // its token's owner couldn't be read: the token may have come back since, and marking it would drop it from the
  // cached lists, My items › LAND included, which would then count as just read and not be read again. Those lists are
  // read again for an unverified one instead.
  const handledDone = useRef(view.done);
  useEffect(() => {
    if (!done || !view.done || handledDone.current === view.done) return;
    handledDone.current = view.done;
    const target = { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId };
    if (view.done.unverified) invalidateManageCaches(qc, target);
    else patchManageCaches(qc, target, { kind: "gone" });
    void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
  }, [done, view.done, qc, account, token.contractAddress, token.tokenId]);
  // Not once it is done: an order of ETH ending then would read it again over "Transfer complete!".
  const funding = useEthereumFunding({ account, free: !done && (view.send === null || view.send.kind === "fee-moved"), refresh: () => void view.refresh() });
  const close = () => {
    if (!view.mustStayOpen) onClose();
  };

  if (done)
    return (
      <DialogShell title="Transfer complete!" titleIcon={<GeneralVerified size={32} />} subject={name} testId="shop-transfer" busy={false} onClose={onClose} phase="done" status={`Transfer complete. ${name} is on its way.`}>
        <TokenDoneBody
          testId="shop-transfer-done"
          text={
            <>
              {named} is on its way to <AddressName address={recipient} />. It can take a few minutes to show up in their items.
            </>
          }
        >
          <DialogCtas stack>
            {view.txUrl ? (
              <DialogLinkButton variant="secondary" href={view.txUrl} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      </DialogShell>
    );
  // Nothing of this try went: a step that did (a NAME's record) is the failed screen's, with what it leaves. An Estate's
  // held fee is nothing sent too: its screen isn't shown, and a wait for another send says so instead.
  const nothingSent = view.send === null || feeHeld || (view.send.kind === "failed" && view.send.steps.every((step) => step.state === "waiting"));
  // The block holds a try whose fee moved before its first step went too, as it holds the review.
  const nothingWent = nothingSent || (view.send?.kind === "fee-moved" && view.send.steps.every((step) => step.state === "waiting"));
  if (block && nothingWent && !view.mustStayOpen)
    return (
      <DialogShell title={`Transfer ${tokenKind(token)}`} subject={name} testId="shop-transfer" busy={false} onClose={onClose} phase="address" status="">
        <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-transfer-blocked" />
      </DialogShell>
    );
  if (view.historyBlocked && nothingSent) return <ShopEthereumNotice reason="history" forTransfer={name} onRetry={() => void view.refresh()} onClose={onClose} />;
  // A card purchase of ETH or MANA keeps its screen, and its result, over the wait notice below: closing it reads the transfer again.
  if (funding.dialog) return funding.dialog;
  // A try whose fee moved before anything of it went is behind the other send too (read again as an order of ETH ends):
  // the notice says so, with that send's link and Check again, in place of a fee it couldn't send.
  if (view.waitsForAnother && nothingWent)
    return (
      <ShopEthereumNotice
        reason={view.waitsForAnother.earlierTransfer ? "earlier-transfer" : "waits"}
        forTransfer={name}
        txUrl={view.waitsForAnother.txUrl}
        onRetry={() => void view.refresh()}
        onClose={onClose}
      />
    );
  // Why the Estate can't go yet, once: its parcels' read and its fingerprint's can both fail.
  const estateWhy = !isEstate || fingerprint
    ? null
    : (estate.empty ?? (estateRead && "why" in estateRead ? estateRead.why : estate.retry ? "We couldn't read this Estate's parcels." : null));
  // Its parcels or its fingerprint still being read, with no answer yet: a lost transfer's Try again waits for them.
  const estateReading = isEstate && !fingerprint && estateWhy === null;
  // Whether that reason can pass by reading again (unread parcels, not an empty or changed Estate): the screen of a transfer
  // that can be tried again, failed or lost, then says to try again.
  const estateLater = estateWhy !== null && estate.empty === null && (estateRead && "why" in estateRead ? estateRead.later : true);
  // An Estate with no parcels: no new try can go, and Try again would read nothing (its parcels were read), so the screen
  // says why and offers only Done. It reads the Estate again by itself if its parcels change.
  const estateStops = estateWhy !== null && estate.empty !== null;
  // A failed transfer that a new try can send, or a lost one tried again: it reads the transfer again and lands on its review, as
  // opening the dialog again does. An Estate whose fingerprint couldn't be read is read again first, and its transfer once it
  // is (`readOnFingerprint`): without it there is no review to land on.
  const retry = () => {
    if (isEstate && !fingerprint) {
      readOnFingerprint.current = view.send;
      reviewed.current = false;
      estate.retry?.();
      setEstateRead(null);
      return;
    }
    void view.refresh();
  };
  const failed = view.send?.kind === "failed" ? view.send : null;
  // Not while it waits for another send, which a new try would meet too: it is read again instead (Check again).
  // Check again over a new fee, or over a failed transfer behind another send (a refusal because that send goes first, or a
  // new try of a failed one that met it), reads with no wait known until it answers (above): the screen keeps the last one
  // meanwhile, with its link and a busy Check again, and what the try left, so the lead says the same until the read answers.
  const behindRefused = failed?.reason === "rejected" && failed.cause === "another-pending";
  const readsAgain = (view.send?.kind === "fee-moved" || failed !== null) && view.busy;
  const wait = readsAgain ? lastWait : view.waitsForAnother;
  const left = readsAgain ? lastLeft : nowLeft;
  const waiting = wait !== null;
  const retryable = failed !== null && !waiting && !(failed.reason === "rejected" && failed.cause && NO_NEW_TRY.has(failed.cause)) && left.stillHeld !== false && view.wentTo === null;
  // A new fee whose balance the last read couldn't tell, as after Buy ETH, or that is being read: it can be read again until
  // the balance is known (the screen offers that in place of the fee while the ETH it last read is short).
  const feeUnread = view.send?.kind === "fee-moved" && (view.funds === "checking" || view.funds.eth === null);
  // Refused because another transaction goes first, or a failed transfer or a new fee behind one: the link is that one's, or
  // none while its hash isn't known. Not this try's (a NAME's record, which went, or the transfer that failed).
  const behindAnother = behindRefused || ((view.send?.kind === "fee-moved" || failed !== null) && waiting);
  if (view.send && !feeHeld)
    return (
      <ShopEthereumSend
        purpose="transfer"
        state={view.send}
        txUrl={behindAnother ? (wait?.txUrl ?? null) : view.txUrl}
        usd={view.usd}
        busy={view.busy || ((view.send.kind === "unconfirmed" || retryable) && estateReading)}
        wentTo={view.wentTo}
        stillOut={left.stillOut}
        stillHeld={left.stillHeld}
        stillGiven={left.stillGiven}
        halfway={left.halfway}
        waits={waiting}
        onConfirmFee={() => void view.confirmFee()}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain && !estateStops ? retry : undefined}
        onRetry={retryable && !estateStops ? retry : undefined}
        retryNote={estateWhy && !estateStops && (retryable || (view.send.kind === "unconfirmed" && view.tryAgain)) ? (estateLater ? `${estateWhy} Try again.` : estateWhy) : undefined}
        whyNoNewTry={estateWhy && estateStops && (retryable || (view.send.kind === "unconfirmed" && view.tryAgain)) ? estateWhy : undefined}
        onCheckAgain={(view.send.kind === "unconfirmed" && !view.tryAgain) || ((failed !== null || view.send.kind === "fee-moved") && waiting) || feeUnread ? () => void view.refresh() : undefined}
        onClose={close}
      />
    );

  const review = view.review;
  const read = review?.transfer;
  const fundsReady = view.funds !== "checking" && shopEthereumChecks(view.funds).eth.state === "ready";
  const other = chainLabel(otherChain(token.chainId));
  const twoSteps = review?.steps.length === 2;
  return (
    <DialogShell title="Check the address" subject={name} testId="shop-transfer" busy={view.busy} onClose={close} phase="review" status="">
      <DialogBody testId="shop-transfer-confirm">
        <TokenAsset token={token} />
        <AddressCard label="Send to" address={recipient} testId="shop-transfer-address" />
        {read?.contract ? (
          <DialogWarning testId="shop-transfer-contract" alert>
            This address is a smart contract. Only send it if you know who controls it.
          </DialogWarning>
        ) : read?.onPolygon ? (
          <DialogWarning testId="shop-transfer-other-chain" alert>
            This address is a contract on {other}, but not on {network}. What you send to it on {network} can be lost.
          </DialogWarning>
        ) : read?.onPolygon === null ? (
          <DialogWarning testId="shop-transfer-other-chain-unread">
            We couldn&apos;t check whether this address is a contract on {other}. If it is, what you send to it on {network} can be lost.
          </DialogWarning>
        ) : null}
        {read && read.earlier.length > 0 ? (
          <DialogWarning testId="shop-transfer-earlier" alert>
            {read.earlier.length === 1 ? (
              <>Your earlier transfer to {addressChoice(read.earlier)} can still go through. If it does, this one won&apos;t.</>
            ) : (
              <>One of your earlier transfers, to {addressChoice(read.earlier)}, can still go through. If it does, this one won&apos;t.</>
            )}
          </DialogWarning>
        ) : null}
        {read && read.acceptances > 0 ? (
          <DialogWarning testId="shop-transfer-earlier-acceptance" alert>
            {read.acceptances === 1 ? "An offer you accepted earlier" : "One of the offers you accepted earlier"} for this {tokenKind(token)} can still go through. If
            it does, the buyer gets the {tokenKind(token)} and this transfer won&apos;t happen.
          </DialogWarning>
        ) : null}
        {estateWhy ? (
          <DialogWarning testId="shop-transfer-estate" alert>
            {estateWhy}
          </DialogWarning>
        ) : null}
        {/* Not for an Estate whose parcels aren't read yet: there is no fee to check until its transfer can be reviewed. */}
        {fundsReady || (isEstate && !fingerprint) ? null : (
          <ShopEthereumFundsCheck feeOnly funds={view.funds} onBuyEth={funding.onBuyEth} onItsWay={funding.onItsWay} address={account ?? undefined} onRetry={() => void view.refresh()} />
        )}
        {/* Short of ETH, its row says the fee already. */}
        {review && fundsReady ? <FeeRow label={twoSteps ? "Network fee for both" : "Network fee"} value={`about ${formatEth(review.fee.likely, "up")} ETH · up to ${formatEth(review.fee.max, "up")} ETH`} testId="shop-transfer-fee" /> : null}
        <DialogWarning testId="shop-transfer-warning">
          A transfer can&apos;t be undone, so check every character of the address. It can take a few minutes to show up in their items.
        </DialogWarning>
        {twoSteps ? (
          <DialogHint testId="shop-transfer-steps">A NAME takes two transactions: first the other account gets control of it, then the NAME itself.</DialogHint>
        ) : null}
        <DialogCtas>
          <DialogButton variant="secondary" onClick={onBack} disabled={view.busy}>
            Back
          </DialogButton>
          {isEstate && (estate.retry || (estateRead && "why" in estateRead)) ? (
            <DialogButton
              variant="secondary"
              onClick={() => {
                estate.retry?.();
                setEstateRead(null);
              }}
            >
              Try again
            </DialogButton>
          ) : null}
          <DialogButton variant="primary" onClick={() => void view.confirm()} disabled={!review || !fundsReady || view.busy || (isEstate && !fingerprint)}>
            Transfer
          </DialogButton>
        </DialogCtas>
        {review ? <DialogHint>No wallet pop-up: confirming here sends {twoSteps ? "both" : "it"} from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
