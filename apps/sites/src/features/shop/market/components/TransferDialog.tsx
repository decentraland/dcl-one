// from: marketplace@3bf3662f:webapp/src/components/TransferPage (TransferPage.tsx);
//       shop@2d3bf62:app/src/components/TransferModal/TransferModal.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace, shop), Apache-2.0.
// Sending a token to another account, in the purchase modal (Figma `shop-purchase-modal`) with its own steps: the address,
// the same address to read once more, the wallet and the network, and how it ended. A transfer sent and not confirmed yet
// is never sent again from here.

import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { CartItem, DclLogo, GeneralVerified, InputWebCreatorTools, ItemThumb, ShopNameCardArt, cardRarity, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { relayedTransfer } from "@shop/market/access-rule";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { shortAddress } from "@shop/model/address";
import { chainLabel } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import {
  DialogBody,
  DialogButton,
  DialogCtas,
  DialogLinkButton,
  DialogNote,
  DialogShell,
  DialogWarning,
  ErrorBody,
  LoadingBody,
  PendingBody,
  ProcessingBody,
  useLeaveHold,
} from "../../checkout/components/CheckoutDialog";
import { patchManageCaches } from "../../seller/lib/manage-cache";
import { declined, isTxPending, isTxReverted, type WaitOptions } from "../lib/tx";
import { transferItem, transferProblem, type TransferProblem } from "../purchase/transfer";
import { useShopProvider } from "./kit";
import { useIsOwner, useToken, type TokenRecord } from "./TokenAction";
import styles from "./TransferDialog.module.css";

const PROBLEM_TEXT: Record<TransferProblem, string> = {
  invalidAddress: "That's not a valid address.",
  zeroAddress: "That address can't receive items.",
  sameAddress: "That's your own address. Enter a different one.",
};

const KIND: Record<string, string> = { wearable: "Wearable", emote: "Emote", ens: "NAME", parcel: "Parcel", estate: "Estate" };

type Phase =
  | { kind: "address" }
  | { kind: "review" }
  /** `sent`: the wallet answered, and the network has it. */
  | { kind: "working"; sent: boolean }
  | { kind: "pending"; txHash: string }
  | { kind: "error"; message: string }
  | { kind: "done"; txHash: string };

/** How a transfer that threw ended. `sent`, its hash once it went out: unless it reverted it may still complete. */
function transferFailure(error: unknown, sent: string | null, name: string): Phase {
  const txHash = sent ?? (isTxPending(error) ? error.txHash : null);
  if (isTxReverted(error)) return { kind: "error", message: `The network rejected it, so ${name} is still yours.` };
  if (txHash) return { kind: "pending", txHash };
  if (declined(error)) return { kind: "error", message: "You cancelled the request in your wallet. Nothing was sent." };
  return { kind: "error", message: (error as Error)?.message || "Nothing was sent." };
}

const shownName = (token: TokenRecord) => (token.category === "ens" ? `${token.name}.dcl.eth` : token.name);

function TransferAsset({ token }: { token: TokenRecord }) {
  if (token.category === "ens")
    return <CartItem art={<ShopNameCardArt name={token.name} size="regular" />} title={shownName(token)} creator={{ name: "Decentraland NAMEs", avatar: <DclLogo size={20} /> }} price={null} />;
  return (
    <CartItem
      art={<ItemThumb image={token.image || undefined} rarity={cardRarity(token.rarity)} size={137} />}
      title={token.name}
      creator={{ name: token.issuedId ? `${KIND[token.category] ?? "Item"} #${token.issuedId}` : (KIND[token.category] ?? "Item") }}
      price={null}
    />
  );
}

/** Why this account can't send the token now, and what would let it; null when it can. */
function useTransferBlock(token: TokenRecord, managed: boolean): { text: ReactNode; action?: ReactNode } | null {
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const provider = useShopProvider({ managed });
  const owner = useIsOwner(token);
  const name = <b>{shownName(token)}</b>;
  if (!wallet.account)
    return {
      text: <>Sign in to transfer {name}.</>,
      action: wallet.host?.onSignIn ? <DialogButton variant="primary" onClick={() => wallet.host?.onSignIn?.()}>Sign in</DialogButton> : undefined,
    };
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
  if (!provider)
    return {
      text: <>Transferring {name} runs on {chainLabel(token.chainId)} and needs a web3 wallet.</>,
      action: wallet.host?.onConnectWallet ? <DialogButton variant="primary" onClick={() => wallet.host?.onConnectWallet?.()}>Connect a wallet</DialogButton> : undefined,
    };
  if (wallet.accountMismatch && wallet.walletAccount)
    return {
      text: (
        <>
          Your wallet is on <b>{shortAddress(wallet.walletAccount)}</b>, but you&apos;re signed in as <b>{shortAddress(wallet.account)}</b>. Switch it back, or sign in with it.
        </>
      ),
      action: wallet.host?.onSwitchAccount ? (
        <DialogButton variant="primary" onClick={() => wallet.host?.onSwitchAccount?.()}>{`Sign in as ${shortAddress(wallet.walletAccount)}`}</DialogButton>
      ) : undefined,
    };
  // A relayed transfer is signed on any network; any other is sent from the token's own.
  if (!managed && wallet.chainId !== null && wallet.chainId !== token.chainId)
    return {
      text: (
        <>
          Your wallet is on <b>{chainLabel(wallet.chainId)}</b>. This transfer runs on <b>{chainLabel(token.chainId)}</b>.
        </>
      ),
      action: (
        <DialogButton variant="primary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(token.chainId)} data-testid="transfer-switch">
          {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(token.chainId)}`}
        </DialogButton>
      ),
    };
  return null;
}

function Transfer({ token, onClose, wait }: { token: TokenRecord; onClose: () => void; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account, session } = useShopWallet();
  // A Polygon collection's transfer is relayed, so a web2 account's in-app signer may sign it (relayedTransfer).
  const relayed = relayedTransfer(token);
  const provider = useShopProvider({ managed: relayed });
  const [to, setTo] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "address" });
  const attempts = useReviewAttempts();
  const block = useTransferBlock(token, relayed);
  const name = shownName(token);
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
      setPhase(transferFailure(error, sent, name));
    }
  }

  const working = phase.kind === "working" ? (phase.sent ? `Sending ${name}…` : session.kind === "web3" ? "Confirm the transfer in your wallet…" : `Sending ${name}…`) : "";
  const stillConfirming = `The transfer of ${name} was sent, and ${network} hasn't confirmed it yet. It wasn't sent twice: look for it in your wallet before you try again.`;
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(token.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;

  return (
    <DialogShell
      title={phase.kind === "done" ? "Transfer complete!" : phase.kind === "pending" ? "Still confirming" : phase.kind === "error" ? "Oops! Something went wrong" : phase.kind === "review" ? "Check the address" : `Transfer ${KIND[token.category] ?? "Item"}`}
      titleIcon={phase.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-transfer"
      busy={busy}
      onClose={onClose}
      tall={busy}
      phase={phase.kind}
      status={phase.kind === "working" ? working : phase.kind === "pending" ? stillConfirming : phase.kind === "done" ? `Transfer complete. ${name} was sent to ${shortAddress(recipient)}.` : ""}
    >
      {phase.kind === "address" && block ? (
        <DialogBody testId="shop-transfer-blocked">
          <TransferAsset token={token} />
          <DialogWarning>{block.text}</DialogWarning>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose}>
              {block.action ? "Cancel" : "Close"}
            </DialogButton>
            {block.action}
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "address" && !block ? (
        <DialogBody>
          <TransferAsset token={token} />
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
          <TransferAsset token={token} />
          <div className={styles.to}>
            <span className={styles.label}>Send to</span>
            <span className={styles.address} dir="ltr" data-testid="shop-transfer-address">
              {recipient}
            </span>
          </div>
          <DialogWarning>A transfer can&apos;t be undone. Check every character of the address.</DialogWarning>
          <DialogNote>{relayed ? "There is no network fee." : `Your wallet pays the network fee on ${network}.`}</DialogNote>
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
        <PendingBody text={stillConfirming} testId="shop-transfer-pending">
          <DialogCtas stack>
            {viewTransaction}
            <DialogButton variant="primary" onClick={onClose}>
              Close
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
              <b>{name}</b> is on its way to <b title={recipient}>{shortAddress(recipient)}</b>. It can take a few minutes to show up in their items.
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

/** The transfer of a token, over its page. Another account or token starts over, which ends what was under way. */
export function TransferDialog({ contractAddress, tokenId, onClose, wait }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions }) {
  const { account } = useShopWallet();
  const query = useToken(contractAddress, tokenId);
  if (typeof document === "undefined") return null;
  const token = query.data;
  return createPortal(
    token ? (
      <Transfer key={[account, token.chainId, token.contractAddress, token.tokenId].join(":")} token={token} onClose={onClose} wait={wait} />
    ) : (
      <DialogShell title="Transfer" testId="shop-transfer" busy={false} onClose={onClose} tall={query.isPending}>
        {query.isPending ? (
          <LoadingBody />
        ) : (
          <ErrorBody
            headline={query.isError ? "We couldn't load this item." : "This item doesn't exist, or isn't listed here yet."}
            message={null}
            onClose={onClose}
            onRetry={query.isError ? () => void query.refetch() : undefined}
          />
        )}
      </DialogShell>
    ),
    document.body,
  );
}
