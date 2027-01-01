// from: marketplace@3bf3662f:webapp/src/components/TransferPage (TransferPage.tsx);
//       shop@2d3bf62:app/src/components/TransferModal/TransferModal.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace, shop), Apache-2.0.
// Sending a token to another account, in the purchase modal (Figma `shop-purchase-modal`) with its own steps: the address,
// the same address to read once more with whose profile it is, the wallet and the network, and how it ended. A transfer
// that went out, or may have, is never sent again from here. An email account sends a token on Ethereum from its own
// address (`useEthereumByEmail`): after the address, that is EthereumTransfer's.

import { reportItemTransferred, reportNftTransferred } from "../lib/funnelEvents";
import { AttemptEndedError, type Exit } from "@shop/checkout/chain/attempts";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { GeneralVerified, InputWebCreatorTools } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError, relayLimitText, relayThrottleText } from "@shop/checkout/lib/errors";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { marketplaceSession, relayedTransfer } from "@shop/market/access-rule";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { isRefusedContract } from "@shop/market/lib/sendIntent";
import { isSendable } from "@shop/market/lib/sendable";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { landChainId } from "@/data/lib/shop/land-chain";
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
import { mayLeave } from "../lib/confirmed-sales";
import { useEthereumByEmail } from "../ethereum/capability";
import { useEthereumAfterSignIn } from "../signerAway";
import { keptTransfer } from "../ethereum/persisted";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { CANT_COMPLETE, MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { earlierUntold, declined, failureFor, isTxPending, isTxReverted, TokenMovedError, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { noFundsForFee, OutcomeUnknownError } from "../purchase/outcome";
import { otherChain, readRecipient } from "../purchase/recipient";
import { RecipientRefusesError, transferItem, transferProblem, type TransferProblem } from "../purchase/transfer";
import { EthereumTransfer } from "./EthereumTransfer";
import { SIGN_IN_CHANGED } from "../lib/paidCall";
import { useShopProvider, useSignsInApp } from "./kit";
import { PayFeeBody, payOffer, type PayOffer } from "./payFee";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { retryOf, TryAgainBody } from "./tryAgain";
import { AddressCard, AddressName, BlockedBody, DialogHint, OthersWriteDialog, TokenAsset, TokenDialog, TokenDoneBody, tokenKind, tokenName, TokenNameText, useKeptScreen, useOwnWrite, useSignerBlock, type Block, type TokenDialogSlot } from "./tokenDialog";
import styles from "./tokenDialog.module.css";

const PROBLEM_TEXT: Record<TransferProblem | "decentralandContract", string> = {
  invalidAddress: "That's not a valid address.",
  lost: "That address can't receive items.",
  sameAddress: "That's your own address. Enter a different one.",
  mistyped: "Check this address: one of its characters looks mistyped.",
  // An email account's transfer on Ethereum only: its signature is refused for these (`isRefusedContract`).
  decentralandContract: "That address is one of Decentraland's contracts. What you send to it can be lost.",
};

type Phase =
  | { kind: "address" }
  /** An email account's transfer on Ethereum, from its own address, to `to`: EthereumTransfer's from here. */
  | { kind: "ethereum"; to: string }
  | { kind: "review" }
  /** `sent`: the wallet answered, and the network has it. */
  | { kind: "working"; sent: boolean }
  /** The relay sent nothing: the owner's wallet may send it and pay the fee. */
  | { kind: "pays"; offer: PayOffer }
  /** An earlier one may still run: this one goes only if its owner chooses to try again. */
  | { kind: "warned"; exit: Exit }
  | { kind: "pending"; txHash: string }
  /** The wallet or the relay was asked and its answer was lost. */
  /** `byWallet`: the wallet itself may have sent it, so its activity shows it; not so for the relay, nor when nobody says which. */
  | { kind: "unknown"; wait?: string; byWallet?: boolean }
  /** `busy`: another request for it is being made, so it isn't known yet that it failed. */
  /** `left`: the token isn't the account's any more, maybe by an earlier transfer, so there is nothing to try again. */
  | { kind: "error"; message: ReactNode; busy?: boolean; left?: boolean }
  | { kind: "done"; txHash: string };

/**
 * How a transfer that threw ended. `sent`, its hash once it went out: unless it reverted it may still complete. `web3`: the
 * wallet can send it itself. `inApp`: an email account's signer signed it, with no wallet to switch or unlock.
 */
function transferFailure(thrown: unknown, sent: string | null, token: TokenRecord, web3: boolean, inApp: boolean): Phase {
  const error = failureFor(thrown, !web3);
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
  const exit = retryOf(error);
  if (exit) return { kind: "warned", exit };
  if (error instanceof OutcomeUnknownError) return { kind: "unknown", wait: error.wait, byWallet: web3 && !error.relayed };
  // The earlier one may have moved it.
  if (error instanceof AttemptEndedError) return { kind: "unknown" };
  if (earlierUntold(error)) return { kind: "error", busy: true, message: error.message };
  if (error instanceof WalletAccountChangedError && inApp) return { kind: "error", message: SIGN_IN_CHANGED };
  if (error instanceof WalletAccountChangedError)
    return {
      kind: "error",
      message: (
        <>
          Your wallet switched to another account, so nothing was sent. Switch back to the account that owns <TokenNameText token={token} /> and try again.
        </>
      ),
    };
  if (error instanceof TokenMovedError) return { kind: "error", left: true, message: <><TokenNameText token={token} /> isn&apos;t in this account anymore.</> };
  if (error instanceof RecipientRefusesError)
    return {
      kind: "error",
      message: (
        <>
          That address can&apos;t receive <TokenNameText token={token} />. Nothing was sent.
        </>
      ),
    };
  // The relay's own refusal, before any reading of its words: the owner did sign.
  const throttle = relayThrottleText(error);
  if (throttle) return { kind: "error", message: throttle };
  const offer = web3 ? payOffer(error) : null;
  if (offer) return { kind: "pays", offer };
  if (web3 && error instanceof MetaTransactionError && relayRejectsCall(error)) return { kind: "error", message: `${CANT_COMPLETE} Nothing was sent.` };
  if (error instanceof MetaTransactionError) return { kind: "error", message: relayLimitText(error) ?? "A transfer with no network fee isn't available right now. Nothing was sent." };
  if (declined(error)) return { kind: "error", message: "The request was cancelled. Nothing was sent." };
  if (noFundsForFee(error)) return { kind: "error", message: `You don't have enough ${gasTokenSymbol(token.chainId)} for the network fee. Nothing was sent.` };
  return { kind: "error", message: friendlyError(error, "Nothing was sent. Try again in a moment.", { inApp }) };
}

/**
 * Why this account can't send the token now; null when it can. `managed`: an email account's signer signs it, once it signs in
 * again if it is gone. `sendsItself`: its wallet sends it, so it needs the network.
 * `byEmail`: an email account sends it from its own address, with no wallet to ask for.
 */
function useTransferBlock(token: TokenRecord, managed: boolean, sendsItself: boolean, byEmail: boolean): Block | null {
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const name = <TokenNameText token={token} />;
  const signer = useSignerBlock({ what: <>Transferring {name}</>, managed, sendsOn: sendsItself ? token.chainId : null });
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
  return byEmail ? null : signer;
}

function Transfer({ token, keep, onClose, wait, env }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; wait?: WaitOptions; env?: EthereumPurchaseEnv }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account, session, host } = useShopWallet();
  // A Polygon collection's transfer is relayed, so a web2 account's in-app signer may sign it (relayedTransfer).
  const relayed = relayedTransfer(token);
  const provider = useShopProvider({ managed: relayed });
  // As useShopProvider decides whose wallet signs: an in-app signer sends nothing itself, so it has only the relay.
  const web3 = marketplaceSession(session, host?.web3Usable !== false).kind === "web3";
  const inApp = useSignsInApp();
  const [to, setTo] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "address" });
  // Only what the signing guard sends from an email account (`isSendable`): anything else keeps the wallet's way.
  const sendable = !relayed && token.chainId === landChainId() && isSendable(token.contractAddress, token.chainId);
  const byEmail = useEthereumByEmail() && sendable;
  // With its signer gone, it signs in again first.
  const afterSignIn = useEthereumAfterSignIn() && sendable;
  // A transfer this browser sent and hasn't seen end, or a NAME's left halfway: the dialog opens on it, once.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !byEmail || !account) return;
    resumed.current = true;
    const kept = keptTransfer(account, token, env?.records);
    if (kept) setPhase((now) => (now.kind === "address" ? { kind: "ethereum", to: kept.to } : now));
  }, [byEmail, account, token, env]);
  /** Its owner is asked before it is sent. */
  const pays = phase.kind === "pays" || phase.kind === "warned";
  // A wallet's send stays on screen for the account that made it. An email account's transfer on Ethereum doesn't: another
  // account in the same dialog starts over, with its own records and none of this one's recipient or review, and what this
  // one sent stays in its records, to come back to it.
  const moved = useKeptScreen(keep, phase.kind !== "address" && phase.kind !== "review" && phase.kind !== "ethereum" && !pays);
  const attempts = useReviewAttempts(moved);
  const own = useOwnWrite();
  const block = useTransferBlock(token, relayed || afterSignIn, !relayed && !afterSignIn, byEmail);
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const network = chainLabel(token.chainId);
  const recipient = to.trim();
  const problem = !recipient ? null : (transferProblem(recipient, account) ?? (byEmail && isRefusedContract(recipient) ? "decentralandContract" : null));
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  const others = !own.mine && (busy || phase.kind === "pending" || phase.kind === "unknown" || phase.kind === "error" || phase.kind === "done");
  if (others && !busy && !block) setPhase({ kind: "address" });
  // Read for the review, which waits for it: what it says has to be seen before confirming. Without an answer it goes on.
  const terms = { chainId: token.chainId, contractAddress: token.contractAddress, tokenId: token.tokenId, from: account ?? "", to: recipient.toLowerCase() };
  const at = useQuery({ queryKey: ["transfer-recipient", terms], queryFn: () => readRecipient(terms), enabled: phase.kind === "review" && !!account && !problem, retry: false, staleTime: 0, refetchOnWindowFocus: false });
  const refuses = at.data?.refuses === true;

  /** `paying`: the wallet that sends it, for its fee. `exit`: its owner was warned of an earlier one, and tries again. */
  async function send(paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet || block || problem || !recipient || busy) return;
    own.press();
    setPhase({ kind: "working", sent: false });
    const review = attempts.begin(exit);
    let sent: string | null = null;
    try {
      // The wallet signs this transfer and no other: this token, to the address confirmed here.
      const confirmed = confirmIntent({ kind: "transfer", account: account ?? "", chainId: token.chainId, contract: token.contractAddress, tokenId: BigInt(token.tokenId), to: recipient.toLowerCase(), call: "safeTransferFrom" });
      const bound = intentProvider(wallet, confirmed, () => review.live());
      const txHash = await transferItem({
        provider: bound,
        review,
        account: account ?? "",
        contractAddress: token.contractAddress,
        chainId: token.chainId,
        tokenId: token.tokenId,
        to: recipient,
        collection: relayed,
        gasless: !paying,
        wait,
        onSubmitted: (hash) => {
          sent = hash;
          // From here its pages ask who has it, whether this dialog sees it confirm or not.
          mayLeave(token, account ?? "");
          setPhase({ kind: "working", sent: true });
        },
      });
      patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId }, { kind: "gone" });
      setPhase({ kind: "done", txHash });
      void reportItemTransferred({ contract: token.contractAddress, tokenId: token.tokenId });
      void reportNftTransferred({ category: token.category, tokenId: token.tokenId });
      void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
    } catch (error) {
      // It may have moved from another tab: another try starts from the token as it is now.
      if (isTxReverted(error) || error instanceof TokenMovedError) void qc.invalidateQueries({ queryKey: ["token", token.contractAddress, token.tokenId] });
      const ended = transferFailure(error, sent, token, web3, inApp);
      if (ended.kind === "unknown") mayLeave(token, account ?? "");
      setPhase(ended);
    }
  }

  if (others) return <OthersWriteDialog title={`Transfer ${tokenKind(token)}`} subject={name} testId="shop-transfer" busy={busy} asset={<TokenAsset token={token} />} block={block} onClose={onClose} />;
  if (phase.kind === "ethereum")
    return (
      <EthereumTransfer
        token={token}
        to={phase.to}
        onBack={() => {
          setTo(phase.to);
          setPhase({ kind: "address" });
        }}
        onClose={onClose}
        env={env}
        block={block}
      />
    );

  const working = phase.kind === "working" && !phase.sent && web3 ? "Confirm the transfer in your wallet…" : `Sending ${name}…`;
  const fee = !relayed
    ? `Your wallet pays the network fee on ${network}.`
    : web3
      ? `We'll try it with no network fee first. If that isn't available, you can choose to pay one on ${network}.`
      : "There is no network fee.";
  const txUrl = phase.kind === "done" || phase.kind === "pending" ? explorerTxUrl(token.chainId, phase.txHash) : null;
  const viewTransaction = txUrl ? (
    <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
      View transaction
    </DialogLinkButton>
  ) : null;
  const title: Record<Exclude<Phase["kind"], "ethereum">, string> = {
    address: `Transfer ${tokenKind(token)}`,
    review: "Check the address",
    working: `Transfer ${tokenKind(token)}`,
    pays: "Check the address",
    warned: "Check your last try",
    pending: "Still confirming",
    unknown: phase.kind === "unknown" && phase.byWallet ? "Check your wallet" : "Check your items",
    error: "Oops! Something went wrong",
    done: "Transfer complete!",
  };
  const status: Partial<Record<Exclude<Phase["kind"], "ethereum">, string>> = {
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
      {(phase.kind === "address" || phase.kind === "review" || pays) && block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-transfer-blocked" /> : null}

      {phase.kind === "address" && !block ? (
        <DialogBody>
          <TokenAsset token={token} />
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (recipient && !problem) setPhase(byEmail ? { kind: "ethereum", to: recipient } : { kind: "review" });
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

      {phase.kind === "review" && !block ? (
        <DialogBody testId="shop-transfer-confirm">
          <TokenAsset token={token} />
          <AddressCard label="Send to" address={recipient} testId="shop-transfer-address" />
          {refuses ? (
            <DialogWarning testId="shop-transfer-refuses" alert>
              This address can&apos;t receive {named}. Go back and enter another one.
            </DialogWarning>
          ) : (
            <>
              {at.data?.contract ? (
                <DialogWarning testId="shop-transfer-contract" alert>
                  This address is a smart contract. Only send it if you know who controls it.
                </DialogWarning>
              ) : at.data?.onOtherChain ? (
                <DialogWarning testId="shop-transfer-other-chain" alert>
                  This address is a contract on {chainLabel(otherChain(token.chainId))}, but not on {network}. What you send to it on {network} can be lost.
                </DialogWarning>
              ) : at.data?.onOtherChain === null ? (
                <DialogWarning testId="shop-transfer-other-chain-unread">
                  We couldn&apos;t check whether this address is a contract on {chainLabel(otherChain(token.chainId))}. If it is, what you send to it on {network} can be lost.
                </DialogWarning>
              ) : null}
              <DialogWarning testId="shop-transfer-warning">
                A transfer can&apos;t be undone, so check every character of the address. {fee} It can take a few minutes to show up in their items.
              </DialogWarning>
            </>
          )}
          <DialogCtas>
            <DialogButton variant="secondary" onClick={() => setPhase({ kind: "address" })}>
              Back
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void send()} disabled={refuses || at.isFetching}>
              Transfer
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : null}

      {phase.kind === "working" ? <ProcessingBody text={working} /> : null}

      {phase.kind === "pays" && !block ? (
        <PayFeeBody
          testId="shop-transfer-pays"
          chainId={token.chainId as ChainId}
          offer={phase.offer}
          unavailable="A transfer with no network fee isn't available right now, and nothing was sent."
          onLater={onClose}
          onFails={(error) => setPhase(transferFailure(error, null, token, web3, inApp))}
          readTimeoutMs={wait?.readTimeoutMs}
          onEnds={() => setPhase({ kind: "review" })}
          send={(from) => void send(from, phase.offer.call.exit)}
          after={<DialogHint>A transfer can&apos;t be undone.</DialogHint>}
        >
          <TokenAsset token={token} />
          <AddressCard label="Send to" address={recipient} testId="shop-transfer-address" />
        </PayFeeBody>
      ) : null}

      {phase.kind === "warned" && !block ? (
        <TryAgainBody testId="shop-transfer-warned" check="items" exit={phase.exit} chainId={token.chainId as ChainId} onClose={onClose} onRetry={() => void send(undefined, phase.exit)} onEnds={() => setPhase({ kind: "review" })}>
          <TokenAsset token={token} />
          <AddressCard label="Send to" address={recipient} testId="shop-transfer-address" />
        </TryAgainBody>
      ) : null}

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
          wait={phase.wait}
          testId="shop-transfer-unknown"
          text={
            <>
              We couldn&apos;t tell whether the transfer of {named} went out. Check {phase.byWallet ? "your wallet's activity, and whether it's still in My items," : "whether it's still in My items"} before you try again.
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

      {phase.kind === "error" ? <ErrorBody headline={phase.busy || phase.left ? "" : "The transfer didn't go through."} message={phase.message} closeLabel={phase.left ? "Close" : undefined} onClose={onClose} onRetry={phase.left ? undefined : () => setPhase({ kind: "review" })} /> : null}

      {phase.kind === "done" ? (
        <TokenDoneBody
          testId="shop-transfer-done"
          text={
            <>
              {named} is on its way to <AddressName address={recipient} />. It can take a few minutes to show up in their items.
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
    </DialogShell>
  );
}

/** The transfer of a token, over its page. */
export function TransferDialog({ contractAddress, tokenId, onClose, wait, env }: { contractAddress: string; tokenId: string; onClose: () => void; wait?: WaitOptions; env?: EthereumPurchaseEnv }) {
  return (
    <TokenDialog contractAddress={contractAddress} tokenId={tokenId} title="Transfer" testId="shop-transfer" onClose={onClose}>
      {(token, { key, keep }) => <Transfer key={key} token={token} keep={keep} onClose={onClose} wait={wait} env={env} />}
    </TokenDialog>
  );
}
