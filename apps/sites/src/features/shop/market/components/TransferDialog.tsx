// from: marketplace@3bf3662f:webapp/src/components/TransferPage (TransferPage.tsx);
//       shop@2d3bf62:app/src/components/TransferModal/TransferModal.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace, shop), Apache-2.0.
// Sending a token to another account, in the purchase modal (Figma `shop-purchase-modal`) with its own steps: the address,
// the same address to read once more with whose profile it is, the wallet and the network, and how it ended. A transfer
// that went out, or may have, is never sent again from here.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { GeneralVerified, InputWebCreatorTools, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { marketplaceSession, relayedTransfer } from "@shop/market/access-rule";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { chainLabel, gasTokenSymbol } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import {
  DialogBody,
  DialogButton,
  DialogCtas,
  DialogLinkButton,
  DialogShell,
  DialogWarning,
  ErrorBody,
  PendingBody,
  ProcessingBody,
  useLeaveHold,
} from "../../checkout/components/CheckoutDialog";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { MetaTransactionError } from "../lib/metaTx";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { transferItem, transferProblem, type TransferProblem } from "../purchase/transfer";
import { useShopProvider } from "./kit";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { AddressCard, AddressName, BlockedBody, TokenAsset, TokenDialog, tokenKind, tokenName, TokenNameText, useSignerBlock, type Block } from "./tokenDialog";
import styles from "./tokenDialog.module.css";

const PROBLEM_TEXT: Record<TransferProblem, string> = {
  invalidAddress: "That's not a valid address.",
  zeroAddress: "That address can't receive items.",
  sameAddress: "That's your own address. Enter a different one.",
};

type Phase =
  | { kind: "address" }
  | { kind: "review" }
  /** `sent`: the wallet answered, and the network has it. */
  | { kind: "working"; sent: boolean }
  | { kind: "pending"; txHash: string }
  /** The wallet or the relay was asked and its answer was lost. */
  | { kind: "unknown" }
  | { kind: "error"; message: ReactNode }
  | { kind: "done"; txHash: string };

/** How a transfer that threw ended. `sent`, its hash once it went out: unless it reverted it may still complete. */
function transferFailure(error: unknown, sent: string | null, token: TokenRecord): Phase {
  const txHash = sent ?? (isTxPending(error) ? error.txHash : null);
  if (isTxReverted(error))
    return {
      kind: "error",
      message: (
        <>
          The network rejected it. Check that <TokenNameText token={token} /> is still in your items before you try again.
        </>
      ),
    };
  if (txHash) return { kind: "pending", txHash };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown" };
  // The relay's own refusal, before any reading of its words: the owner did sign.
  if (error instanceof MetaTransactionError) return { kind: "error", message: relayLimitText(error) ?? "A transfer with no network fee isn't available right now. Nothing was sent." };
  if (declined(error)) return { kind: "error", message: "You cancelled the request in your wallet. Nothing was sent." };
  if (noFundsForFee(error)) return { kind: "error", message: `You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee. Nothing was sent.` };
  return { kind: "error", message: friendlyError(error, "Nothing was sent. Try again in a moment.") };
}

/** Why this account can't send the token now; null when it can. */
function useTransferBlock(token: TokenRecord, relayed: boolean): Block | null {
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const name = <TokenNameText token={token} />;
  const signer = useSignerBlock({ what: <>Transferring {name}</>, managed: relayed, sendsOn: relayed ? null : token.chainId });
  if (!account) return signer;
  if (!owner) return { text: <>You don&apos;t own {name}, so you can&apos;t transfer it.</> };
  if (token.isOnSale)
    return {
      text: <>{name} is on sale. Remove the listing to transfer it.</>,
      action: (
        <DialogButton variant="primary" onClick={() => navigate(shopPath("tokenCancel", { contractAddress: token.contractAddress, tokenId: token.tokenId }), { replace: true })}>
          Remove listing
        </DialogButton>
      ),
    };
  return signer;
}

function Transfer({ token, onClose, wait }: { token: TokenRecord; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account, session, host } = useShopWallet();
  // A Polygon collection's transfer is relayed, so a web2 account's in-app signer may sign it (relayedTransfer).
  const relayed = relayedTransfer(token);
  const provider = useShopProvider({ managed: relayed });
  // As useShopProvider decides whose wallet signs: an in-app signer sends nothing itself, so it has only the relay.
  const web3 = marketplaceSession(session, host?.web3Usable !== false).kind === "web3";
  const [to, setTo] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "address" });
  const attempts = useReviewAttempts();
  const block = useTransferBlock(token, relayed);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const recipient = to.trim();
  const problem = recipient ? transferProblem(recipient, account) : null;
  const busy = phase.kind === "working";
  useLeaveHold(busy);

  async function send() {
    if (!provider || block || problem || !recipient || busy) return;
    setPhase({ kind: "working", sent: false });
    const review = attempts.begin();
    let sent: string | null = null;
    try {
      // The wallet signs this transfer and no other: this token, to the address confirmed here.
      const confirmed = confirmIntent({ kind: "transfer", account: account ?? "", chainId: token.chainId, contract: token.contractAddress, tokenId: BigInt(token.tokenId), to: recipient.toLowerCase() });
      const bound = intentProvider(provider, confirmed, () => review.live());
      const txHash = await transferItem({
        provider: bound,
        review,
        contractAddress: token.contractAddress,
        chainId: token.chainId,
        tokenId: token.tokenId,
        to: recipient,
        collection: relayed,
        relayOnly: !web3,
        wait,
        onSubmitted: (hash) => {
          sent = hash;
          setPhase({ kind: "working", sent: true });
        },
      });
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, tokenId: token.tokenId }, { kind: "gone" });
      setPhase({ kind: "done", txHash });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // It may have moved from another tab: another try starts from the token as it is now.
      if (isTxReverted(error)) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      setPhase(transferFailure(error, sent, token));
    }
  }

  const working = phase.kind === "working" && !phase.sent && web3 ? "Confirm the transfer in your wallet…" : `Sending ${name}…`;
  const fee = !relayed
    ? `Your wallet pays the network fee on ${network}.`
    : web3
      ? `We'll try it with no network fee first. If that isn't available, your wallet may ask you to pay one on ${network}.`
      : "There is no network fee.";
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(token.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Phase["kind"], string> = {
    address: `Transfer ${tokenKind(token)}`,
    review: "Check the address",
    working: `Transfer ${tokenKind(token)}`,
    pending: "Still confirming",
    unknown: web3 ? "Check your wallet" : "Check your items",
    error: "Oops! Something went wrong",
    done: "Transfer complete!",
  };
  const status: Partial<Record<Phase["kind"], string>> = {
    working,
    pending: `${network} hasn't confirmed the transfer of ${name} yet.`,
    unknown: `We couldn't tell whether the transfer of ${name} went out.`,
    done: `Transfer complete. ${name} is on its way.`,
  };

  return (
    <DialogShell
      title={title[phase.kind]}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-transfer"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={status[phase.kind] ?? ""}
    >
      {phase.kind === "address" && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-transfer-blocked" /> : null}

      {phase.kind === "address" && !block ? (
        <DialogBody>
          <TokenAsset token={token} />
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (recipient && !problem) setPhase({ kind: "review" });
            }}
          >
            <InputWebCreatorTools
              label="Recipient address"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              placeholder="0x..."
              autoComplete="off"
              spellCheck={false}
              error={problem ? PROBLEM_TEXT[problem] : undefined}
            />
            <DialogCtas>
              <DialogButton variant="secondary" onClick={onClose}>
                Cancel
              </DialogButton>
              <DialogButton variant="primary" type="submit" disabled={!recipient || !!problem}>
                Continue
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : null}

      {phase.kind === "review" ? (
        <DialogBody testId="shop-transfer-confirm">
          <TokenAsset token={token} />
          <AddressCard label="Send to" address={recipient} testId="shop-transfer-address" />
          <DialogWarning testId="shop-transfer-warning">
            A transfer can&apos;t be undone, so check every character of the address. {fee} It can take a few minutes to show up in their items.
          </DialogWarning>
          <DialogCtas>
            <DialogButton variant="secondary" onClick={() => setPhase({ kind: "address" })}>
              Back
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void send()} disabled={!!block}>
              Transfer
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pending" ? (
        <PendingBody
          testId="shop-transfer-pending"
          text={
            <>
              The transfer of {named} was sent, and {network} hasn&apos;t confirmed it yet. Check the transaction before you try again.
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
        <PendingBody
          testId="shop-transfer-unknown"
          text={
            <>
              We couldn&apos;t tell whether the transfer of {named} went out. Check {web3 ? "your wallet's activity, and whether it's still in My items," : "whether it's still in My items"} before you try again.
            </>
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

      {phase.kind === "error" ? <ErrorBody headline="The transfer didn't go through." message={phase.message} onClose={onClose} onRetry={() => setPhase({ kind: "review" })} /> : null}

      {phase.kind === "done" ? (
        <DialogBody testId="shop-transfer-done">
          <div className={styles.done}>
            <img className={styles.illustration} src={shopModalIllustrationSuccessUrl} alt="" width={64} height={64} />
            <p className={styles.doneText}>
              {named} is on its way to <AddressName address={recipient} />. It can take a few minutes to show up in their items.
            </p>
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

/** The transfer of a token, over its page. */
export function TransferDialog({ contractAddress, tokenId, onClose, wait }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Transfer" testId="shop-transfer" onClose={onClose}>
      {(token, key) => <Transfer key={key} token={token} onClose={onClose} wait={wait} />}
    </TokenDialog>
  );
}
